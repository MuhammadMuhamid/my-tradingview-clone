/*
 * RES-01 — one Research entry: the task tabs, the visible defaults, Optimize's
 * honest states, and X-11's interrupted / cancel wording, mounted as the page
 * against the fixture origin.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathParamsContext, PathnameContext, SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { assertPresent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import ResearchPage from "@/app/research/page";
import { resetSessionForTests } from "@/lib/session";
import type { Backtest, Strategy } from "@/lib/types";

beforeEach(() => { resetBrowser(); resetSessionForTests(); window.history.replaceState(null, "", "/research"); });
after(closeBrowser);

const ROUTER = { push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {}, forward: () => {}, refresh: () => {}, hmrRefresh: () => {} };
function Route({ children }: { children: ReactNode }) {
  return (
    <AppRouterContext.Provider value={ROUTER as never}>
      <PathnameContext.Provider value="/research">
        <PathParamsContext.Provider value={{}}>
          <SearchParamsContext.Provider value={new URLSearchParams() as never}>{children}</SearchParamsContext.Provider>
        </PathParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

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
  server.routes.set("POST /api/optimizer/runs/preview", () => ({
    gridSize: 6, total: 6, sampled: false, seed: null, barsPerRun: 2160, budget: 50, maxBudget: 200,
    objectiveText: "Overall score = in-sample net result % − worst drop %. Settings with fewer than 10 in-sample trades are not scored.",
  }));
}

const mount = async () => { render(<Route><ResearchPage /></Route>); await settle(6); };
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

test("Research has four task tabs, each with its purpose, and Backtest shows its defaults", async () => {
  serve();
  await mount();
  const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
  assert.deepEqual(tabs, ["Backtest", "Optimize", "Stress", "Results"]);
  assert.equal(screen.getByRole("tab", { name: "Backtest" }).getAttribute("aria-selected"), "true");
  assert.match(text(), /Test one set of settings: replays it over past prices, including fees/);
  const defaults = assertPresent(document.querySelector("[data-backtest-defaults]"), "the defaults line");
  assert.match(defaults.textContent ?? "", /^Using defaults: last 30 days · 5m · fees 0\.1 % per order · slippage 2 ticks · last 20 % shown separately · 1,000 USDT starting balance\. Change$/);
  assertPresent(screen.queryByRole("link", { name: "Advanced research" }), "the Research app stays linked as Advanced research");

  fireEvent.click(screen.getByRole("tab", { name: "Stress" }));
  await settle(4);
  assert.match(text(), /Test in the worst market periods/);
  assert.equal(screen.getByRole("link", { name: "Open Stress" }).getAttribute("href"), "/stress", "/stress keeps working");
  assert.match(window.location.search, /tab=stress/, "the open tab is in the address");
});

test("Optimize states the exact count and the plan before running, with the caution in plain words", async () => {
  serve();
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "Optimize" }));
  await settle(6);
  assert.match(text(), /Find better settings: tries many settings and ranks them\. The top one is partly luck/);
  const defaults = assertPresent(document.querySelector("[data-optimize-defaults]"), "visible defaults");
  assert.match(defaults.textContent ?? "", /^Using defaults: 1,000 USDT starting balance · fixed 930 USDT per trade · fees 0\.1 % per order · slippage 2 ticks/);
  assertPresent(screen.queryByRole("textbox", { name: "Values to try for Reward : Risk ratio" }), "a sensible setting is pre-chosen");
  await new Promise((r) => setTimeout(r, 350));
  await settle(4);
  const review = assertPresent(document.querySelector("[data-optimize-review]"), "the review");
  assert.match(review.textContent ?? "", /6 settings will be tested on MA \+ R:R v9/);
  assert.match(review.textContent ?? "", /the rest of the period is reported beside each row and is not used to rank/);
  assertPresent(screen.queryByRole("button", { name: "Test 6 settings" }), "the button names the count");
  const sent = server.callsTo("/api/optimizer/runs/preview").at(-1)!.body as { varied: { key: string; values: unknown[] }[]; budget: number };
  assert.equal(sent.budget, 50);
  assert.ok(sent.varied.some((v) => v.key === "rrRatio"));
  assert.doesNotMatch(text(), /profitable|winning/i);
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
      later: { netPct: -1, trades: 8 }, score: 3, unscored: null, fewTrades: true, heldUp: "no" }],
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&run=${RUN}`);
  await mount();
  await settle(4);
  const progress = assertPresent(document.querySelector("[data-optimize-progress]"), "progress");
  assert.match(progress.textContent ?? "", /Tested 2 of 3 settings/);
  assertPresent(screen.queryByRole("button", { name: "Cancel this search" }), "a running search can be cancelled");
  const table = screen.getByRole("table", { name: "Tested settings, ranked" });
  assert.match(table.textContent ?? "", /In-sample \(used to rank\)/);
  assert.match(table.textContent ?? "", /Out-of-sample \(not used to rank\)/);
  assert.match(table.textContent ?? "", /few trades/);
  assert.match(text(), /partly luck/);
});

test("Advanced recipes: an honest sentence when Research is not running, and for a strategy with no recipe", async () => {
  serve();
  const DOWN = "Optimization needs the Research service, which is not running. Backtest and Stress work without it.";
  server.routes.set("GET /api/research/optimize/recipes", () => new Response(JSON.stringify({ error: DOWN, code: "research_unavailable" }), {
    status: 503, headers: { "content-type": "application/json" } }));
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "Optimize" }));
  await settle(4);
  const details = screen.getByText("Advanced research recipes").closest("details")!;
  details.open = true;
  fireEvent(details, new window.Event("toggle"));
  await settle(6);
  assert.equal(document.querySelector("[data-recipes-unavailable]")?.textContent, DOWN);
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
  fireEvent.click(screen.getByRole("tab", { name: "Optimize" }));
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
  assertPresent(within(table).queryByText(/^Interrupted: the worker running it stopped reporting/), "the row says what happened");
  fireEvent.click(within(table).getByRole("button", { name: /^Cancel SOLUSDT 1h run/ }));
  await settle(4);
  assert.ok(cancelled, "Cancel asked the server");
  assertPresent(within(table).queryByText("cancelled"), "the row now reads cancelled");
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
      config: { strategyKey: "ma_rr_v9", baseParams: {}, seed: null },
      configDigest: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    },
    dataset: { fingerprint: "c0ffee0123456789", consistent: true, recorded: 1, warning: null },
    rows: [
      { rank: 1, backtestId: "b1b1b1b1-0000-4000-8000-000000000001", settings: { rrRatio: 2 },
        inSample: { netPct: 4, worstDropPct: 1, trades: 40, profitFactor: 1.3 }, later: { netPct: -1, trades: 18 },
        score: 4, unscored: null, fewTrades: false, heldUp: "no" },
      { rank: null, backtestId: "b1b1b1b1-0000-4000-8000-000000000002", settings: { rrRatio: 1 },
        inSample: { netPct: null, worstDropPct: null, trades: null, profitFactor: null }, later: { netPct: null, trades: null },
        score: null, unscored: "Interrupted before it finished.", fewTrades: false, heldUp: null },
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
  assert.match(table.textContent ?? "", /Worst dropTradesNet resultNet resultTradesHeld up\?/,
    "the ranking column is named after the objective (Net result), not a fixed 'Overall score'");
  assert.match(table.textContent ?? "", /Interrupted before it finished\./);
  const inputs = assertPresent(document.querySelector("[data-optimize-inputs]"), "recorded inputs");
  assert.match(inputs.textContent ?? "", /engine v2-corrected · settings abcdef012345 · candles c0ffee012345 \(same for all 1 tested\)/);
  const apply = screen.getByRole("link", { name: "Backtest settings rrRatio 2" });
  assert.equal(apply.getAttribute("href"), "/research?from=b1b1b1b1-0000-4000-8000-000000000001",
    "apply: the Backtest form prefilled with this row's settings");
  assert.match(text(), /1 interrupted/);
});

test("an ordinary account gets Optimize only: its own searches, no admin tabs, links or recipes", async () => {
  serve();
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "33333333-3333-4333-8333-333333333333", email: "u@example.test", displayName: "U", avatarUrl: null,
      role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
  server.routes.set("GET /api/optimizer/runs/strategies", () => ({ strategies: [{ id: 1, key: "ma_rr_v9", name: "MA + R:R v9" }] }));
  server.routes.set(`GET /api/optimizer/runs/${RUN_ID}`, () => finishedRun());
  window.history.replaceState(null, "", `/research?run=${RUN_ID}`);
  await mount();
  await settle(6);
  assert.equal(screen.queryAllByRole("tab").length, 0, "no Backtest / Stress / Results tabs");
  assert.match(document.querySelector("[data-user-optimize-note]")?.textContent ?? "", /Your searches are private to you/);
  assert.equal(screen.getByRole("combobox", { name: "Strategy to optimize" }).textContent, "MA + R:R v9",
    "strategies come from the search route, not the admin-only /api/strategies");
  assert.equal(server.callsTo("/api/strategies").length, 0);
  assert.equal(server.callsTo("/api/backtests").length, 0);
  assert.equal(screen.queryByText("Advanced research recipes"), null);
  assertPresent(screen.queryByRole("table", { name: "Tested settings, ranked" }), "the run opens");
  assert.equal(screen.queryByRole("link", { name: "Open" }), null, "no link into the administrator's backtest pages");
  assert.equal(screen.queryByRole("link", { name: /^Backtest settings/ }), null);
  assertPresent(screen.queryByText("Searches (Find better settings)"), "the account's own searches are listed");
});
