/*
 * RES-01 — one Research entry: the task tabs, the visible defaults, Optimize's
 * honest states, and X-11's interrupted / cancel wording, mounted as the page
 * against the fixture origin.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathParamsContext, PathnameContext, SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { assertPresent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import ResearchPage from "@/app/research/page";
import { resetSessionForTests } from "@/lib/session";
import { Nav } from "@/components/Nav";
import { replaceSearch } from "@/lib/locationSearch";
import { fmtDate } from "@/lib/format";
import type { Backtest, Strategy } from "@/lib/types";

beforeEach(() => { resetBrowser(); resetSessionForTests(); window.history.replaceState(null, "", "/research"); });
after(closeBrowser);

const ROUTER = { push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {}, forward: () => {}, refresh: () => {}, hmrRefresh: () => {} };
function Route({ children }: { children: ReactNode }) {
  return (
    <AppRouterContext.Provider value={ROUTER as never}>
      <PathnameContext.Provider value="/research">
        <PathParamsContext.Provider value={{}}>
          <SearchParamsContext.Provider value={new URLSearchParams() as never}><Nav />{children}</SearchParamsContext.Provider>
        </PathParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

/*
 * R25: Research's five tasks are the top bar's tabs (Nav's "This page" strip), as every section's are;
 * the page itself no longer draws a second strip. These read and click that strip.
 */
const taskStrip = () => screen.getByRole("navigation", { name: "This page" });
const taskTabs = () => within(taskStrip()).getAllByRole("link");
const taskTab = (name: string | RegExp) => within(taskStrip()).getByRole("link", { name });

const STRATEGIES: Strategy[] = [
  { id: 1, key: "ma_rr_v9", name: "MA + R:R v9", description: null, pineSource: null },
  { id: 5, key: "msb_st", name: "MSB + Supertrend", description: null, pineSource: null },
];

function row(over: Partial<Backtest> & Record<string, unknown> = {}): Backtest {
  return {
    id: "8f6d2c1e-3b4a-4f5e-9a7b-1c2d3e4f5a6b", strategyId: 1, configId: null, symbol: "SOLUSDT", timeframe: "1h",
    startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-02-01T00:00:00.000Z", params: {},
    initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, status: "done", error: null, metrics: null,
    equityCurve: [], holdoutFraction: 0.2, segments: null, executionTruth: null, stressRunId: null,
    engineFingerprint: null, semanticsStatus: "reproducible", resultProvenance: null,
    createdAt: "2026-09-02T08:15:00.000Z", ...over,
  } as Backtest;
}

function serve(rows: Backtest[] = []): void {
  server.routes.set("GET /api/strategies", () => STRATEGIES);
  server.routes.set("GET /api/backtests", () => rows);
  server.routes.set("GET /api/stress/runs", () => []);
  server.routes.set("GET /api/optimizer/runs", () => ({ runs: [] }));
  server.routes.set("GET /api/optimizer/trees", () => ({ trees: [] }));
  // RESBT-01: the server lists the markets it can read and each venue's fee; the forms charge from it.
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "reachable", sentence: null, detail: null, checkedAt: "" },
    suggestions: [], defaultMarket: null,
    fees: { BINANCE: { venueId: "BINANCE", takerPct: 0.1, basis: "Binance Spot regular-user taker", source: "https://www.binance.com/en/fee/schedule", checked: "2026-12-15" },
      COINBASE: { venueId: "COINBASE", takerPct: 0.6, basis: "Coinbase Exchange $0–10K tier taker", source: "https://help.coinbase.com/en/exchange/trading-and-funding/exchange-fees", checked: "2026-12-15" },
      OANDA: { venueId: "OANDA", takerPct: 0, basis: "OANDA standard account: no commission", source: "https://www.oanda.com/", checked: "2026-12-16" } },
  }));
  server.routes.set("POST /api/optimizer/runs/preview", () => ({
    commissionPct: 0.1,
    gridSize: 6, total: 6, sampled: false, seed: null, barsPerRun: 2160, budget: 50, maxBudget: 200,
    feedBarsPerRun: 18_000, feedBarsTotal: 108_000, feeds: [{ symbol: "SOLUSDT", interval: "1m", bars: 18_000 }],
    objectiveText: "Overall score = in-sample net result % − worst drop %. Settings with fewer than 10 in-sample trades are not scored.",
  }));
}

const mount = async () => { render(<Route><ResearchPage /></Route>); await settle(6); };
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

