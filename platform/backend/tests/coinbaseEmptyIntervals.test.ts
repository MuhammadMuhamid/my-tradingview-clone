/**
 * R25 P0 (C/R25/REVIEWS/btcusdt-30m-data.md): Coinbase's ranged candles carry
 * flat zero-volume FILLER bars for intervals with no trades. They were folded
 * into 30m (Coinbase has no native 30m) as if they were trades, giving the
 * bucket a stale open/high/low/close. Fixture prices are Coinbase BTC-USDT's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { foldBars, isEmptyIntervalFiller, shortOfSourceBars, type FoldableBar } from "../src/data/resolution";
import { candleCompleteness, normalizeEmptyIntervalPrices, providerResolutionPlan } from "../src/api/routes/marketCatalog";

const M15 = 15 * 60_000;
const at = (iso: string) => Date.parse(iso);
function bar(openTime: number, o: number, h: number, l: number, c: number, v: number): FoldableBar {
  return { symbol: "BTC-USDT", interval: "15m", openTime, closeTime: openTime + M15 - 1, open: o, high: h, low: l, close: c, volume: v };
}
const filler = (openTime: number, price: number) => bar(openTime, price, price, price, price, 0);
const plan = providerResolutionPlan("30m", ["1m", "5m", "15m", "1h", "6h", "1d"])!;
const LATER = at("2026-12-21T00:00:00Z");

test("the 30m plan for Coinbase folds 15m", () => {
  assert.equal(plan.source, "15m");
  assert.equal(plan.factor, 2);
});

test("12-19 18:00: an empty first 15m does not give the 30m bar a stale open and high", () => {
  const t = at("2026-12-19T18:00:00Z");
  const rows = [filler(t, 47381.64), bar(t + M15, 46688.94, 46688.94, 46675.93, 46675.95, 0.0123)];
  const [b] = foldBars(rows, plan, { asOfMs: LATER, emptyFiller: true });
  assert.deepEqual([b!.open, b!.high, b!.low, b!.close], [46688.94, 46688.94, 46675.93, 46675.95]);
  assert.equal(b!.volume, 0.0123);
  assert.equal(b!.sourceBarCount, 2, "the empty interval is known, not a hole");
  assert.equal(b!.complete, true, "a legitimately empty sub-interval does not make the bar incomplete");
  // The old fold, for the record: the filler's price became the open AND the high.
  const [old] = foldBars(rows, plan, { asOfMs: LATER });
  assert.deepEqual([old!.open, old!.high], [47381.64, 47381.64]);
});

test("12-14 10:30: an empty 15m filler is neither the open nor the low", () => {
  const t = at("2026-12-14T10:30:00Z");
  const rows = [filler(t, 46921.96), bar(t + M15, 46973.19, 46980.05, 46937.76, 46937.76, 0.5)];
  const [b] = foldBars(rows, plan, { asOfMs: LATER, emptyFiller: true });
  assert.deepEqual([b!.open, b!.high, b!.low, b!.close], [46973.19, 46980.05, 46937.76, 46937.76]);
});

test("a trailing empty interval does not override the last traded close", () => {
  const t = at("2026-12-15T01:30:00Z");
  const rows = [bar(t, 45600, 45610, 45560, 45570.09, 0.3), filler(t + M15, 45592.74)];
  const [b] = foldBars(rows, plan, { asOfMs: LATER, emptyFiller: true });
  assert.equal(b!.close, 45570.09);
  assert.equal(b!.high, 45610);
  assert.equal(b!.volume, 0.3);
});

test("a bucket with no trades at all stays the venue's flat no-trade bar at the last close, and is not short", () => {
  const t = at("2026-12-16T03:00:00Z");
  const [b] = foldBars([filler(t, 45000), filler(t + M15, 45000)], plan, { asOfMs: LATER, emptyFiller: true });
  assert.equal(isEmptyIntervalFiller(b!), true, "a flat zero-volume bar — kept, never dropped (review empty-intervals B1/M1)");
  assert.equal(b!.close, 45000);
  assert.equal(b!.sourceBarCount, 2);
  assert.equal(b!.complete, true, "never an IncompleteDerivedCandleError for an empty interval");
});

test("a real one-price trade with volume is not filler", () => {
  assert.equal(isEmptyIntervalFiller(bar(0, 5, 5, 5, 5, 0.01)), false);
  assert.equal(isEmptyIntervalFiller(bar(0, 5, 6, 5, 5, 0)), false);
  assert.equal(isEmptyIntervalFiller(filler(0, 5)), true);
});

test("completeness: dropped no-trade intervals are not counted missing; real holes still are", () => {
  const t = at("2026-12-19T00:00:00Z");
  const step = 30 * 60_000;
  const rows = [0, 1, 3].map((i) => ({ ...bar(t + i * step, 1, 1, 1, 1, 1), interval: "30m", closeTime: t + (i + 1) * step - 1 }));
  const end = t + 3 * step;
  assert.equal(candleCompleteness(rows as never, t, end, step, false, undefined, undefined, LATER).missingBars, 1,
    "without the no-trade record the dropped slot reads as missing");
  assert.equal(candleCompleteness(rows as never, t, end, step, false, undefined, undefined, LATER, [t + 2 * step]).missingBars, 0);
});

test("review m1: filler plus a MISSING sub-bar is still a hole (short), never a no-trade bar", () => {
  const t = at("2026-12-16T05:00:00Z");
  const [b] = foldBars([filler(t, 45000)], plan, { asOfMs: LATER, emptyFiller: true });
  assert.equal(b!.sourceBarCount, 1);
  assert.equal(shortOfSourceBars(b!), true, "the missing 15m keeps the bucket short");
  assert.equal(b!.complete, false);
});

/*
 * R25 data-3: recorded Coinbase BTC-USDT 1m rows, 2026-12-21 10:30–10:36 UTC
 * (`/products/BTC-USDT/candles?granularity=60&start=…&end=…`, rows are
 * [time, low, high, open, close, volume]). The no-trade rows carry the PREVIOUS
 * BAR'S OPEN (45,176.42), not its close (45,125.94).
 */
