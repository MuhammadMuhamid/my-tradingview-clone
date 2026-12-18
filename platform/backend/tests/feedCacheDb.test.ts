/**
 * OWNER17:CMP-03 — prepared candle feeds held between backtests.
 *
 * Against a real PostgreSQL (own database `<DATABASE_URL db>_feed_cache`):
 *   - a hit gives a bit-identical result (`deepStrictEqual`) to a miss and to
 *     the cache turned off, plain run and search combination alike;
 *   - any write to the candles of a cached range — an update, an append, a
 *     delete, from any connection — stops the entry being served;
 *   - an entry never serves another market or range, and each timeframe is its own entry;
 *   - the budget is kept; two lanes on one feed read it once.
 *
 * DATA: every candle is a SYNTHETIC FIXTURE (`tests/support/nativeSynthetic`),
 * on symbols named SYNTHCACHE…; never market data, never a network read
 * (`fetch` throws for the whole file).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { synthetic } from "./support/nativeSynthetic";
import type { BacktestRow } from "../src/types/backtest";
import { INTERVAL_MS, type Candle } from "../src/types/market";
import type { Bars } from "../src/engine/mtf";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_feed_cache`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
    return null;
  } catch (error) {
    return `no local PostgreSQL (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
}

const H = INTERVAL_MS["1h"];
const START = Date.UTC(2026, 7, 1);
const END = START + 20 * 24 * H - 1;
const A = "SYNTHCACHEAUSDT";
const B = "SYNTHCACHEBUSDT";
const PARAMS = { qty_cash: 100, btcEnable: false, useVolumeFilter: false };

function bars(length: number): Bars {
  const z = new Array<number>(length).fill(0);
  return { symbol: "X", interval: "1h", time: z, open: z, high: z, low: z, close: z, volume: z, closeTime: z, length };
}

test("FeedCache (no database): version-checked hits, budget, one load per key", async () => {
  const { FeedCache, preparedBytes } = await import("../src/engine/feedCache");
  const fp = { bars: 0, firstOpenMs: null, lastOpenMs: null, sha256: "x" };
  const cache = new FeedCache(10 * preparedBytes(bars(100)));
  let loads = 0;
  const feed = (n: number) => ({ bars: bars(n), dataset: fp });
  const get = (key: string, version: string, n = 100, cacheable = true) =>
    cache.get(key, async () => version, async () => { loads += 1; return { feed: feed(n), cacheable }; });

  const first = await get("k", "v1");
  assert.equal(await get("k", "v1"), first, "same version: the held feed");
  assert.equal(loads, 1);
  const second = await get("k", "v2");
  assert.notEqual(second, first, "another version: read again");
  assert.equal(loads, 2);
  assert.equal(await get("k", "v1"), await get("k", "v1"), "the old version's entry was replaced, not kept");
  assert.equal(loads, 3);

  await get("uncacheable", "v1", 100, false);
  await get("uncacheable", "v1", 100, false);
  assert.equal(loads, 5, "a load that may not be stored is never served");

  await get("huge", "v1", 2000);
  await get("huge", "v1", 2000);
  assert.equal(loads, 7, "a feed larger than the whole budget is not held");

  for (let i = 0; i < 12; i++) await get(`fill${i}`, "v1");
  const s = cache.stats();
  assert.ok(s.bytes <= s.maxBytes, `held ${s.bytes} of ${s.maxBytes}`);
  assert.equal(s.entries, 10);
  assert.ok(s.evictions >= 3);
  loads = 0;
  await get("k", "v1");
  assert.equal(loads, 1, "the least recently used entry went first");

  let started = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = () => cache.get("same", async () => "v1", async () => {
    started += 1; await gate; return { feed: feed(10), cacheable: true };
  });
  const both = Promise.all([slow(), slow()]);
  await new Promise((r) => setTimeout(r, 20));
  release();
  const [x, y] = await both;
  assert.equal(started, 1, "two lanes on one feed: one read");
  assert.equal(x, y);

  cache.resize(0);
  assert.equal(cache.enabled, false);
  assert.equal(cache.stats().entries, 0);
});

test("feed cache against PostgreSQL: bit-identical results, invalidation on any write, no cross-dataset reuse", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("feedCacheDb: SYNTHETIC FIXTURE only, no network"); };
  t.after(() => { globalThis.fetch = fetchBefore; });

  const { migrate } = await import("../src/db/migrate");
  const { closePool, pool } = await import("../src/db/pool");
  const { upsertCandles, rangeVersion } = await import("../src/repositories/candles");
  const { executeBacktest } = await import("../src/engine/backtester");
  const { MODULES } = await import("../src/engine/nativeRun");
  const { feedCache, FEED_CACHE_MAX_BYTES } = await import("../src/engine/feedCache");
  after(() => closePool());
  await migrate();
  const budget = FEED_CACHE_MAX_BYTES > 0 ? FEED_CACHE_MAX_BYTES : 256 * 1024 * 1024;
  feedCache.resize(budget);

  // SYNTHETIC FIXTURE: every feed srtrend_v10 reads on 1h, over the range plus its warm-up.
  const module = MODULES.srtrend_v10 as typeof import("../src/engine/strategies/ma_rr_v9").maRrV9Module;
  const needs = module.requiredFeeds(module.resolveParams(PARAMS), "1h");
  const strategyId = (await pool.query<{ id: number }>("SELECT id FROM strategies WHERE key = 'srtrend_v10'")).rows[0]!.id;
  const seed = async (symbol: string, skew: number): Promise<void> => {
    await pool.query(`INSERT INTO symbols (symbol, base_asset, quote_asset, price_tick, qty_step, min_notional)
      VALUES ($1, $2, 'USDT', 0.01, 0.00001, 0)`, [symbol, symbol.replace(/USDT$/, "")]);
    const rows: Candle[] = [];
    for (const need of needs) {
      const step = INTERVAL_MS[need.interval];
      for (let at = Math.floor((START - module.warmupMs(need)) / step) * step - 10 * step; at <= END; at += step) {
        const c = synthetic(symbol, need.interval, at);
        rows.push({ ...c, open: c.open * skew, high: c.high * skew, low: c.low * skew, close: c.close * skew });
      }
    }
    await upsertCandles(rows);
  };
  await seed(A, 1);
  await seed(B, 1.5);

  const row = (over: Partial<BacktestRow> = {}): BacktestRow => ({
    id: "00000000-0000-4000-8000-000000000003", strategyId, configId: null, symbol: A, timeframe: "1h",
    startTime: new Date(START).toISOString(), endTime: new Date(END).toISOString(),
    params: PARAMS, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, holdoutFraction: 0.2,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null, ...over,
  } as BacktestRow);
  const run = (r: BacktestRow, logs?: string[]) => executeBacktest(r, (m) => logs?.push(m));
  const off = async (r: BacktestRow) => {
    feedCache.resize(0);
    try { return await run(r); } finally { feedCache.resize(budget); }
  };
  const stats = () => feedCache.stats();

  await t.test("a hit is bit-identical to a miss and to the cache turned off, plain run and search combination", async () => {
    for (const r of [row(), row({ optimizationRunId: "00000000-0000-4000-8000-0000000000aa" })]) {
      feedCache.clear();
      const before = stats();
      const reference = await off(r);
      const missLogs: string[] = [];
      const miss = await run(r, missLogs);
      const afterMiss = stats();
      assert.equal(afterMiss.misses - before.misses, needs.length, "every feed read once");
      const hitLogs: string[] = [];
      const hit = await run(r, hitLogs);
      assert.equal(stats().hits - afterMiss.hits, needs.length, "every feed served from the cache");
      assert.deepStrictEqual(miss, reference);
      assert.deepStrictEqual(hit, reference);
      assert.deepStrictEqual(hitLogs, missLogs, "the same log lines");
      assert.ok(reference.trades.length > 0, "the fixture traded, so trades were compared");
      assert.ok(missLogs.some((l) => /bar magnifier: resolving intrabar order with the 1m feed/.test(l)), "the 1m walk ran");
      if (r.optimizationRunId) {
        const ds = reference.provenance.dataset as { windowFeeds?: Record<string, string> };
        assert.equal(Object.keys(ds.windowFeeds ?? {}).length, needs.length, "the window fingerprints were compared");
      }
    }
    // A plain run filled the entries; a search combination on the same range computes its window fingerprints from them.
    feedCache.clear();
    await run(row());
    const search = row({ optimizationRunId: "00000000-0000-4000-8000-0000000000ab" });
    assert.deepStrictEqual(await run(search), await off(search));
  });

  await t.test("the stored range's version changes with every write to it and with nothing else", async () => {
    const v = () => rangeVersion(A, "1h", START, END);
    const v0 = await v();
    assert.equal(await v(), v0);
    await upsertCandles([synthetic(B, "1h", START)]);
    await upsertCandles([synthetic(A, "4h", START)]);
    await upsertCandles([synthetic(A, "1h", END + 10 * H)]);
    assert.equal(await v(), v0, "another market, timeframe or time leaves it alone");
    await upsertCandles([synthetic(A, "1h", START + 5 * H)]);
    const v1 = await v();
    assert.notEqual(v1, v0, "re-writing identical values counts as a write (never stale; at worst one extra read)");
    await pool.query("DELETE FROM candles WHERE symbol = $1 AND interval = '1h' AND open_time = $2", [A, new Date(START + 5 * H)]);
    const v2 = await v();
    assert.notEqual(v2, v1, "a delete");
    await upsertCandles([synthetic(A, "1h", START + 5 * H)]);
    assert.notEqual(await v(), v2, "the same row put back is a new version");
    assert.notEqual(await v(), v0);
  });

  await t.test("a changed candle inside the range is never served from the old entry", async () => {
    const r = row();
    await run(r);
    const held = await run(r);
    const target = START + 100 * H;
    const old = synthetic(A, "1h", target);
    // Another connection, as a separate backfill process would.
    const other = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    try {
      await other.query("UPDATE candles SET close = close * 1.05, high = high * 1.05 WHERE symbol = $1 AND interval = '1h' AND open_time = $2",
        [A, new Date(target)]);
    } finally {
      await other.end();
    }
    const misses = stats().misses;
    const changed = await run(r);
    assert.equal(stats().misses - misses, 1, "only the changed feed is read again");
    assert.notDeepStrictEqual(changed.provenance.dataset, held.provenance.dataset, "the result names the new data");
    assert.deepStrictEqual(changed, await off(r), "and is exactly what a fresh read computes");
    await upsertCandles([old]);
    assert.deepStrictEqual(await run(r), await off(r));
  });

  await t.test("an appended candle inside the range is used at once", async () => {
    const last = END - H + 1;
    await pool.query("DELETE FROM candles WHERE symbol = $1 AND interval = '1h' AND open_time = $2", [A, new Date(last)]);
    const r = row();
    const short = await run(r);
    assert.deepStrictEqual(await run(r), short, "held while unchanged");
    await upsertCandles([synthetic(A, "1h", last)]);
    const full = await run(r);
    assert.equal(full.executionTruth.barsProcessed, short.executionTruth.barsProcessed + 1, "the new bar was simulated");
    assert.deepStrictEqual(full, await off(r));
  });

  await t.test("an entry never serves another market or range, and each timeframe is its own entry", async () => {
    feedCache.clear();
    const a = row();
    const b = row({ symbol: B });
    const later = row({ startTime: new Date(START + 24 * H).toISOString() });
    const outA = await run(a);
    const misses = stats().misses;
    const outB = await run(b);
    assert.equal(stats().misses - misses, needs.length, "another market reads its own candles");
    assert.notDeepStrictEqual(outB.provenance.dataset, outA.provenance.dataset);
    assert.deepStrictEqual(outB, await off(b));
    const before = stats().misses;
    const outLater = await run(later);
    assert.equal(stats().misses - before, needs.length, "another range reads its own candles");
    assert.deepStrictEqual(outLater, await off(later));
    assert.equal(new Set(needs.map((n) => n.interval)).size, needs.length, "one entry per timeframe: every feed missed above");
  });

  await t.test("a feed with a hole is refused every time and never held", async () => {
    const hole = START + 50 * H;
    await pool.query("DELETE FROM candles WHERE symbol = $1 AND interval = '1h' AND open_time = $2", [B, new Date(hole)]);
    const r = row({ symbol: B });
    feedCache.clear();
    await assert.rejects(run(r), /internal candle gap/);
    const held = stats().entries;
    await assert.rejects(run(r), /internal candle gap/);
    assert.equal(stats().entries, held, "the refused feed was not stored");
    await assert.rejects(off(r), /internal candle gap/);
  });

  await t.test("two runs at once on one market read each feed once and agree", async () => {
    feedCache.clear();
    const before = stats().misses;
    const [x, y] = await Promise.all([run(row()), run(row())]);
    assert.equal(stats().misses - before, needs.length);
    assert.deepStrictEqual(x, y);
    const s = stats();
    assert.ok(s.bytes > 0 && s.bytes <= s.maxBytes, `held ${s.bytes} bytes of ${s.maxBytes}`);
  });
});
