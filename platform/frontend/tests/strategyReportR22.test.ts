/**
 * R22-06: reopened-report defects seen on the preview's stored runs, on
 * deterministic fixtures shaped like them.
 *
 *  - A Pine-search run marks its open position in the equity curve but does
 *    not record it as `openTrade`; the report said its figures "do not fully
 *    reconcile" (curve end ≠ capital + closed net). The difference is the open
 *    position's unrealized P&L, and it is derivable — only when the curve at
 *    the last exit equals capital + closed net, i.e. realized P&L reconciles.
 *  - A Pine run has no catalog strategy: its settings read "Strategy #null".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openAtEnd, reconcile } from "../lib/strategyReport";
import { runSettings } from "../lib/backtestFigures";
import type { Backtest, BacktestMetrics, EquityPoint, Trade } from "../lib/types";

const H = 3_600_000;
const T0 = Date.parse("2026-12-01T00:00:00Z");

function metrics(over: Partial<BacktestMetrics>): BacktestMetrics {
  return {
    netProfit: 0, netProfitPct: 0, grossProfit: 0, grossLoss: 0, profitFactor: null, totalTrades: 0,
    winningTrades: 0, losingTrades: 0, winRatePct: 0, maxDrawdownPct: 0, avgTradePct: 0, avgBarsInTrade: 0,
    commissionPaid: 0, ...over,
  };
}
const leg = (tradeNo: number, exitTime: number, pnl: number, cumProfit: number): Trade => ({
  tradeNo, direction: "long", entryTime: exitTime - 2 * H, entryPrice: 100, exitTime, exitPrice: 100 + pnl, qty: 1,
  pnl, pnlPct: pnl, exitReason: "Close entry(s) order L", runUpPct: null, drawdownPct: null, cumProfit,
});
const pt = (t: number, equity: number): EquityPoint => ({ t, equity, drawdownPct: 0 });

// Two closed legs (−10, +4 → net −6), then a position opened after the last exit, marked up 26.2 at the end.
const trades = [leg(1, T0 + 2 * H, -10, -10), leg(2, T0 + 5 * H, 4, -6)];
const m = metrics({ netProfit: -6, totalTrades: 2, winningTrades: 1, losingTrades: 1 });
const curve = [pt(T0, 1000), pt(T0 + 2 * H, 990), pt(T0 + 5 * H, 994), pt(T0 + 6 * H, 994), pt(T0 + 8 * H, 1010), pt(T0 + 9 * H, 1020.2)];

test("R22-06: a position open at the end, marked in the curve but not recorded, is derived — not a reconcile failure", () => {
  const open = openAtEnd({ initialCapital: 1000, equityCurve: curve, metrics: m }, trades);
  assert.ok(open, "derivable: the curve at the last exit equals capital + closed net");
  assert.ok(Math.abs(open.unrealized - 26.2) < 1e-9);
  assert.equal(open.at, T0 + 9 * H);
  const checks = reconcile({ initialCapital: 1000, equityCurve: curve, metrics: m }, trades);
  const fin = checks.find((c) => c.label === "Final equity")!;
  assert.equal(fin.ok, true, fin.detail);
  assert.match(fin.detail, /open at the end/);
});

test("R22-06: a curve that does not reconcile at the last exit stays a reconcile failure (nothing is explained away)", () => {
  const bad = curve.map((p) => (p.t === T0 + 5 * H ? { ...p, equity: 999 } : p));
  assert.equal(openAtEnd({ initialCapital: 1000, equityCurve: bad, metrics: m }, trades), null);
  const fin = reconcile({ initialCapital: 1000, equityCurve: bad, metrics: m }, trades).find((c) => c.label === "Final equity")!;
  assert.equal(fin.ok, false);
});

test("R22-06: no open position — the curve ends at capital + net — derives nothing", () => {
  const flat = curve.slice(0, 4);
  assert.equal(openAtEnd({ initialCapital: 1000, equityCurve: flat, metrics: m }, trades), null);
  assert.equal(reconcile({ initialCapital: 1000, equityCurve: flat, metrics: m }, trades).find((c) => c.label === "Final equity")!.ok, true);
});

test("R22-06: a recorded openTrade is the source; no closed trades and a moved curve is an open position from the first point", () => {
  const recorded = metrics({ netProfit: -6, totalTrades: 2, openTrade: {
    entryTime: T0 + 7 * H, entryPrice: 100, lastPrice: 126.2, lastTime: T0 + 9 * H, qty: 1, stop: null, target: null,
    unrealizedPnl: 26.2, unrealizedPnlPct: 26.2, barsHeld: 2,
  } });
  assert.equal(openAtEnd({ initialCapital: 1000, equityCurve: curve, metrics: recorded }, trades), null);
  const none = [pt(T0, 1000), pt(T0 + H, 1000), pt(T0 + 2 * H, 1012.5)];
  const o = openAtEnd({ initialCapital: 1000, equityCurve: none, metrics: metrics({}) }, []);
  assert.ok(o && Math.abs(o.unrealized - 12.5) < 1e-9);
});

test("R22-06: a Pine run names its script, not 'Strategy #null'", () => {
  const bt = {
    id: "x", strategyId: null as unknown as number, symbol: "instrument:v1:COINBASE:spot:BTC:USD:USD:spot", timeframe: "1h",
    startTime: "2026-09-21T00:00:00.000Z", endTime: "2026-12-20T00:00:00.000Z", params: { fast: 20 }, initialCapital: 10000,
    commissionPct: 0.6, slippageTicks: 2, holdoutFraction: 0.2, status: "done", error: null, metrics: null, equityCurve: null,
    createdAt: "2026-12-20T02:13:40.009Z",
    resultProvenance: { engineVersion: "pine", pine: { name: "MA cross", revision: "2", scriptId: "s1" } },
  } as unknown as Backtest;
  const row = runSettings(bt, []).find((r) => r.label === "Strategy")!;
  assert.equal(row.value, "Pine: MA cross (revision 2)");
  const legacy = runSettings({ ...bt, resultProvenance: null }, []).find((r) => r.label === "Strategy")!;
  assert.doesNotMatch(legacy.value, /null/);
});