test("Research has five task tabs, each with its purpose, and Backtest shows its defaults", async () => {
  serve();
  await mount();
  const tabs = taskTabs().map((t) => t.textContent);
  // OWNER17:CMP-08: Computers (the account's own computers) is every account's fifth tab.
  assert.deepEqual(tabs, ["Backtest", "Optimize", "Stress", "Results", "Computers"]);
  assert.equal(taskTab("Backtest").getAttribute("aria-current"), "page");
  assert.match(text(), /Test one set of settings: replays it over past prices, including fees/);
  const defaults = assertPresent(document.querySelector("[data-backtest-defaults]"), "the defaults line");
  // R24 F: the defaults are the capital-and-execution disclosure's summary, read from the form's own state.
  assert.match(defaults.textContent ?? "", /^1,000( [A-Z]{3,5})? starting balance · .* · 2 ticks slippage$/);
  // R20-03: each kind of research has one place inside Research; no loopback link on the Backtest tab.
  const map = assertPresent(document.querySelector("[data-research-map]"), "where each kind of research lives");
  assert.equal(map.querySelector("a"), null, "no link out of Trading Scene here");
  assert.doesNotMatch(map.textContent ?? "", /this Mac only|127\.0\.0\.1/);

  // R25: the bar's Stress tab is the Stress page itself; an older `?tab=stress` address still opens the summary here.
  assert.equal(taskTab("Stress").getAttribute("href"), "/stress");
  replaceSearch(new URLSearchParams("tab=stress"));
  await settle(4);
  assert.match(text(), /Test in the worst market periods/);
  assert.equal(screen.getByRole("link", { name: "Open Stress" }).getAttribute("href"), "/stress", "/stress keeps working");
  assert.match(window.location.search, /tab=stress/, "the open tab is in the address");
  // R22-05: the fee is each venue's own default from the server (Coinbase 0.6 %), or the source run's — never a fixed 0.1 %.
  const assumptions = assertPresent(document.querySelector("[data-stress-assumptions]"), "the Stress assumptions line").textContent ?? "";
  assert.match(assumptions, /default fee per fill \(Binance 0\.1 %, Coinbase 0\.6 %\) and 2 ticks of slippage/);
  assert.match(assumptions, /started from a backtest, it reuses that run's own fee and slippage/);
  assert.doesNotMatch(assumptions, /fees 0\.1 % per order|Oanda 0/);
});

test("Optimize states the exact count and the plan before running, with the caution in plain words", async () => {
  serve();
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(6);
  assert.match(text(), /Find better settings: tries many settings and ranks them\. The top one is partly luck/);
  const defaults = assertPresent(document.querySelector("[data-optimize-defaults]"), "visible defaults");
  assert.match(defaults.textContent ?? "", /^Using defaults: 1,000 USDT starting balance · fixed 930 USDT per trade · fees 0\.1 % per order · slippage 2 ticks/);
  assertPresent(screen.queryByRole("textbox", { name: "Values to try for Reward : Risk ratio" }), "a sensible setting is pre-chosen");
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  const review = assertPresent(document.querySelector("[data-optimize-review]"), "the review");
  assert.match(review.textContent ?? "", /6 settings will be tested on MA \+ R:R v9/);
  // R20-03: what the estimate counts, in an expandable line; the per-setting candles name every timeframe read.
  const cost = assertPresent(review.querySelector("details[data-optimize-cost]"), "the estimate's details");
  assert.match(cost.querySelector("summary")?.textContent ?? "", /^Data and work: up to 18,000 candles per setting, 108,000 in total over 6 settings$/);
  assert.match(cost.textContent ?? "", /Each setting simulates 2,160 \w+ chart bars, and reads every timeframe the strategy uses, warm-up before the start included: 1m 18,000 = 18,000 candles\./);
  assert.match(cost.textContent ?? "", /read from the venue once and reused .* not that many downloads\./);
  // 6 combinations under a ceiling of 50: all are tested, said in words.
  assert.match(review.querySelector("[data-optimize-budget]")?.textContent ?? "", /make 6 combinations, so all of them are tested; “Most settings to test” \(50\) is a ceiling, not a target\./);
  // Every part of the dates, its role and exact bounds.
  const parts = [...review.querySelectorAll("[data-optimize-segments] li")].map((li) => li.textContent ?? "");
  assert.equal(parts.length, 3);
  assert.match(parts[0]!, /^Ranked on \(first part, in-sample\): \d{4}-\d\d-\d\d \d\d:\d\d UTC → \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Overall score/);
  assert.match(parts[1]!, /^Checked on \(later part, out-of-sample; shown beside each setting, never used to rank\)/);
  assert.match(parts[2]!, /^Final holdout \(the last 20 %, what a Backtest calls its validation window; opened once, for the top-ranked setting, when the search completes\)/);
  assertPresent(screen.queryByRole("button", { name: "Test 6 settings" }), "the button names the count");
  const sent = server.callsTo("/api/optimizer/runs/preview").at(-1)!.body as { varied: { key: string; values: unknown[] }[]; budget: number };
  assert.equal(sent.budget, 50);
  assert.ok(sent.varied.some((v) => v.key === "rrRatio"));
  assert.doesNotMatch(text(), /profitable|winning/i);
});

test("R20-03: the review shows the server's own split of the dates, to the minute", async () => {
  serve();
  const preview = server.routes.get("POST /api/optimizer/runs/preview")!;
  server.routes.set("POST /api/optimizer/runs/preview", async (body, url) => ({
    ...(await preview(body, url) as object), holdoutFraction: 0.2, segments: {
      inSample: { start: "2026-09-20T00:00:00.000Z", end: "2026-10-26T00:00:00.000Z" },
      outOfSample: { start: "2026-10-26T00:00:00.000Z", end: "2026-12-01T00:00:00.000Z" },
      holdout: { start: "2026-12-01T00:00:00.000Z", end: "2026-12-18T23:59:59.999Z" },
    } }));
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(6);
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  const parts = [...document.querySelectorAll("[data-optimize-segments] li")].map((li) => li.textContent ?? "");
  assert.match(parts[0]!, /: 2026-09-20 00:00 UTC → 2026-10-26 00:00 UTC\./);
  assert.match(parts[1]!, /: 2026-10-26 00:00 UTC → 2026-12-01 00:00 UTC\.$/);
  assert.match(parts[2]!, /: 2026-12-01 00:00 UTC → 2026-12-18 23:59 UTC\.$/);
});

/* OWNER17:CMP-04 / ACCT-A: the form states the limits set on this server (one set, every account), never a fixed 200. */
const RAISED = {
  combinations: 1500, variedSettings: 5, valuesPerSetting: 30, barsPerSetting: 2000, totalBars: 4_000_000,
  candlesPerSetting: 400_000, totalCandles: 50_000_000, batchMarkets: 40,
};

test("Optimize states this account's own limits: settings, varied settings, candles and markets per batch", async () => {
  serve();
  server.routes.set("GET /api/optimizer/runs/limits", () => ({ limits: RAISED }));
  const preview = server.routes.get("POST /api/optimizer/runs/preview")!;
  server.routes.set("POST /api/optimizer/runs/preview", async (body, url) => ({
    ...(await preview(body, url) as object), maxBudget: 1500, limits: RAISED }));
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(6);
  const budget = screen.getByRole("spinbutton", { name: "Most settings to test" });
  assert.equal(budget.getAttribute("max"), "1500");
  assert.match(text(), /Most settings to test \(1–1,500\)/);
  assert.doesNotMatch(text(), /1–200\b/);
  const varied = assertPresent(document.querySelector("[data-search-limit-varied]"), "the varied-settings help");
  assert.match(varied.textContent ?? "", /^Up to 5 settings with up to 30 values each, separated by commas\./);
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  const stated = assertPresent(document.querySelector("[data-search-limits]"), "the account's limits beside the estimate");
  assert.equal(stated.textContent?.trim(), "Your account's limits: 1,500 settings per search; 2,000 chart bars and "
    + "400,000 candles per setting; 4,000,000 chart bars and 50,000,000 candles per search.");
  fireEvent.change(screen.getByLabelText("Markets to search"), { target: { value: "several" } });
  await settle(4);
  assert.match(text(), /\D1 of at most 40 markets/);
});

test("until the server states the account's limits, the form names no number and keeps the default batch cap", async () => {
  serve();
  // No limits route: an older server, or the read failed.
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(6);
  assert.equal(screen.getByRole("spinbutton", { name: "Most settings to test" }).getAttribute("max"), null);
  assert.doesNotMatch(text(), /Most settings to test \(/);
  assert.equal(document.querySelector("[data-search-limits]"), null);
  fireEvent.change(screen.getByLabelText("Markets to search"), { target: { value: "several" } });
  await settle(4);
  assert.match(text(), /\D1 of at most 20 markets/);
});

test("a running search shows real progress, Cancel, and the in-sample / later split", async () => {
  serve();
  const RUN = "5b1c2d3e-0000-4000-8000-00000000abcd";
  server.routes.set(`GET /api/optimizer/runs/${RUN}`, () => ({
    run: { id: RUN, strategyId: 1, symbol: "SOLUSDT", timeframe: "15m", startTime: "2026-01-01T00:00:00Z", endTime: "2026-04-01T00:00:00Z",
      varied: [{ key: "rrRatio", values: [1, 2, 3] }], objectiveText: "Overall score = …", budget: 50, gridSize: 3, total: 3,
      sampled: false, seed: null, holdoutFraction: 0.2, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
      status: "running", error: null, createdAt: "2026-12-14T10:00:00Z", finishedAt: null },
    progress: { total: 3, done: 2, failed: 0, cancelled: 0, interrupted: 0, running: 1, waiting: 0, finished: 2 },
    caution: "Many settings were compared, so the top one is partly luck. Ranking uses the in-sample part only.",
    rows: [{ rank: 1, backtestId: "b1", settings: { rrRatio: 2 }, inSample: { netPct: 4, worstDropPct: 1, trades: 12, profitFactor: 1.3 },
      outOfSample: { netPct: -1, trades: 8 }, score: 3, unscored: null, fewTrades: true }],
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN}`);
  await mount();
  await settle(4);
  const progress = assertPresent(document.querySelector("[data-optimize-progress]"), "progress");
  assert.match(progress.textContent ?? "", /Tested 2 of 3 settings/);
  assertPresent(screen.queryByRole("button", { name: "Cancel this search" }), "a running search can be cancelled");
  const table = screen.getByRole("table", { name: "Tested settings, ranked" });
  // UX-03: plain names on the table; the technical term is the hover help.
  assert.match(table.textContent ?? "", /First part · ranked on/);
  assert.match(table.textContent ?? "", /Later part · the check/);
  assert.match(table.querySelector("th[data-help^='In-sample']")?.textContent ?? "", /First part/);
  assert.match(table.querySelector("th[data-help^='Out-of-sample']")?.textContent ?? "", /Later part/);
  assert.equal(document.querySelector("[data-optimize-holdout]"), null);
  assert.match(table.textContent ?? "", /few trades/);
  assert.match(text(), /partly luck/);
});

test("a search's own link without a tab (/research?run=…, as before Research had tabs) opens it under Optimize", async () => {
  serve();
  const RUN = "5b1c2d3e-0000-4000-8000-00000000beef";
  server.routes.set(`GET /api/optimizer/runs/${RUN}`, () => ({
    run: { id: RUN, strategyId: 1, symbol: "SOLUSDT", timeframe: "15m", startTime: "2026-01-01T00:00:00Z", endTime: "2026-04-01T00:00:00Z",
      varied: [{ key: "rrRatio", values: [1, 2, 3] }], objectiveText: "Overall score = …", budget: 50, gridSize: 3, total: 3,
      sampled: false, seed: null, holdoutFraction: 0.2, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
      status: "running", error: null, createdAt: "2026-12-14T10:00:00Z", finishedAt: null },
    progress: { total: 3, done: 2, failed: 0, cancelled: 0, interrupted: 0, running: 1, waiting: 0, finished: 2 },
    caution: "", rows: [{ rank: 1, backtestId: "b1", settings: { rrRatio: 2 }, inSample: { netPct: 4, worstDropPct: 1, trades: 12, profitFactor: 1.3 },
      outOfSample: { netPct: -1, trades: 8 }, score: 3, unscored: null, fewTrades: true }],
  }));
  window.history.replaceState(null, "", `/research?run=${RUN}`);
  await mount();
  await settle(4);
  assert.equal(taskTab(/^Optimize/).getAttribute("aria-current"), "page");
  assert.ok(screen.getByRole("table", { name: "Tested settings, ranked" }), "the search is shown");
  assert.match(window.location.search, /tab=optimize/);
});

test("Advanced recipes: an honest sentence when Research is not running, and for a strategy with no recipe", async () => {
  serve();
  const DOWN = "Research recipes need the Research service, which is not running. Backtest, Optimize's own settings search and Stress work without it.";
  server.routes.set("GET /api/research/optimize/recipes", () => new Response(JSON.stringify({ error: DOWN, code: "research_unavailable" }), {
    status: 503, headers: { "content-type": "application/json" } }));
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(4);
  const details = screen.getByText("Advanced research recipes").closest("details")!;
  details.open = true;
  fireEvent(details, new window.Event("toggle"));
  await settle(6);
  assert.equal(document.querySelector("[data-recipes-unavailable]")?.textContent, DOWN);
});

test("R20-03: the Backtest tab's recipe link opens Optimize's recipe section; the technical monitor is optional and from the server's config", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => ({ controller: "http://research.local:9911", strategies: [
    { key: "ma_rr_v9", name: "MA + R:R v9", recipes: [], unavailable: "No recipe." },
  ] }));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "research recipes under Optimize" }));
  await settle(8);
  assert.equal(taskTab("Optimize").getAttribute("aria-current"), "page");
  assert.equal(window.location.hash, "#research-recipes");
  const details = assertPresent(document.getElementById("research-recipes"), "the recipe section") as HTMLDetailsElement;
  assert.equal(details.open, true, "the recipe section opens on arrival");
  const monitor = screen.getByRole("link", { name: "Research service technical monitor" });
  assert.equal(monitor.getAttribute("href"), "http://research.local:9911", "the address is the server's configured one");
  assert.match(monitor.closest("[data-technical-monitor]")?.textContent ?? "", /Optional diagnostic: .*no recipe needs it/);

  window.history.replaceState(null, "", "/research");
  cleanup();
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Computers" }));
  await settle(4);
  assert.equal(taskTab("Computers").getAttribute("aria-current"), "page");
});

test("R20-03: the backtest list names a market as ticker · venue; the canonical id is the tooltip", async () => {
  const ID = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
  serve([row({ symbol: ID, timeframe: "15m" })]);
  await mount();
  const link = screen.getByRole("link", { name: "BTCUSD · Coinbase" });
  assert.equal(link.closest("td")?.getAttribute("title"), ID);
  assert.doesNotMatch(link.closest("tr")?.textContent ?? "", /instrument:v1/);
  assertPresent(screen.queryByRole("button", { name: /^Delete BTCUSD · Coinbase 15m run from/ }), "the delete button says the friendly name");
});

test("a strategy with no recipe says so, and Find better settings still works for it", async () => {
  serve();
  const NONE = "Research recipes are not available for MSB + Supertrend yet: no recipe exists. Find better settings above works for every strategy, and you can still backtest it.";
  server.routes.set("GET /api/research/optimize/recipes", () => ({ controller: "http://127.0.0.1:8765", strategies: [
    { key: "ma_rr_v9", name: "MA + R:R v9", recipes: [] , unavailable: "x" },
    { key: "msb_st", name: "MSB + Supertrend", recipes: [], unavailable: NONE },
  ] }));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(4);
  fireEvent.change(screen.getByRole("combobox", { name: "Strategy to optimize" }), { target: { value: "msb_st" } });
  const details = screen.getByText("Advanced research recipes").closest("details")!;
  details.open = true;
  fireEvent(details, new window.Event("toggle"));
  await settle(6);
  assert.equal(document.querySelector("[data-no-recipe]")?.textContent, NONE);
  assertPresent(screen.queryByRole("button", { name: /^Test \d+ settings?$|^Test settings$/ }), "the native search is offered");
});

test("X-11 an interrupted run says Interrupted in words; a queued run can be cancelled", async () => {
  const queuedId = "22222222-2222-4222-8222-222222222222";
  serve([
    row({ id: "11111111-1111-4111-8111-111111111111", status: "error", endReason: "interrupted",
      error: "Interrupted: the worker running this backtest stopped reporting for more than 10 minutes" }),
    row({ id: queuedId, status: "queued", endReason: null }),
  ]);
  let cancelled = false;
  server.routes.set(`POST /api/backtests/${queuedId}/cancel`, () => {
    cancelled = true;
    return row({ id: queuedId, status: "error", endReason: "cancelled", error: "Cancelled before it started. Nothing was run." });
  });
  await mount();
  const table = screen.getAllByRole("table")[0]!;
  assertPresent(within(table).queryByText("interrupted"), "the badge says interrupted, not error");
  // OWNER17:CMP-08: the row says the server's own sentence (the exact reason), not a generic one.
  assertPresent(within(table).queryByText(/^Interrupted: the worker running this backtest stopped reporting for more than 10 minutes/), "the row says what happened");
  fireEvent.click(within(table).getByRole("button", { name: /^Cancel SOLUSDT 1h run/ }));
  await settle(4);
  assert.ok(cancelled, "Cancel asked the server");
  assertPresent(within(table).queryByText("cancelled"), "the row now reads cancelled");
});

test("JOURNEYS-C: a refused Cancel (the run already ended) shows how it ended at once, not Queued", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  serve([row({ id, status: "queued", endReason: null })]);
  const ended = row({ id, status: "error", endReason: null, error: "Binance is not available from this location" });
  let reads = 0;
  server.routes.set(`POST /api/backtests/${id}/cancel`, () => new Response(
    JSON.stringify({ error: "This run has already ended, so there is nothing to cancel." }),
    { status: 409, headers: { "content-type": "application/json" } }));
  server.routes.set(`GET /api/backtests/${id}`, () => { reads += 1; return ended; });
  await mount();
  const table = screen.getAllByRole("table")[0]!;
  assertPresent(within(table).queryByText("queued"), "the fixture row starts queued");
  fireEvent.click(within(table).getByRole("button", { name: /^Cancel SOLUSDT 1h run/ }));
  await settle(4);
  assert.ok(reads >= 1, "the refused cancel did not re-read the run");
  assert.equal(within(table).queryByText("queued"), null, "the badge still says Queued after the run ended");
  assertPresent(within(table).queryByText("error"), "the badge says how the run really ended");
  assert.equal(within(table).queryByRole("button", { name: /^Cancel SOLUSDT 1h run/ }), null, "Cancel is still offered on an ended run");
});

// ── RES-01 completion: objective, recorded inputs, apply, and the ordinary account ──

const RUN_ID = "5b1c2d3e-0000-4000-8000-00000000beef";
function finishedRun(metric: "score" | "netPct" | "profitFactor" = "netPct") {
  return {
    run: { id: RUN_ID, strategyId: 1, symbol: "SOLUSDT", timeframe: "1h", startTime: "2026-01-01T00:00:00Z", endTime: "2026-04-01T00:00:00Z",
      varied: [{ key: "rrRatio", values: [1, 2] }], objective: { metric, minTrades: 10, ddWeight: 1, maxDrawdownPct: null },
      objectiveText: "Ranked by in-sample net result %. Settings with fewer than 10 in-sample trades are not scored.",
      budget: 50, gridSize: 2, total: 2, sampled: false, seed: null, holdoutFraction: 0.2, initialCapital: 1000,
      commissionPct: 0.1, slippageTicks: 2, status: "done", error: null, createdAt: "2026-12-14T10:00:00Z", finishedAt: "2026-12-14T10:05:00Z" },
    progress: { total: 2, done: 1, failed: 0, cancelled: 0, interrupted: 1, running: 0, waiting: 0, finished: 2 },
    caution: "Many settings were compared, so the top one is partly luck.",
    inputs: {
      version: "optimization-inputs.v1", engine: { version: "v2-corrected", fingerprint: "f" },
      dataset: { provider: "binance-spot", symbol: "SOLUSDT", timeframe: "1h", requested: { startMs: 0, endMs: 1 },
        startMs: Date.parse("2026-01-01T00:00:00Z"), endMs: Date.parse("2026-04-01T00:00:00Z"), holdoutFraction: 0.2,
        inSample: { startMs: Date.parse("2026-01-01T00:00:00Z"), endMs: Date.parse("2026-02-06T00:00:00Z") },
        outOfSample: { startMs: Date.parse("2026-02-06T00:00:00Z"), endMs: Date.parse("2026-04-01T00:00:00Z") } },
      config: { strategyKey: "ma_rr_v9", baseParams: { qty_cash: 500 }, seed: null, budget: 31,
        varied: [{ key: "rrRatio", values: [1, 2] }], objective: { metric, minTrades: 10, ddWeight: 1 },
        initialCapital: 800, commissionPct: 0.15, slippageTicks: 3 },
      configDigest: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    },
    dataset: { fingerprint: "c0ffee0123456789", consistent: true, recorded: 1, warning: null },
    rows: [
      { rank: 1, backtestId: "b1b1b1b1-0000-4000-8000-000000000001", settings: { rrRatio: 2 },
        inSample: { netPct: 4, worstDropPct: 1, trades: 40, profitFactor: 1.3 }, outOfSample: { netPct: -1, trades: 18 },
        score: 4, unscored: null, fewTrades: false },
      { rank: null, backtestId: "b1b1b1b1-0000-4000-8000-000000000002", settings: { rrRatio: 1 },
        inSample: { netPct: null, worstDropPct: null, trades: null, profitFactor: null }, outOfSample: { netPct: null, trades: null },
        score: null, unscored: "Interrupted before it finished.", fewTrades: false },
    ],
  };
}

test("Rank by and a worst-drop limit reach the server; results name the objective and the recorded inputs", async () => {
  serve();
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => finishedRun("netPct"));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(4);
  fireEvent.change(screen.getByRole("combobox", { name: "Rank by" }), { target: { value: "profitFactor" } });
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "Worst-drop limit" }), { target: { value: "8" } });
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  const sent = server.callsTo("/api/optimizer/runs/preview").at(-1)!.body as { objective: Record<string, unknown> };
  assert.deepEqual(sent.objective, { metric: "profitFactor", minTrades: 10, ddWeight: 1, maxDrawdownPct: 8 });

  const table = screen.getByRole("table", { name: "Tested settings, ranked" });
  assert.match(table.textContent ?? "", /Worst dropTradesNet resultNet resultTrades/,
    "the ranking column is named after the objective (Net result), not a fixed 'Overall score'");
  assert.match(table.textContent ?? "", /Interrupted before it finished\./);
  const inputs = assertPresent(document.querySelector("[data-optimize-inputs]"), "recorded inputs");
  assert.match(inputs.textContent ?? "", /engine v2-corrected \(f\) · settings abcdef012345 · chart candles c0ffee012345 \(1 recorded\)/);
  const apply = screen.getByRole("link", { name: "Backtest settings rrRatio 2" });
  assert.equal(apply.getAttribute("href"), "/research?from=b1b1b1b1-0000-4000-8000-000000000001",
    "apply: the Backtest form prefilled with this row's settings");
  assert.match(text(), /1 interrupted/);
});

// OWNER17:ACCT-A superseded policy: an ordinary account had four tabs (no Stress), landed on Optimize, read
// strategies from the search route, and saw no recipes, no "Open"/"Backtest these" links and an "administrator's"
// note. New regression: the same five tabs, links and recipes as the owner account, and no tier wording.
test("ACCT-A: an ordinary account has the same Research as the owner account: five tabs, links, recipes, no tier copy", async () => {
  serve();
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "33333333-3333-4333-8333-333333333333", email: "u@example.test", displayName: "U", avatarUrl: null,
      role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => finishedRun());
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(6);
  assert.deepEqual(taskTabs().map((t) => t.textContent), ["Backtest", "Optimize", "Stress", "Results", "Computers"]);
  assert.equal(taskTab("Optimize").getAttribute("aria-current"), "page");
  assert.match(document.querySelector("[data-research-private-note]")?.textContent ?? "", /private to your account/);
  assert.doesNotMatch(text(), /administrator|standard account/i, "no tier wording anywhere on the page");
  assert.equal((screen.getByRole("combobox", { name: "Strategy to optimize" }) as HTMLSelectElement).value, "ma_rr_v9",
    "strategies come from the catalog every account reads");
  assert.ok(server.callsTo("/api/strategies").length > 0);
  assertPresent(screen.queryByText("Advanced research recipes"), "the recipes are offered");
  assertPresent(screen.queryByRole("table", { name: "Tested settings, ranked" }), "the run opens");
  assertPresent(screen.queryByRole("link", { name: "Open" }), "a link into the account's own setting's backtest page");
  assertPresent(screen.queryByText("Your searches"), "the account's own searches are listed");
});

test("RESFIN-01: an ordinary account's Backtest tab lists its own runs and queues a run", async () => {
  serve([row({ id: "11111111-2222-4333-8444-555555555555", symbol: "ETHUSDT" })]);
  asOrdinaryUser();
  let sent: Record<string, unknown> | null = null;
  server.routes.set("POST /api/backtests", (body) => {
    sent = body as Record<string, unknown>;
    return row({ id: "99999999-2222-4333-8444-555555555555", status: "queued" });
  });
  const pushed: string[] = [];
  const push = ROUTER.push;
  ROUTER.push = ((href: string) => { pushed.push(href); }) as never;
  try {
    window.history.replaceState(null, "", "/research?tab=backtest");
    await mount();
    await settle(6);
    assert.equal(taskTab("Backtest").getAttribute("aria-current"), "page");
    assert.match(text(), /Test one set of settings/);
    assertPresent(screen.queryByRole("link", { name: "ETHUSDT" }), "the account's own run is listed");
    assert.ok(server.callsTo("/api/strategies").length > 0, "ACCT-A: strategies come from the catalog every account reads");
    fireEvent.click(screen.getByRole("button", { name: /Run backtest|Queue backtest/ }));
    await settle(6);
    assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "POST").length, 1, "the run was queued");
    assert.equal((sent as Record<string, unknown> | null)?.strategyKey, "ma_rr_v9");
    assert.deepEqual(pushed, ["/research/99999999-2222-4333-8444-555555555555"], "the run opens its own page");
    // Choosing Optimize and back keeps the tab in the address for a reload.
    fireEvent.click(taskTab("Optimize"));
    await settle(2);
    assert.match(window.location.search, /tab=optimize/);
    fireEvent.click(taskTab("Backtest"));
    await settle(2);
    assert.doesNotMatch(window.location.search, /tab=/, "ACCT-A: Backtest is every account's landing tab");
  } finally {
    ROUTER.push = push;
  }
});

test("UX-03: an ordinary account whose strategy list could not be read is told so, not shown an empty choice", async () => {
  serve();
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "33333333-3333-4333-8333-333333333333", email: "u@example.test", displayName: "U", avatarUrl: null,
      role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
  server.routes.set("GET /api/strategies", () => new Response("down", { status: 503 }));
  window.history.replaceState(null, "", "/research");
  await mount();
  await settle(6);
  const notice = assertPresent(document.querySelector("[data-strategies-failed]"), "the failure is said");
  assert.match(notice.textContent ?? "", /^Could not load the strategies a search can run\./);
  assert.match(notice.textContent ?? "", /A search cannot start until they load/);
});

// ── RES-01 review: isolation, cancel, interruption, cap, determinism, separation, presets, data source ──

test("JOURNEYS-A: an ordinary account's list of searches shows a search as soon as it starts", async () => {
  serve();
  asOrdinaryUser();
  let listed: unknown[] = [];
  server.routes.set("GET /api/optimizer/runs", () => ({ runs: listed }));
  server.routes.set("POST /api/optimizer/runs", () => {
    const run = runningRun();
    listed = [{ ...run.run, progress: run.progress }];
    return { run: run.run, progress: run.progress };
  });
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => runningRun());
  window.history.replaceState(null, "", "/research?tab=optimize");
  await mount();
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  assert.match(text(), /No search yet\. Start one above\./);
  fireEvent.click(screen.getByRole("button", { name: /^Test \d+ settings?$/ }));
  await settle(6);
  assert.doesNotMatch(text(), /No search yet/, "the list still says there is no search while one runs above it");
  // R25: the list is a table; its Tested column reads "1 of 2".
  assert.match(text(), /Tested.*1 of 2/);
});



function asOrdinaryUser(): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "44444444-4444-4444-8444-444444444444", email: "v@example.test", displayName: "V", avatarUrl: null,
      role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
  server.routes.set("GET /api/optimizer/runs/strategies", () => ({ strategies: [{ id: 1, key: "ma_rr_v9", name: "MA + R:R v9" }] }));
}

const notFound = () => new Response(JSON.stringify({ error: "optimization run not found" }), {
  status: 404, headers: { "content-type": "application/json" } });

function runningRun(over: Record<string, unknown> = {}) {
  const base = finishedRun("score");
  return {
    ...base,
    run: { ...base.run, status: "running", finishedAt: null, ...over },
    progress: { total: 2, done: 1, failed: 0, cancelled: 0, interrupted: 0, running: 1, waiting: 0, finished: 1 },
  };
}

test("isolation: another account's search opens as not found, with none of its contents", async () => {
  serve();
  asOrdinaryUser();
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, notFound);
  // The address Results links a search by (RunHistory): Optimize, with the run.
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(6);
  assert.equal(screen.queryByRole("table", { name: "Tested settings, ranked" }), null, "no results table");
  assert.match(text(), /Could not read the search\./);
  assert.doesNotMatch(text(), /rrRatio 2|abcdef012345|c0ffee/, "nothing of the other account's run is shown");
  assertPresent(screen.queryByRole("button", { name: /^Test \d+ settings?$|^Test settings$/ }), "the account can still start its own");
});

test("cancel: Cancel asks the server, and the search then reads Cancelled with finished settings kept", async () => {
  serve();
  let cancelled = false;
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => (cancelled
    ? { ...finishedRun("score"), run: { ...finishedRun("score").run, status: "cancelled" },
      progress: { total: 2, done: 1, failed: 0, cancelled: 1, interrupted: 0, running: 0, waiting: 0, finished: 2 } }
    : runningRun()));
  server.routes.set(`POST /api/optimizer/runs/${RUN_ID}/cancel`, () => {
    cancelled = true;
    const c = finishedRun("score");
    return { run: { ...c.run, status: "cancelled" }, progress: c.progress, stopping: 1 };
  });
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(4);
  assert.match(document.querySelector("[data-optimize-progress]")?.textContent ?? "", /Tested 1 of 2 settings/);
  fireEvent.click(screen.getByRole("button", { name: "Cancel this search" }));
  await settle(6);
  assert.ok(cancelled, "the cancel reached the server");
  assert.equal(server.callsTo(`/api/optimizer/runs/${RUN_ID}/cancel`).length, 1);
  assert.match(text(), /Cancelled\. The settings that finished are kept and ranked below; the rest were not tested\./);
  assert.match(document.querySelector("[data-optimize-progress]")?.textContent ?? "", /1 cancelled/);
  assert.equal(screen.queryByRole("button", { name: "Cancel this search" }), null, "nothing left to cancel");
});

test("interruption: a search stopped by a restart says Interrupted in words and is not counted as failed", async () => {
  serve();
  const base = finishedRun("score");
  const INTERRUPTED = "Interrupted: the server or its worker stopped before any setting finished, so there is nothing to rank. "
    + "Nothing was saved. Start the search again with the same inputs.";
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => ({
    ...base,
    run: { ...base.run, status: "error", error: INTERRUPTED },
    progress: { total: 2, done: 0, failed: 0, cancelled: 0, interrupted: 2, running: 0, waiting: 0, finished: 2 },
    rows: base.rows.map((r) => ({ ...r, rank: null, score: null, unscored: "Interrupted before it finished.",
      inSample: { netPct: null, worstDropPct: null, trades: null, profitFactor: null }, outOfSample: { netPct: null, trades: null } })),
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(4);
  const progress = document.querySelector("[data-optimize-progress]")?.textContent ?? "";
  assert.match(progress, /Tested 0 of 2 settings · 2 interrupted/);
  assert.doesNotMatch(progress, /failed/);
  assert.match(text(), /Interrupted: the server or its worker stopped before any setting finished/);
  assert.equal(screen.queryByRole("button", { name: "Cancel this search" }), null);
});

test("JOURNEYS-A: a search where every setting failed counts none as tested, and says why", async () => {
  serve();
  const base = finishedRun("score");
  const WHY = "Nothing could be tested: Binance refuses market-data requests from this server's location, "
    + "so the prices for these dates could not be downloaded.";
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => ({
    ...base,
    run: { ...base.run, status: "error", error: WHY },
    progress: { total: 2, done: 0, failed: 2, cancelled: 0, interrupted: 0, running: 0, waiting: 0, finished: 2 },
    rows: base.rows.map((r) => ({ ...r, rank: null, score: null, unscored: "This combination failed to run.",
      inSample: { netPct: null, worstDropPct: null, trades: null, profitFactor: null }, outOfSample: { netPct: null, trades: null } })),
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(4);
  const progress = document.querySelector("[data-optimize-progress]");
  assert.match(progress?.textContent ?? "", /Tested 0 of 2 settings · 2 failed/);
  const bar = progress?.querySelector<HTMLElement>("[aria-hidden] > span");
  assert.equal(bar?.style.width, "0%", "the bar is full for a search that tested nothing");
  assert.match(text(), /Nothing could be tested: Binance refuses/);
});

test("cap: a grid over the budget is sampled with its seed named, and a budget over 200 is refused before running", async () => {
  serve();
  server.routes.set("POST /api/optimizer/runs/preview", (body) => {
    const b = body as { budget: number };
    if (b.budget > 200) {
      return new Response(JSON.stringify({ error: "The budget must be a whole number of settings from 1 to 200." }), {
        status: 400, headers: { "content-type": "application/json" } });
    }
    return { gridSize: 400, total: b.budget, sampled: true, seed: 1, barsPerRun: 2160, budget: b.budget, maxBudget: 200,
      feedBarsPerRun: 3000, feedBarsTotal: 3000 * b.budget, feeds: [],
      objectiveText: "Overall score = in-sample net result % − worst drop %." };
  });
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(4);
  fireEvent.change(screen.getByRole("spinbutton", { name: "Most settings to test" }), { target: { value: "200" } });
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  const review = () => document.querySelector("[data-optimize-review]")?.textContent ?? "";
  assert.match(review(), /400 combinations are possible; 200 of them, chosen at random \(seed 1\), will be tested/);
  assertPresent(screen.queryByRole("button", { name: "Test 200 settings" }), "the button names the capped count");

  fireEvent.change(screen.getByRole("spinbutton", { name: "Most settings to test" }), { target: { value: "500" } });
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  assert.match(review(), /The budget must be a whole number of settings from 1 to 200\./);
  const start = screen.getByRole("button", { name: /^Test/ });
  assert.equal((start as HTMLButtonElement).disabled, true, "nothing can start over the cap");
  assert.equal(server.callsTo("/api/optimizer/runs").filter((c) => c.method === "POST" && c.path === "/api/optimizer/runs").length, 0);
});

test("determinism: a sampled search shows its seed and the digests that identify its inputs", async () => {
  serve();
  const base = finishedRun("score");
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => ({
    ...base, run: { ...base.run, sampled: true, seed: 1, gridSize: 400 },
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(4);
  const inputs = document.querySelector("[data-optimize-inputs]")?.textContent ?? "";
  assert.match(inputs, /settings abcdef012345 · chart candles c0ffee012345 \(1 recorded\) · sample seed 1\./);
});

test("separation: rows keep the in-sample order; a better later part does not move a row up", async () => {
  serve();
  const base = finishedRun("netPct");
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => ({
    ...base,
    holdout: { backtestId: base.rows[0]!.backtestId, netPct: 7, trades: 11 },
    rows: [
      { ...base.rows[0]!, rank: 1, settings: { rrRatio: 2 }, inSample: { netPct: 4, worstDropPct: 1, trades: 40, profitFactor: 1.3 },
        outOfSample: { netPct: -1, trades: 18 }, score: 4 },
      { ...base.rows[0]!, backtestId: "b1b1b1b1-0000-4000-8000-000000000003", rank: 2, settings: { rrRatio: 1 },
        inSample: { netPct: 2, worstDropPct: 1, trades: 40, profitFactor: 1.1 }, outOfSample: { netPct: 9, trades: 20 }, score: 2 },
    ],
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  await settle(4);
  const table = screen.getByRole("table", { name: "Tested settings, ranked" });
  const body = [...table.querySelectorAll("tbody tr")].map((r) => (r.textContent ?? "").replace(/\s+/g, " "));
  assert.match(body[0]!, /^1rrRatio 2\+4\.0 %/, "rank 1 is the better in-sample row");
  assert.match(body[0]!, /-1\.0 %/);
  assert.match(body[1]!, /^2rrRatio 1\+2\.0 %.*\+9\.0 %/, "its better later part leaves it second");
  assert.match(table.textContent ?? "", /Later part · the check/);
  assert.doesNotMatch(table.textContent ?? "", /\+7\.0 %|Held up/);
  assert.match(document.querySelector("[data-optimize-holdout]")?.textContent ?? "", /rank 1 · \+7\.0 % · 11 trades/);
});

test("replay submits recorded settings, costs and exact dates", async () => {
  serve();
  const base = finishedRun();
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => base);
  server.routes.set("POST /api/optimizer/runs", () => ({ run: base.run, progress: base.progress }));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN_ID}`);
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Run again with recorded inputs" }));
  await settle(4);
  const sent = server.callsTo("/api/optimizer/runs").find((call) => call.method === "POST")?.body;
  const { seed: _seed, ...config } = base.inputs.config;
  assert.deepEqual(sent, { ...config, symbol: "SOLUSDT", timeframe: "1h", holdoutFraction: 0.2,
    startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-04-01T00:00:00.000Z" });
});

test("RESFIN-01: a search recipe can also run on the market chosen above when it is not a Binance pair", async () => {
  serve();
  const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
  server.routes.set("GET /api/research/optimize/recipes", () => ({ controller: "http://127.0.0.1:8765", strategies: [
    { key: "ma_rr_v9", name: "MA + R:R v9", recipes: [{
      treeId: "ma_rr_v9_1h", strategy: "ma_rr_v9", timeframe: "1h", label: "MA 1h lean", status: "current", note: null,
      symbols: ["BTCUSDT", "SOLUSDT"], dates: { start: "2024-01-01", split: "2024-07-01", end: "now" },
      costs: { initialCapital: 5000, commissionPct: 0.075, slippageTicks: 1 },
      effort: { quick: 50, standard: 200, thorough: 1000 }, budgetUnit: "settings tested per symbol", earlierSettings: null,
    }] },
  ] }));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  let sent: { symbols: string[] } | null = null;
  server.routes.set("POST /api/research/optimize/runs", (body) => {
    sent = body as { symbols: string[] };
    return { run: { id: "r-1", treeId: "ma_rr_v9_1h", state: "running", startedAt: null, createdAt: null }, queued: false, evaluationBudget: 50, symbols: sent.symbols };
  });
  // Binance refuses this server, so the form chooses Coinbase BTC/USD.
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused_here",
      sentence: "Binance refuses market-data requests from this server's location.", detail: null, checkedAt: "" },
    suggestions: [{ symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot" }],
    defaultMarket: { symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase",
      providerId: "coinbase-spot", reason: "Binance refuses this server, so Coinbase BTC/USD is chosen instead." },
    fees: {},
  }));
  window.history.replaceState(null, "", "/research?tab=optimize");
  await mount();
  await settle(6);
  const details = screen.getByText("Advanced research recipes").closest("details")!;
  details.open = true;
  fireEvent(details, new window.Event("toggle"));
  await settle(6);
  const other = screen.getByRole("checkbox", { name: /\(the market chosen above\)$/ });
  assert.match(other.closest("label")?.textContent ?? "", /^BTCUSD · Coinbase/, "named by ticker and venue, never the id");
  fireEvent.click(other);
  await settle(2);
  assert.match(document.querySelector("[data-recipe-review]")?.textContent ?? "", /BTCUSDT, BTCUSD · Coinbase/);
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.deepEqual((sent as { symbols: string[] } | null)?.symbols, ["BTCUSDT", COINBASE], "the exact id is sent");
});

test("recipes are presets: Use in the form fills market, timeframe, dates and costs; nothing starts", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => ({ controller: "http://127.0.0.1:8765", strategies: [
    { key: "ma_rr_v9", name: "MA + R:R v9", recipes: [{
      treeId: "ma_rr_v9_1h", strategy: "ma_rr_v9", timeframe: "1h", label: "MA 1h lean", status: "current", note: null,
      symbols: ["BTCUSDT", "SOLUSDT"], dates: { start: "2024-01-01", split: "2024-07-01", end: "now" },
      costs: { initialCapital: 5000, commissionPct: 0.075, slippageTicks: 1 },
      effort: { quick: 50, standard: 200, thorough: 1000 }, budgetUnit: "settings tested per symbol", earlierSettings: null,
    }] },
  ] }));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(4);
  const details = screen.getByText("Advanced research recipes").closest("details")!;
  details.open = true;
  fireEvent(details, new window.Event("toggle"));
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Use the recipe MA 1h lean in the form above" }));
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  assert.equal((screen.getByRole("combobox", { name: "Market to optimize on" }) as HTMLSelectElement).value, "BTCUSDT",
    "the recipe's first symbol, not the form's SOLUSDT default");
  assert.equal((screen.getByRole("combobox", { name: "Timeframe to optimize on" }) as HTMLSelectElement).value, "1h");
  assert.equal((screen.getByLabelText("Search from") as HTMLInputElement).value, "2024-01-01");
  assert.match(document.querySelector("[data-recipe-filled]")?.textContent ?? "", /^Filled from the recipe "MA 1h lean": BTC/);
  const sent = server.callsTo("/api/optimizer/runs/preview").at(-1)!.body as Record<string, unknown>;
  assert.equal(sent.symbol, "BTCUSDT");
  assert.equal(sent.initialCapital, 5000);
  assert.equal(sent.commissionPct, 0.075);
  assert.equal(sent.slippageTicks, 1);
  assert.match(String(sent.startTime), /^2024-01-01/);
  assert.equal(server.callsTo("/api/optimizer/runs").filter((c) => c.method === "POST" && c.path === "/api/optimizer/runs").length, 0, "a preset does not start a search");
  assert.equal(server.callsTo("/api/research/optimize/runs").filter((c) => c.method === "POST" && c.path === "/api/research/optimize/runs").length, 0);
});

// ── CMP-01: the Research service's walk-forward / holdout / replay recipes and its computer use ──

const RECIPE_BASE = {
  strategy: "ma_rr_v9", status: "current", note: null, dates: { start: "2024-01-01", split: null, end: "now" },
  costs: { initialCapital: 10000, commissionPct: 0.1, slippageTicks: 2 },
  effort: { quick: 50, standard: 200, thorough: 1000 }, earlierSettings: null,
};
const CMP_RECIPES = {
  controller: "http://127.0.0.1:8765",
  resources: { cpuCount: 10, profiles: { low: 1, balanced: 5, maximum: 10 } },
  helpers: {
    usableHere: false, paired: 1, online: 1, working: 0, workTypes: ["full3y1h-replay-symbol-v1"], readAt: "2026-12-17T12:00:00Z",
    reason: "Every run started here uses this computer only. Other computers can help only with the Binance-only full3y1h replay at one saved setting per symbol, and starting that from Trading Scene is not available yet.",
  },
  strategies: [{ key: "ma_rr_v9", name: "MA + R:R v9", recipes: [
    { ...RECIPE_BASE, treeId: "optimizer1y15m", timeframe: "15m", label: "MA 15m search", kind: "search", origin: "built-in",
      symbols: ["SOLUSDT", "BTCUSDT"], budgetUnit: "settings tested per symbol", ownBudget: null, folds: [], topN: null, defaultWorkers: 1, takesMarkets: true },
    { ...RECIPE_BASE, treeId: "optimizer1y15m_wf", timeframe: "15m", label: "MA 15m walk-forward", kind: "walk-forward", origin: "built-in",
      symbols: ["SOLUSDT"], budgetUnit: "settings tested per symbol per fold", ownBudget: 25000, folds: ["f1", "f2", "f3"], topN: null, defaultWorkers: 6, takesMarkets: true },
    { ...RECIPE_BASE, treeId: "full3y1h", timeframe: "1h", label: "full3y1h replay", kind: "replay", origin: "built-in", status: "historical",
      symbols: ["SOLUSDT", "ETHUSDT"], budgetUnit: "saved settings re-tested per symbol", ownBudget: null, folds: [], topN: 1000, defaultWorkers: 5, takesMarkets: false },
  ] }],
};

async function openRecipes(): Promise<void> {
  window.history.replaceState(null, "", "/research?tab=optimize");
  await mount();
  await settle(6);
  const details = screen.getByText("Advanced research recipes").closest("details")!;
  details.open = true;
  fireEvent(details, new window.Event("toggle"));
  await settle(6);
}

test("CMP-01: computer use offers the service's own Low / Balanced / Maximum; the default sends nothing", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => CMP_RECIPES);
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  const sent: Record<string, unknown>[] = [];
  server.routes.set("POST /api/research/optimize/runs", (body) => {
    sent.push(body as Record<string, unknown>);
    return { run: { id: "bt-20261217T120000Z-0123456789ab", state: "running", startedAt: null }, queued: false, evaluationBudget: 50, workers: null };
  });
  await openRecipes();
  const use = screen.getByRole("combobox", { name: "Computer use" }) as HTMLSelectElement;
  assert.deepEqual([...use.options].map((o) => o.textContent),
    ["Recipe default (1 worker)", "Low (1 worker)", "Balanced (5 workers)", "Maximum (10 workers)"]);
  assert.match(document.querySelector("[data-recipe-review]")?.textContent ?? "", /with the recipe's own 1 worker\.|with the recipe’s own 1 worker/);
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.deepEqual(sent[0], { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" }, "no choice, no worker count: unchanged");
  assert.match(document.querySelector("[data-recipe-helpers]")?.textContent ?? "",
    /^Other computers: 1 paired, 1 online\. Every run started here uses this computer only\..*Binance-only full3y1h replay/);
  assert.equal(screen.queryByRole("button", { name: /distribute|other computers/i }), null, "helper work is not offered");
});

test("CMP-01: a walk-forward runs chosen folds with its own budget and the chosen computer use", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => CMP_RECIPES);
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  let sent: Record<string, unknown> | null = null;
  server.routes.set("POST /api/research/optimize/runs", (body) => {
    sent = body as Record<string, unknown>;
    return { run: { id: "bt-20261217T120000Z-0123456789ab", state: "running", startedAt: null }, queued: false, evaluationBudget: null,
      workers: { requested: "balanced", effective: 5, clamped: false } };
  });
  await openRecipes();
  fireEvent.change(screen.getByRole("combobox", { name: "Recipe" }), { target: { value: "optimizer1y15m_wf" } });
  await settle(3);
  assert.equal(screen.queryByRole("combobox", { name: "Effort" }), null, "Effort is a search's budget");
  assert.equal(screen.queryByRole("button", { name: /in the form above/ }), null, "only a search fills the form");
  fireEvent.click(screen.getByRole("checkbox", { name: "f2" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Computer use" }), { target: { value: "balanced" } });
  await settle(2);
  assert.match(document.querySelector("[data-recipe-review]")?.textContent ?? "",
    /^Walk-forward on SOLUSDT, 15m: 2 of 3 folds.*25,000 settings per symbol per fold \(the recipe.s own budget\), with 5 workers on this computer \(Balanced\)\.$/);
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.deepEqual(sent, { treeId: "optimizer1y15m_wf", symbols: ["SOLUSDT"], folds: ["f1", "f3"], workers: "balanced" });
});

test("R25: a walk-forward may run with a smaller training budget, never more than the recipe's own", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => CMP_RECIPES);
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  let sent: Record<string, unknown> | null = null;
  server.routes.set("POST /api/research/optimize/runs", (body) => {
    sent = body as Record<string, unknown>;
    return { run: { id: "bt-20261217T120000Z-0123456789ab", state: "running", startedAt: null }, queued: false, evaluationBudget: 200, workers: null };
  });
  await openRecipes();
  fireEvent.change(screen.getByRole("combobox", { name: "Recipe" }), { target: { value: "optimizer1y15m_wf" } });
  await settle(3);
  const budget = screen.getByRole("combobox", { name: "Training budget" }) as HTMLSelectElement;
  assert.equal(budget.value, "", "the recipe's own budget by default");
  assert.deepEqual([...budget.options].map((o) => o.value), ["", "quick", "standard", "thorough"]);
  fireEvent.change(budget, { target: { value: "standard" } });
  await settle(2);
  assert.match(document.querySelector("[data-recipe-review]")?.textContent ?? "",
    /200 settings per symbol per fold \(smaller than the recipe.s own 25,000\)/);
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.deepEqual(sent, { treeId: "optimizer1y15m_wf", symbols: ["SOLUSDT"], effort: "standard" });
});

test("CMP-01: a replay re-tests saved settings on Binance pairs only; the market chosen above is not offered", async () => {
  serve();
  const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused_here",
      sentence: "Binance refuses market-data requests from this server's location.", detail: null, checkedAt: "" },
    suggestions: [{ symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot" }],
    defaultMarket: { symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase",
      providerId: "coinbase-spot", reason: "Binance refuses this server, so Coinbase BTC/USD is chosen instead." },
    fees: {},
  }));
  server.routes.set("GET /api/research/optimize/recipes", () => CMP_RECIPES);
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  let sent: Record<string, unknown> | null = null;
  server.routes.set("POST /api/research/optimize/runs", (body) => {
    sent = body as Record<string, unknown>;
    return { run: { id: "bt-20261217T120000Z-0123456789ab", state: "running", startedAt: null }, queued: false, evaluationBudget: null, workers: null };
  });
  await openRecipes();
  assert.ok(screen.getByRole("checkbox", { name: /\(the market chosen above\)$/ }), "a search offers it");
  fireEvent.change(screen.getByRole("combobox", { name: "Recipe" }), { target: { value: "full3y1h" } });
  await settle(3);
  assert.equal(screen.queryByRole("checkbox", { name: /\(the market chosen above\)$/ }), null, "a replay does not");
  assert.match(document.querySelector("[data-recipe-binance-only]")?.textContent ?? "", /re-tests settings found on Binance pairs, so BTCUSD · Coinbase is not offered here/);
  const topN = screen.getByRole("spinbutton", { name: "Saved settings to re-test per symbol" }) as HTMLInputElement;
  assert.equal(topN.value, "1000", "the recipe's own number");
  fireEvent.change(topN, { target: { value: "1001" } });
  await settle(2);
  assert.equal((screen.getByRole("button", { name: "Run recipe" }) as HTMLButtonElement).disabled, true, "never above the recipe's own");
  fireEvent.change(topN, { target: { value: "1" } });
  await settle(2);
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.deepEqual(sent, { treeId: "full3y1h", symbols: ["SOLUSDT"], topN: 1 }, "runs here, on this computer; nothing is distributed");
});

