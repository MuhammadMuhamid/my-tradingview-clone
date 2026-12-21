/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * REVIEW-RESBT-02 fixes, on the real Alpaca and OANDA adapters over the
 * deterministic fixtures in `support/sessionMarkets.ts` (no network, no DB).
 *
 * Every expected figure below is counted by hand from the fixture's calendar
 * (holidays 2025-09-01, 11-27, 12-25, 2026-01-01, 01-19; early closes 11-28,
 * 12-24 at 13:00) and OANDA's week (Sunday 22:00Z to Friday 22:00Z in
 * winter: 120 hourly bars a week), never copied from engine output.
 *
 *   H1  warm-up is counted in BARS on markets that close;
 *   M1  an FX hole is a holiday only with ≥20 h of open-market time over
 *       25 December or 1 January;
 *   M2  a short in-session hole is a stretch with no trade, a longer one refused;
 *   M3  the FX fold's edge check is a single pass;
 *   L3  a stock run states its holdout's bars;
 *   L4  remembered reads are capped by bars.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { executeBacktest } from "../src/engine/backtester";
import {
  BacktestMarketError, coversFxHoliday, forgetRememberedReads, limitRememberedReads, readSpotFeed, rememberedReadsSize,
  resolveSpotMarket, shortHoleBars,
} from "../src/engine/marketSource";
import { MSB_ST_DEFAULTS, requiredFeeds, resolveParams } from "../src/engine/strategies/msb_st";
import { equityDeps, equityRegistry, fxHttp, fxRegistry, NOW, price } from "./support/sessionMarkets";
import { pool } from "../src/db/pool";
import type { BacktestRow } from "../src/types/backtest";
import type { Interval } from "../src/types/market";

const MIN = 60_000;
const H = 60 * MIN;
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);

async function feed(registry: ReturnType<typeof equityRegistry>, id: string, interval: Interval,
  startIso: string, endIso: string, warmupBars = 0) {
  forgetRememberedReads();
  const market = await resolveSpotMarket(registry, id);
  const startMs = Date.parse(startIso);
  const ms = { "1m": MIN, "3m": 3 * MIN, "15m": 15 * MIN, "30m": 30 * MIN, "1h": H, "4h": 4 * H, "1d": 24 * H } as Record<string, number>;
  return readSpotFeed(registry, market, { interval, fromMs: startMs - warmupBars * ms[interval]!, startMs,
    endMs: Date.parse(endIso), nowMs: NOW, warmupBars });
}

function strategyOnlyDatabase(t: TestContext): void {
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM strategies WHERE id/.test(sql)) {
      return { rows: [{ id: 7, key: "msb_st", name: "msb_st", description: null, pine_source: null }] };
    }
    throw new Error(`the canonical path reached the database: ${sql.slice(0, 60)}`);
  });
  t.after(() => { t.mock.restoreAll(); forgetRememberedReads(); });
}

function row(over: Partial<BacktestRow>): BacktestRow {
  return {
    id: "00000000-0000-4000-8000-000000000003", strategyId: 7, configId: null, symbol: AAPL, timeframe: "1h",
    startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z",
    params: { qty_cash: 100 }, initialCapital: 1000, commissionPct: 0, slippageTicks: 2, holdoutFraction: null,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null,
    ...over,
  } as BacktestRow;
}

// ── H1: warm-up in bars ─────────────────────────────────────────────────────

test("H1: AAPL 15m starting the Tuesday after the MLK weekend has the 200 warm-up bars it asks for", async () => {
  // 26 bars a day: Fri 16, Thu 15, Wed 14, Tue 13, Mon 12, Fri 9, Thu 8 = 182; the last 18 of Wed 7 Jan
  // start at 16:00 − 18 × 15 min = 11:30 ET = 16:30Z.
  const out = await feed(equityRegistry(), AAPL, "15m", "2026-01-20T00:00:00Z", "2026-01-22T00:00:00Z", 200);
  const before = out.candles.filter((c) => c.openTime < Date.parse("2026-01-20T00:00:00Z"));
  assert.equal(before.length, 200);
  assert.equal(iso(before[0]!.openTime), "2026-01-07T16:30");
  assert.equal(out.source.warmupShortened, undefined);
});

