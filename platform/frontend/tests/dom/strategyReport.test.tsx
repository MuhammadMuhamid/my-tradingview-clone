/*
 * R20-03A — the strategy report on a stored run, in Research and in the
 * chart's Strategy Tester: one set of components over one derivation module.
 *
 * Covered: an OLD result without the newer fields still renders; a native run
 * shows its derived figures (breakevens, closed-trade drawdown, periodic and
 * time patterns, realized P&L, buy & hold on request); insufficient samples
 * say so; figures that do not reconcile are said; a Pine-search run with no
 * registered strategy renders; the tester reads the run as recorded and says
 * when the chart's settings differ, without re-running anything.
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

const DAY = 86_400_000;
const H = 3_600_000;
const T0 = Date.parse("2026-01-05T00:00:00Z");
const ID = "5e1a2b3c-1111-4222-8333-444455556666";
const STRATEGIES: Strategy[] = [{ id: 3, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null }];

function metrics(over: Partial<BacktestMetrics> = {}): BacktestMetrics {
  return {
    netProfit: 0, netProfitPct: 0, grossProfit: 0, grossLoss: 0, profitFactor: null, totalTrades: 0,
    winningTrades: 0, losingTrades: 0, winRatePct: 0, maxDrawdownPct: 0, avgTradePct: 0, avgBarsInTrade: 0,
    commissionPaid: 0, ...over,
  };
}

function leg(n: number, pnl: number, over: Partial<Trade> = {}): Trade {
  const entry = T0 + n * DAY;
  return {
    tradeNo: n, direction: "long", entryTime: entry, entryPrice: 100, exitTime: entry + 5 * H, exitPrice: 100 + pnl,
    qty: 1, pnl, pnlPct: pnl, exitReason: pnl > 0 ? "TP" : pnl < 0 ? "SL" : "Signal", runUpPct: 2, drawdownPct: 1,
    cumProfit: null, ...over,
  };
}

/** Three wins, one exactly-zero entry, two losses: net +6. */
const TRADES: Trade[] = (() => {
  const pnls = [4, 3, 0, -2, -1, 2];
  let cum = 0;
  return pnls.map((p, i) => { cum += p; return leg(i + 1, p, { cumProfit: cum }); });
})();

