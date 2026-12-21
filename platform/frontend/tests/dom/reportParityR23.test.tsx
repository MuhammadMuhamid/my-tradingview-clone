/*
 * R23 D6 — the SAME stored run, reopened in the chart's Strategy Tester and on
 * the Research run page, reads the same: one head component (identity, the
 * key-performance strip, open position), the same curve basis and units, the
 * same trade rows and the same CSV export. Neither view queues a run.
 *
 * Also: the analytics families from the owner's references that the run's own
 * data supports (excursions, growth & decline, exposure) are in the shared
 * analysis, with honest small states when the data is not there.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathParamsContext, PathnameContext, SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import BacktestDetail from "@/app/research/[id]/page";
import { StrategyTester } from "@/components/tv/StrategyTester";
import { DEFAULT_PROPERTIES } from "@/components/tv/StrategySettingsModal";
import type { Backtest, BacktestMetrics, Strategy, Trade } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const DAY = 86_400_000;
const H = 3_600_000;
const T0 = Date.parse("2026-03-02T00:00:00Z");
const ID = "a1b2c3d4-2222-4333-8444-555566667777";
const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const STRATEGIES: Strategy[] = [{ id: 3, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null }];

function metrics(over: Partial<BacktestMetrics> = {}): BacktestMetrics {
  return {
    netProfit: 0, netProfitPct: 0, grossProfit: 0, grossLoss: 0, profitFactor: null, totalTrades: 0,
    winningTrades: 0, losingTrades: 0, winRatePct: 0, maxDrawdownPct: 0, avgTradePct: 0, avgBarsInTrade: 0,
    commissionPaid: 0, ...over,
  };
}
const leg = (n: number, pnl: number, cum: number, over: Partial<Trade> = {}): Trade => ({
  tradeNo: n, direction: "long", entryTime: T0 + n * DAY, entryPrice: 100, exitTime: T0 + n * DAY + 6 * H, exitPrice: 100 + pnl,
  qty: 1, pnl, pnlPct: pnl, exitReason: pnl > 0 ? "TP" : "SL", runUpPct: Math.max(pnl, 0) + 1, drawdownPct: Math.max(-pnl, 0) + 0.5,
  cumProfit: cum, ...over,
});
const TRADES: Trade[] = [leg(1, 4, 4), leg(2, -2, 2), leg(3, 3, 5), leg(4, -1, 4)];

const RUN: Backtest = {
  id: ID, strategyId: 3, configId: null, symbol: SOL, timeframe: "1d" as never,
  startTime: new Date(T0).toISOString(), endTime: new Date(T0 + 8 * DAY).toISOString(),
  params: {}, initialCapital: 1000, commissionPct: 0.6, slippageTicks: 2,
  status: "done", error: null,
  metrics: metrics({
    netProfit: 4, netProfitPct: 0.4, grossProfit: 7, grossLoss: 3, profitFactor: 7 / 3, totalTrades: 4,
    winningTrades: 2, losingTrades: 2, winRatePct: 50, maxDrawdownPct: 0.2,
    entries: 4, winningEntries: 2, losingEntries: 2, entryWinRatePct: 50, entryProfitFactor: 7 / 3,
  }),
  equityCurve: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({
    t: T0 + i * DAY, equity: 1000 + [0, 0, 4, 2, 5, 4, 4, 4, 4][i]!, drawdownPct: [0, 0, 0, 0.2, 0, 0.1, 0.1, 0.1, 0.1][i]!,
  })),
  holdoutFraction: null, segments: null, executionTruth: null, stressRunId: null,
  createdAt: "2026-03-11T00:00:00.000Z",
};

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

function serve(): void {
  server.setCandles(SOL, "1d", compactSeries(40, { intervalMs: DAY, endMs: T0 + 9 * DAY }));
  server.routes.set("GET /api/strategies", () => STRATEGIES);
  server.routes.set("GET /api/backtests", () => [RUN]);
  server.routes.set(`GET /api/backtests/${ID}`, () => RUN);
  server.routes.set(`GET /api/backtests/${ID}/trades`, () => TRADES);
}

/** What a reader compares across the two views. */
interface Reading { identity: string; tiles: string[]; basis: string; rows: number; csv: string }