test("H1: EUR/USD 1h starting Tuesday 2026-01-20 has the 200 warm-up bars it asks for", async () => {
  // Sun 18 Jan 22:00Z → Tue 00:00Z = 26 bars; the week of 11 Jan = 120 (146); the last 54 of the week of
  // 4 Jan end at Fri 9 Jan 21:00Z, so they start at Fri 22:00Z − 54 h (2 d 6 h) = Wed 7 Jan 16:00Z.
  const out = await feed(fxRegistry(), EURUSD, "1h", "2026-01-20T00:00:00Z", "2026-01-22T00:00:00Z", 200);
  const before = out.candles.filter((c) => c.openTime < Date.parse("2026-01-20T00:00:00Z"));
  assert.equal(before.length, 200);
  assert.equal(iso(before[0]!.openTime), "2026-01-07T16:00");
  assert.equal(out.source.warmupShortened, undefined);
});

test("H1: a native stock backtest loads each feed's warm-up in bars, and says where history ran out", async (t) => {
  strategyOnlyDatabase(t);
  const needs = requiredFeeds(resolveParams({ ...MSB_ST_DEFAULTS, qty_cash: 100 }), "1h");
  const need1h = needs.find((n) => n.interval === "1h")!.warmupBars;
  const need4h = needs.find((n) => n.interval === "4h")!.warmupBars;
  // The fixture's history (from 2025-08-01) to 2 Jan 2026: 107 trading days, two of them 13:00 closes:
  // 105 × 7 + 2 × 4 = 743 1h bars and 105 × 2 + 2 × 1 = 212 4h bars. 5–29 Jan: 18 days = 126 1h, 36 4h bars.
  assert.ok(need1h <= 743, `msb_st asks ${need1h} 1h bars`);
  assert.ok(need4h > 212, `msb_st asks ${need4h} 4h bars`);
  const out = await executeBacktest(row({}), () => {}, { registry: equityRegistry(), nowMs: NOW });
  const p = out.provenance as Record<string, any>;
  assert.equal(p.dataset.feeds[`${AAPL} 1h`].bars, need1h + 126);
  assert.equal(p.dataset.feeds[`${AAPL} 4h`].bars, 212 + 36);
  const [f1h, f4h] = p.dataSource.feeds;
  assert.equal(f1h.warmupShortened, undefined);
  assert.match(f4h.warmupShortened.reason, new RegExp(`has only 212 4h bars of AAPL before this run's start, and the strategy asks for ${need4h}`));
});

test("H2: a native stock backtest across a split the provider marks incomplete is refused, never read unadjusted", async (t) => {
  strategyOnlyDatabase(t);
  const base = equityDeps();
  const deps = { ...base, corporateActions: async () => [{ id: "split-1", canonicalInstrumentId: AAPL, providerSymbol: "AAPL",
    type: "split" as const, exDate: "2026-01-21", processDate: "2026-01-21", dataQuality: "incomplete" as const, splitRatio: 4 }] };
  await assert.rejects(executeBacktest(row({}), () => {}, { registry: equityRegistry(deps), nowMs: NOW }),
    (error: Error) => error instanceof BacktestMarketError
      && /AAPL has a split on 2026-01-21 that the provider marks as incomplete/.test(error.message));
});

// ── M1: FX holidays by open-market time ─────────────────────────────────────