// ── CMP-01b: a holdout/replay reads saved Binance prices only; say which, and refuse a symbol with none ──

const MISSING = "This server has no saved Binance 1h prices for ETHUSDT in this recipe's dates, and a replay reads saved prices only, "
  + "it never downloads them; Binance does not serve this computer's location, so those prices cannot be loaded here.";
function withHistory(symbols: { symbol: string; bars: number; first: string | null; last: string | null }[], missing: string | null,
  dates: { start: string | null; split: string | null; end: string | null; selectedFrom?: string | null }
    = { start: "2023-08-01T00:00:00Z", split: null, end: "2026-08-13T23:59:59Z", selectedFrom: "2025-07-20T00:00:00Z" }) {
  const [search, wf, replay] = CMP_RECIPES.strategies[0]!.recipes;
  return { ...CMP_RECIPES, strategies: [{ ...CMP_RECIPES.strategies[0]!, recipes: [search, wf, { ...replay, dates, history: {
    source: "A replay re-tests on Binance Spot 1h prices already saved on this server: saved history, not live, and nothing is downloaded when it runs. "
      + "Only 1h prices are checked here; other timeframes its saved settings use are read when it runs, and a setting that needs one that is not saved fails on its own while the run carries on (its log counts the failed settings).",
    interval: "1h", window: { start: dates.start, end: dates.end }, checkedAt: "2026-12-17T12:00:00Z", symbols, missing,
  } }] }] };
}

