/**
 * R20-03A financial-correctness gate: the report's derivations on
 * deterministic fixtures, reconciled against the stored run totals, the curves
 * and the CSV export.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  annualizedReturnPct, buyAndHold, DAY_MS, defaultPeriod, downsampleExtrema, durationText, entriesOf,
  markedDrawdown, outcomeOf, periodic, periodStart, pnlByExitReason, pnlBySide, realizedDrawdown,
  realizedSeries, reconcile, reportCurrency, reportWindow, returnHistogram, streaks, timeBuckets, tradeStats,
  breakevensAmongLosses,
} from "../lib/strategyReport";
import { tradesCsv } from "../lib/tradeExport";
import type { BacktestMetrics, EquityPoint, Trade } from "../lib/types";

const H = 3_600_000;
const T0 = Date.parse("2026-01-05T00:00:00Z"); // a Monday

function leg(over: Partial<Trade> & { tradeNo: number }): Trade {
  return {
    direction: "long", entryTime: T0, entryPrice: 100, exitTime: T0 + H, exitPrice: 100, qty: 1,
    pnl: 0, pnlPct: 0, exitReason: "Signal", runUpPct: null, drawdownPct: null, cumProfit: null, ...over,
  };
}

/** pnl the engine books: move × qty − commission on both fills. */
const booked = (entry: number, exit: number, qty: number, c: number): number =>
  (exit - entry) * qty - (entry + exit) * qty * (c / 100);

function metrics(over: Partial<BacktestMetrics>): BacktestMetrics {
  return {
    netProfit: 0, netProfitPct: 0, grossProfit: 0, grossLoss: 0, profitFactor: null, totalTrades: 0,
    winningTrades: 0, losingTrades: 0, winRatePct: 0, maxDrawdownPct: 0, avgTradePct: 0, avgBarsInTrade: 0,
    commissionPaid: 0, ...over,
  };
}

test("a profitable trade with an adverse excursion is a win, net of fees, and keeps its excursion", () => {
  const pnl = booked(100, 110, 1, 0.1); // 10 − 0.21
  const [e] = entriesOf([leg({ tradeNo: 1, exitPrice: 110, pnl, runUpPct: 12, drawdownPct: 10 })], 0.1);
  assert.equal(e!.outcome, "win");
  assert.ok(Math.abs(e!.netPnl - 9.79) < 1e-9);
  assert.ok(Math.abs(e!.fees! - 0.21) < 1e-9);
  assert.equal(e!.adversePct, 10);
  assert.equal(e!.runUpPct, 12);
  assert.ok(Math.abs(e!.returnPct! - 9.79) < 1e-9);
});

test("costs that turn a gross profit into a net loss make it a loss, not a breakeven", () => {
  const pnl = booked(100, 100.1, 1, 0.1);
  assert.ok(pnl < 0);
  const [e] = entriesOf([leg({ tradeNo: 1, exitPrice: 100.1, pnl })], 0.1);
  assert.equal(e!.outcome, "loss");
  const s = tradeStats([e!]);
  assert.equal(s.losses, 1);
  assert.equal(s.wins, 0);
  assert.equal(s.profitFactor, 0, "losses and no wins: a real factor of zero");
  assert.equal(s.winRatePct, 0);
});

test("open trades are never counted, and every breakeven is said as one", () => {
  const trades = [
    leg({ tradeNo: 1 }), leg({ tradeNo: 2, entryTime: T0 + 2 * H, exitTime: T0 + 3 * H }),
    leg({ tradeNo: 3, entryTime: T0 + 4 * H, exitTime: null, exitPrice: null, pnl: null, pnlPct: null, exitReason: null }),
  ];
  const s = tradeStats(entriesOf(trades, 0));
  assert.equal(s.entries, 2);
  assert.equal(s.breakevens, 2);
  assert.equal(s.wins + s.losses, 0);
  assert.equal(s.winRatePct, 0, "no winner is a 0% win rate, never a fake 100%");
  assert.equal(s.profitFactor, null);
  assert.equal(s.expectancy, 0);
  assert.equal(s.winLossRatio, null);
  assert.equal(outcomeOf(1e-12, 100), "breakeven");
  assert.equal(outcomeOf(-0.01, 100), "loss");
});

