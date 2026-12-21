/**
 * R24 E/F — the owner's empty Strategies catalogue, and a strategy picked
 * there reaching the Strategy Tester.
 *
 *  - BUILT-IN → Strategies lists the server-engine strategies and the built-in
 *    Pine strategies (`owned: false` from `/api/pine`); "My scripts" lists the
 *    account's own scripts only; a built-in Pine indicator that duplicates a
 *    native study by name is not listed twice;
 *  - loading, failed and truly empty libraries each say so;
 *  - picking a strategy selects it in the tester (never runs); a Pine
 *    strategy runs on Run through `/api/pine/run` and is read by the shared
 *    report, said to be unstored, with no Research link.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { assertAbsent, assertPresent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { IndicatorBrowser } from "@/components/tv/IndicatorBrowser";
import { StrategyTester } from "@/components/tv/StrategyTester";
import { DEFAULT_PROPERTIES } from "@/components/tv/StrategySettingsModal";
import type { PineScript } from "@/lib/api";
import type { Strategy, Trade } from "@/lib/types";
import type { TesterPick } from "@/lib/scriptCatalogue";

beforeEach(resetBrowser);
after(closeBrowser);

const BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const ENGINE: Strategy[] = [{ id: 1, key: "ma_rr_v9", name: "MA + R:R Strategy", description: null, pineSource: null }];
const lib = (id: string, name: string, kind: "indicator" | "strategy", owned: boolean): PineScript => ({
  id, name, kind, owned, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
  source: `//@version=5\n${kind}("${name}")\nplot(close)`,
});
const LIBRARY = [
  lib("p-macd", "MACD Crossover Strategy", "strategy", false),
  lib("p-ema", "EMA Crossover Strategy", "strategy", false),
  lib("p-bb", "Bollinger Bands", "indicator", false),
  lib("p-ut", "UT Bot Alerts", "indicator", false),
  lib("mine", "My MA cross", "strategy", true),
];

function browser(picks: TesterPick[], added: string[] = []) {
  const indicators = { list: [], add: (s: { name: string }) => { added.push(s.name); } } as never;
  const nativeStudies = { list: [], add: () => "x" } as never;
  return (
    <IndicatorBrowser open onClose={() => {}} symbol={BTC} interval={"1h" as never}
      indicators={indicators} nativeStudies={nativeStudies} onOpenInEditor={() => {}}
      serverStrategies={ENGINE} onTestStrategy={(p) => { picks.push(p); }} />
  );
}

const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Indicators"] button[title]')]
  .map((b) => b.textContent?.trim() ?? "");

test("BUILT-IN → Strategies lists the engine's and the built-in Pine strategies; My scripts is the account's own", async () => {
  server.routes.set("GET /api/pine", () => LIBRARY);
  for (const s of LIBRARY) server.routes.set(`GET /api/pine/${s.id}`, () => s);
  const picks: TesterPick[] = [];
  const added: string[] = [];
  render(browser(picks, added));
  await settle(4);

  fireEvent.click(screen.getByRole("tab", { name: "Strategies" }));
  const catalogue = assertPresent(document.querySelector("[data-strategy-catalogue]"), "the strategies catalogue");
  const text = catalogue.textContent ?? "";
  for (const name of ["MA + R:R Strategy", "MACD Crossover Strategy", "EMA Crossover Strategy"]) {
    assert.match(text, new RegExp(name.replace(/[+]/g, "\\+")), `${name} is listed`);
  }
  assert.doesNotMatch(text, /My MA cross/, "the account's own strategy is not a built-in");
  assertAbsent(document.querySelector("[data-catalogue-empty]"), "not empty");

  // Indicators: the native Bollinger Bands once; the Pine twin is not a second row of that name.
  fireEvent.click(screen.getByRole("tab", { name: "Indicators" }));
  const names = rows();
  assert.equal(names.filter((n) => n === "Bollinger Bands").length, 1, "one Bollinger Bands row");
  assert.ok(names.includes("UT Bot Alerts"), "a built-in Pine indicator with no native twin is listed");

  fireEvent.click(within(screen.getByRole("navigation", { name: "Indicator library" })).getByRole("button", { name: "My scripts" }));
  fireEvent.click(screen.getByRole("tab", { name: "Strategies" }));
  const mine = rows();
  assert.deepEqual(mine.filter((n) => /Strategy|cross/i.test(n)), ["My MA cross"], "My scripts: the account's own only");

  // Picking: an engine strategy selects it in the tester; a Pine strategy is added and selected.
  fireEvent.click(within(screen.getByRole("navigation", { name: "Indicator library" })).getByRole("button", { name: "Technicals" }));
  fireEvent.click(screen.getByRole("tab", { name: "Strategies" }));
  fireEvent.click(screen.getByRole("button", { name: "MA + R:R Strategy" }));
  fireEvent.click(screen.getByRole("button", { name: "MACD Crossover Strategy" }));
  await settle(3);
  assert.deepEqual(picks, [{ kind: "native", key: "ma_rr_v9" }, { kind: "pine", id: "p-macd" }]);
  assert.deepEqual(added, ["MACD Crossover Strategy"], "the Pine strategy's trades are marked on the chart");
  assert.equal(server.calls.filter((c) => c.method === "POST").length, 0, "picking never runs a backtest");
});

test("the library's loading, failure and true-empty states are said, never an empty list", async () => {
  let release: (() => void) | null = null;
  server.routes.set("GET /api/pine", () => new Promise((resolve) => { release = () => resolve(new Response("boom", { status: 500 })); }));
  render(browser([]));
  await settle(2);
  fireEvent.click(screen.getByRole("tab", { name: "Strategies" }));
  assertPresent(document.querySelector('[data-library-state="loading"]'), "loading is said");
  release!();
  await settle(4);
  assertPresent(document.querySelector('[data-library-state="error"]'), "a failure is said");
  server.routes.set("GET /api/pine", () => LIBRARY);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle(4);
  assertAbsent(document.querySelector("[data-library-state]"), "the retry loaded the library");
  assert.match(document.querySelector("[data-strategy-catalogue]")?.textContent ?? "", /MACD Crossover Strategy/);
});

test("an installation with no strategies says so", async () => {
  server.routes.set("GET /api/pine", () => []);
  render(
    <IndicatorBrowser open onClose={() => {}} symbol={BTC} interval={"1h" as never}
      indicators={{ list: [], add: () => {} } as never} nativeStudies={{ list: [], add: () => "x" } as never}
      onOpenInEditor={() => {}} serverStrategies={[]} onTestStrategy={() => {}} />,
  );
  await settle(4);
  fireEvent.click(screen.getByRole("tab", { name: "Strategies" }));
  assert.match(assertPresent(document.querySelector("[data-catalogue-empty]"), "the empty line").textContent ?? "",
    /No strategies are installed on this server/);
});

test("a Pine strategy picked for the tester runs only on Run, on the Pine engine, and is read by the shared report", async () => {
  server.routes.set("GET /api/pine", () => LIBRARY);
  server.routes.set("GET /api/pine/p-macd", () => LIBRARY[0]);
  server.routes.set("GET /api/backtests", () => []);
  const T0 = Date.parse("2026-11-01T00:00:00Z");
  const trades: Trade[] = [{
    entryTime: T0 + 3_600_000, exitTime: T0 + 7_200_000, entryPrice: 100, exitPrice: 99, qty: 1, pnl: -1.2, pnlPct: -1.2,
    exitReason: "Close", direction: "long", commission: 0.2,
  } as unknown as Trade];
  let body: Record<string, unknown> | null = null;
  server.routes.set("POST /api/pine/run", (b) => {
    body = b as Record<string, unknown>;
    return {
      ok: true, errors: [], meta: { kind: "strategy", inputs: [] },
      metrics: { netProfit: -1.2, netProfitPct: -0.12, grossProfit: 0, grossLoss: 1.2, profitFactor: 0, totalTrades: 1,
        winningTrades: 0, losingTrades: 1, winRatePct: 0, maxDrawdownPct: 0.2, avgTradePct: -1.2, avgBarsInTrade: 1, commissionPaid: 0.2 },
      equityCurve: [{ t: T0, equity: 1000, drawdownPct: 0 }, { t: T0 + 7_200_000, equity: 998.8, drawdownPct: 0.12 }],
      trades,
      strategySettings: { initialCapital: 1000, qtyType: "percent_of_equity", qtyValue: 100, commissionType: "percent",
        commissionValue: 0.6, slippageTicks: 2, processOrdersOnClose: false },
      market: { accountCurrency: "USD", venueLabel: "Coinbase", providerLabel: "Coinbase Exchange" },
    };
  });
  const shown: Trade[][] = [];
  render(
    <StrategyTester symbol={BTC} timeframe={"1h" as never} strategies={ENGINE} strategy={ENGINE[0]!}
      onStrategyChange={() => {}} onOpenSettings={() => {}} properties={DEFAULT_PROPERTIES} params={{}}
      requestedRange={null} onTrades={(t) => { shown.push(t); }} onOpenTrade={() => {}} height={480}
      pickRequest={{ pick: { kind: "pine", id: "p-macd" }, nonce: 1 }} />,
  );
  await settle(5);
  assert.equal((screen.getByRole("combobox", { name: "Strategy" }) as HTMLSelectElement).value, "pine:p-macd");
  assertPresent(document.querySelector('[data-tester-state="empty"]'), "no run yet, said with the planned run");
  assert.equal(server.calls.filter((c) => c.method === "POST").length, 0, "selecting never runs");

  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle(6);
  assert.ok(body, "the Pine engine was asked");
  assert.equal(body!["symbol"], BTC);
  for (const key of ["initialCapital", "commissionPct", "slippageTicks", "qtyPctEquity", "qtyCash"]) {
    assert.equal(key in body!, false, `${key}: unchanged properties leave the script's strategy() declaration in force`);
  }
  assertPresent(document.querySelector("[data-tester-report]"), "the shared report");
  // R24: the report's settings list names what ran (R25: on the Properties view; the identity bar's chip says it too).
  fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
  assert.match(document.querySelector("[data-run-settings-list]")?.textContent ?? "", /Pine: MACD Crossover Strategy/);
  assertPresent(document.querySelector("[data-chart-run]"), "said to be not stored");
  assertAbsent(document.querySelector("[data-open-in-research]"), "no Research link for a run the server does not hold");
  assert.deepEqual(shown.at(-1), trades, "its trades are marked on the chart");
  assert.match(document.querySelector("[data-run-settings-list]")?.textContent ?? "", /None: a chart run is one window, not split/);
});
