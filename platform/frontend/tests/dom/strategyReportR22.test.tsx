/*
 * R22-06 — the reopened report, on runs shaped like the preview's stored ones:
 *
 *  - a Pine-search run: named by its script (it read "Strategy #null"); a
 *    position open at the end that its curve marks but the run did not record
 *    is shown as such (it read "These figures do not fully reconcile");
 *  - a run with no trades: neither a gain nor a loss on the headline, no "−0";
 *  - the drawdown's basis is on the tile; what was tested is said first;
 *  - the chart tester's trade list exports the same CSV as Research, and its
 *    report's siblings no longer share one key (a React duplicate-key error).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathParamsContext, PathnameContext, SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { assertAbsent, assertPresent, closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import BacktestDetail from "@/app/research/[id]/page";
import { StrategyTester } from "@/components/tv/StrategyTester";
import { DEFAULT_PROPERTIES } from "@/components/tv/StrategySettingsModal";
import type { Backtest, BacktestMetrics, Strategy, Trade } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const H = 3_600_000;
const T0 = Date.parse("2026-12-01T00:00:00Z");
const ID = "d79aa2a0-b22e-4229-8db8-1edba8478a21";
const BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const STRATEGIES: Strategy[] = [{ id: 3, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null }];

function metrics(over: Partial<BacktestMetrics> = {}): BacktestMetrics {
  return {
    netProfit: 0, netProfitPct: 0, grossProfit: 0, grossLoss: 0, profitFactor: null, totalTrades: 0,
    winningTrades: 0, losingTrades: 0, winRatePct: 0, maxDrawdownPct: 0, avgTradePct: 0, avgBarsInTrade: 0,
    commissionPaid: 0, ...over,
  };
}
const leg = (n: number, exitTime: number, pnl: number, cum: number): Trade => ({
  tradeNo: n, direction: "long", entryTime: exitTime - 2 * H, entryPrice: 100, exitTime, exitPrice: 100 + pnl, qty: 1,
  pnl, pnlPct: pnl, exitReason: "Close entry(s) order L", runUpPct: null, drawdownPct: null, cumProfit: cum,
});
const pt = (t: number, equity: number, dd = 0) => ({ t, equity, drawdownPct: dd, low: equity });

/** Two closed legs (net −6), then a position opened after the last exit and marked +26.20 at the end. */
const PINE_TRADES = [leg(1, T0 + 2 * H, -10, -10), leg(2, T0 + 5 * H, 4, -6)];
function pineRun(): Backtest {
  return {
    id: ID, strategyId: null as never, configId: null, symbol: BTC, timeframe: "1h",
    startTime: new Date(T0).toISOString(), endTime: new Date(T0 + 10 * H).toISOString(),
    params: { fast: 20, slow: 60 }, initialCapital: 1000, commissionPct: 0.6, slippageTicks: 2, status: "done", error: null,
    metrics: metrics({ netProfit: -6, netProfitPct: -0.6, grossProfit: 4, grossLoss: 10, profitFactor: 0.4, totalTrades: 2,
      winningTrades: 1, losingTrades: 1, winRatePct: 50, maxDrawdownPct: 1 }),
    equityCurve: [pt(T0, 1000), pt(T0 + 2 * H, 990, 1), pt(T0 + 5 * H, 994, 0.6), pt(T0 + 6 * H, 994, 0.6), pt(T0 + 8 * H, 1010), pt(T0 + 9 * H, 1020.2)],
    holdoutFraction: 0.2, segments: null, stressRunId: null, createdAt: "2026-12-20T02:13:40.009Z",
    executionTruth: { requested: { startMs: T0, endMs: T0 + 10 * H }, covered: { startMs: T0, endMs: T0 + 9 * H }, barsProcessed: 10,
      sizing: { mode: "fixed_cash", value: 100 }, fillTiming: "next_bar_open" },
    resultProvenance: { engineVersion: "pine", accountCurrency: "USD", pine: { name: "MA cross", revision: "2", scriptId: "s1" } },
  };
}