test("zero losses: a real 100% win rate, and no finite profit factor", () => {
  const s = tradeStats(entriesOf([
    leg({ tradeNo: 1, exitPrice: 101, pnl: 1 }),
    leg({ tradeNo: 2, entryTime: T0 + 2 * H, exitTime: T0 + 3 * H, exitPrice: 103, pnl: 3 }),
  ], 0));
  assert.equal(s.winRatePct, 100);
  assert.equal(s.profitFactor, null);
  assert.equal(s.avgLoss, null);
  assert.equal(s.largestWin, 3);
  assert.equal(s.avgHoldMs, H);
});

test("legs of one entry are one entry: partial take-profits are summed, prices weighted", () => {
  const es = entriesOf([
    leg({ tradeNo: 1, qty: 1, exitPrice: 110, pnl: 10, exitReason: "TP1", drawdownPct: 2 }),
    leg({ tradeNo: 2, qty: 3, exitTime: T0 + 2 * H, exitPrice: 90, pnl: -30, exitReason: "SL", drawdownPct: 10 }),
  ], 0);
  assert.equal(es.length, 1);
  assert.equal(es[0]!.legs, 2);
  assert.equal(es[0]!.netPnl, -20);
  assert.equal(es[0]!.exitPrice, 95);
  assert.equal(es[0]!.exitTime, T0 + 2 * H);
  assert.equal(es[0]!.adversePct, 10);
  assert.deepEqual(es[0]!.exitReasons, ["TP1", "SL"]);
  const byReason = pnlByExitReason([
    leg({ tradeNo: 1, qty: 1, exitPrice: 110, pnl: 10, exitReason: "TP1" }),
    leg({ tradeNo: 2, qty: 3, exitPrice: 90, pnl: -30, exitReason: "SL" }),
  ]);
  assert.deepEqual(byReason.map((r) => [r.key, r.net]), [["SL", -30], ["TP1", 10]]);
  assert.deepEqual(pnlBySide(es).map((r) => r.label), ["Long"], "a long-only run has no short row");
});

test("a known peak-to-trough: marked drawdown in % and currency, and the closed-trade drawdown apart from it", () => {
  const curve: (EquityPoint & { low?: number })[] = [
    { t: T0, equity: 1000, drawdownPct: 0 },
    { t: T0 + H, equity: 1100, drawdownPct: 0 },
    { t: T0 + 2 * H, equity: 900, low: 880, drawdownPct: 20 },
    { t: T0 + 3 * H, equity: 1000, drawdownPct: (100 / 1100) * 100 },
    { t: T0 + 4 * H, equity: 1120, drawdownPct: 0 },
  ];
  const m = markedDrawdown(curve, 20)!;
  assert.equal(m.pct, 20);
  assert.ok(Math.abs(m.amount! - 220) < 1e-9, "peak 1100 − trough at the bar's low 880");
  assert.equal(m.peakTime, T0 + H);
  assert.equal(m.troughTime, T0 + 2 * H);
  assert.equal(m.recoveredTime, T0 + 4 * H);
  assert.equal(m.sampled, false);
  // Downsampled curve missing the deepest bar: said, not presented as equal.
  assert.equal(markedDrawdown(curve.filter((_, i) => i !== 2), 20)!.sampled, true);
  assert.equal(markedDrawdown([], 0), null);

  const series = [{ t: T0, value: 0 }, { t: T0 + H, value: 100 }, { t: T0 + 2 * H, value: -50 },
    { t: T0 + 3 * H, value: 20 }, { t: T0 + 4 * H, value: 150 }];
  const r = realizedDrawdown(series, 1000);
  assert.equal(r.amount, 150);
  assert.ok(Math.abs(r.pct - (150 / 1100) * 100) < 1e-9, "the % denominator is the realized-equity peak");
  assert.equal(r.peakTime, T0 + H);
  assert.equal(r.troughTime, T0 + 2 * H);
  assert.equal(r.recoveredTime, T0 + 4 * H);
  assert.deepEqual(realizedDrawdown([{ t: T0, value: 0 }, { t: T0 + H, value: 5 }], 1000).amount, 0);
});

