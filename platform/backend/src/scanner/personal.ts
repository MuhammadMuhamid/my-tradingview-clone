/**
 * R20-02 (owner V5 mission): the Screener over an account's OWN list.
 *
 * The universe is one of the account's watchlists (canonical instrument ids,
 * any reachable venue, stocks, ETFs, FX, metals). Bars are read through the
 * Platform's own candle route — same providers, calendars, sessions, candle
 * cache and the account's own connections — and scored by the screener
 * service's `/api/screener/rows`, the same calculation as the shared table.
 *
 * Bounded on purpose: at most PERSONAL_SCREENER_LIMIT markets per scan, a few
 * reads at a time, one scan per account in flight, and a result reused for
 * PERSONAL_SCREENER_TTL_MS. Nothing runs in the background: a scan happens
 * when the account opens or refreshes its Screener.
 */
import { canonicalizeLegacySpotSymbol, normalizeCanonicalInstrumentId } from "../market/model";
import { venueRegistry } from "../market/venues";

export const PERSONAL_SCREENER_LIMIT = 30;
export const PERSONAL_SCREENER_TTL_MS = 60_000;
/** A refresh within this long of the last scan gets that scan (no storms from repeated clicks). */
export const PERSONAL_SCREENER_MIN_REFRESH_MS = 15_000;
const READ_CONCURRENCY = 4;

const SCREENABLE = new Set(["spot", "perpetual", "stock", "etf", "fx_pair", "commodity"]);
/** OTC FX and metal quotes carry tick counts, not traded volume. */
const NO_TRADED_VOLUME = new Set(["fx_pair", "commodity"]);
const SESSION_MARKETS = new Set(["stock", "etf", "fx_pair", "commodity"]);

export interface PersonalItem {
  id: string;
  venue: string;
  venueLabel: string;
  marketType: string;
  base: string;
  quote: string;
  /** Plain ticker for display and pattern links: AAPL, BTCUSDT, EURUSD. */
  ticker: string;
  volume: boolean;
  session: boolean;
}

export interface Skipped { symbol: string; reason: string }

/** Which list entries the Screener can score, in list order, and why the rest are left out. */
export function personalUniverse(symbols: readonly string[]): { items: PersonalItem[]; skipped: Skipped[] } {
  const items: PersonalItem[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  for (const symbol of symbols) {
    const id = normalizeCanonicalInstrumentId(symbol) ?? canonicalizeLegacySpotSymbol(symbol);
    if (!id) { skipped.push({ symbol, reason: "Not a market the Screener can identify." }); continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    const [, , venue = "", marketType = "", base = "", quote = ""] = id.split(":");
    if (!SCREENABLE.has(marketType)) {
      skipped.push({ symbol: id, reason: marketType === "index"
        ? "Index charts are not scored by the Screener."
        : "Futures contracts are not scored by the Screener." });
      continue;
    }
    if (items.length >= PERSONAL_SCREENER_LIMIT) {
      skipped.push({ symbol: id, reason: `Over the ${PERSONAL_SCREENER_LIMIT}-market limit for one scan.` });
      continue;
    }
    items.push({
      id, venue, venueLabel: venueRegistry.get(venue)?.label ?? venue, marketType, base, quote,
      ticker: marketType === "stock" || marketType === "etf" ? base : `${base}${quote}`,
      volume: !NO_TRADED_VOLUME.has(marketType), session: SESSION_MARKETS.has(marketType),
    });
  }
  return { items, skipped };
}

export type CandleRead =
  | { bars: number[][]; fetchedAt: number }
  | { failure: string };

export interface PersonalScanDeps {
  requirements(): Promise<{ timeframes: string[]; bars: number }>;
  candles(item: PersonalItem, timeframe: string, bars: number): Promise<CandleRead>;
  session(item: PersonalItem): Promise<{ open: boolean; reason?: string } | null>;
  rows(body: unknown): Promise<{ timeframes: string[]; rows: Array<Record<string, unknown>> }>;
  now(): number;
}

async function pool<T>(jobs: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (next < jobs.length) { const index = next++; out[index] = await jobs[index]!(); }
  }));
  return out;
}