const RECORDED: [number, number, number, number, number, number][] = [
  [1797849000, 45177.26, 45177.26, 45177.26, 45177.26, 0],
  [1797849060, 45125.94, 45176.42, 45176.42, 45125.94, 0.01150642],
  [1797849120, 45176.42, 45176.42, 45176.42, 45176.42, 0],
  [1797849180, 45176.42, 45176.42, 45176.42, 45176.42, 0],
  [1797849240, 45176.42, 45176.42, 45176.42, 45176.42, 0],
  [1797849300, 45212.81, 45212.81, 45212.81, 45212.81, 0.04406272],
  [1797849360, 45212.81, 45212.81, 45212.81, 45212.81, 0],
];
const M1 = 60_000;
const recorded = RECORDED.map(([t, low, high, open, close, volume]) => ({
  symbol: "BTC-USDT", interval: "1m" as const, openTime: t * 1000, closeTime: t * 1000 + M1 - 1, open, high, low, close, volume,
}));

test("data-3: no-trade rows are served at the LAST CLOSE, not the provider's previous-bar open; nothing added or removed", () => {
  const out = normalizeEmptyIntervalPrices(recorded as never, null);
  assert.equal(out.length, recorded.length, "bar count is the venue's");
  const at = (iso: string) => out.find((b) => b.openTime === Date.parse(iso))!;
  assert.equal(at("2026-12-21T10:30:00Z").close, 45177.26, "a leading filler with no known close keeps the provider's price");
  for (const minute of ["10:32", "10:33", "10:34"]) {
    const b = at(`2026-12-21T${minute}:00Z`);
    assert.deepEqual([b.open, b.high, b.low, b.close, b.volume], [45125.94, 45125.94, 45125.94, 45125.94, 0], minute);
  }
  assert.equal(at("2026-12-21T10:35:00Z").close, 45212.81, "a traded one-price bar is untouched");
  assert.equal(at("2026-12-21T10:36:00Z").close, 45212.81);
  // With the close before the window known (a tail read), the leading filler takes it.
  assert.equal(normalizeEmptyIntervalPrices(recorded as never, 45180)[0]!.close, 45180);
});

test("data-3: the 5m bar over those rows closes at the last trade, and an all-filler 5m is flat at the last close", () => {
  const plan5 = providerResolutionPlan("5m", ["1m"])!;
  const rows = normalizeEmptyIntervalPrices(recorded as never, 45180);
  const five = foldBars(rows as never, { ...plan5, source: "1m", factor: 5, native: false } as never, { asOfMs: LATER, emptyFiller: true });
  const b = five.find((x) => x.openTime === Date.parse("2026-12-21T10:30:00Z"))!;
  assert.deepEqual([b.open, b.close, b.volume], [45176.42, 45125.94, 0.01150642]);
  const quiet = normalizeEmptyIntervalPrices([filler(Date.parse("2026-12-21T11:00:00Z"), 45176.42)] as never, 45125.94);
  assert.equal(quiet[0]!.close, 45125.94);
});

