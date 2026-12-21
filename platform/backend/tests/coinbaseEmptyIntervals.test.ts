/**
 * R25 P0 (C/R25/REVIEWS/btcusdt-30m-data.md): Coinbase's ranged candles carry
 * flat zero-volume FILLER bars for intervals with no trades. They were folded
 * into 30m (Coinbase has no native 30m) as if they were trades, giving the
 * bucket a stale open/high/low/close. Fixture prices are Coinbase BTC-USDT's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { foldBars, isEmptyIntervalFiller, shortOfSourceBars, type FoldableBar } from "../src/data/resolution";
import { candleCompleteness, providerResolutionPlan } from "../src/api/routes/marketCatalog";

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
