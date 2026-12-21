/**
 * R26 owner report: "even with no indicators or strategies deployed, I see
 * arrows on my chart".
 *
 * Reproduced on the preview (user account, Coinbase BTC/USD 1h): the chart
 * page mounts the Strategy Tester hidden, the tester reattaches the newest
 * STORED run of the layout's strategy for this market and interval
 * (OWNER17:BT-03), and hands its trades to the chart — which drew them as
 * BUY/exit arrows with no legend item naming them, because the page's
 * `renderPane` held a stale `testerLabel` (missing from its dependencies) and
 * `ChartPane` fell back to drawing the tester's trades without a label.
 *
 * Now: a run's trades are drawn only once the user has opened the Strategy
 * Tester (or run it), always under the "Tester: …" legend item, which hides
 * and shows them per pane (a chart setting, saved with the layout).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import type { Backtest, Trade } from "@/lib/types";

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(600));
});
after(closeBrowser);

const STRATEGY = { id: 7, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null };
const DAY = 86_400_000;
const METRICS = {
  netProfit: 0, netProfitPct: 0, grossProfit: 1, grossLoss: -1, profitFactor: 1,
  totalTrades: 2, winningTrades: 1, losingTrades: 1, winRatePct: 50, maxDrawdownPct: 1,
  avgTradePct: 0, avgBarsInTrade: 4, commissionPaid: 0, openTrade: null,
};

function storedRun(symbol: string, timeframe: string): Backtest {
  return {
    id: `run-${timeframe}`, strategyId: STRATEGY.id, configId: null, symbol, timeframe: timeframe as never,
    startTime: new Date(Date.now() - 30 * DAY).toISOString(), endTime: new Date().toISOString(),
    params: {}, initialCapital: 10_000, commissionPct: 0.1, slippageTicks: 0,
    status: "done", error: null, metrics: METRICS as never,
    equityCurve: null, holdoutFraction: null, segments: null, executionTruth: null, stressRunId: null,
    createdAt: new Date(Date.now() - DAY).toISOString(),
  } as Backtest;
}

const trades: Trade[] = [1, 2].map((n) => ({
  tradeNo: n, direction: "long", entryTime: Date.now() - (n + 1) * DAY, entryPrice: 100,
  exitTime: Date.now() - n * DAY, exitPrice: n === 1 ? 101 : 99, qty: 1, pnl: n === 1 ? 1 : -1,
  pnlPct: n === 1 ? 1 : -1, exitReason: n === 1 ? "TP" : "SL", runUpPct: 1, drawdownPct: -1, cumProfit: 0,
}));

/** The server holds a finished run of the layout's strategy for whatever market and interval is asked. */
function storedHistory(): void {
  server.routes.set("GET /api/strategies", () => [STRATEGY]);
  server.routes.set("GET /api/backtests", (_b, url) => {
    const symbol = url.searchParams.get("symbol") ?? "BTCUSDT";
    return ["1m", "5m", "15m", "30m", "1h", "4h", "1d"].map((tf) => storedRun(symbol, tf));
  });
  for (const tf of ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]) {
    server.routes.set(`GET /api/backtests/run-${tf}/trades`, () => trades);
  }
}

/** How many strategy trades the pane's chart is drawing (`CandleChart`'s own count). */
const drawnTrades = (container: HTMLElement): number => Number(
  container.querySelector("[data-trade-marks]")?.getAttribute("data-trade-marks") ?? "NaN");
const testerChip = (container: HTMLElement): HTMLElement | null =>
  container.querySelector<HTMLElement>("[data-tester-legend]");

/** Open the closed dock from ⋯ and show the Strategy Tester, as a person does. */
async function openTester(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "More controls" }));
  await settle();
  const row = document.querySelector<HTMLElement>("[data-workstation-row]");
  assert.ok(row, "the ⋯ menu carries no workstation row");
  fireEvent.click(row);
  await settle(3);
  const tab = screen.getByRole("tab", { name: "Strategy Tester" });
  if (tab.getAttribute("aria-selected") !== "true") fireEvent.click(tab);
  await settle(8);
}

test("a stored backtest is not drawn on a chart where the user never opened the Strategy Tester", async () => {
  storedHistory();
  const chart = await mountChart();
  await settle(8);
  assert.equal(drawnTrades(chart.container), 0,
    "the chart draws a stored run's trade arrows although nothing was added or opened");
});

test("opened, the tester's run is drawn under a named legend item that hides and shows it", async () => {
  storedHistory();
  const chart = await mountChart();
  await settle(4);
  await openTester();
  assert.ok(drawnTrades(chart.container) > 0, "the opened tester's run is not drawn");
  const chip = testerChip(chart.container);
  assert.ok(chip, "trades are drawn with no legend item naming where they came from");
  assert.match(chip.textContent ?? "", /Tester: MA \+ R:R/);
  assert.match(chip.textContent ?? "", /backtest/i, "the item does not say these are backtest trades, not executions");

  const hide = chip.querySelector<HTMLButtonElement>('button[aria-label^="Hide"]');
  assert.ok(hide, "the legend item has no control to take the marks off the chart");
  fireEvent.click(hide);
  await settle(4);
  assert.equal(drawnTrades(chart.container), 0, "hiding did not take the marks off");
  const show = testerChip(chart.container)?.querySelector<HTMLButtonElement>('button[aria-label^="Show"]');
  assert.ok(show, "a hidden run has no way back from its legend item");
  fireEvent.click(show);
  await settle(4);
  assert.ok(drawnTrades(chart.container) > 0, "showing did not bring the marks back");
});