test("M1 (review R1): 18 h of missing bars from Sunday's open is refused on 1h and 1m, not taken as a holiday", async () => {
  const from = Date.parse("2026-01-11T22:00:00Z"); const to = Date.parse("2026-01-12T16:00:00Z");
  const registry = fxRegistry(fxHttp({ missing: (x) => x >= from && x < to }));
  for (const interval of ["1h", "1m"] as const) {
    await assert.rejects(feed(registry, EURUSD, interval, "2026-01-08T00:00:00Z", "2026-01-14T00:00:00Z"),
      (error: Error) => error instanceof BacktestMarketError && /to 2026-01-12T16:00 UTC, and the market was open then/.test(error.message)
        && /taken as closed only on 25 December or 1 January/.test(error.message), interval);
  }
});

test("M1 (review R2): a 21 h Wednesday outage is refused, not taken as a holiday", async () => {
  const from = Date.parse("2026-01-14T02:00:00Z"); const to = Date.parse("2026-01-14T23:00:00Z");
  await assert.rejects(feed(fxRegistry(fxHttp({ missing: (x) => x >= from && x < to })), EURUSD, "1h",
    "2026-01-12T00:00:00Z", "2026-01-17T00:00:00Z"),
  (error: Error) => error instanceof BacktestMarketError
      && /no bar from 2026-01-14T02:00 UTC to 2026-01-14T23:00 UTC, and the market was open then/.test(error.message));
});