test("cumulative realized P&L steps at exits only, and legs on one exit are one step", () => {
  const s = realizedSeries([
    leg({ tradeNo: 2, exitTime: T0 + 2 * H, pnl: -4 }),
    leg({ tradeNo: 1, exitTime: T0 + H, pnl: 5 }),
    leg({ tradeNo: 3, exitTime: T0 + 2 * H, pnl: 1 }),
    leg({ tradeNo: 4, exitTime: null, exitPrice: null, pnl: null }),
  ], T0);
  assert.deepEqual(s, [{ t: T0, value: 0 }, { t: T0 + H, value: 5 }, { t: T0 + 2 * H, value: 2 }]);
});

test("downsampling keeps every extreme and invents no point", () => {
  const pts = Array.from({ length: 10_000 }, (_, i) => ({ t: i, value: Math.sin(i / 50) }));
  pts[4321] = { t: 4321, value: -99 };
  pts[7777] = { t: 7777, value: 99 };
  const out = downsampleExtrema(pts, 500);
  assert.ok(out.length <= 500);
  assert.ok(out.some((p) => p.value === -99) && out.some((p) => p.value === 99));
  assert.equal(out[0], pts[0]);
  assert.equal(out.at(-1), pts.at(-1));
  for (let i = 1; i < out.length; i++) assert.ok(out[i]!.t > out[i - 1]!.t);
  const set = new Set(pts);
  assert.ok(out.every((p) => set.has(p)));
});

test("annualized only over a year or more; never NaN when the account did not survive", () => {
  assert.equal(annualizedReturnPct(500, 1000, T0, T0 + 200 * DAY_MS), null);
  const r = annualizedReturnPct(210, 1000, T0, T0 + 730.5 * DAY_MS)!;
  assert.ok(Math.abs(r - 10) < 1e-9);
  assert.equal(annualizedReturnPct(-1000, 1000, T0, T0 + 800 * DAY_MS), null);
  assert.equal(annualizedReturnPct(10, 0, T0, T0 + 800 * DAY_MS), null);
});

test("streaks: a breakeven ends a streak of either kind; too few entries is no streak", () => {
  const outcomes = [5, 3, 0, -1, -2, -3, 4];
  const trades = outcomes.map((p, i) => leg({ tradeNo: i + 1, entryTime: T0 + i * 2 * H, exitTime: T0 + (i * 2 + 1) * H, pnl: p }));
  const s = streaks(entriesOf(trades, 0))!;
  assert.deepEqual([s.longestWin!.count, s.longestWin!.amount], [2, 8]);
  assert.deepEqual([s.longestLoss!.count, s.longestLoss!.amount], [3, -6]);
  assert.equal(streaks(entriesOf(trades.slice(0, 1), 0)), null);
});

test("UTC day and week boundaries; a period with no exit is listed with no exits (gaps)", () => {
  const sun = Date.parse("2026-01-04T23:30:00Z");
  const mon = Date.parse("2026-01-05T00:30:00Z");
  assert.notEqual(periodStart(sun, "week"), periodStart(mon, "week"));
  assert.equal(periodStart(mon, "week"), Date.parse("2026-01-05T00:00:00Z"));
  assert.equal(periodStart(mon, "quarter"), Date.parse("2026-01-01T00:00:00Z"));
  const es = entriesOf([
    leg({ tradeNo: 1, entryTime: sun - H, exitTime: sun, pnl: 2 }),
    leg({ tradeNo: 2, entryTime: Date.parse("2026-03-02T00:00:00Z"), exitTime: Date.parse("2026-03-03T00:00:00Z"), pnl: -1 }),
  ], 0);
  const months = periodic(es, "month", Date.parse("2026-01-01T00:00:00Z"), Date.parse("2026-03-31T00:00:00Z"));
  assert.deepEqual(months.map((r) => [r.label, r.count, r.net]), [["Jan 2026", 1, 2], ["Feb 2026", 0, 0], ["Mar 2026", 1, -1]]);
  const days = timeBuckets(es, "weekday", "exit");
  assert.equal(days.find((d) => d.key === "Sun")!.count, 1);
  assert.equal(days.find((d) => d.key === "Mon")!.count, 0);
  assert.equal(timeBuckets(es, "hour", "exit").length, 24);
  assert.equal(defaultPeriod(T0, T0 + 20 * DAY_MS), "day");
  assert.equal(defaultPeriod(T0, T0 + 400 * DAY_MS), "month");
});