const ROUTER = { push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {}, forward: () => {}, refresh: () => {} };
function Route({ children }: { children: ReactNode }) {
  return (
    <AppRouterContext.Provider value={ROUTER as never}>
      <PathnameContext.Provider value={`/research/${ID}`}>
        <PathParamsContext.Provider value={{ id: ID }}>
          <SearchParamsContext.Provider value={new URLSearchParams() as never}>{children}</SearchParamsContext.Provider>
        </PathParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}
async function openPage(bt: Backtest, trades: Trade[]): Promise<void> {
  server.setCandles(BTC, "1h", compactSeries(50, { intervalMs: H, endMs: T0 + 10 * H }));
  server.routes.set("GET /api/strategies", () => STRATEGIES);
  server.routes.set("GET /api/backtests", () => [bt]);
  server.routes.set(`GET /api/backtests/${bt.id}`, () => bt);
  server.routes.set(`GET /api/backtests/${bt.id}/trades`, () => trades);
  render(<Route><BacktestDetail /></Route>);
  await settle(6);
}
const allMetrics = (): HTMLElement => document.querySelector<HTMLElement>("[data-all-metrics]")!;
const metricRow = (label: string): string =>
  within(allMetrics()).getByRole("rowheader", { name: label }).parentElement!.textContent ?? "";
const tile = (label: string): string => screen.getByText(label).parentElement!.textContent ?? "";

test("a Pine run: named by its script, its open-at-end position said, not reported as a mismatch", async () => {
  await openPage(pineRun(), PINE_TRADES);
  // R24: what was tested is the report's settings list (the page header and the dock's chips say it up top).
  const context = assertPresent(document.querySelector("[data-run-settings-list]"), "what was tested is said");
  assert.match(context.textContent ?? "", /StrategyPine: MA cross \(revision 2\)/);
  assert.match(context.textContent ?? "", /Validation splitlast 20% of the window/);
  assert.doesNotMatch(document.body.textContent ?? "", /Strategy #null/);
  assertAbsent(document.querySelector("[data-reconcile-failed]"), "realized P&L reconciles; the rest is the open position");
  assert.match(metricRow("Open position at the end (unrealized)"), /26\.20 USD/);
  // R25: one strip; the currency sits under the figure (the dock is narrow), with the capital.
  assert.match(tile("Net P&L"), /-6\.00/);
  assert.match(tile("Net P&L"), /USD/);
  assert.match(tile("Net P&L"), /open position \+26\.20 USD not included/, "the open position is said on the card");
  assert.match(tile("Max drawdown"), /equity incl\. open/, "the basis is on the tile");
  assert.match(document.querySelector("[data-curve-basis]")!.textContent ?? "",
    /ends 26\.20 USD above capital \+ closed net: a position still open at the last close/);
});

test("a curve that does not reconcile at the last exit is still reported", async () => {
  const bt = pineRun();
  bt.equityCurve = bt.equityCurve!.map((p) => (p.t === T0 + 5 * H ? { ...p, equity: 999 } : p));
  await openPage(bt, PINE_TRADES);
  assert.match(assertPresent(document.querySelector("[data-reconcile-failed]"), "the mismatch is shown").textContent ?? "",
    /Final equity — curve ends at 1020\.20; capital \+ net is 994\.00/);
  assertAbsent(within(allMetrics()).queryByRole("rowheader", { name: "Open position at the end (unrealized)" }), "nothing derived");
});

test("a run with no trades: no gain, no loss, no −0, no drawdown", async () => {
  const bt: Backtest = { ...pineRun(), strategyId: 3, resultProvenance: { accountCurrency: "USD" }, metrics: metrics(),
    equityCurve: [pt(T0, 1000), pt(T0 + H, 1000), pt(T0 + 2 * H, 1000)] };
  await openPage(bt, []);
  const net = screen.getByText("Net P&L").nextElementSibling!;
  assert.equal(net.querySelector(".text-up"), null, "zero is not drawn as a gain");
  assert.match(tile("Profitable trades"), /^Profitable trades—no trades$/, "no trades: no share");
  assert.match(tile("Max drawdown"), /0\.00%none/);
  assert.match(metricRow("Gross loss"), /^Gross loss0\.00 USD/, "not −0.00");
  assert.match(metricRow("Max drawdown (equity, incl. open)"), /none/);
  assertAbsent(document.querySelector("[data-reconcile-failed]"), "nothing to reconcile against");
});

test("the tester's list of trades exports the same CSV as Research", async () => {
  const bt: Backtest = { ...pineRun(), id: "tester-r22", strategyId: 3, params: {}, resultProvenance: { accountCurrency: "USD" } };
  server.routes.set("GET /api/backtests", () => [bt]);
  server.routes.set(`GET /api/backtests/${bt.id}`, () => bt);
  server.routes.set(`GET /api/backtests/${bt.id}/trades`, () => PINE_TRADES);
  const saved: { name: string; blob: Blob | null }[] = [];
  let lastBlob: Blob | null = null;
  const urlApi = URL as unknown as { createObjectURL: (b: Blob) => string; revokeObjectURL: (u: string) => void };
  const [origCreate, origRevoke, origClick] = [urlApi.createObjectURL, urlApi.revokeObjectURL, HTMLAnchorElement.prototype.click];
  urlApi.createObjectURL = (b: Blob) => { lastBlob = b; return "blob:fixture"; };
  urlApi.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) { saved.push({ name: this.download, blob: lastBlob }); };
  // R22-06: the tester's curves and All metrics are siblings keyed by the run — the same key twice (seen in the preview's console).
  const origError = console.error;
  const reactErrors: string[] = [];
  console.error = (...a: unknown[]) => { reactErrors.push(a.map(String).join(" ")); };
  try {
    render(
      <StrategyTester symbol={BTC} timeframe={"1h" as never} strategies={STRATEGIES} strategy={STRATEGIES[0]!}
        onStrategyChange={() => {}} onOpenSettings={() => {}} properties={DEFAULT_PROPERTIES}
        params={{}} requestedRange={null} onTrades={() => {}} onOpenTrade={() => {}} height={480} />,
    );
    await settle(6);
    assertPresent(document.querySelector("[data-tester-report]"), "setup: the run's report is shown");
    // R25: the workstation's Performance view holds every metric; List of trades the rows and the export.
    fireEvent.click(screen.getByRole("tab", { name: "Performance" }));
    assertPresent(document.querySelector("[data-metrics-table]"), "the run's full figures");
    assert.deepEqual(reactErrors.filter((e) => /same key/.test(e)), [], "no two siblings share a key");
    fireEvent.click(screen.getByRole("tab", { name: /^List of trades/ }));
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await settle();
    assert.equal(saved.length, 1, "one file is handed over");
    assert.match(saved[0]!.name, /-1h-trades-tester-.*\.csv$/);
    assert.match(await saved[0]!.blob!.text(), /^trade,side,entry_time_utc,exit_time_utc,/);
    assertPresent(screen.queryByText("Exported 2 trades."), "the export is acknowledged");
    assert.equal(server.calls.filter((c) => c.method === "POST").length, 0, "nothing was run");
  } finally {
    console.error = origError;
    urlApi.createObjectURL = origCreate;
    urlApi.revokeObjectURL = origRevoke;
    HTMLAnchorElement.prototype.click = origClick;
  }
});
