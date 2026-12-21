/*
 * R25 — the Strategy Tester's headline strip reconciles with the engine.
 *
 * A real stored run (tests/fixtures/r25-msb-sr-btcusd-1h.json: 78 exit legs,
 * 39 entries, captured from the preview engine) is read through
 * `headlineSummary` — what the strip prints — and every headline figure is
 * RECOMPUTED here independently, from the raw trade rows and the stored
 * equity curve, without the report module's helpers: net P&L, net %, trade
 * count, wins/losses, win rate, profit factor, average trade, final equity and
 * the drawdown of the stored curve. A figure the run cannot define (profit
 * factor with no losing entries, win rate with no trades) must be null with
 * a reason, never 0 or Infinity.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { headlineSummary } from "../lib/strategyReport";
import type { Backtest, BacktestMetrics, Trade } from "../lib/types";

const fx = JSON.parse(readFileSync(join(__dirname, "fixtures", "r25-msb-sr-btcusd-1h.json"), "utf8")) as {
  run: Backtest & { metrics: BacktestMetrics }; trades: Trade[];
};
const close = (a: number, b: number, tol = 1e-6): boolean => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

/** Entries rebuilt from the rows: legs sharing side + entry time are one entry. */
function entries(trades: readonly Trade[]): { net: number; notional: number }[] {
  const by = new Map<string, { net: number; notional: number }>();
  for (const t of trades) {
    if (t.exitTime === null || t.pnl === null) continue;
    const k = `${t.direction}|${t.entryTime}`;
    const e = by.get(k) ?? { net: 0, notional: 0 };
    e.net += t.pnl;
    e.notional += t.entryPrice * Math.abs(t.qty);
    by.set(k, e);
  }
  return [...by.values()];
}

test("the fixture is a populated engine run", () => {
  assert.equal(fx.run.status, "done");
  assert.ok(fx.trades.length >= 50, `${fx.trades.length} legs`);
  assert.ok(fx.run.equityCurve && fx.run.equityCurve.length > 100);
});

test("headline net P&L, net %, counts, win rate, profit factor and average trade recompute from the rows", () => {
  const bt = fx.run;
  const s = headlineSummary(bt, fx.trades, bt.commissionPct);
  const closed = fx.trades.filter((t) => t.exitTime !== null && t.pnl !== null);

  // Net P&L: the sum of every closed leg's booked P&L; % of the initial capital.
  const net = closed.reduce((a, t) => a + t.pnl!, 0);
  assert.ok(close(s.net, net), `strip ${s.net} vs rows ${net}`);
  assert.ok(close(s.netPct, (net / bt.initialCapital) * 100), `strip ${s.netPct}%`);
  // The last row's running cumulative is the same figure.
  const last = [...closed].sort((a, b) => a.exitTime! - b.exitTime! || a.tradeNo - b.tradeNo).at(-1)!;
  assert.ok(close(last.cumProfit!, net));

  // Trades: entries (legs grouped) — the strip names its basis.
  const es = entries(fx.trades);
  assert.equal(s.basis, "entries");
  assert.equal(s.trades, es.length);
  assert.equal(s.legs, closed.length);
  const wins = es.filter((e) => e.net > 0);
  const losses = es.filter((e) => e.net < 0);
  assert.equal(s.wins, wins.length);
  assert.equal(s.losses, losses.length + es.filter((e) => e.net === 0).length);
  assert.ok(close(s.winRatePct!, (wins.length / es.length) * 100), `win rate ${s.winRatePct}`);

  // Profit factor: gross won ÷ gross lost, per entry.
  const gp = wins.reduce((a, e) => a + e.net, 0);
  const gl = -losses.reduce((a, e) => a + e.net, 0);
  assert.ok(close(s.profitFactor!, gp / gl), `PF ${s.profitFactor} vs ${gp / gl}`);
  assert.equal(s.profitFactorWhyNot, null);

  // Average trade: mean net per entry, and mean net return on the entry's cost.
  assert.ok(close(s.avgTrade!, net / es.length));
  const meanPct = es.reduce((a, e) => a + (e.net / e.notional) * 100, 0) / es.length;
  assert.ok(close(s.avgTradePct!, meanPct));
});

