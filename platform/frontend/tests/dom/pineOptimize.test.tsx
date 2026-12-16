/*
 * PINEOPT-01 — a Pine strategy's settings search, end to end in the browser:
 * "Optimize this script" in the Pine editor → Research → Optimize with the
 * script chosen and its inputs proposed → the search's rows by input title →
 * "Apply to script" back into the chart's Pine editor with those values.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { fireEvent, screen } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathParamsContext, PathnameContext, SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { advance, closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import ResearchPage from "@/app/research/page";
import { PineEditor } from "@/components/tv/PineEditor";
import { resetSessionForTests } from "@/lib/session";
import { parsePineApplyLink, pineDefaultValues, pineFields } from "@/lib/pineSearch";
import { parseValues } from "@/components/research/OptimizeTab";
import { createWorkspace, WORKSPACE_STORAGE_KEY } from "@/lib/workspace";

after(closeBrowser);
beforeEach(() => { resetBrowser(); resetSessionForTests(); });

const ID = "3f2a1b0c-1111-4222-8333-444455556666";
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const SOURCE = '//@version=5\nstrategy("MA cross")\nfastLen = input.int(1, "Fast length", minval=1)\nslowLen = input.int(3, "Slow length", minval=2)\n';
const SCRIPT = { id: ID, name: "MA cross", source: SOURCE, kind: "strategy", createdAt: "", updatedAt: "", revision: "4" };
const INPUTS = [
  { key: "fastLen", title: "Fast length", type: "int", defval: 1, minval: 1 },
  { key: "slowLen", title: "Slow length", type: "int", defval: 3, minval: 2 },
  { key: "src", title: "Source", type: "source", defval: "close" },
];
const META = { kind: "strategy", title: "MA cross", shortTitle: "", overlay: true, format: "price", precision: 2,
  inputs: INPUTS, warnings: [], securityTimeframes: [], strategy: { initialCapital: 10000 } };
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

function servePine(): void {
  server.routes.set("GET /api/pine", () => [SCRIPT]);
  server.routes.set(`GET /api/pine/${ID}`, () => SCRIPT);
  server.routes.set("POST /api/pine/compile", () => ({ ok: true, meta: META, errors: [] }));
}

test("the Pine editor offers 'Optimize this script' for a saved strategy, on the chart's market", async () => {
  servePine();
  server.routes.set("POST /api/pine/run", () => ({ ok: true, errors: [], meta: META, times: [], plots: [],
    metrics: { netProfitPct: 1, maxDrawdownPct: 1, totalTrades: 3, winRatePct: 50, profitFactor: 1.2 } }));
  render(<PineEditor symbol={COINBASE} timeframe="1h" startTime="2026-01-01T00:00:00Z" endTime="2026-02-01T00:00:00Z"
    onApplyToChart={() => {}} appliedCount={0} openScript={SCRIPT as never} />);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Compile" }));
  await settle(6);
  const link = screen.getByRole("link", { name: "Optimize this script" });
  const q = new URL(link.getAttribute("href")!, "http://x").searchParams;
  assert.equal(q.get("tab"), "optimize");
  assert.equal(q.get("pine"), ID);
  assert.equal(q.get("symbol"), COINBASE);
  assert.equal(q.get("timeframe"), "1h");
  // An unsaved edit: the search would run the saved text, so the button waits for a save.
  fireEvent.change(document.querySelector("textarea")!, { target: { value: `${SOURCE}// edited\n` } });
  await settle(2);
  assert.equal(screen.queryByRole("link", { name: "Optimize this script" }), null);
  assert.match(text(), /Save the script first: a search runs the saved version\./);
});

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

test("Optimize opens on the script, proposes its inputs, and its results apply back to the script", async () => {
  const RUN = "9a8b7c6d-0000-4000-8000-0000000000aa";
  servePine();
  server.routes.set("GET /api/strategies", () => [{ id: 1, key: "ma_rr_v9", name: "MA + R:R v9", description: null, pineSource: null }]);
  server.routes.set("GET /api/backtests", () => []);
  server.routes.set("GET /api/stress/runs", () => []);
  server.routes.set("GET /api/optimizer/runs", () => ({ runs: [] }));
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "reachable", sentence: null, detail: null, checkedAt: "" },
    suggestions: [], defaultMarket: null, fees: {} }));
  const pine = { scriptId: ID, revision: "4", name: "MA cross", inputs: INPUTS, labels: { fastLen: "Fast length", slowLen: "Slow length", src: "Source" },
    settings: {}, effective: { initialCapital: 10000, commissionType: "percent", commissionValue: 0.6, slippageTicks: 2,
      qtyType: "cash", qtyValue: 930, processOrdersOnClose: false } };
  server.routes.set("POST /api/optimizer/runs/preview", () => ({
    gridSize: 9, total: 9, sampled: false, seed: null, barsPerRun: 200, budget: 50, maxBudget: 200,
    feedBarsPerRun: 1700, feedBarsTotal: 15300, feeds: [], objectiveText: "Overall score = …", commissionPct: 0.6,
    dataSource: { venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot", providerLabel: "Coinbase", providerSymbol: "BTC-USD" },
    pine }));
  // Recorded at revision 3; the script is saved at revision 4 now (review L1).
  const run = { id: RUN, strategyId: null, pine: { ...pine, revision: "3", settings: { commissionPct: 0.1 } }, symbol: COINBASE, timeframe: "1h", startTime: "2026-09-01T00:00:00Z",
    endTime: "2026-10-01T00:00:00Z", varied: [{ key: "fastLen", values: [1, 2] }, { key: "slowLen", values: [2, 3, 4] }],
    objectiveText: "Overall score = …", budget: 50, gridSize: 6, total: 6, sampled: false, seed: null, holdoutFraction: 0.2,
    initialCapital: 10000, commissionPct: 0.6, slippageTicks: 2, status: "done", error: null, createdAt: "", finishedAt: "" };
  server.routes.set("POST /api/optimizer/runs", () => new Response(JSON.stringify({ run, progress: {}, inputs: null }),
    { status: 201, headers: { "content-type": "application/json" } }));
  server.routes.set(`GET /api/optimizer/runs/${RUN}`, () => ({
    run, progress: { total: 6, done: 6, failed: 0, cancelled: 0, interrupted: 0, running: 0, waiting: 0, finished: 6 },
    caution: "Many settings were compared, so the top one is partly luck.",
    inputs: { version: "optimization-inputs.v1", engine: { version: "pine-v1", fingerprint: "pine:abcdef0123456789" },
      dataset: { provider: "coinbase-spot", symbol: COINBASE, timeframe: "1h", requested: { startMs: 0, endMs: 1 }, startMs: 0, endMs: 1,
        holdoutFraction: 0.2, inSample: { startMs: 0, endMs: 1 }, outOfSample: { startMs: 0, endMs: 1 } },
      config: { strategyKey: "pine", pine: { scriptId: ID, settings: {} }, baseParams: { mode: "Both" }, seed: null,
        varied: run.varied, budget: 50, objective: { minTrades: 0, ddWeight: 1 }, initialCapital: 10000, commissionPct: 0.6, slippageTicks: 2 },
      configDigest: "0123456789abcdef" },
    rows: [{ rank: 1, backtestId: "b1", settings: { fastLen: 1, slowLen: 3 },
      inSample: { netPct: 7.9, worstDropPct: 1.2, trades: 10, profitFactor: 3 }, outOfSample: { netPct: 1.5, trades: 3 },
      score: 7.9, infinite: false, unscored: null, fewTrades: true }],
    holdout: null,
  }));
  window.history.replaceState(null, "", `/research?tab=optimize&pine=${ID}&symbol=${encodeURIComponent(COINBASE)}&timeframe=1h`);
  render(<Route><ResearchPage /></Route>);
  await settle(10);
  const select = screen.getByRole("combobox", { name: "Strategy to optimize" }) as HTMLSelectElement;
  assert.equal(select.value, `pine:${ID}`);
  const fast = screen.getByRole("textbox", { name: "Values to try for Fast length" }) as HTMLInputElement;
  assert.equal(fast.value, "1, 2", "the default and a step either side, inside minval 1");
  assert.equal((screen.getByRole("textbox", { name: "Values to try for Slow length" }) as HTMLInputElement).value, "2, 3, 4");
  assert.equal(screen.queryByRole("textbox", { name: "Values to try for Source" }), null, "a source input is not offered");
  await new Promise((r) => setTimeout(r, 350));
  await settle(6);
  assert.match(document.querySelector("[data-optimize-defaults]")?.textContent ?? "",
    /^Using the script’s strategy\(\) properties unless changed here: 10,000 USD starting balance · 930 USD per trade · fees 0\.6 % per order/);
  const preview = server.callsTo("/api/optimizer/runs/preview").at(-1)!.body as Record<string, unknown>;
  assert.equal(preview.pineScriptId, ID);
  assert.equal(preview.strategyKey, undefined);
  assert.equal("initialCapital" in preview, false, "nothing the reader did not change is sent: the script's strategy() wins");
  assert.equal("slippageTicks" in preview, false);

  fireEvent.click(screen.getByRole("button", { name: "Test 9 settings" }));
  await settle(10);
  const created = server.callsTo("/api/optimizer/runs").find((c) => c.method === "POST")!.body as Record<string, unknown>;
  assert.equal(created.pineScriptId, ID);
  const table = screen.getByRole("table", { name: "Tested settings, ranked" });
  assert.match(table.textContent ?? "", /Fast length 1 · Slow length 3/, "titles, not variable names");
  const apply = screen.getByRole("link", { name: "Apply Fast length 1, Slow length 3 to the script" });
  const link = parsePineApplyLink(new URL(apply.getAttribute("href")!, "http://x").search);
  assert.deepEqual(link, { scriptId: ID, symbol: COINBASE, interval: "1h", params: { mode: "Both", fastLen: 1, slowLen: 3 }, run: false });
  const backtest = screen.getByRole("link", { name: "Backtest Fast length 1, Slow length 3 on the chart" });
  const again = parsePineApplyLink(new URL(backtest.getAttribute("href")!, "http://x").search)!;
  assert.equal(again.run, true);
  // The search's dates and the property it sent, not the chart's range (review L6).
  assert.deepEqual(again.window, { startTime: "2026-09-01T00:00:00.000Z", endTime: "2026-10-01T00:00:00.000Z" });
  assert.deepEqual(again.settings, { commissionPct: 0.1 });
  assert.equal(parsePineApplyLink(new URL(apply.getAttribute("href")!, "http://x").search)?.window, undefined,
    "Apply only sets values");
  // A re-run reads the script as saved now; it says so, and warns that the script changed.
  assert.equal(screen.queryByRole("button", { name: "Run again with recorded inputs" }), null);
  screen.getByRole("button", { name: "Run again on the script as saved now" });
  assert.match(document.querySelector("[data-optimize-pine-edited]")?.textContent?.replace(/\s+/g, " ") ?? "",
    /^MA cross was edited after this search, so running it again uses the edited script and its numbers can differ from these\.$/);
});

test("'Apply to script' opens the chart's Pine editor on the search's market with that row's values", async () => {
  servePine();
  server.setDefaultCandles(compactSeries(300, { intervalMs: 3_600_000 }));
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(createWorkspace({ symbol: "SOLUSDT", interval: "15m" })));
  const q = new URLSearchParams({ source: "pine-search", pineScript: ID, symbol: "BTCUSDT", interval: "1h",
    pineParams: btoa(JSON.stringify({ fastLen: 2, slowLen: 5 })).replace(/=+$/, "") });
  window.history.replaceState(null, "", `/chart?${q.toString()}`);
  await mountChart();
  await settle(10);
  await advance(600); // the editor's debounced check reads the inputs
  await settle(6);
  assert.match(document.querySelector("[data-pine-from-search]")?.textContent ?? "",
    /^Values from a settings search\. Add to chart to keep them with the chart, or Save to keep the script\.$/);
  assert.match(text(), /BTCUSDT · 1h/, "the editor is on the search's market and timeframe");
  const slow = screen.getByRole("spinbutton", { name: "Slow length" }) as HTMLInputElement;
  assert.equal(slow.value, "5");
  assert.equal((screen.getByRole("spinbutton", { name: "Fast length" }) as HTMLInputElement).value, "2");
  assert.equal(server.callsTo("/api/pine/run").length, 0, "Apply runs nothing");
  assert.equal(server.callsTo("/api/pine").filter((c) => (c.method === "POST" || c.method === "PATCH")
    && !c.path.endsWith("/compile")).length, 0, "no script was saved");
  // Mounting any chart syncs deployments; no layout is created or changed by the link.
  assert.equal(server.callsTo("/api/layouts").filter((c) => c.method !== "GET" && !c.path.endsWith("/sync-deployments")).length, 0,
    "no layout was written");
});

test("'Backtest these' also runs the script once with that row's values, on the search's market", async () => {
  servePine();
  server.routes.set("POST /api/pine/run", () => ({ ok: true, errors: [], meta: META, times: [], plots: [],
    metrics: { netProfitPct: 2, maxDrawdownPct: 1, totalTrades: 4, winRatePct: 50, profitFactor: 1.5 } }));
  server.setDefaultCandles(compactSeries(300, { intervalMs: 3_600_000 }));
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(createWorkspace({ symbol: "SOLUSDT", interval: "15m" })));
  const q = new URLSearchParams({ source: "pine-search", pineScript: ID, symbol: "BTCUSDT", interval: "1h", pineRun: "1",
    pineParams: btoa(JSON.stringify({ fastLen: 2, slowLen: 5 })).replace(/=+$/, ""),
    pineFrom: "2026-09-01T00:00:00.000Z", pineTo: "2026-10-01T00:00:00.000Z",
    pineSettings: btoa(JSON.stringify({ commissionPct: 0.1, initialCapital: 5000 })).replace(/=+$/, "") });
  window.history.replaceState(null, "", `/chart?${q.toString()}`);
  await mountChart();
  await settle(10);
  await advance(600);
  await settle(6);
  const runs = server.callsTo("/api/pine/run").map((c) => c.body as { source: string; symbol: string; timeframe: string; params: unknown;
    startTime: string; endTime: string; commissionPct?: number; initialCapital?: number; slippageTicks?: number });
  assert.equal(runs.length, 1, "one run, not one per render");
  assert.equal(runs[0]!.source, SOURCE);
  assert.deepEqual(runs[0]!.params, { fastLen: 2, slowLen: 5 });
  assert.equal(runs[0]!.symbol, "BTCUSDT");
  assert.equal(runs[0]!.timeframe, "1h");
  // On the search's dates and with the properties it sent, not the chart's range (review L6).
  assert.equal(runs[0]!.startTime, "2026-09-01T00:00:00.000Z");
  assert.equal(runs[0]!.endTime, "2026-10-01T00:00:00.000Z");
  assert.equal(runs[0]!.commissionPct, 0.1);
  assert.equal(runs[0]!.initialCapital, 5000);
  assert.equal("slippageTicks" in runs[0]!, false, "a property the search did not send is left to the script");
  assert.match(document.querySelector("[data-pine-run-on]")?.textContent ?? "", /^Run on the search's dates, .* with the search's strategy properties\.$/);
  assert.equal(server.callsTo("/api/layouts").filter((c) => c.method !== "GET" && !c.path.endsWith("/sync-deployments")).length, 0);
});

test("an apply link carries title-keyed inputs and refuses prototype keys and malformed extras (review L6)", () => {
  const href = (params: object, extra: Record<string, string> = {}) => `?${new URLSearchParams({ source: "pine-search", pineScript: ID,
    symbol: "BTCUSDT", interval: "1h", pineParams: btoa(JSON.stringify(params)).replace(/=+$/, ""), ...extra }).toString()}`;
  // An inline input() outside any declaration is keyed by its title.
  assert.deepEqual(parsePineApplyLink(href({ "Fast length": 2 }))?.params, { "Fast length": 2 });
  assert.equal(parsePineApplyLink('?source=pine-search&pineScript=' + ID + '&symbol=BTCUSDT&interval=1h&pineParams='
    + btoa('{"__proto__":1}').replace(/=+$/, "")), null);
  assert.equal(parsePineApplyLink(href({ constructor: 1 })), null);
  assert.equal(parsePineApplyLink(href({ a: 1 }, { pineFrom: "2026-10-01T00:00:00Z", pineTo: "2026-09-01T00:00:00Z" })), null, "dates backwards");
  assert.equal(parsePineApplyLink(href({ a: 1 }, { pineFrom: "2026-09-01T00:00:00Z" })), null, "half a window");
  assert.equal(parsePineApplyLink(href({ a: 1 }, { pineSettings: btoa(JSON.stringify({ leverage: 5 })) })), null, "unknown property");
  assert.equal(parsePineApplyLink(href({ a: 1 }, { pineSettings: btoa(JSON.stringify({ commissionPct: "0.1" })) })), null);
});

test("a number input with options proposes and accepts only its options; ranges are about a quarter wide (review L3)", () => {
  const [pick, len, tiny] = pineFields([
    { key: "pick", title: "Pick", type: "int", defval: 14, options: [7, 14, 21] },
    { key: "len", title: "Length", type: "int", defval: 14, minval: 2, step: 1 },
    { key: "tiny", title: "Tiny", type: "int", defval: 1, minval: 1 },
  ] as never);
  assert.deepEqual(pineDefaultValues(pick!), [7, 14, 21], "the options, as numbers — not 13, 14, 15");
  assert.deepEqual(parseValues(pick!, "7, 21"), { values: [7, 21] });
  assert.deepEqual(parseValues(pick!, "7, 13"), { error: "Pick has no option 13. Options: 7, 14, 21." });
  assert.deepEqual(pineDefaultValues(len!), [10, 14, 18], "a quarter either side, on the step");
  assert.deepEqual(pineDefaultValues(tiny!), [1, 2], "never under one step, within minval");
});

test("a market refusal the server words for the reader is shown in its words, not the generic sentence (review L4)", async () => {
  servePine();
  const sentence = "Coinbase BTC-USD 1h: 2 bars are missing in this period (the first gap is between 2026-08-10 19:00 UTC and "
    + "2026-08-10 22:00 UTC), because Coinbase published no candle then. The engine does not fill missing bars. "
    + "Choose another timeframe or date range.";
  server.routes.set("POST /api/pine/run", async () => new Response(JSON.stringify({ code: "pine_strategy_market", error: sentence }),
    { status: 422, headers: { "content-type": "application/json" } }));
  render(<PineEditor symbol={COINBASE} timeframe="1h" startTime="2026-01-01T00:00:00Z" endTime="2026-02-01T00:00:00Z"
    onApplyToChart={() => {}} appliedCount={0} openScript={SCRIPT as never} />);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Compile" }));
  await settle(6);
  assert.ok(text().includes(`${sentence} Nothing was added to the chart.`), text());
  assert.doesNotMatch(text(), /could not be run against this symbol and interval|422|pine_strategy_market/);
});

/** The Optimize form's own routes, with the markets answer left to the test. */
function serveOptimizeForm(markets: (body: unknown, url: URL) => unknown): void {
  servePine();
  server.routes.set("GET /api/strategies", () => [{ id: 1, key: "ma_rr_v9", name: "MA + R:R v9", description: null, pineSource: null }]);
  server.routes.set("GET /api/backtests", () => []);
  server.routes.set("GET /api/stress/runs", () => []);
  server.routes.set("GET /api/optimizer/runs", () => ({ runs: [] }));
  server.routes.set("GET /api/optimizer/runs/markets", markets);
  server.routes.set("POST /api/optimizer/runs/preview", (body) => ({
    gridSize: 9, total: 9, sampled: false, seed: null, barsPerRun: 200, budget: 50, maxBudget: 200,
    feedBarsPerRun: 1700, feedBarsTotal: 15300, feeds: [], objectiveText: "Overall score = …", commissionPct: 0.6,
    dataSource: { venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot", providerLabel: "Coinbase",
      providerSymbol: (body as { symbol: string }).symbol } }));
}

