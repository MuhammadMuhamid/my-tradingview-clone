/**
 * R23 D6 — the analytics families the owner's 19 report references show that
 * the shared report did not yet derive, from data a stored run already holds:
 *
 *  - growth & decline: periods when marked equity closed below its previous
 *    high, from the stored curve (depth on the headline's basis, the curve's
 *    own drawdown at each bar's low);
 *  - exposure: time in the market (union of held intervals) and the share of
 *    equity committed at each entry — cash only, no margin semantics;
 *  - excursions: the engine's bar-based run-up / adverse move per entry,
 *    against its net return.
 *
 * Nothing here is invented: no curve → null; no trade → null; a run that did
 * not record excursions → null.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { curveValue } from "../components/EquityCurve";
import { declinePeriods, entriesOf, excursionSummary, exposure } from "../lib/strategyReport";
import type { EquityPoint, Trade } from "../lib/types";

const D = 86_400_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const pt = (day: number, equity: number, drawdownPct = 0): EquityPoint => ({ t: T0 + day * D, equity, drawdownPct });

test("growth & decline: each period below a previous high, deepest first, with its recovery or none", () => {
  const curve = [
    pt(0, 1000), pt(1, 1050), pt(2, 1000, 5), pt(3, 1020, 2.9), pt(4, 1060), // decline 1: peak d1, trough d2, recovered d4
    pt(5, 1100), pt(6, 990, 11), pt(7, 1010, 9.1),                            // decline 2: not recovered by the end
  ];
  const g = declinePeriods(curve)!;
  assert.equal(g.periods.length, 2);
  const [deep, shallow] = g.periods;
  assert.equal(deep!.peakTime, T0 + 5 * D);
  assert.equal(deep!.troughTime, T0 + 6 * D);
  assert.equal(deep!.depthPct, 11);
  assert.equal(deep!.recoveredTime, null, "still below the high at the last point: not recovered, not guessed");
  assert.equal(shallow!.peakTime, T0 + 1 * D);
  assert.equal(shallow!.troughTime, T0 + 2 * D);
  assert.equal(shallow!.depthPct, 5);
  assert.equal(shallow!.recoveredTime, T0 + 4 * D);
  // Closed below a previous high from day 2 to its recovery on day 4, and from day 6 to the end (day 7): 3 of 7 days.
  assert.ok(Math.abs(g.belowHighPct - (3 / 7) * 100) < 1e-9, `${g.belowHighPct}`);
  assert.equal(g.endsInDecline, true);
});

test("growth & decline: a curve that only rises has no decline period; no curve is null", () => {
  assert.deepEqual(declinePeriods([pt(0, 1000), pt(1, 1010), pt(2, 1020)])!.periods, []);
  assert.equal(declinePeriods(null), null);
  assert.equal(declinePeriods([pt(0, 1000)]), null, "one point is not a history");
});

const leg = (n: number, entryDay: number, exitDay: number | null, pnl: number, over: Partial<Trade> = {}): Trade => ({
  tradeNo: n, direction: "long", entryTime: T0 + entryDay * D, entryPrice: 100,
  exitTime: exitDay === null ? null : T0 + exitDay * D, exitPrice: exitDay === null ? null : 100 + pnl,
  qty: 5, pnl: exitDay === null ? null : pnl, pnlPct: pnl, exitReason: "Signal", runUpPct: 4, drawdownPct: 1, cumProfit: null,
  ...over,
});

test("exposure: time in the market is the union of held intervals; capital committed is entry notional over equity then", () => {
  // Two overlapping legs of one entry are one interval; an open trade counts to the window's end.
  const trades = [leg(1, 1, 3, 5), leg(2, 2, 4, 5), leg(3, 8, null, 0)];
  const curve = [pt(0, 1000), pt(1, 1000), pt(2, 1000), pt(8, 1250)];
  const e = exposure(trades, entriesOf(trades, null), curve, T0, T0 + 10 * D)!;
  // Held days 1→4 and 8→10: 5 of 10 days.
  assert.equal(e.timeInMarketPct, 50);
  // Entries: 500 notional on 1000 equity (day 1) and 500 on 1000 (day 2) → 50% each.
  assert.equal(e.avgCommittedPct, 50);
  assert.equal(e.maxCommittedPct, 50);
  assert.equal(exposure([], [], curve, T0, T0 + 10 * D), null, "no trades: no exposure figure");
});

test("excursions: per entry run-up and adverse against net return; absent when the run did not record them", () => {
  const trades = [leg(1, 0, 1, 2, { qty: 1, runUpPct: 5, drawdownPct: 1 }), leg(2, 2, 3, -3, { qty: 1, runUpPct: 1, drawdownPct: 4 })];
  const x = excursionSummary(entriesOf(trades, null))!;
  assert.equal(x.rows.length, 2);
  assert.deepEqual(x.rows.map((r) => [r.runUpPct, r.adversePct]), [[5, 1], [1, 4]]);
  assert.equal(x.avgWinRunUpPct, 5);
  assert.equal(x.avgLossAdversePct, 4);
  // The winner kept 2 of a 5% run-up.
  assert.ok(Math.abs(x.winCapturePct! - 40) < 1e-9);
  assert.equal(excursionSummary(entriesOf([leg(1, 0, 1, 2, { runUpPct: null, drawdownPct: null })], null)), null);
});

test("curve units: equity and buy & hold as a return on capital, realized as a share of it, drawdown unchanged", () => {
  assert.equal(curveValue("equity", "pct", 1100, 1000), 10.000000000000009);
  assert.equal(curveValue("realized", "pct", -50, 1000), -5);
  assert.equal(curveValue("drawdown", "pct", -3, 1000), -3);
  assert.equal(curveValue("equity", "money", 1100, 1000), 1100);
});

// ── Independent review follow-ups ───────────────────────────────────────────

import { unreliableExcursionLegs } from "../lib/strategyReport";

test("recheck HIGH: periods come only from closes below the previous high; the worst intrabar dip is its own figure", () => {
  // Equity makes a new high every bar while a position is open: each bar's low sits a little under its own close.
  const rising = Array.from({ length: 200 }, (_, i) => pt(i, 1000 + i * 5, i === 0 ? 0 : 0.4));
  const r = declinePeriods(rising)!;
  assert.deepEqual(r.periods, [], "no close below a previous high: no decline period");
  assert.equal(r.belowHighPct, 0);
  assert.deepEqual(r.worstDip, { pct: 0.4, time: T0 + 1 * D }, "the headline-basis dip is said separately");

  const curve = [pt(0, 1000), pt(1, 1100, 6), pt(2, 1080, 1.8), pt(3, 1120, 0.5)];
  const g = declinePeriods(curve)!;
  assert.equal(g.periods.length, 1, "only day 2 closed below the high");
  assert.equal(g.periods[0]!.depthPct, 1.8);
  assert.equal(g.periods[0]!.recoveredTime, T0 + 3 * D);
  assert.deepEqual(g.worstDip, { pct: 6, time: T0 + 1 * D });
});

test("review M: capital committed is measured against equity at the close BEFORE the entry bar", () => {
  // The point stamped at the entry bar already holds the new position's mark (here 900).
  const trades = [leg(1, 2, 3, 5)];
  const curve = [pt(0, 1000), pt(1, 1000), pt(2, 900), pt(3, 1005)];
  const e = exposure(trades, entriesOf(trades, null), curve, T0, T0 + 4 * D)!;
  assert.equal(e.avgCommittedPct, 50, "500 of the 1,000 before the entry bar, not of the entry bar's own 900");
});

test("review HIGH / recheck M: impossible excursions are found per leg, allowing the run's own slippage, tick and spread", () => {
  // A +5% target whose stored run-up is 1%: impossible, the run did not record the exit bar.
  const old = leg(1, 0, 1, 5, { qty: 1, pnlPct: 5, runUpPct: 1, drawdownPct: 0.5 });
  const stop = leg(2, 2, 3, -5, { qty: 1, pnlPct: -5, runUpPct: 0.2, drawdownPct: 1 });
  const good = leg(3, 4, 5, 5, { qty: 1, pnlPct: 5, runUpPct: 6, drawdownPct: 1 });
  const open = leg(4, 6, null, 0, { runUpPct: 0.1, drawdownPct: 0.1 });
  assert.deepEqual([...unreliableExcursionLegs([old, stop, good, open], null)].sort(), [1, 2], "only the offending legs");
  // A correct new run on a coarse-tick, low-priced market: price 5, tick 0.01, 2 ticks of slippage, a 2% stop.
  // The adverse move is measured to the stop trigger (2.39%), the loss after slippage and half-spread (2.79%).
  const coarse = leg(5, 0, 1, -0.14, { entryPrice: 5, exitPrice: 4.86, qty: 1, pnlPct: -2.79, runUpPct: 0.1, drawdownPct: 2.39 });
  assert.equal(unreliableExcursionLegs([coarse], { slippageTicks: 2, tickSize: 0.01, halfSpread: 0.005 }).size, 0);
  assert.equal(unreliableExcursionLegs([coarse], { slippageTicks: 0, tickSize: null, halfSpread: null }).size, 1,
    "without the run's costs the same leg cannot be told from a defect");
});
