/*
 * OWNER17:CMP-07 — Research → Results is the account's run history: every
 * kind, from the server, reopening each run by its own id with its own
 * market. Mounted as the page against the fixture origin.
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
import OptimizersPage from "@/app/optimizers/page";
import { resetSessionForTests } from "@/lib/session";
import { Nav } from "@/components/Nav";
import type { RunHistoryItem } from "@/lib/api";

beforeEach(() => { resetBrowser(); resetSessionForTests(); window.history.replaceState(null, "", "/research?tab=results"); });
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

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const SEARCH_ID = "5e5e5e5e-0000-4000-8000-000000000001";
const BT_ID = "b7b7b7b7-0000-4000-8000-000000000001";
const STRESS_ID = "57575757-0000-4000-8000-000000000001";
const RECIPE_ID = "bt-20261214T120000Z-0123456789ab";

function item(over: Partial<RunHistoryItem>): RunHistoryItem {
  return {
    ref: { kind: over.kind ?? "backtest", id: over.id ?? BT_ID }, kind: "backtest", id: BT_ID,
    createdAt: "2026-12-18T10:00:00.000Z", updatedAt: "2026-12-18T10:05:00.000Z",
    strategy: { id: 1, key: "ma_rr_v9", name: "MA + R:R v9" }, script: null, recipe: null,
    symbol: "SOLUSDT", symbols: null, timeframe: "1h", startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-02-01T00:00:00.000Z",
    state: "done", reason: null, where: "server", device: null, progress: null, ...over,
  } as RunHistoryItem;
}

const RUNS: RunHistoryItem[] = [
  item({ kind: "search", id: SEARCH_ID, ref: { kind: "search", id: SEARCH_ID }, symbol: "ETHUSDT", timeframe: "15m", state: "running",
    strategy: null, script: { id: "p1", name: "My RSI" }, where: "both", device: "Ada Mac", progress: { done: 3, finished: 4, total: 10 } }),
  item({ kind: "backtest", id: BT_ID, symbol: COINBASE, state: "interrupted", where: "device", device: "Ada Mac",
    reason: "Interrupted: the computers that took this run stopped reporting 3 times." }),
  item({ kind: "stress", id: STRESS_ID, ref: { kind: "stress", id: STRESS_ID }, state: "waiting", where: null, progress: { done: 0, finished: 0, total: 5 } }),
  item({ kind: "recipe", id: RECIPE_ID, ref: { kind: "recipe", id: RECIPE_ID }, strategy: null, symbol: null, timeframe: null,
    startTime: null, endTime: null, symbols: ["SOLUSDT", "BTCUSDT"], state: "stopped", reason: "stopped-from-platform", where: null,
    recipe: { treeId: "optimizer1y15m", kind: "walk-forward", name: "Walk-forward mtf_lean 15m", settings: {} } }),
];

function serve(runs: RunHistoryItem[] = RUNS, next: string | null = null): void {
  server.routes.set("GET /api/strategies", () => [{ id: 1, key: "ma_rr_v9", name: "MA + R:R v9", description: null, pineSource: null }]);
  server.routes.set("GET /api/backtests", () => []);
  server.routes.set("GET /api/stress/runs", () => []);
  server.routes.set("GET /api/optimizer/runs", () => ({ runs: [] }));
  server.routes.set("GET /api/optimizer/trees", () => ({ trees: [] }));
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "reachable", sentence: null, detail: null, checkedAt: "" },
    suggestions: [], defaultMarket: null, fees: {},
  }));
  server.routes.set("GET /api/runs", (_b: unknown, url: URL) => url.searchParams.get("before")
    ? { runs: [item({ id: "b7b7b7b7-0000-4000-8000-0000000000ff", symbol: "ADAUSDT", createdAt: "2026-12-01T00:00:00.000Z" })], next: null, recipesNote: null }
    : { runs, next, recipesNote: null });
  server.routes.set(`GET /api/optimizer/runs/${SEARCH_ID}`, () => ({
    run: { id: SEARCH_ID, strategyId: 1, symbol: "ETHUSDT", timeframe: "15m", startTime: "2026-01-01T00:00:00Z", endTime: "2026-04-01T00:00:00Z",
      varied: [{ key: "rrRatio", values: [1, 2] }], objective: { metric: "score", minTrades: 10, ddWeight: 1, maxDrawdownPct: null },
      objectiveText: "Overall score.", budget: 50, gridSize: 2, total: 2, sampled: false, seed: null, holdoutFraction: 0.2,
      initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, status: "done", error: null,
      createdAt: "2026-12-14T10:00:00Z", finishedAt: "2026-12-14T10:05:00Z", pine: null },
    progress: { total: 2, done: 2, failed: 0, cancelled: 0, interrupted: 0, running: 0, waiting: 0, finished: 2 },
    caution: "Many settings were compared.", inputs: null,
    dataset: { fingerprint: null, consistent: true, recorded: 0, warning: null },
    engine: { recorded: null, consistent: true, refused: 0, warning: null }, applied: null, holdout: null, rows: [],
  }));
}

function standardAccount(): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "33333333-3333-4333-8333-333333333333", email: "u@example.test", displayName: "U", avatarUrl: null,
      role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
  server.routes.set("GET /api/optimizer/runs/strategies", () => ({ strategies: [{ id: 1, key: "ma_rr_v9", name: "MA + R:R v9" }] }));
}

const mount = async () => { render(<Route><ResearchPage /></Route>); await settle(8); };
const historyTable = () => screen.getByRole("table", { name: "Run history" });
const rowOf = (kind: string, id: string) => assertPresent(document.querySelector(`[data-run-ref="${kind}:${id}"]`), `${kind} ${id}`);
const cells = (el: Element) => [...el.querySelectorAll("td")].map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim());

test("Results lists every kind with what ran, the market by ticker and venue, dates, status in words and where it ran", async () => {
  serve();
  await mount();
  assert.equal(taskTab("Results").getAttribute("aria-current"), "page");
  historyTable();
  const search = cells(rowOf("search", SEARCH_ID));
  assert.deepEqual(search.slice(0, 4), ["Search (Pine)", "My RSI", "ETHUSDT · Binance", "15m"]);
  assert.match(search[5]!, /^Running4 of 10 settings finished$/);
  // R25 (pages review F2): an Outcome column follows Status, so "Where it ran" is the ninth cell.
  assert.equal(search[8], "On this server and your computers");
  const bt = cells(rowOf("backtest", BT_ID));
  assert.deepEqual([bt[0], bt[1], bt[2]], ["Backtest", "MA + R:R v9", "BTCUSD · Coinbase"], "a canonical id is shown as its ticker, never the raw id");
  assert.match(bt[5]!, /^Interrupted/);
  assert.equal(bt[8], 'On your computer "Ada Mac"');
  assert.doesNotMatch(historyTable().textContent ?? "", /instrument:v1:/);
  const stress = cells(rowOf("stress", STRESS_ID));
  assert.deepEqual([stress[0], stress[5], stress[8]], ["Stress", "Waiting0 of 5 windows finished", "Not started"]);
  const recipe = cells(rowOf("recipe", RECIPE_ID));
  assert.deepEqual([recipe[0], recipe[1], recipe[2], recipe[4]], ["Recipe · walk-forward", "Walk-forward mtf_lean 15m", "SOLUSDT · Binance, BTCUSDT · Binance", "—"]);
  assert.match(recipe[5]!, /^Stopped/);
  assert.equal(recipe[8], "Not reported yet", "review L1: a recipe's computers are not claimed to be this server");
  // No estimate anywhere: no percent, no "remaining".
  assert.doesNotMatch(historyTable().textContent ?? "", /%|remaining|ETA/i);
});

test("Reopen opens each run by its own id on the page that shows it", async () => {
  serve();
  await mount();
  const reopen = (kind: string, id: string) => within(rowOf(kind, id) as HTMLElement).getByText("Reopen");
  assert.equal(reopen("backtest", BT_ID).getAttribute("href"), `/research/${BT_ID}`);
  assert.equal(reopen("stress", STRESS_ID).getAttribute("href"), `/stress?run=${STRESS_ID}`);
  fireEvent.click(reopen("search", SEARCH_ID));
  await settle(8);
  assert.equal(taskTab("Optimize").getAttribute("aria-current"), "page");
  assert.ok(server.callsTo(`/api/optimizer/runs/${SEARCH_ID}`).length > 0, "the search is read from the server by its id");
  const url = new URL(window.location.href);
  assert.equal(url.searchParams.get("run"), SEARCH_ID, "the open search is in the address, so a reload reopens it");
  assert.equal(url.searchParams.get("tab"), "optimize");
});

test("a reload (or another device) with the address reopens the same search, on its own market", async () => {
  serve();
  window.history.replaceState(null, "", `/research?tab=optimize&run=${SEARCH_ID}`);
  await mount();
  assert.equal(taskTab("Optimize").getAttribute("aria-current"), "page");
  assert.ok(server.callsTo(`/api/optimizer/runs/${SEARCH_ID}`).length > 0);
  cleanup();
  // Reload: nothing in the browser but the address.
  resetBrowser(); resetSessionForTests(); serve();
  window.history.replaceState(null, "", `/research?tab=optimize&run=${SEARCH_ID}`);
  await mount();
  assert.ok(server.callsTo(`/api/optimizer/runs/${SEARCH_ID}`).length > 0, "reopened after the reload");
  // Review L7: the open search's own header, from the server's row — not any ETHUSDT on the page.
  assert.ok(screen.getByText(/ · ETHUSDT · Binance 15m — 2 settings$/), "the search's own market and timeframe, from the server");
});

// OWNER17:ACCT-A superseded policy: an ordinary account had four tabs and its client never asked for the recipe
// leaderboards (a role check). New regression: every tab; the server answers "the owner's" and nothing is drawn.
test("ACCT-A: an ordinary account has Results with its own history; the owner's leaderboards are left out by the server", async () => {
  serve([RUNS[0]!, RUNS[1]!]);
  standardAccount();
  server.routes.set("GET /api/optimizer/trees", () => new Response(JSON.stringify({ code: "owner_research",
    error: "Recipe leaderboards are this installation owner's own Research results, so they are not shared with other accounts." }),
  { status: 404, headers: { "content-type": "application/json" } }));
  await mount();
  assert.deepEqual(taskTabs().map((t) => t.textContent), ["Backtest", "Optimize", "Stress", "Results", "Computers"]);
  assert.equal(taskTab("Results").getAttribute("aria-current"), "page");
  rowOf("search", SEARCH_ID);
  rowOf("backtest", BT_ID);
  await settle(4);
  // R25 final-2 F1 (intentional): inside Results a non-owner account does not ask for the owner-only trees —
  // the read is refused by design (the server's gate is unchanged and still decides), and asking logged a
  // console error on every load. /optimizers still asks, for the server's own sentence.
  assert.equal(server.callsTo("/api/optimizer/trees").length, 0, "no request whose refusal is known");
  assert.equal(screen.queryByText("Recipe leaderboards"), null, "nothing of the owner's leaderboards is drawn");
  assert.doesNotMatch(document.body.textContent ?? "", /not shared with other accounts/, "inside Results, not even the refusal");
});

test("older runs load on request; a history that cannot be read says so, not 'no runs'", async () => {
  serve(RUNS, "1765000000000000_x");
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Show older runs" }));
  await settle(6);
  assert.ok(server.callsTo("/api/runs?before=1765000000000000_x").length > 0);
  rowOf("backtest", "b7b7b7b7-0000-4000-8000-0000000000ff");
  assert.equal(screen.queryByRole("button", { name: "Show older runs" }), null, "the last page");
  cleanup();

  resetBrowser(); resetSessionForTests(); serve();
  server.routes.set("GET /api/runs", () => new Response("down", { status: 500 }));
  window.history.replaceState(null, "", "/research?tab=results");
  await mount();
  const alert = screen.getAllByRole("alert").find((a) => /runs/.test(a.textContent ?? ""));
  assert.ok(alert, "the failure is said");
  assert.match(alert!.textContent ?? "", /not a statement that you have no runs/);
  assert.equal(screen.queryByText(/No runs yet/), null);
});

test("review L5: a row created in the same millisecond as the first page's last row stays after a re-read", async () => {
  const first = [item({ id: "b7b7b7b7-0000-4000-8000-000000000011", state: "running", createdAt: "2026-12-18T10:00:00.000Z" })];
  const tie = item({ id: "b7b7b7b7-0000-4000-8000-000000000010", symbol: "ADAUSDT", createdAt: "2026-12-18T10:00:00.000Z" });
  serve(first, "1_x");
  server.routes.set("GET /api/runs", (_b: unknown, url: URL) => url.searchParams.get("before")
    ? { runs: [tie], next: null, recipesNote: null } : { runs: first, next: "1_x", recipesNote: null });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Show older runs" }));
  await settle(6);
  rowOf("backtest", tie.id);
  // The running row makes the page re-read its first page; the tied older row must survive the merge.
  await new Promise((r) => setTimeout(r, 5_300));
  await settle(4);
  assert.ok(server.callsTo("/api/runs").filter((c) => !c.path.includes("before")).length >= 2, "the first page was read again");
  rowOf("backtest", tie.id);
});

test("ACCT-A: /optimizers, opened by another account, says the leaderboards are the owner's, in the server's words", async () => {
  standardAccount();
  const SENTENCE = "Recipe leaderboards are this installation owner's own Research results, so they are not shared with other accounts.";
  server.routes.set("GET /api/optimizer/trees", () => new Response(JSON.stringify({ code: "owner_research", error: SENTENCE }),
    { status: 404, headers: { "content-type": "application/json" } }));
  render(<OptimizersPage />);
  await settle(6);
  assert.equal(document.querySelector("[data-owner-research]")?.textContent, SENTENCE);
  assert.equal(server.callsTo("/api/optimizer/leaderboard").length, 0, "no leaderboard is asked for");
  assert.doesNotMatch(document.body.textContent ?? "", /administrator/);
});

test("R23 D4: the history filters by kind, status and text over the rows read, and a failed backtest's reason is the reader's sentence", async () => {
  const RAW = 'Binance 451: { "code": 0, "msg": "Service unavailable from a restricted location" }';
  serve([...RUNS, item({ id: "b7b7b7b7-0000-4000-8000-000000000002", symbol: "SOLUSDT", timeframe: "5m", state: "failed", reason: RAW })]);
  await mount();
  const rows = () => document.querySelectorAll("table[aria-label='Run history'] tbody tr").length;
  assert.equal(rows(), 5);
  const failedRow = document.querySelector<HTMLElement>("[data-run-ref='backtest:b7b7b7b7-0000-4000-8000-000000000002']")!;
  assert.doesNotMatch(failedRow.textContent ?? "", /"code": 0/, "a provider's raw response is never the row's copy");
  assert.ok(failedRow.querySelector(`[title='${RAW.replace(/'/g, "\\'")}']`), "the engine's own words stay on hover");

  fireEvent.change(screen.getByRole("combobox", { name: "Kind" }), { target: { value: "backtest" } });
  await settle();
  assert.equal(rows(), 2, "backtests only");
  fireEvent.change(screen.getByRole("combobox", { name: "Status" }), { target: { value: "failed" } });
  await settle();
  assert.equal(rows(), 2, "failed and interrupted backtests");
  fireEvent.change(screen.getByRole("textbox", { name: "Filter runs" }), { target: { value: "5m" } });
  await settle();
  assert.equal(rows(), 1);
  assert.match(document.body.textContent ?? "", /1 of the 5 loaded runs match/);
  fireEvent.change(screen.getByRole("textbox", { name: "Filter runs" }), { target: { value: "no such run" } });
  await settle();
  assert.ok(document.querySelector("[data-history-no-match]"), "an empty result says so in the table");
  assert.equal(server.calls.filter((c) => c.method !== "GET").length, 0, "filtering deletes or re-queries nothing");
});