const exported: string[] = [];
async function exportCsv(button: HTMLElement): Promise<string> {
  const before = exported.length;
  fireEvent.click(button);
  await settle(2);
  assert.equal(exported.length, before + 1, "the export produced a file");
  return exported.at(-1)!;
}
function stubDownload(): void {
  (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (b: Blob) => {
    void b.text().then((t) => exported.push(t));
    return "blob:test";
  };
  (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => {};
}

/*
 * R24: the shared report components — the settings list says what ran, the
 * headline strip the result. R25: the dock shows them as workstation views
 * (the headline always, the settings list on Properties); the figures are the
 * same components over the same run.
 */
function readIdentity(): string {
  return [...document.querySelectorAll("[data-run-settings-list] > div")]
    .map((d) => `${d.querySelector("dt")?.textContent} ${d.querySelector("dd")?.textContent}`).join(" · ");
}
function readTiles(): string[] {
  return [...screen.getByRole("region", { name: "Headline metrics" }).querySelectorAll("[data-metric-tile]")]
    .flatMap((el) => [...el.children].map((c) => (c.textContent ?? "").trim()));
}
function read(): Omit<Reading, "rows" | "csv"> {
  assert.ok(document.querySelector("[data-strategy-report]"), "the shared report is rendered");
  return { identity: readIdentity(), tiles: readTiles(), basis: document.querySelector("[data-curve-basis]")?.textContent ?? "" };
}

const tradeRows = (): number => document.querySelectorAll("[data-trade-table] tbody tr[data-trade-row]").length;

async function readResearch(): Promise<Reading> {
  render(<Route><BacktestDetail /></Route>);
  await settle(8);
  const r = read();
  fireEvent.click(within(screen.getByRole("group", { name: "Report view" })).getByRole("button", { name: /^List of trades/ }));
  await settle(2);
  const rows = tradeRows();
  const csv = await exportCsv(screen.getByRole("button", { name: "Export trades (CSV)" }));
  return { ...r, rows, csv };
}

async function readTester(): Promise<Reading> {
  render(
    <StrategyTester symbol={SOL} timeframe={"1d" as never} strategies={STRATEGIES} strategy={STRATEGIES[0]!}
      onStrategyChange={() => {}} onOpenSettings={() => {}} properties={DEFAULT_PROPERTIES}
      params={{}} requestedRange={null} onTrades={() => {}} onOpenTrade={() => {}} height={520} />,
  );
  await settle(8);
  // Overview: the headline strip and the curve; Properties: what ran; List of trades: the rows and the export.
  const tiles = readTiles();
  const basis = document.querySelector("[data-curve-basis]")?.textContent ?? "";
  fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
  await settle(1);
  const identity = readIdentity();
  fireEvent.click(screen.getByRole("tab", { name: /^List of trades/ }));
  await settle(2);
  const rows = tradeRows();
  const csv = await exportCsv(screen.getByRole("button", { name: "Export CSV" }));
  return { identity, tiles, basis, rows, csv };
}

test("the same stored run reads the same in the chart's tester and on the Research page, and neither re-runs it", async () => {
  stubDownload();
  serve();
  const page = await readResearch();
  cleanup();
  const dock = await readTester();

  assert.match(page.identity, /Strategy MA \+ R:R · Symbol SOLUSDT · Coinbase · Timeframe 1d · Window requested \(UTC\) 2026-03-02 → 2026-03-10/);
  assert.equal(dock.identity, page.identity, "identity: strategy, market and venue, interval, window, validation");
  assert.ok(page.tiles.length >= 8, `the cards were read (${page.tiles.length})`);
  assert.deepEqual(dock.tiles, page.tiles, "the key-performance strip: same labels, values and bases");
  assert.ok(page.tiles.includes("Net P&L"), "one label in both views (it was Net profit / Total P&L)");
  assert.ok(page.tiles.some((t) => /^50\.0%\s*2\/4$/.test(t)), "the profitable-trades share carries its denominator");
  assert.equal(dock.basis, page.basis, "the curve's basis note");
  assert.equal(dock.rows, TRADES.length);
  assert.equal(page.rows, TRADES.length);
  assert.equal(dock.csv, page.csv, "the same CSV export");
  assert.equal(server.calls.filter((c) => c.method === "POST").length, 0, "nothing was queued by opening either view");
});

test("the curve switches between money and % of capital, and the analysis has the reference families the run supports", async () => {
  serve();
  render(<Route><BacktestDetail /></Route>);
  await settle(8);
  const units = screen.getByRole("group", { name: "Units" });
  fireEvent.click(within(units).getByRole("button", { name: "%" }));
  await settle();
  assert.equal(document.querySelector("[data-unit]")!.getAttribute("data-unit"), "pct");
  assert.match(document.querySelector("[data-curve-basis]")!.textContent ?? "", /as % return on the initial capital/);

  fireEvent.click(screen.getByRole("tab", { name: "Excursions" }));
  assert.ok(document.querySelector("[data-excursion-chart]"), "per-entry run-up / adverse from the run's own trade rows");
  fireEvent.click(screen.getByRole("tab", { name: "Growth and decline" }));
  const declines = document.querySelector("[data-decline-periods]");
  assert.ok(declines, "decline periods from the stored curve");
  assert.equal(declines.querySelectorAll("tbody tr").length, 2, "two closes below a previous high (days 3 and 5–8)");
  fireEvent.click(screen.getByRole("tab", { name: "Exposure" }));
  assert.match(document.querySelector("[data-time-in-market]")!.textContent ?? "", /^\d+(\.\d)?% of the window$/);
  assert.match(document.body.textContent ?? "", /cash only — no margin, leverage, borrowing or funding/);
});

test("a run with no trades: neutral zero, no excursion or exposure figures invented", async () => {
  const empty: Backtest = { ...RUN, metrics: metrics(), equityCurve: [{ t: T0, equity: 1000, drawdownPct: 0 }, { t: T0 + 8 * DAY, equity: 1000, drawdownPct: 0 }] };
  server.routes.set("GET /api/strategies", () => STRATEGIES);
  server.routes.set(`GET /api/backtests/${ID}`, () => empty);
  server.routes.set(`GET /api/backtests/${ID}/trades`, () => []);
  render(<Route><BacktestDetail /></Route>);
  await settle(8);
  fireEvent.click(screen.getByRole("tab", { name: "Excursions" }));
  assert.match(document.body.textContent ?? "", /No closed trades — no excursions to show/);
  fireEvent.click(screen.getByRole("tab", { name: "Growth and decline" }));
  assert.match(document.body.textContent ?? "", /never closed below a previous high/);
  fireEvent.click(screen.getByRole("tab", { name: "Exposure" }));
  assert.match(document.body.textContent ?? "", /No closed trades — nothing was held/);
});

test("review HIGH / recheck M: a leg with an impossible stored excursion is withheld, the run's other legs still shown", async () => {
  // A +4% winner whose stored run-up is 0.5%: recorded before the engine counted the exit bar.
  const bad = TRADES.map((t, i) => (i === 0 ? { ...t, runUpPct: 0.5 } : t));
  serve();
  server.routes.set(`GET /api/backtests/${ID}/trades`, () => bad);
  render(<Route><BacktestDetail /></Route>);
  await settle(8);
  fireEvent.click(screen.getByRole("tab", { name: "Excursions" }));
  assert.match(document.querySelector("[data-excursions-unreliable]")?.textContent ?? "", /^1 of 4 entries are left out/);
  assert.ok(document.querySelector("[data-excursion-chart]"), "the reliable entries are still drawn");
  assert.equal(document.querySelectorAll("[data-excursion-chart] > div").length, 3);
  fireEvent.click(within(screen.getByRole("group", { name: "Report view" })).getByRole("button", { name: /^List of trades/ }));
  await settle(2);
  const cells = [...document.querySelectorAll("[data-excursion-cell]")].map((c) => c.textContent?.trim());
  assert.deepEqual(cells.slice(0, 2), ["—", "—"], "the offending trade prints no excursion");
  assert.ok(cells.slice(2).every((c) => c !== "—"), "the others keep theirs");

  // Every leg impossible: the family is withheld for the run, said once.
  cleanup();
  server.routes.set(`GET /api/backtests/${ID}/trades`, () => TRADES.map((t) => ({ ...t, runUpPct: 0, drawdownPct: 0 })));
  render(<Route><BacktestDetail /></Route>);
  await settle(8);
  fireEvent.click(screen.getByRole("tab", { name: "Excursions" }));
  assert.match(document.querySelector("[data-excursions-unreliable]")?.textContent ?? "", /^Run-up and adverse moves were not reliably recorded for this run/);
  assert.equal(document.querySelector("[data-excursion-chart]"), null);
});

test("review LOW: while a run's trade rows load, the analysis says so instead of 'no trades'", async () => {
  serve();
  server.routes.set(`GET /api/backtests/${ID}/trades`, () => new Promise(() => {}));
  render(<Route><BacktestDetail /></Route>);
  await settle(8);
  fireEvent.click(screen.getByRole("tab", { name: "Exposure" }));
  assert.match(document.body.textContent ?? "", /The run recorded 4 trades; their rows have not loaded yet/);
});