test("histogram bins on zero and counts every entry by outcome", () => {
  const es = entriesOf([1, -2, 0, 3.5].map((p, i) => leg({ tradeNo: i + 1, entryTime: T0 + i * H, exitTime: T0 + i * H + 1, pnl: p })), 0);
  const h = returnHistogram(es)!;
  const total = h.bins.reduce((s, b) => s + b.win + b.loss + b.breakeven, 0);
  assert.equal(total, 4);
  assert.ok(h.bins.some((b) => b.from === 0));
  assert.equal(returnHistogram([]), null);
});

test("buy and hold uses the run's capital and fee, opens at the first open, marks on closes; partial coverage is said", () => {
  const bars = [
    { openTime: T0, open: 100, close: 105 },
    { openTime: T0 + H, open: 105, close: 110 },
  ];
  const b = buyAndHold(bars, T0, T0 + 2 * H, 1000, 0.1)!;
  const qty = 1000 / (100 * 1.001);
  assert.ok(Math.abs(b.points[1]!.value - qty * 110) < 1e-9);
  assert.ok(Math.abs(b.net - (qty * 110 * 0.999 - 1000)) < 1e-9);
  assert.equal(b.partial, false);
  assert.equal(buyAndHold(bars, T0 - 10 * H, T0 + 2 * H, 1000, 0)!.partial, false, "hours before the first bar are a session gap, not missing data");
  assert.equal(buyAndHold(bars, T0 - 10 * DAY_MS, T0 + 2 * H, 1000, 0)!.partial, true);
  assert.equal(buyAndHold([], T0, T0 + H, 1000, 0), null);
});

test("figures reconcile: metrics vs trade rows vs curve vs stored totals vs CSV export", () => {
  const c = 0.1;
  const p1 = booked(100, 110, 1, c), p2 = booked(100, 95, 2, c);
  const trades = [
    leg({ tradeNo: 1, exitPrice: 110, pnl: p1, cumProfit: p1 }),
    leg({ tradeNo: 2, entryTime: T0 + 2 * H, exitTime: T0 + 3 * H, exitPrice: 95, qty: 2, pnl: p2, cumProfit: p1 + p2 }),
  ];
  const net = p1 + p2;
  const bt = {
    initialCapital: 1000,
    equityCurve: [{ t: T0, equity: 1000, drawdownPct: 0 }, { t: T0 + 3 * H, equity: 1000 + net, drawdownPct: 0 }],
    metrics: metrics({ netProfit: net, totalTrades: 2, entries: 2, winningEntries: 1, losingEntries: 1, entryWinRatePct: 50 }),
  };
  const checks = reconcile(bt, trades);
  assert.ok(checks.length >= 4);
  assert.ok(checks.every((ch) => ch.ok), JSON.stringify(checks));
  const s = tradeStats(entriesOf(trades, c));
  assert.ok(Math.abs(s.net - net) < 1e-9);
  assert.ok(Math.abs(realizedSeries(trades, T0).at(-1)!.value - net) < 1e-9);
  // The export's pnl and fee columns add up to the same totals.
  const rows = tradesCsv(trades, c).trimEnd().split("\r\n").slice(1).map((l) => l.split(","));
  assert.ok(Math.abs(rows.reduce((sum, r) => sum + Number(r[7]), 0) - net) < 1e-9);
  assert.ok(Math.abs(rows.reduce((sum, r) => sum + Number(r[9]), 0) - s.fees!) < 1e-6);
  // A run whose rows were cut short is caught, not smoothed over.
  const cut = reconcile(bt, trades.slice(0, 1));
  assert.ok(cut.some((ch) => !ch.ok && ch.label === "Net P&L"));
  assert.ok(cut.some((ch) => !ch.ok && ch.label === "Closed trade rows"));
});

test("currency is the instrument's quote; durations read as words", () => {
  assert.equal(reportCurrency("SOLUSDT"), "USDT");
  assert.equal(reportCurrency("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"), "USD");
  assert.equal(reportCurrency("??"), null);
  assert.equal(durationText(3 * DAY_MS + 4 * H), "3d 4h");
  assert.equal(durationText(40 * 60_000), "40m");
  assert.equal(durationText(null), "—");
});

// ── Review R20-03A fixes ────────────────────────────────────────────────────