test("CMP-01b: a replay names the saved prices it reads and refuses, in the server's words, a symbol with none", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => withHistory([
    { symbol: "SOLUSDT", bars: 26_000, first: "2023-08-01T00:00:00Z", last: "2026-08-13T23:00:00Z" },
    { symbol: "ETHUSDT", bars: 0, first: null, last: null },
  ], MISSING));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  let sent: Record<string, unknown> | null = null;
  server.routes.set("POST /api/research/optimize/runs", (body) => {
    sent = body as Record<string, unknown>;
    return { run: { id: "bt-20261217T120000Z-0123456789ab", state: "running", startedAt: null }, queued: false, evaluationBudget: null, workers: null };
  });
  await openRecipes();
  fireEvent.change(screen.getByRole("combobox", { name: "Recipe" }), { target: { value: "full3y1h" } });
  await settle(3);
  const history = assertPresent(document.querySelector("[data-recipe-history]"), "provenance next to Run");
  const [from, to] = [fmtDate("2023-08-01T00:00:00Z"), fmtDate("2026-08-13T23:00:00Z")];
  assert.ok((history.textContent ?? "").includes(
    `Only 1h prices are checked here; other timeframes its saved settings use are read when it runs, and a setting that needs one that is not saved fails on its own while the run carries on (its log counts the failed settings). SOLUSDT: saved ${from} → ${to} (26,000 1h bars).`));
  assert.equal(document.querySelector("[data-recipe-history-missing]")?.textContent, MISSING);
  const eth = screen.getByRole("checkbox", { name: /ETHUSDT/ }) as HTMLInputElement;
  assert.equal(eth.disabled, true, "a symbol with nothing saved cannot be chosen");
  assert.match(eth.closest("label")?.textContent ?? "", /ETHUSDT \(no saved prices here\)/);
  const review = document.querySelector("[data-recipe-review]")?.textContent ?? "";
  const chosenOn = fmtDate("2025-07-20T00:00:00Z");
  assert.ok(review.includes(`over this recipe’s fixed dates (${from} → ${fmtDate("2026-08-13T23:59:59Z")}; only the part before ${chosenOn} is out-of-sample, `
    + `from ${chosenOn} on is the period these settings were chosen on (in-sample))`), review);
  // Review CMP-01b HIGH: the stretch the settings were chosen on is never called the out-of-sample check.
  assert.doesNotMatch(review, /kept for the check/);
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.deepEqual(sent, { treeId: "full3y1h", symbols: ["SOLUSDT"] });
});