export interface PersonalScan {
  computedAt: number;
  timeframes: string[];
  rows: Array<Record<string, unknown>>;
  skipped: Skipped[];
}

export async function scanPersonal(items: PersonalItem[], skipped: Skipped[], deps: PersonalScanDeps): Promise<PersonalScan> {
  const computedAt = deps.now();
  if (items.length === 0) return { computedAt, timeframes: [], rows: [], skipped };
  const { timeframes, bars } = await deps.requirements();
  const reads = await pool(items.flatMap((item) => timeframes.map((tf) => async () =>
    [item.id, tf, await deps.candles(item, tf, bars)] as const)), READ_CONCURRENCY);
  const sessions = await pool(items.map((item) => async () => item.session ? deps.session(item) : null), READ_CONCURRENCY);
  const series = new Map<string, Record<string, unknown>>();
  for (const [id, tf, read] of reads) {
    const block = "failure" in read ? { failure: read.failure, fetched_at: null }
      : { bars: read.bars, fetched_at: read.fetchedAt };
    series.set(id, { ...(series.get(id) ?? {}), [tf]: block });
  }
  const scored = await deps.rows({
    as_of: computedAt,
    items: items.map((item) => ({
      key: item.id, volume: item.volume, series: series.get(item.id) ?? {},
      market: { venue: item.venue, market_type: item.marketType, symbol: item.ticker,
        label: item.venueLabel, omits_empty_bars: true },
    })),
  });
  const rows = scored.rows.map((row, index) => {
    const item = items[index]!;
    const session = sessions[index];
    return { ...row, market: { ...(row.market as Record<string, unknown>), base: item.base, quote: item.quote,
      ...(session ? { session } : {}) } };
  });
  return { computedAt, timeframes: scored.timeframes, rows, skipped };
}

/** Whether any market's read failed in this scan (kept briefly, so "Try again" can try again). */
function hasFailedRead(scan: PersonalScan): boolean {
  return scan.rows.some((row) => Object.values((row.series ?? {}) as Record<string, { failure?: unknown }>)
    .some((series) => series && series.failure));
}

/**
 * One scan per account in flight; a recent scan is reused. Keyed by account and list contents.
 *
 * Review M3: a request for a DIFFERENT list (or a new revision) while a scan is
 * running waits for that scan to finish before starting its own, so switching
 * lists back and forth never stacks overlapping scans for one account.
 * Review L4: a scan in which some read failed is reused only for the short
 * refresh window, not the full TTL.
 */
export class PersonalScanCache {
  private readonly entries = new Map<string, {
    key: string; at: number; settled: boolean; ttl: number; scan: Promise<PersonalScan>;
  }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(userId: string, key: string, refresh: boolean, run: () => Promise<PersonalScan>): Promise<PersonalScan> {
    const entry = this.entries.get(userId);
    const age = entry ? this.now() - entry.at : Infinity;
    // A scan still running is always joined, never started twice.
    const reusable = entry && entry.key === key && (!entry.settled
      || age < Math.min(entry.ttl, refresh ? PERSONAL_SCREENER_MIN_REFRESH_MS : PERSONAL_SCREENER_TTL_MS));
    if (reusable) return entry.scan;
    const scan = entry && !entry.settled ? entry.scan.then(() => undefined, () => undefined).then(run) : run();
    const fresh = { key, at: this.now(), settled: false, ttl: PERSONAL_SCREENER_TTL_MS, scan };
    this.entries.set(userId, fresh);
    fresh.scan.then((scan) => {
      fresh.settled = true; fresh.at = this.now();
      if (hasFailedRead(scan)) fresh.ttl = PERSONAL_SCREENER_MIN_REFRESH_MS;
    },
    // A failed scan is not kept: the next request tries again.
    () => { if (this.entries.get(userId) === fresh) this.entries.delete(userId); });
    return fresh.scan;
  }
}
