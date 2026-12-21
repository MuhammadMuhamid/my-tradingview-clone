/**
 * R25 C2: one change methodology. Recorded Coinbase BTC-USDT data,
 * 2026-12-21 (UTC): last trade of 2026-12-20 = 46,354.72 (15m 23:15 close,
 * 1h 23:00 close, 1d close); the 15m 23:30 / 23:45 buckets are zero-volume
 * and the venue filled them with 46,229.58. Last trade at 09:36 = 45,358.26.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { formatSignedPercent, percentChange, previousDayClose } from "../lib/changeMetric";
import { chartTabTitle, previousDayClose as titleBaseline } from "../lib/documentTitle";
import { tickerFrom } from "../lib/useWatchlistTickers";
import type { Candle } from "../lib/types";

const M15 = 900_000;
const bar = (iso: string, close: number, volume: number, step = M15): Candle => {
  const openTime = Date.parse(iso);
  return { symbol: "BTC-USDT", interval: "15m", openTime, open: close, high: close, low: close, close, volume,
    closeTime: openTime + step - 1 } as Candle;
};
// As the venue returned them, before the adapter's carry-forward.
const RAW = [
  bar("2026-12-20T23:00:00Z", 46295.05, 0.14754012),
  bar("2026-12-20T23:15:00Z", 46354.72, 0.23403272),
  bar("2026-12-20T23:30:00Z", 46229.58, 0),
  bar("2026-12-20T23:45:00Z", 46229.58, 0),
  bar("2026-12-21T00:00:00Z", 46402.62, 0.04014047),
  bar("2026-12-21T09:15:00Z", 45358.26, 0.02410417),
];

test("the previous day's close is its last TRADED bar, not a zero-volume filler", () => {
  assert.equal(previousDayClose(RAW, "15m"), 46354.72);
  assert.equal(titleBaseline, previousDayClose, "the title uses the shared baseline");
});

test("the recorded screenshot moment: the venue's day change is −2.15 %, not −1.83 %", () => {
  const pct = percentChange(45358.26, previousDayClose(RAW, "15m"))!;
  assert.equal(formatSignedPercent(pct), "−2.15%");
  // What the title used to compute from the filler — the owner's −1.83 %.
  assert.equal(formatSignedPercent(percentChange(45385.49, 46229.58)!), "−1.83%");
  assert.equal(chartTabTitle({ ticker: "BTCUSDT", last: 45358.26, previousClose: 46354.72, state: "live" }),
    "BTCUSDT 45,358.26 ▼ −2.15% · Trading Scene");
});

test("day rollover: the first bar of a new UTC day moves the baseline to the day just ended", () => {
  const beforeMidnight = RAW.slice(0, 4);
  // Still 2026-12-20: its own previous day is not in this window.
  assert.equal(previousDayClose(beforeMidnight, "15m"), null);
  const atMidnight = RAW.slice(0, 5);
  assert.equal(previousDayClose(atMidnight, "15m"), 46354.72);
  // A forming bar at 23:59:59.999 still belongs to the old day.
  const lastMs = [...RAW.slice(0, 4), bar("2026-12-20T23:59:59.999Z", 1, 1)];
  assert.equal(previousDayClose(lastMs, "15m"), null);
});

test("a feed without volumes keeps the newest bar of the previous day", () => {
  const novol = RAW.map((b) => ({ ...b, volume: 0 }));
  assert.equal(previousDayClose(novol, "15m"), 46229.58);
});

test("only the immediately previous day with bars is used (weekend gap)", () => {
  const gap = [bar("2026-12-17T20:00:00Z", 10, 1), bar("2026-12-18T20:00:00Z", 20, 0),
    bar("2026-12-18T21:00:00Z", 30, 0), bar("2026-12-21T01:00:00Z", 40, 1)];
  assert.equal(previousDayClose(gap, "1h"), 30, "no traded bar on 12-18: its newest bar, never 12-17's");
});

test("one formula: percentChange and the watchlist's 24h ticker agree; undefined inputs give null", () => {
  assert.equal(tickerFrom(45358.26, 46426.04, "seed").chgPct, percentChange(45358.26, 46426.04));
  assert.equal(percentChange(1, 0), null);
  assert.equal(percentChange(null, 1), null);
  assert.equal(percentChange(Number.NaN, 1), null);
  assert.equal(formatSignedPercent(-0.004), "0.00%");
  assert.equal(formatSignedPercent(1.234), "+1.23%");
});