test("CMP-01b: with nothing saved for any symbol there is no Run, only the sentence; unreported dates are said so (F2)", async () => {
  serve();
  const none = MISSING.replace("ETHUSDT", "SOLUSDT, ETHUSDT");
  server.routes.set("GET /api/research/optimize/recipes", () => withHistory([
    { symbol: "SOLUSDT", bars: 0, first: null, last: null }, { symbol: "ETHUSDT", bars: 0, first: null, last: null },
  ], none, { start: null, split: null, end: "2026-08-13T23:59:59Z" }));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  await openRecipes();
  fireEvent.change(screen.getByRole("combobox", { name: "Recipe" }), { target: { value: "full3y1h" } });
  await settle(3);
  assert.equal(document.querySelector("[data-recipe-history-missing]")?.textContent, none);
  assert.equal(screen.queryByRole("button", { name: "Run recipe" }), null, "no Run that would fail later");
  const review = document.querySelector("[data-recipe-review]")?.textContent ?? "";
  assert.ok(review.includes(`fixed dates (a start date set by the recipe and not reported → ${fmtDate("2026-08-13T23:59:59Z")})`), review);
  assert.doesNotMatch(review, /\?/, "never '? → today'");
  assert.equal(server.callsTo("/api/research/optimize/runs").filter((c) => c.method === "POST").length, 0);
});