test("the drawdown and the final equity reconcile with the stored curve", () => {
  const bt = fx.run;
  const s = headlineSummary(bt, fx.trades, bt.commissionPct);
  const curve = bt.equityCurve!;
  // The stored curve ends at capital + closed net (no open position at the end).
  assert.ok(close(curve.at(-1)!.equity, bt.initialCapital + s.net, 1e-9));
  // The headline drawdown is the engine's every-bar figure; the stored (sampled)
  // curve can never be deeper than it.
  const deepestStored = Math.max(...curve.map((p) => Math.abs(p.drawdownPct)));
  assert.ok(deepestStored <= s.maxDrawdownPct + 1e-9, `${deepestStored} > ${s.maxDrawdownPct}`);
  // An independent peak-to-trough of the stored close-marked equity is no deeper either.
  let peak = -Infinity; let worst = 0;
  for (const p of curve) { peak = Math.max(peak, p.equity); worst = Math.max(worst, (peak - p.equity) / peak * 100); }
  assert.ok(worst <= s.maxDrawdownPct + 1e-9);
  if (s.maxDrawdownAmount !== null) assert.ok(s.maxDrawdownAmount > 0 && s.maxDrawdownAmount < bt.initialCapital);
  assert.equal(s.openPnl, null);
});

test("undefined figures are null with a reason, never 0 or Infinity", () => {
  const bt = fx.run;
  // Only the winning entries: no losing entry, so no finite profit factor.
  const winKeys = new Set(entries(fx.trades).length ? fx.trades.filter((t) => (t.pnl ?? 0) > 0).map((t) => t.entryTime) : []);
  const winners = fx.trades.filter((t) => winKeys.has(t.entryTime) && fx.trades.filter((u) => u.entryTime === t.entryTime).every((u) => (u.pnl ?? 0) > 0));
  const gp = winners.reduce((a, t) => a + t.pnl!, 0);
  const n = entries(winners).length;
  const onlyWins = {
    ...bt, metrics: { ...bt.metrics, netProfit: gp, netProfitPct: (gp / bt.initialCapital) * 100, totalTrades: winners.length,
      entries: n, winningEntries: n, losingEntries: 0, entryWinRatePct: 100, entryProfitFactor: null },
  };
  const s = headlineSummary(onlyWins, winners, bt.commissionPct);
  assert.equal(s.profitFactor, null);
  assert.match(s.profitFactorWhyNot ?? "", /no losing/);
  assert.equal(s.winRatePct, 100);

  const empty = { ...bt, metrics: { ...bt.metrics, netProfit: 0, netProfitPct: 0, totalTrades: 0, entries: 0, winningEntries: 0,
    losingEntries: 0, entryWinRatePct: 0, entryProfitFactor: null } };
  const z = headlineSummary(empty, [], bt.commissionPct);
  assert.equal(z.trades, 0);
  assert.equal(z.winRatePct, null);
  assert.equal(z.winRateWhyNot, "no closed trades");
  assert.equal(z.profitFactor, null);
  assert.equal(z.avgTrade, null);
});

test("the drawdown curve in money: each point's amount, and the deepest equals the headline amount", async () => {
  const { drawdownAmount, drawdownHasAmounts } = await import("../components/EquityCurve");
  const { markedDrawdown } = await import("../lib/strategyReport");
  const curve = fx.run.equityCurve!;
  assert.ok(drawdownHasAmounts(curve), "the stored curve carries each point's low");
  const deepest = curve.reduce((a, p) => (Math.abs(p.drawdownPct) > Math.abs(a.drawdownPct) ? p : a));
  const marked = markedDrawdown(curve, fx.run.metrics.maxDrawdownPct)!;
  assert.ok(marked.amount !== null && close(drawdownAmount(deepest)!, marked.amount), `${drawdownAmount(deepest)} vs ${marked.amount}`);
  // Independent: peak − trough with peak = trough / (1 − dd).
  const p = deepest as typeof deepest & { low: number };
  const trough = Math.min(p.equity, p.low);
  assert.ok(close(drawdownAmount(p)!, trough / (1 - Math.abs(p.drawdownPct) / 100) - trough));
  assert.equal(drawdownAmount({ t: 0, equity: 100, drawdownPct: 2 }), null, "no low on record: unknown, not zero");
});