function run(over: Partial<Backtest> = {}): Backtest {
  return {
    id: ID, strategyId: 3, configId: null, symbol: "SOLUSDT", timeframe: "1h",
    startTime: new Date(T0).toISOString(), endTime: new Date(T0 + 10 * DAY).toISOString(),
    params: {}, initialCapital: 1000, commissionPct: 0, slippageTicks: 0,
    status: "done", error: null,
    metrics: metrics({
      netProfit: 6, netProfitPct: 0.6, grossProfit: 9, grossLoss: 3, profitFactor: 3, totalTrades: 6,
      winningTrades: 3, losingTrades: 3, winRatePct: 50, maxDrawdownPct: 0.3,
      entries: 6, winningEntries: 3, losingEntries: 3, entryWinRatePct: 50, entryProfitFactor: 3,
    }),
    equityCurve: Array.from({ length: 11 }, (_, i) => ({ t: T0 + i * DAY, equity: 1000 + Math.min(i, 6), drawdownPct: i === 4 ? 0.3 : 0 })),
    holdoutFraction: null, segments: null, executionTruth: null, stressRunId: null,
    createdAt: "2026-01-16T00:00:00.000Z",
    ...over,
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

function serve(bt: Backtest, trades: Trade[]): void {
  server.routes.set("GET /api/strategies", () => STRATEGIES);
  server.routes.set("GET /api/backtests", () => [bt]);
  server.routes.set(`GET /api/backtests/${bt.id}`, () => bt);
  server.routes.set(`GET /api/backtests/${bt.id}/trades`, () => trades);
}

async function openPage(bt: Backtest, trades: Trade[]): Promise<void> {
  server.setCandles("SOLUSDT", "1h", compactSeries(300, { intervalMs: H, endMs: T0 + 10 * DAY }));
  serve(bt, trades);
  render(<Route><BacktestDetail /></Route>);
  await settle(6);
}

const allMetrics = (): HTMLElement => document.querySelector<HTMLElement>("[data-all-metrics]")!;
const metricRow = (label: string): string =>
  within(allMetrics()).getByRole("rowheader", { name: label }).parentElement!.textContent ?? "";

test("an old result without entry figures, curve or trade rows still renders, with honest empties", async () => {
  await openPage(run({
    metrics: metrics({ netProfit: 12, netProfitPct: 1.2, totalTrades: 3, winningTrades: 2, losingTrades: 1, winRatePct: 66.7, profitFactor: 2 }),
    equityCurve: null, resultProvenance: null,
  }), []);
  // R24: the headline is four cards; an old run's trade figures are still said in legs.
  assert.match(screen.getByText("Profitable trades").parentElement!.textContent ?? "", /legs/, "an old headline stays in legs");
  assertPresent(screen.queryByText("No equity data"), "no curve is said, not drawn");
  assertPresent(allMetrics(), "All metrics is there for an old run too");
  assert.match(metricRow("Annualized return"), /not meaningful under 365 days/);
  fireEvent.click(screen.getByRole("tab", { name: "Streaks" }));
  assertPresent(screen.queryByText("A streak needs at least two closed entries."), "no trade rows: no streak invented");
  assertAbsent(document.querySelector("[data-reconcile-failed]"), "nothing is reconciled against rows that are absent");
});

test("a native run: breakevens said, both drawdowns named, periodic and time patterns in UTC", async () => {
  await openPage(run(), TRADES);
  const winTile = screen.getByText("Profitable trades").parentElement!;
  assert.match(winTile.textContent ?? "", /3W \/ 2L \/ 1BE entries/, "the exactly-zero entry is a breakeven, not a loss");
  assert.match(metricRow("Wins / losses / breakevens"), /3 \/ 2 \/ 1/);
  assert.match(metricRow("Max drawdown (closed trades only)"), /−0\.30% · 3\.00 USDT/, "realized peak 1007 → 1004");
  assert.match(metricRow("Max drawdown (equity, incl. open)"), /−0\.30%/);
  assert.match(metricRow("Net P&L (closed)"), /6\.00 USDT/);
  assertAbsent(document.querySelector("[data-reconcile-failed]"), "rows, curve and totals agree");

  fireEvent.click(screen.getByRole("tab", { name: "Periodical" }));
  const panel = screen.getByRole("tabpanel", { name: "Periodical" });
  assert.equal(within(panel).getByRole("button", { name: "Daily" }).getAttribute("aria-pressed"), "true");
  assertPresent(within(panel).queryByText("Period (UTC)"), "the zone is named");
  assert.ok(within(panel).getAllByText("no exits").length > 0, "a day with no exit is listed as such, not as a result");

  fireEvent.click(screen.getByRole("tab", { name: "Time patterns" }));
  assertPresent(screen.queryByText("Day (UTC, entry)"), "bucket, zone and basis are named");
  fireEvent.click(screen.getByRole("tab", { name: "Breakdown" }));
  assertPresent(screen.queryByText(/Long only: every entry/), "a long-only run has no side table");
  assertPresent(screen.queryByText("6 closed entries — a handful of outcomes, not a pattern."), "small sample said");
});

test("the curve switches to realized P&L, and buy & hold is drawn only when asked", async () => {
  await openPage(run(), TRADES);
  const chart = (): Element => document.querySelector("[data-view]")!;
  assert.equal(chart().getAttribute("data-benchmark"), null);
  fireEvent.click(screen.getByRole("button", { name: "Cumulative P&L" }));
  await settle();
  assert.equal(chart().getAttribute("data-view"), "realized");
  assert.match(document.querySelector("[data-curve-basis]")!.textContent ?? "", /closed legs, net of costs, a step at each exit/);
  fireEvent.click(screen.getByRole("button", { name: "Equity" }));
  const calls = server.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Buy & hold" }));
  await settle(4);
  assert.equal(chart().getAttribute("data-benchmark"), "shown");
  assert.match(document.querySelector("[data-benchmark-note]")!.textContent ?? "", /same capital bought at the first bar's open/);
  assert.equal(server.calls.slice(calls).filter((c) => c.method === "POST").length, 0, "nothing is re-run to compare");
});

test("trade rows that do not add up to the stored total are said on the report", async () => {
  await openPage(run(), TRADES.slice(0, 4));
  const notice = assertPresent(document.querySelector("[data-reconcile-failed]"), "the mismatch is shown");
  assert.match(notice.textContent ?? "", /Closed trade rows — 4 closed rows; the run recorded 6/);
});

test("a Pine search run without a registered strategy renders its report", async () => {
  await openPage(run({ strategyId: null as never, configId: "pine-combo" }), TRADES);
  assertPresent(allMetrics(), "the report renders");
  assertPresent(screen.queryByRole("tab", { name: "Distribution" }), "and its analysis");
});

test("the tester reads the run as recorded: compact report, analysis, settings that differ, a jump to the chart", async () => {
  const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
  const bt = run({ id: "tester-0001", symbol: SOL, timeframe: "1d" as never, strategyId: 3,
    startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-15T23:59:59.000Z", params: { rrRatio: 2 } });
  server.routes.set("GET /api/backtests", () => [bt]);
  server.routes.set(`GET /api/backtests/${bt.id}`, () => bt);
  server.routes.set(`GET /api/backtests/${bt.id}/trades`, () => TRADES);
  const jumps: number[] = [];
  render(
    <StrategyTester symbol={SOL} timeframe={"1d" as never} strategies={STRATEGIES} strategy={STRATEGIES[0]!}
      onStrategyChange={() => {}} onOpenSettings={() => {}} properties={DEFAULT_PROPERTIES}
      params={{ rrRatio: 3 }} requestedRange={null} onTrades={() => {}} onOpenTrade={() => {}}
      height={480} onJumpTo={(t) => jumps.push(t)} />,
  );
  await settle(6);
  assertPresent(screen.queryByText("Net P&L"), "the compact headline");
  fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
  assert.match(document.querySelector("[data-run-settings-list]")?.textContent ?? "", /Initial capital.*Commission.*Slippage/,
    "the run's own capital, sizing, fees and slippage");
  fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
  assertPresent(document.querySelector("[data-settings-differ]"), "rrRatio 3 on the chart, 2 on the run: said, not re-run");
  assert.equal(server.calls.filter((c) => c.method === "POST").length, 0, "nothing was queued");

  // R25: the workstation — Performance, Trades analysis, List of trades and Properties are views of the same run.
  fireEvent.click(screen.getByRole("tab", { name: "Performance" }));
  assertPresent(document.querySelector("[data-performance-analysis]"), "its performance analysis");
  assertPresent(document.querySelector("[data-metrics-table]"), "every metric");
  fireEvent.click(screen.getByRole("tab", { name: "Trades analysis" }));
  assertPresent(document.querySelector("[data-trades-analysis]"), "the same analysis as Research");
  assertPresent(document.querySelector('[data-analysis="distribution"]'), "distribution, streaks, time and excursions side by side");

  fireEvent.click(screen.getByRole("tab", { name: /^List of trades/ }));
  assertAbsent(screen.queryByRole("columnheader", { name: "Side" }), "a long-only run carries no side column");
  fireEvent.click(document.querySelector('[data-trade-row="2"]')!);
  assertPresent(document.querySelector('[data-trade-inspector="2"]'), "a selected trade is inspected");
  fireEvent.click(screen.getByRole("button", { name: "Show on chart" }));
  assert.deepEqual(jumps, [TRADES[1]!.entryTime]);
});

test("REVIEW M1: periods and the realized curve follow the bars that ran, not a longer request", async () => {
  const requestedStart = T0 - 400 * DAY;
  await openPage(run({
    startTime: new Date(requestedStart).toISOString(),
    executionTruth: {
      requested: { startMs: requestedStart, endMs: T0 + 10 * DAY },
      covered: { startMs: T0, endMs: T0 + 10 * DAY },
      barsProcessed: 240, sizing: { mode: "fixed_cash", value: 100 }, fillTiming: "next_bar_open",
    },
  }), TRADES);
  assert.match(metricRow("Annualized return"), /not meaningful under 365 days \(bars covered: 10 days\)/,
    "410 requested days are not used to annualize 10 days of bars");
  fireEvent.click(screen.getByRole("tab", { name: "Periodical" }));
  const panel = screen.getByRole("tabpanel", { name: "Periodical" });
  assert.equal(within(panel).getByRole("button", { name: "Daily" }).getAttribute("aria-pressed"), "true",
    "the period follows a 10-day covered span");
  // R24: the period is both a bar label and a table row.
  assert.ok(within(panel).queryAllByText("2026-01-05").length > 0, "the first row is the first covered day");
  assertAbsent(within(panel).queryByText("2024-12-01"), "no rows before data existed");
});

test("REVIEW M2: a stored curve without lows claims no drawdown amount", async () => {
  const curve = Array.from({ length: 11 }, (_, i) => ({ t: T0 + i * DAY, equity: 1000 + Math.min(i, 6), drawdownPct: i === 4 ? 0.3 : 0 }));
  await openPage(run({ equityCurve: curve }), TRADES);
  const tile = screen.getByText("Max drawdown").parentElement!;
  assert.doesNotMatch(tile.textContent ?? "", /USDT/, "no low on record: the trough, and the amount, are unknown");
  // Recheck: equity came back (1004 → 1006), so "not recovered" would be false; with no lows on record it is unknown.
  assert.match(document.body.textContent ?? "", /peak and recovery not on record for this run/);
  assert.doesNotMatch(document.body.textContent ?? "", /not recovered by the end/);
  const withLow = curve.map((p, i) => (i === 4 ? { ...p, low: 1004 * (1 - 0.003) } : p));
  resetBrowser();
  await openPage(run({ equityCurve: withLow as never }), TRADES);
  assert.match(screen.getByText("Max drawdown").parentElement!.textContent ?? "", /3\.01.*USDT/, "with the low stored, the exact amount");
});