test("CMP-01: a running recipe shows what the Research service measured, not an estimate", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => CMP_RECIPES);
  const RUN = "bt-20261217T120000Z-0123456789ab";
  let started = false;
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: started ? [{
    id: RUN, name: null, treeId: "optimizer1y15m", createdAt: "2026-12-17T12:00:00Z", state: "running", startedAt: new Date().toISOString(),
    endedAt: null, stopReason: null, symbolCount: 1, kind: "search", workers: 5,
    progress: { completed: 120, total: 400 }, current: { symbol: "SOLUSDT", fold: null },
  }] : [] }));
  server.routes.set("POST /api/research/optimize/runs", () => {
    started = true;
    return { run: { id: RUN, state: "running", startedAt: null }, queued: false, evaluationBudget: 50, workers: null };
  });
  await openRecipes();
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.match(document.querySelector("[data-recipe-progress]")?.textContent ?? "",
    /^Running — 120 of 400 done; now on SOLUSDT; 5 workers\. Started 0 min ago\./);
});

test("market data: a server Binance refuses (HTTP 451) says so on Backtest and Optimize before anything runs", async () => {
  serve();
  const SENTENCE = "Binance refuses market-data requests from this server's location, so Binance prices cannot be downloaded here. "
    + "A backtest or search over dates this server has not already stored will fail.";
  server.routes.set("GET /api/optimizer/runs/data-source", () => ({
    provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused_here", sentence: SENTENCE,
    detail: "api.binance.com answered HTTP 451 (restricted location).", checkedAt: "2026-12-14T10:00:00Z",
  }));
  await mount();
  const notice = assertPresent(document.querySelector("[data-market-data-notice]"), "the Backtest form says it up front");
  assert.equal(notice.textContent, SENTENCE);
  assert.doesNotMatch(notice.textContent ?? "", /451/, "the provider's status stays in the tooltip");
  assert.match(notice.getAttribute("title") ?? "", /HTTP 451/);
  const symbol = screen.getAllByRole("combobox").find((c) => [...(c as HTMLSelectElement).options].some((o) => o.value === "SOLUSDT"));
  assert.ok(symbol, "Binance markets stay selectable");

  fireEvent.click(taskTab("Optimize"));
  await settle(4);
  assert.equal(document.querySelector('[data-research-panel="optimize"] [data-market-data-notice]')?.getAttribute("data-market-data-notice"), "refused_here");
});