test("REVIEW M1: the report's window is what ran (covered, else the curve), not what was requested", () => {
  const requested = { startTime: "2020-01-01T00:00:00.000Z", endTime: "2025-01-01T00:00:00.000Z" };
  const covered = { startMs: Date.parse("2024-07-01T00:00:00Z"), endMs: Date.parse("2025-01-01T00:00:00Z") };
  assert.deepEqual(reportWindow({ ...requested, executionTruth: { covered } as never, equityCurve: null }), covered);
  const curve = [{ t: covered.startMs, equity: 1, drawdownPct: 0 }, { t: covered.endMs, equity: 1, drawdownPct: 0 }];
  assert.deepEqual(reportWindow({ ...requested, executionTruth: null, equityCurve: curve }), covered);
  assert.deepEqual(reportWindow({ ...requested, executionTruth: null, equityCurve: [] }),
    { startMs: Date.parse(requested.startTime), endMs: Date.parse(requested.endTime) });
  // Six months that ran are not annualized as five years.
  const w = reportWindow({ ...requested, executionTruth: { covered } as never, equityCurve: null });
  assert.equal(annualizedReturnPct(200, 1000, w.startMs, w.endMs), null);
});

test("REVIEW M2: without a stored low the trough is unknown, so no currency amount is claimed", () => {
  const curve = [
    { t: T0, equity: 10000, drawdownPct: 0 },
    { t: T0 + H, equity: 9000, drawdownPct: 15 }, // measured from a low of 8500 that was not stored
    { t: T0 + 2 * H, equity: 10000, drawdownPct: 0 },
  ];
  const m = markedDrawdown(curve, 15)!;
  assert.equal(m.pct, 15);
  assert.equal(m.amount, null);
  // With the low stored the amount is exact: 10000 − 8500.
  const withLow = markedDrawdown([curve[0]!, { ...curve[1]!, low: 8500 } as EquityPoint, curve[2]!], 15)!;
  assert.ok(Math.abs(withLow.amount! - 1500) < 1e-9);
});

test("REVIEW LOW: wins/losses reconcile; breakevens among stored losses; settlement currency; benchmark edges", () => {
  const trades = [leg({ tradeNo: 1, exitPrice: 101, pnl: 1 }), leg({ tradeNo: 2, entryTime: T0 + 2 * H, exitTime: T0 + 3 * H, pnl: 0 })];
  const base = { initialCapital: 1000, equityCurve: null };
  const ok = reconcile({ ...base, metrics: metrics({ netProfit: 1, totalTrades: 2, entries: 2, winningEntries: 1, losingEntries: 1, entryWinRatePct: 50 }) }, trades);
  assert.ok(ok.every((c) => c.ok), JSON.stringify(ok));
  const bad = reconcile({ ...base, metrics: metrics({ netProfit: 1, totalTrades: 2, entries: 2, winningEntries: 0, losingEntries: 2, entryWinRatePct: 0 }) }, trades);
  assert.ok(bad.some((c) => !c.ok && c.label === "Winning entries"));
  const stats = tradeStats(entriesOf(trades, 0));
  assert.equal(breakevensAmongLosses(metrics({ entries: 2, winningEntries: 1, losingEntries: 1, entryWinRatePct: 50 }), stats), 1);
  // A tiny positive P&L the engine counted as a WIN is not subtracted from the losses.
  assert.equal(breakevensAmongLosses(metrics({ entries: 2, winningEntries: 2, losingEntries: 0, entryWinRatePct: 100 }), stats), 0);
  assert.equal(reportCurrency("instrument:v1:BINANCE:perpetual:BTC:USD:USDC:perpetual"), "USDC");
  // A daily stock series starting after a weekend is not "partial"; a missing month is.
  const fri = Date.parse("2026-01-09T00:00:00Z");
  const bars = [{ openTime: fri + 3 * DAY_MS, open: 10, close: 11 }, { openTime: fri + 4 * DAY_MS, open: 11, close: 12 }];
  assert.equal(buyAndHold(bars, fri + DAY_MS, fri + 4 * DAY_MS, 1000, 0)!.partial, false);
  assert.equal(buyAndHold(bars, fri - 30 * DAY_MS, fri + 4 * DAY_MS, 1000, 0)!.partial, true);
  assert.equal(buyAndHold(bars, fri + 3 * DAY_MS, fri + 40 * DAY_MS, 1000, 0)!.partialEnd, true);
});
