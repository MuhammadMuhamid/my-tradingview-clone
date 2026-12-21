/**
 * OWNER17:CMP-03 — prepared candle feeds, held in process between backtests.
 *
 * Every combination of a settings search on a Binance pair read the same
 * stored candles twice (`ensureCandles`, then `getCandles`), checked them for
 * gaps, hashed them twice (dataset and window fingerprints) and built the same
 * columns: about 1.8 s of API-thread work per combination on a 1h search with
 * a 1m feed, against about 0.25 s of simulation. This holds the result —
 * columns plus fingerprints — so the next combination on the same feed and
 * range pays one version query instead.
 *
 * ── What an entry may serve ──────────────────────────────────────────────────
 *
 * Key: symbol, interval, the loaded range (warm-up start, run start, end).
 * Each entry carries the store's version of exactly that range
 * (`repositories/candles.rangeVersion`), read BEFORE its rows were read. It is
 * served only while the store still reports that version, so any insert,
 * update or delete of those candles — from this process or another — stops it
 * being used, and a write that landed between the version and the read makes
 * it unusable from the start. Nothing else about a run is cached: the
 * strategy, symbol figures, costs and the simulation itself are read or run
 * every time.
 *
 * ── Bounds ───────────────────────────────────────────────────────────────────
 *
 * `BACKTEST_FEED_CACHE_MB` (`feedCacheMb`): default 256; at most 1024 and at
 * most a quarter of this process's heap limit (review L2), so the cache can
 * never be what runs the API thread out of heap; 0, a negative number or
 * `off` turns it off and every run reads as before. Sized as 7 columns × 8
 * bytes per bar (V8 holds these arrays in 37–56 B per bar, so this is
 * conservative), least recently used out first; a feed larger than the whole
 * budget is never held.
 */
import v8 from "node:v8";
import { markSharedFeed, type Bars } from "./mtf";
import type { FeedFingerprint } from "../optimizer/nativeInputs";

/** The default budget, and the most any setting may give it. */
export const FEED_CACHE_DEFAULT_MB = 256;
export const FEED_CACHE_CEILING_MB = 1024;

/**
 * The budget, in MB, `BACKTEST_FEED_CACHE_MB` sets. Unset, empty or any other
 * word is the default; `off`, 0 or a negative number is off (0); everything
 * else is clamped to the smaller of `FEED_CACHE_CEILING_MB` and a quarter of
 * `heapLimitMb`.
 */
export function feedCacheMb(raw: string | undefined,
  heapLimitMb = v8.getHeapStatistics().heap_size_limit / 1024 / 1024): number {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "off") return 0;
  const n = value === "" ? NaN : Number(value);
  const wanted = Number.isFinite(n) ? (n <= 0 ? 0 : Math.floor(n)) : FEED_CACHE_DEFAULT_MB;
  return Math.min(wanted, FEED_CACHE_CEILING_MB, Math.floor(heapLimitMb / 4));
}

export const FEED_CACHE_MAX_BYTES = feedCacheMb(process.env.BACKTEST_FEED_CACHE_MB) * 1024 * 1024;

/** What one feed of a run needs besides its columns. */
export interface PreparedFeed {
  bars: Bars;
  /** `feedFingerprint` over every loaded candle, warm-up included. */
  dataset: FeedFingerprint;
  /** `feedFingerprint` over the candles from the run's start on; filled when a search first asks. */
  window?: FeedFingerprint;
}

interface Entry { version: string; feed: PreparedFeed; bytes: number }

/** 7 columns of 8-byte numbers per bar. */
export const preparedBytes = (bars: Bars): number => bars.length * 7 * 8;

export interface FeedCacheStats {
  entries: number; bytes: number; maxBytes: number; hits: number; misses: number; evictions: number;
}

export class FeedCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(private maxBytes: number) {}

  get enabled(): boolean { return this.maxBytes > 0; }

  /**
   * The prepared feed for `key`, served only if `version()` (read now) is the
   * version it was stored with; otherwise `load(version)` reads it afresh and
   * says whether the result may be stored. Loads of one key run one at a
   * time, so two lanes on the same feed read it once.
   */
  async get(
    key: string, version: () => Promise<string>,
    load: (version: string) => Promise<{ feed: PreparedFeed; cacheable: boolean }>,
  ): Promise<PreparedFeed> {
    for (let pending = this.inflight.get(key); pending; pending = this.inflight.get(key)) {
      await pending.catch(() => undefined);
    }
    const run = (async () => {
      const current = await version();
      const entry = this.entries.get(key);
      if (entry && entry.version === current) {
        this.hits += 1;
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.feed;
      }
      this.misses += 1;
      const loaded = await load(current);
      if (loaded.cacheable) this.store(key, current, loaded.feed);
      else this.drop(key);
      return loaded.feed;
    })();
    this.inflight.set(key, run);
    try {
      return await run;
    } finally {
      if (this.inflight.get(key) === run) this.inflight.delete(key);
    }
  }

  stats(): FeedCacheStats {
    return { entries: this.entries.size, bytes: this.bytes, maxBytes: this.maxBytes, hits: this.hits,
      misses: this.misses, evictions: this.evictions };
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  /** Test seam: a new budget (0 turns the cache off), applied at once. */
  resize(maxBytes: number): void {
    this.maxBytes = maxBytes;
    if (maxBytes <= 0) this.clear();
    else this.evictOverBudget();
  }

  private evictOverBudget(): void {
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
      this.evictions += 1;
    }
  }

  private drop(key: string): void {
    const old = this.entries.get(key);
    if (!old) return;
    this.entries.delete(key);
    this.bytes -= old.bytes;
  }

  private store(key: string, version: string, feed: PreparedFeed): void {
    this.drop(key);
    const bytes = preparedBytes(feed.bars);
    if (bytes > this.maxBytes) return;
    // R26 perf: served to every later run as the same object, and never changed (mtf.ts `markSharedFeed`).
    markSharedFeed(feed.bars);
    this.entries.set(key, { version, feed, bytes });
    this.bytes += bytes;
    this.evictOverBudget();
  }
}

/** The process's one cache, used by `executeBacktest` for stored Binance feeds. */
export const feedCache = new FeedCache(FEED_CACHE_MAX_BYTES);

export function feedCacheStats(): FeedCacheStats {
  return feedCache.stats();
}