test("market data: a server that reaches Binance shows no notice", async () => {
  serve();
  server.routes.set("GET /api/optimizer/runs/data-source", () => ({
    provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "reachable", sentence: null, detail: null,
    checkedAt: "2026-12-14T10:00:00Z",
  }));
  await mount();
  assert.equal(document.querySelector("[data-market-data-notice]"), null);
});

test("UX-02 market data: a search priced from another provider does not carry the Binance warning; a Binance one does", async () => {
  serve();
  server.routes.set("GET /api/optimizer/runs/data-source", () => ({
    provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused_here",
    sentence: "Binance refuses market-data requests from this server's location, so Binance prices cannot be downloaded here.",
    detail: null, checkedAt: "2026-12-14T10:00:00Z",
  }));
  let providerId = "coinbase-spot";
  server.routes.set("POST /api/optimizer/runs/preview", () => ({
    commissionPct: 0.6,
    gridSize: 6, total: 6, sampled: false, seed: null, barsPerRun: 2160, budget: 50, maxBudget: 200,
    feedBarsPerRun: 18_000, feedBarsTotal: 108_000, feeds: [{ symbol: "SOLUSDT", interval: "1m", bars: 18_000 }],
    objectiveText: "Overall score = in-sample net result % − worst drop %.",
    dataSource: { venueId: "X", venueLabel: "X", providerId, providerLabel: providerId, providerSymbol: "SOL-USD" },
  }));
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(6);
  await new Promise((r) => setTimeout(r, 350)); // the preview is debounced
  await settle(4);
  assert.match(text(), new RegExp(`Prices from ${providerId}`), "the preview names the provider");
  // R25 (pages review F4): the Backtest panel stays mounted (hidden) once opened, so the check reads the Optimize panel.
  assert.equal(document.querySelector('[data-research-panel="optimize"] [data-market-data-notice]'), null, "no Binance warning above a Coinbase-priced search");

  cleanup();
  providerId = "binance-spot";
  await mount();
  fireEvent.click(taskTab("Optimize"));
  await settle(6);
  await new Promise((r) => setTimeout(r, 350)); // the preview is debounced
  await settle(4);
  assert.equal(document.querySelector('[data-research-panel="optimize"] [data-market-data-notice]')?.getAttribute("data-market-data-notice"), "refused_here");
});

test("RESBT-02 market data: on a 451 host whose forms start on Coinbase, the notice names Coinbase's source, not Binance's refusal", async () => {
  serve();
  const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
  const refused = { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused_here",
    sentence: "Binance refuses market-data requests from this server's location, so Binance prices cannot be downloaded here.",
    detail: null, checkedAt: "2026-12-16T10:00:00Z" };
  server.routes.set("GET /api/optimizer/runs/data-source", () => refused);
  const market = { symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot" };
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    binance: refused, suggestions: [market], defaultMarket: { ...market, reason: "Binance refuses this server." },
    sources: { COINBASE: { providerLabel: "Coinbase Exchange Spot", history: "History: as far back as it publishes; the result shows the dates actually loaded." } },
    fees: { COINBASE: { venueId: "COINBASE", takerPct: 0.6, basis: "Coinbase Exchange $0–10K tier taker", source: "https://help.coinbase.com/", checked: "2026-12-15" } },
  }));
  await mount();
  assert.equal(document.querySelector("[data-market-data-notice]"), null, "no Binance sentence above a Coinbase backtest");
  assert.match(document.querySelector("[data-market-source]")?.textContent ?? "",
    /^Prices from Coinbase Exchange Spot\. History: as far back as it publishes/);
  fireEvent.click(taskTab("Optimize"));
  await settle(6);
  assert.equal(document.querySelector("[data-market-data-notice]"), null, "nor above a Coinbase search");
  assert.equal(document.querySelector("[data-market-source]")?.getAttribute("data-market-source"), "COINBASE");
});

// ── OWNER17:RES-02: an account's own recipe results ──

const OWN_SEARCH = "bt-20261218T120000Z-0123456789b0";
const OWN_RECIPES = {
  ...CMP_RECIPES,
  strategies: [{ ...CMP_RECIPES.strategies[0]!, recipes: CMP_RECIPES.strategies[0]!.recipes.map((r) => ({
    ...r, resultsScope: "run",
    ...(r.kind === "replay" ? { retestsOwn: { sourceTree: "optimizer1y15m", runs: [
      { id: OWN_SEARCH, name: "Optimize ma_rr_v9 15m · quick", createdAt: "2026-12-18T12:00:00Z", symbols: ["BTCUSDT"] }] } } : {}),
  })) }],
};

test("RES-02: a replay of one's own results re-tests one's own search, on its symbols; a search has no shared leaderboard", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => OWN_RECIPES);
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [] }));
  let sent: Record<string, unknown> | null = null;
  server.routes.set("POST /api/research/optimize/runs", (body) => {
    sent = body as Record<string, unknown>;
    return { run: { id: "bt-20261218T130000Z-0123456789b1", state: "running", startedAt: null }, queued: false, evaluationBudget: null, workers: null };
  });
  await openRecipes();
  assert.equal(screen.queryByRole("link", { name: /This recipe.s leaderboard/ }), null, "an account's own search is not in the shared leaderboard");
  assert.match(document.querySelector("[data-recipe-review]")?.textContent ?? "", /fresh search of its own\. Its results are kept as yours only, never ranked against anyone\.$/);
  fireEvent.change(screen.getByRole("combobox", { name: "Recipe" }), { target: { value: "full3y1h" } });
  await settle(3);
  const source = screen.getByRole("combobox", { name: "Your search to re-test" }) as HTMLSelectElement;
  assert.equal(source.value, OWN_SEARCH);
  assert.ok(screen.getByRole("checkbox", { name: "BTCUSDT" }), "the search's own symbol");
  assert.equal(screen.queryByRole("checkbox", { name: "ETHUSDT" }), null, "not the recipe's saved list");
  fireEvent.click(screen.getByRole("button", { name: "Run recipe" }));
  await settle(6);
  assert.deepEqual(sent, { treeId: "full3y1h", symbols: ["BTCUSDT"], fromRun: OWN_SEARCH });
});