test("M1: Christmas Day with no bars (Wed 17:00 to Thu 17:00 New York) is a day OANDA did not trade", async () => {
  const from = Date.parse("2025-12-24T22:00:00Z"); const to = Date.parse("2025-12-25T22:00:00Z");
  const out = await feed(fxRegistry(fxHttp({ missing: (x) => x >= from && x < to })), EURUSD, "1h",
    "2025-12-22T00:00:00Z", "2025-12-27T00:00:00Z");
  assert.deepEqual(out.source.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2025-12-24T22:00", "2025-12-25T22:00"]]);
  // 17:05 Wed → 17:00 Thu New York is 23 h 55 min of OANDA's week.
  assert.match(out.source.closedDays![0]!.reason, /No 1h bar for 24 hours of OANDA's trading week over 25 December or 1 January/);
  assert.equal(coversFxHoliday(from, to), true);
  assert.equal(coversFxHoliday(Date.parse("2026-01-14T02:00:00Z"), Date.parse("2026-01-14T23:00:00Z")), false);
});

// ── M2: short in-session holes ──────────────────────────────────────────────

test("M2: the short-hole limit is 15 minutes at 1m and 5m, one bar from 15m up", () => {
  assert.equal(shortHoleBars(MIN), 15);
  assert.equal(shortHoleBars(5 * MIN), 3);
  assert.equal(shortHoleBars(15 * MIN), 1);
  assert.equal(shortHoleBars(H), 1);
});

test("M2: AAPL 1m: 15 missing minutes are no-trade bars, 16 are refused", async () => {
  const at = Date.parse("2026-01-14T16:00:00Z"); // 11:00 ET
  const ok = await feed(equityRegistry(equityDeps({ missing: (x) => x >= at && x < at + 15 * MIN })), AAPL, "1m",
    "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z");
  // 13–15 Jan: 3 × 390 minutes, less the 15 that did not trade.
  assert.equal(ok.candles.length, 3 * 390 - 15);
  assert.equal(ok.source.noTradeBars?.count, 15);
  assert.match(ok.source.noTradeBars!.note, /15 1m bars missing while the market was open, each in a gap of at most 15 bars: taken as no trade/);
  await assert.rejects(feed(equityRegistry(equityDeps({ missing: (x) => x >= at && x < at + 16 * MIN })), AAPL, "1m",
    "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z"),
  (error: Error) => error instanceof BacktestMarketError
      && /no bar from 2026-01-14T16:00 UTC to 2026-01-14T16:16 UTC, and the market was open then/.test(error.message));
});

test("M2: AAPL 1h (from 15m): one missing 15m bar inside a bucket is a no-trade bar; two in a row are refused", async () => {
  const at = Date.parse("2026-01-14T16:00:00Z"); // inside the 10:30–11:30 ET bucket (15:30Z)
  const ok = await feed(equityRegistry(equityDeps({ missing: (x) => x === at })), AAPL, "1h",
    "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z");
  assert.equal(ok.source.noTradeBars?.count, 1);
  assert.equal(ok.candles.length, 3 * 7);
  const bucket = ok.candles.find((c) => c.openTime === Date.parse("2026-01-14T15:30:00Z"))!;
  // Built from the 15:30, 15:45 and 16:15Z bars: volume 3 × 100, open of the first, close of the last.
  assert.equal(bucket.volume, 300);
  assert.equal(bucket.open, price(Date.parse("2026-01-14T15:30:00Z")) - 0.05);
  assert.equal(bucket.close, price(Date.parse("2026-01-14T16:15:00Z")));
  for (const [a, b] of [[at, at + 15 * MIN], [at + 15 * MIN, at + 30 * MIN]] as const) {
    await assert.rejects(feed(equityRegistry(equityDeps({ missing: (x) => x === a || x === b })), AAPL, "1h",
      "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z"),
    (error: Error) => error instanceof BacktestMarketError
        && new RegExp(`no bar from ${iso(a)} UTC to ${iso(b + 15 * MIN)} UTC, and the market was open then`).test(error.message));
  }
});

test("M2: EUR/USD 3m from 1m: 15 missing minutes are no-trade bars, 16 are refused; one missing 1h bar too, two refused", async () => {
  const at = Date.parse("2026-01-14T15:00:00Z");
  const ok = await feed(fxRegistry(fxHttp({ missing: (x) => x >= at && x < at + 15 * MIN })), EURUSD, "3m",
    "2026-01-13T00:00:00Z", "2026-01-15T00:00:00Z");
  assert.equal(ok.source.noTradeBars?.count, 15);
  // The five 3m buckets 15:00–15:12Z had no 1m bar at all, so there is no bar for them (packed, not invented).
  assert.equal(ok.candles.filter((c) => c.openTime >= at && c.openTime < at + 15 * MIN).length, 0);
  await assert.rejects(feed(fxRegistry(fxHttp({ missing: (x) => x >= at && x < at + 16 * MIN })), EURUSD, "3m",
    "2026-01-13T00:00:00Z", "2026-01-15T00:00:00Z"),
  (error: Error) => error instanceof BacktestMarketError && /no bar from 2026-01-14T15:00 UTC to 2026-01-14T15:16 UTC/.test(error.message));
  const one = await feed(fxRegistry(fxHttp({ missing: (x) => x === at })), EURUSD, "1h", "2026-01-13T00:00:00Z", "2026-01-15T00:00:00Z");
  assert.equal(one.source.noTradeBars?.count, 1);
  assert.equal(one.candles.length, 48 - 1);
  await assert.rejects(feed(fxRegistry(fxHttp({ missing: (x) => x === at || x === at + H })), EURUSD, "1h",
    "2026-01-13T00:00:00Z", "2026-01-15T00:00:00Z"),
  (error: Error) => error instanceof BacktestMarketError && /no bar from 2026-01-14T15:00 UTC to 2026-01-14T17:00 UTC/.test(error.message));
});

// ── M3: single-pass fold check ──────────────────────────────────────────────

test("M3: 28 days of EUR/USD 3m folded from 1m read and check in well under 2 s (asserted < 0.5 s)", async () => {
  const registry = fxRegistry();
  const market = await resolveSpotMarket(registry, EURUSD);
  const endMs = Date.parse("2026-02-13T00:00:00Z"); const startMs = endMs - 28 * 86_400_000;
  // Warm the fixture and candle cache once, so the timing is the engine's own work.
  forgetRememberedReads();
  await readSpotFeed(registry, market, { interval: "3m", fromMs: startMs, startMs, endMs, nowMs: NOW });
  const t0 = performance.now();
  const out = await readSpotFeed(registry, market, { interval: "3m", fromMs: startMs, startMs, endMs, nowMs: NOW });
  const elapsed = performance.now() - t0;
  // Counted from OANDA's hours (Sun 17:05 – Fri 16:59 NY, daily break 16:59–17:05): 9,580 3m buckets
  // hold at least one open minute between 16 Jan and 13 Feb 2026.
  assert.equal(out.candles.length, 9_580);
  // Before the fix the per-bucket filter made this ~16 s (review M3); a single pass takes tens of ms.
  assert.ok(elapsed < 500, `took ${Math.round(elapsed)} ms`);
});

// ── L3 / L4 ─────────────────────────────────────────────────────────────────

test("L3: a stock run states each window's bars, and a holdout of fewer than 10 bars is not scored", async (t) => {
  strategyOnlyDatabase(t);
  const out = await executeBacktest(row({}), () => {}, { registry: equityRegistry(), nowMs: NOW });
  assert.equal(out.segments.available, true);
  const seg = out.segments as { bars: { inSample: number; outOfSample: number; holdout: number } };
  // Every simulated bar is in exactly one window: 126 1h bars from 5 to 29 January.
  assert.equal(seg.bars.inSample + seg.bars.outOfSample + seg.bars.holdout, 126);
  // 5–6 Jan: simulated 14:30Z on the 5th to 20:30Z on the 6th (30 h); the holdout is its last 6 h,
  // 14:30Z–20:30Z on the 6th: 7 bars, below 10.
  forgetRememberedReads();
  const short = await executeBacktest(row({ startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-07T00:00:00.000Z" }), () => {},
    { registry: equityRegistry(), nowMs: NOW });
  assert.equal(short.segments.available, false);
  assert.match((short.segments as { reason: string }).reason, /holds only 7 bars of trading on this market, fewer than 10/);
});

test("L4: remembered stock reads are capped by bars as well as by entries", async () => {
  forgetRememberedReads();
  const previous = limitRememberedReads(1_000);
  try {
    const registry = equityRegistry();
    const market = await resolveSpotMarket(registry, AAPL);
    // Two 1m reads of three trading days each (3 × 390 = 1,170 bars, above the cap alone).
    for (const day of ["2026-01-06", "2026-01-13"]) {
      const startMs = Date.parse(`${day}T00:00:00Z`);
      await readSpotFeed(registry, market, { interval: "1m", fromMs: startMs, startMs, endMs: startMs + 3 * 86_400_000, nowMs: NOW });
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rememberedReadsSize(), { entries: 1, bars: 1_170 }, "the older read was let go");
  } finally {
    limitRememberedReads(previous);
    forgetRememberedReads();
  }
});

// ── RECHECK-RESBT-02 ────────────────────────────────────────────────────────

test("recheck M2: AAPL 3m (from 1m) and 30m (from 15m) judge holes on the provider's bars, not on the folded ones", async () => {
  // Clean: 13–15 Jan, 390 minutes a day = 130 3m bars and 13 30m bars a day; nothing missing.
  const clean3 = await feed(equityRegistry(), AAPL, "3m", "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z");
  assert.equal(clean3.candles.length, 3 * 130);
  assert.equal(clean3.source.noTradeBars, undefined);
  const clean30 = await feed(equityRegistry(), AAPL, "30m" as Interval, "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z");
  assert.equal(clean30.candles.length, 3 * 13);
  assert.equal(clean30.source.noTradeBars, undefined);
  // 30m: 10:15 and 10:30 ET (15:15Z, 15:30Z) gone — one in each of two 30m buckets, adjacent: 2 > 1, refused.
  const a = Date.parse("2026-01-14T15:15:00Z");
  await assert.rejects(feed(equityRegistry(equityDeps({ missing: (x) => x === a || x === a + 15 * MIN })), AAPL, "30m" as Interval,
    "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z"),
  (error: Error) => error instanceof BacktestMarketError
      && /15m: there is no bar from 2026-01-14T15:15 UTC to 2026-01-14T15:45 UTC, and the market was open then/.test(error.message));
  // 3m: 15 missing minutes are no trade, 16 (or the review's 17) refused.
  const at = Date.parse("2026-01-14T16:00:00Z");
  const ok = await feed(equityRegistry(equityDeps({ missing: (x) => x >= at && x < at + 15 * MIN })), AAPL, "3m",
    "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z");
  assert.equal(ok.source.noTradeBars?.count, 15);
  assert.equal(ok.candles.length, 3 * 130 - 5);
  for (const minutes of [16, 17]) {
    await assert.rejects(feed(equityRegistry(equityDeps({ missing: (x) => x >= at && x < at + minutes * MIN })), AAPL, "3m",
      "2026-01-13T00:00:00Z", "2026-01-16T00:00:00Z"),
    (error: Error) => error instanceof BacktestMarketError
        && new RegExp(`1m: there is no bar from 2026-01-14T16:00 UTC to ${iso(at + minutes * MIN)} UTC`).test(error.message));
  }
});

test("recheck H2: an incomplete split refuses only when it falls after the first bar kept", async () => {
  // 200 15m bars before Mon 12 Jan: 9, 8, 7, 6, 5 Jan (130), 2 Jan (156), 31 Dec (182), the last 18 of 30 Dec.
  // The read reaches back to Sat 27 Dec, so a split on 30 Dec rescales only 29 Dec bars, which are not kept.
  const deps = (exDate: string) => {
    const base = equityDeps();
    return { ...base, corporateActions: async () => [{ id: "s", canonicalInstrumentId: AAPL, providerSymbol: "AAPL",
      type: "split" as const, exDate, processDate: exDate, dataQuality: "incomplete" as const, splitRatio: 2 }] };
  };
  const kept = await feed(equityRegistry(deps("2025-12-30")), AAPL, "15m", "2026-01-12T00:00:00Z", "2026-01-14T00:00:00Z", 200);
  // 16:00 − 18 × 15 min = 11:30 ET = 16:30Z.
  assert.equal(iso(kept.candles[0]!.openTime), "2025-12-30T16:30");
  assert.equal(kept.candles.filter((c) => c.openTime < Date.parse("2026-01-12T00:00:00Z")).length, 200);
  await assert.rejects(feed(equityRegistry(deps("2025-12-31")), AAPL, "15m", "2026-01-12T00:00:00Z", "2026-01-14T00:00:00Z", 200),
    (error: Error) => error instanceof BacktestMarketError && /AAPL has a split on 2025-12-31 that the provider marks as incomplete/.test(error.message));
});

test("recheck M1: a missing weekday OANDA 1d bar goes through the holiday rule: Christmas accepted, a Wednesday refused", async () => {
  // Fixture daily bars on the UTC day: Sunday to Friday open, Saturday closed.
  const wed = Date.parse("2026-01-07T00:00:00Z");
  await assert.rejects(feed(fxRegistry(fxHttp({ missing: (x) => x === wed })), EURUSD, "1d", "2025-12-29T00:00:00Z", "2026-01-10T00:00:00Z"),
    (error: Error) => error instanceof BacktestMarketError
      && /no bar from 2026-01-07T00:00 UTC to 2026-01-08T00:00 UTC, and the market was open then/.test(error.message)
      && /At this timeframe no missing bar is taken as a stretch with no trade/.test(error.message));
  const xmas = Date.parse("2025-12-25T00:00:00Z");
  const out = await feed(fxRegistry(fxHttp({ missing: (x) => x === xmas })), EURUSD, "1d", "2025-12-21T00:00:00Z", "2025-12-28T00:00:00Z");
  assert.deepEqual(out.source.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2025-12-25T00:00", "2025-12-26T00:00"]]);
  assert.equal(out.source.noTradeBars, undefined);
  // 21–27 Dec: Sun 21, Mon–Wed 22–24, Fri 26 (Thu 25 missing, Sat 27 closed) = 5 bars.
  assert.equal(out.candles.length, 5);
});