test("the standard Optimize form waits for the server's markets: no Binance placeholder is previewed or searched (lead race)", async () => {
  let answer: (value: unknown) => void = () => {};
  serveOptimizeForm(() => new Promise((resolve) => { answer = resolve; }));
  window.history.replaceState(null, "", "/research?tab=optimize");
  render(<Route><ResearchPage /></Route>);
  await settle(10);
  await new Promise((r) => setTimeout(r, 350));
  await settle(6);
  const testButton = () => screen.getAllByRole("button").find((b) => /^Test( \d+)? settings?$/.test(b.textContent ?? ""))!;
  assert.equal(testButton().hasAttribute("disabled"), true, "nothing can start while the markets are unknown");
  assert.match(document.querySelector("[data-optimize-checking-markets]")?.textContent ?? "", /^\s*Checking which markets this server can read…\s*$/);
  assert.equal(server.callsTo("/api/optimizer/runs/preview").length, 0, "no placeholder market is even counted");
  fireEvent.click(testButton());
  await settle(4);
  assert.equal(server.callsTo("/api/optimizer/runs").filter((c) => c.method === "POST").length, 0);

  // The server answers slowly: Binance refuses it, Coinbase is the default.
  answer({ binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused",
    sentence: "Binance refuses this server's location.", detail: null, checkedAt: "" },
  suggestions: [{ symbol: COINBASE, venueLabel: "Coinbase" }],
  defaultMarket: { symbol: COINBASE, reason: "Binance refuses this server; Coinbase answers it." }, fees: {} });
  await settle(10);
  await new Promise((r) => setTimeout(r, 350));
  await settle(6);
  const previews = server.callsTo("/api/optimizer/runs/preview").map((c) => (c.body as { symbol: string }).symbol);
  assert.ok(previews.length > 0);
  assert.deepEqual([...new Set(previews)], [COINBASE], "only the server's default market was ever previewed");
  assert.equal(document.querySelector("[data-optimize-checking-markets]"), null);
  assert.equal(testButton().hasAttribute("disabled"), false);
});

test("when the markets cannot be read, the form says so and waits for the reader to choose one", async () => {
  serveOptimizeForm(() => new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } }));
  window.history.replaceState(null, "", "/research?tab=optimize");
  render(<Route><ResearchPage /></Route>);
  await settle(10);
  await new Promise((r) => setTimeout(r, 350));
  await settle(6);
  assert.match(document.querySelector("[data-optimize-markets-failed]")?.textContent?.replace(/\s+/g, " ") ?? "",
    /^The list of markets this server can read did not load\. Choose one with “Search all markets…” in the Market list\.$/);
  assert.equal(server.callsTo("/api/optimizer/runs/preview").length, 0, "no market was chosen for the reader");
  const picker = screen.getByRole("combobox", { name: "Market to optimize on" }) as HTMLSelectElement;
  assert.equal(picker.value, "");
  assert.ok([...picker.options].some((o) => o.textContent === "Search all markets…"), "the search stays available");
  assert.match(text(), /Choose a market\./);
});