test("RES-02 / CMP-08 L6: ?recipeRun= opens that run with its own kept results, yours only", async () => {
  serve();
  server.routes.set("GET /api/research/optimize/recipes", () => OWN_RECIPES);
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [
    { id: OWN_SEARCH, name: "Optimize ma_rr_v9 15m · quick", treeId: "optimizer1y15m", createdAt: "2026-12-18T12:00:00Z", state: "completed",
      startedAt: null, endedAt: null, stopReason: null, symbolCount: 1, kind: "search", resultsScope: "run" }] }));
  server.routes.set(`GET /api/research/optimize/runs/${OWN_SEARCH}/results`, () => ({
    id: OWN_SEARCH, scope: "run", state: "completed", kind: "search", fromRun: null,
    results: { kind: "search", provisional: false, readAt: "2026-12-18T13:00:00Z",
      search: [{ symbol: "BTCUSDT", score: 12.5, metrics: { netPct: 8.2, ddPct: 3.1, winRate: 55, trades: 61, profitFactor: 1.7 },
        outOfSample: { netPct: -4.4, ddPct: 6.6, winRate: 30, trades: 47, profitFactor: 0.8 },
        full: { netPct: 3.4, ddPct: 7.7, winRate: null, trades: null, profitFactor: null }, inputs: { "Fast length": 20 } }] },
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&recipeRun=${OWN_SEARCH}`);
  await mount();
  await settle(8);
  const results = document.querySelector("[data-recipe-results]");
  assertPresent(results, "the run's results are shown without opening anything");
  assert.match(results!.textContent ?? "", /yours only: no other account sees them, and they are not ranked against anyone/);
  const row = within(results as HTMLElement).getByText("BTCUSDT").closest("tr")!;
  assert.match(row.textContent ?? "", /12\.50.*8\.20%.*3\.10%.*61.*Fast length 20/);
  // R25: the holdout and whole-window figures the engine wrote are shown next to the in-sample ones, labelled.
  const cells = [...row.querySelectorAll("td")].map((td) => td.textContent);
  assert.deepEqual(cells.slice(2, 10), ["+8.20%", "-3.10%", "61", "-4.40%", "-6.60%", "47", "+3.40%", "-7.70%"]);
  const head = results!.querySelector("[data-recipe-results-search] thead")!.textContent ?? "";
  assert.match(head, /In-sample.*Out-of-sample.*Full/);
});

test("R25: a stopped walk-forward says its results are partial and how far it got, with the evaluations each fold trained on", async () => {
  serve();
  const WF = "bt-20261221T120450Z-62a07099a9c0";
  const NOTE = "Stopped at 420 of 25,000 evaluations: these are partial results, from the work done before the stop.";
  server.routes.set("GET /api/research/optimize/recipes", () => OWN_RECIPES);
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [
    { id: WF, name: "Walk-forward ma_rr_v9 15m", treeId: "optimizer1y15m_wf", createdAt: "2026-12-21T12:04:50Z", state: "stopped",
      startedAt: null, endedAt: null, stopReason: "stopped-from-platform", symbolCount: 1, kind: "walk-forward", resultsScope: "run" }] }));
  server.routes.set(`GET /api/research/optimize/runs/${WF}/results`, () => ({
    id: WF, scope: "run", state: "stopped", kind: "walk-forward", fromRun: null,
    results: { kind: "walk-forward", provisional: false, readAt: "2026-12-21T12:30:00Z", partial: NOTE,
      folds: [{ fold: "F1", symbol: "BTCUSDT", skipped: null,
        train: { start: "2024-08-01T00:00:00.000Z", end: "2025-08-01T00:00:00Z", evaluations: 420, valid: 420 },
        test: { start: "2025-08-01T00:00:00Z", end: "2025-10-01T00:00:00Z" }, fee: { appliedPct: 0.6, basis: "venue_default_taker" },
        rules: [{ rule: "peak", trainScore: 1, train: { netPct: -21.59, ddPct: 22, winRate: 30, trades: 40, profitFactor: 0.4 },
          test: { netPct: -17.4, ddPct: 17.4, winRate: 25, trades: 12, profitFactor: 0.1 }, inputs: {} }] }] },
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&recipeRun=${WF}`);
  await mount();
  await settle(8);
  assert.equal(document.querySelector("[data-recipe-results-partial]")?.textContent, NOTE);
  const row = within(document.querySelector("[data-recipe-results-folds]") as HTMLElement).getByText("peak").closest("tr")!;
  assert.match(row.textContent ?? "", /F1.*BTCUSDT.*420 evaluations.*peak.*-21\.59%.*-17\.40%/);
  // The fee the engine applied for the venue, as the fold recorded it (not the recipe's 0.1% default).
  assert.equal(document.querySelector("[data-recipe-results-fees]")?.textContent, ". Fee applied per side: BTCUSDT 0.60% (venue default taker)");
});

// ── OWNER17:D1: recipes on the account's own computers (a hosted site) ──

test("D1: a hosted site's recipes run on your own computers: it says so, a waiting run says why, results say where they were computed", async () => {
  serve();
  const WAITING = "Waiting for one of your computers. Recipes run on the Research service of a computer you connected to this account, "
    + "with its compute runner on; none has taken this run yet. It starts as soon as one does.";
  const QUEUED = "bt-20261219T120000Z-00000000d1d1";
  server.routes.set("GET /api/research/optimize/recipes", () => ({ ...OWN_RECIPES, controller: null, resources: null, helpers: null,
    runsOn: { sentence: "Recipes run on the Research service of one of your own connected computers.", computers: [{ name: "Ada's Mac", reportedAt: "" }] } }));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [
    { id: QUEUED, name: "Optimize ma_rr_v9 15m · quick", treeId: "optimizer1y15m", createdAt: "2026-12-19T12:00:00Z", state: "created",
      startedAt: null, endedAt: null, stopReason: null, symbolCount: 1, kind: "search", resultsScope: "run", computer: null, waiting: WAITING, note: null },
    { id: OWN_SEARCH, name: "Optimize ma_rr_v9 15m · quick", treeId: "optimizer1y15m", createdAt: "2026-12-18T12:00:00Z", state: "completed",
      startedAt: null, endedAt: null, stopReason: null, symbolCount: 1, kind: "search", resultsScope: "run", computer: "Ada's Mac", waiting: null, note: null }] }));
  server.routes.set(`GET /api/research/optimize/runs/${QUEUED}/results`, () => ({ id: QUEUED, scope: "run", state: "created", results: null }));
  server.routes.set(`GET /api/research/optimize/runs/${OWN_SEARCH}/results`, () => ({
    id: OWN_SEARCH, scope: "run", state: "completed", kind: "search", fromRun: null,
    results: { kind: "search", provisional: false, readAt: "2026-12-18T13:00:00Z", computedOn: { where: "device", deviceName: "Ada's Mac" },
      search: [{ symbol: "BTCUSDT", score: 12.5, metrics: { netPct: 8.2, ddPct: 3.1, winRate: 55, trades: 61, profitFactor: 1.7 }, inputs: {} }] },
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&recipeRun=${QUEUED}`);
  await mount();
  await settle(8);
  assert.match(document.querySelector("[data-recipes-on-computers]")?.textContent ?? "", /your own connected computers\. Offered by: Ada's Mac\./);
  assert.equal(document.querySelector("[data-technical-monitor]"), null, "no Research service address on a hosted site");
  assert.equal(document.querySelector("[data-recipe-progress]")?.textContent?.startsWith(WAITING), true, "the waiting run says why, in words");
  fireEvent.click(screen.getByRole("button", { name: `Show Optimize ma_rr_v9 15m · quick` }));
  await settle(8);
  assert.match(document.querySelector("[data-recipe-results-computed-on]")?.textContent ?? "",
    /Computed on your computer .Ada's Mac. by its own Research service/);
});

test("D1 recheck: a run held for one computer says when that computer was last seen", async () => {
  serve();
  const HELD = "bt-20261219T130000Z-00000000d1d2";
  server.routes.set("GET /api/research/optimize/recipes", () => ({ ...OWN_RECIPES, controller: null, resources: null, helpers: null,
    runsOn: { sentence: "Recipes run on the Research service of one of your own connected computers.", computers: [{ name: "Ada's Mac", reportedAt: "" }] } }));
  server.routes.set("GET /api/research/optimize/runs", () => ({ runs: [
    { id: HELD, name: "Optimize ma_rr_v9 15m · quick", treeId: "optimizer1y15m", createdAt: "2026-12-19T13:00:00Z", state: "created",
      startedAt: null, endedAt: null, stopReason: null, symbolCount: 1, kind: "search", resultsScope: "run", computer: "Ada's Mac",
      computerLastSeenAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      waiting: "Waiting for your computer \"Ada's Mac\", whose Research service holds this run.", note: null }] }));
  server.routes.set(`GET /api/research/optimize/runs/${HELD}/results`, () => ({ id: HELD, scope: "run", state: "created", results: null }));
  window.history.replaceState(null, "", `/research?tab=optimize&recipeRun=${HELD}`);
  await mount();
  await settle(8);
  assert.match(document.querySelector("[data-recipe-progress]")?.textContent ?? "", /holds this run\. “Ada's Mac” was last seen 3h ago\./);
});