test("finish-2 m3: a 429 is waited out longer (more attempts, 1 s floor) than a blip", async () => {
  const { withProviderRetry, ProviderHttpError, RATE_LIMIT_BACKOFF } = await import("../src/market/retry");
  const waits: number[] = [];
  let calls = 0;
  await assert.rejects(withProviderRetry(async () => {
    calls += 1;
    throw new ProviderHttpError("x.example rate-limited the history request (HTTP 429)", 429, null);
  }, { maxAttempts: 4, baseDelayMs: 300, maximumDelayMs: 5_000, retryableStatuses: [429, 503], rateLimit: RATE_LIMIT_BACKOFF },
  async (ms) => { waits.push(ms); }), /rate-limited/);
  assert.equal(calls, 6, "two attempts beyond the policy's four");
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 15000]);
  waits.length = 0; calls = 0;
  await assert.rejects(withProviderRetry(async () => { calls += 1; throw new ProviderHttpError("503", 503, null); },
    { maxAttempts: 4, baseDelayMs: 300, maximumDelayMs: 5_000, retryableStatuses: [429, 503], rateLimit: RATE_LIMIT_BACKOFF }, async (ms) => { waits.push(ms); }));
  assert.equal(calls, 4, "a 503 keeps the policy");
  assert.deepEqual(waits, [300, 600, 1200]);
});

test("finish-2 note 7: an unaligned window start does not report a phantom missing bar", () => {
  const step = 60_000;
  const now = Date.parse("2026-12-21T10:40:20Z");
  const limit = 10;
  const start = now - (limit - 1) * step; // 10:31:20, off the grid
  const rows = Array.from({ length: limit }, (_, i) => {
    const t = Date.parse("2026-12-21T10:31:00Z") + i * step;
    return { symbol: "X", interval: "1m", openTime: t, closeTime: t + step - 1, open: 1, high: 1, low: 1, close: 1, volume: 1 };
  });
  const c = candleCompleteness(rows as never, start, now, step, false, undefined, undefined, now);
  assert.equal(c.missingBars, 0);
  assert.equal(c.complete, true);
  const holed = rows.filter((_, i) => i !== 4);
  assert.equal(candleCompleteness(holed as never, start, now, step, false, undefined, undefined, now).missingBars, 1, "a real hole still counts");
});

test("R26-D2: a window opening on a long no-trade stretch takes the last TRADED close, widening the look-back", async () => {
  const { lastTradedCloseBefore, FILLER_LOOKBACK_BARS } = await import("../src/api/routes/marketCatalog");
  const M1 = 60_000;
  const start = at("2015-01-25T00:00:00Z");
  // Coinbase BTC-USD 1m: last trade closed at 240 more than 50 bars before the window; the fillers carry 250.
  const history = [bar(start - 200 * M1, 241, 241, 239, 240, 1.5)];
  for (let t = start - 199 * M1; t < start; t += M1) history.push(filler(t, 250));
  const reads: Array<[number, number]> = [];
  const read = async (from: number, to: number) => {
    reads.push([from, to]);
    return history.filter((row) => row.openTime >= from && row.openTime <= to) as never;
  };
  assert.equal(await lastTradedCloseBefore(start, M1, read), 240, "not the 250 filler price of an all-filler first look-back");
  assert.deepEqual(reads.map(([from]) => (start - from) / M1), [50, 300], "widened once, stopped at the first traded bar");
  assert.equal(reads[1]![1], start - 50 * M1 - 1, "the wider read does not re-read the first one");
  // Nothing traded anywhere in reach: unknown (null), never a filler's price.
  const quiet = async (from: number, to: number) =>
    Array.from({ length: Math.floor((to - from) / M1) + 1 }, (_, i) => filler(from + i * M1, 250)) as never;
  assert.equal(await lastTradedCloseBefore(start, M1, quiet), null);
  assert.equal(FILLER_LOOKBACK_BARS.at(-1), 1500, "reaches as far back as the engine's warm-up");
  // A failed read is unknown, not an error.
  assert.equal(await lastTradedCloseBefore(start, M1, async () => null), null);
});
