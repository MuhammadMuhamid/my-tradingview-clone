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
  assert.match(text(), /Save the script first: a search and the tester run the saved version\./);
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
    holdout: { backtestId: "b1", netPct: 0.4, trades: 2 },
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
  // R22-06: the row's stored run opens in the shared report; so does the selected (rank 1) setting's holdout.
  assert.equal(screen.getByRole("link", { name: "Open the report for Fast length 1, Slow length 3" }).getAttribute("href"), "/research/b1");
  assert.equal(document.querySelector("[data-optimize-holdout-open]")?.getAttribute("href"), "/research/b1");
  assert.match(document.querySelector("[data-optimize-holdout]")?.textContent ?? "", /Final check for rank 1 · \+0\.4 % · 2 trades/);
  assert.equal(document.querySelector("[data-optimize-search-size]")?.textContent, "all 6 combinations; limit 50",
    "the actual count against the possible and the ceiling");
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
    /^Values from a settings search\. Add to chart to keep them with the chart\.$/);
  // PINEOPT-02: what Save will do with them is said too (this fixture's compile reports no default places).
  assert.ok(document.querySelector("[data-pine-save-note]"), "the editor says what Save does with the values shown");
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

/*
 * PINEOPT-02: Save after "Apply to script". The editor showed the search's values
 * while Save stored the source alone, so the script kept its old defaults and
 * reopened with them. Save now writes the values shown into the script as its
 * defaults, at the places the compile reports, or refuses in a sentence.
 */
function compileWithPlaces(source: string) {
  const inputs = source.split("\n").flatMap((line, i) => {
    const m = /^(\w+) = input\.int\((-?\d+), "([^"]+)"/.exec(line);
    if (m) return [{ key: m[1]!, title: m[3]!, type: "int", defval: Number(m[2]), step: 1,
      defvalAt: { line: i + 1, col: line.indexOf(m[2]!) + 1, len: m[2]!.length } }];
    const computed = /^(\w+) = input\.int\(([A-Z]+ \+ \d+), "([^"]+)"/.exec(line);
    return computed ? [{ key: computed[1]!, title: computed[3]!, type: "int", defval: 8, step: 1 }] : [];
  });
  return { ok: true, errors: [], meta: { ...META, inputs } };
}

function serveSavable(initial: string): { stored: () => string } {
  let stored = initial;
  server.routes.set("GET /api/pine", () => [{ ...SCRIPT, source: stored }]);
  server.routes.set(`GET /api/pine/${ID}`, () => ({ ...SCRIPT, source: stored }));
  server.routes.set(`PATCH /api/pine/${ID}`, (body) => {
    stored = (body as { source: string }).source;
    return { ...SCRIPT, source: stored, revision: "5" };
  });
  server.routes.set("POST /api/pine/compile", (body) => compileWithPlaces((body as { source: string }).source));
  return { stored: () => stored };
}

const spin = (name: string) => (screen.getByRole("spinbutton", { name }) as HTMLInputElement).value;
const pineWrites = () => server.callsTo("/api/pine").filter((c) => (c.method === "POST" || c.method === "PATCH")
  && !c.path.endsWith("/compile") && !c.path.endsWith("/run"));

test("Save after 'Apply to script' writes the applied values into the script as its defaults (PINEOPT-02)", async () => {
  const saved = serveSavable(SOURCE);
  render(<PineEditor symbol={COINBASE} timeframe="1h" startTime="2026-01-01T00:00:00Z" endTime="2026-02-01T00:00:00Z"
    onApplyToChart={() => {}} appliedCount={0} openScript={{ ...SCRIPT } as never} openParams={{ fastLen: 2, slowLen: 5 }} />);
  await settle(6);
  await advance(600);
  await settle(6);
  assert.equal(document.querySelector("[data-pine-save-note]")?.textContent,
    "Save writes Fast length 2 and Slow length 5 into the script as its defaults.");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle(6);
  const writes = pineWrites();
  assert.equal(writes.length, 1);
  // Only the two default literals change; every other character is the script as written.
  assert.equal((writes[0]!.body as { source: string }).source,
    SOURCE.replace('input.int(1, "Fast length"', 'input.int(2, "Fast length"').replace('input.int(3, "Slow length"', 'input.int(5, "Slow length"'));
  assert.match(text(), /Saved “MA cross” with Fast length 2 and Slow length 5 as its defaults/);
  await advance(600);
  await settle(6);
  assert.equal(spin("Fast length"), "2");
  assert.equal(spin("Slow length"), "5");
  assert.equal(document.querySelector("[data-pine-save-note]"), null, "the values shown are now the script's defaults");
  // Reopened from the saved list, the script shows what was saved.
  const list = screen.getByRole("combobox", { name: "Saved Pine script" });
  fireEvent.change(list, { target: { value: "" } });
  await settle(4);
  fireEvent.change(list, { target: { value: ID } });
  await settle(6);
  await advance(600);
  await settle(6);
  assert.equal(spin("Fast length"), "2");
  assert.equal(spin("Slow length"), "5");
  assert.match(saved.stored(), /fastLen = input\.int\(2, "Fast length"/);
});

test("Save refuses in a sentence when a value shown cannot be written as the script's default (PINEOPT-02)", async () => {
  const source = '//@version=5\nstrategy("MA cross")\nBASE = 7\nfastLen = input.int(1, "Fast length", minval=1)\nslowLen = input.int(BASE + 1, "Slow length")\n';
  serveSavable(source);
  render(<PineEditor symbol={COINBASE} timeframe="1h" startTime="2026-01-01T00:00:00Z" endTime="2026-02-01T00:00:00Z"
    onApplyToChart={() => {}} appliedCount={0} openScript={{ ...SCRIPT, source } as never} openParams={{ fastLen: 2, slowLen: 5 }} />);
  await settle(6);
  await advance(600);
  await settle(6);
  const refusal = "Save cannot make 5 the default of Slow length: the script does not write that default as one plain value of its own. "
    + "Set Slow length back to 8 and Save, or edit that line of the script; Add to chart keeps these values with the chart.";
  assert.equal(document.querySelector("[data-pine-save-note]")?.textContent, refusal);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle(6);
  assert.equal(pineWrites().length, 0, "nothing is saved that differs from what is shown");
  assert.ok(text().includes(refusal));
});

test("the source edited after Apply: Save waits for the new check, then writes at the new places (PINEOPT-02, review L4)", async () => {
  serveSavable(SOURCE);
  render(<PineEditor symbol={COINBASE} timeframe="1h" startTime="2026-01-01T00:00:00Z" endTime="2026-02-01T00:00:00Z"
    onApplyToChart={() => {}} appliedCount={0} openScript={{ ...SCRIPT } as never} openParams={{ fastLen: 2, slowLen: 5 }} />);
  await settle(6);
  await advance(600);
  await settle(6);
  // A line typed above the inputs moves both defaults down a line.
  const edited = SOURCE.replace('strategy("MA cross")\n', 'strategy("MA cross")\n// tuned\n');
  fireEvent.change(screen.getByRole("textbox", { name: /^Script source/ }) as HTMLTextAreaElement, { target: { value: edited } });
  await settle(2);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle(6);
  assert.equal(pineWrites().length, 0, "nothing is written at the old places");
  assert.match(text(), /The script is still being checked\. Press Save again in a moment\./);
  await advance(600);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle(6);
  assert.equal((pineWrites()[0]!.body as { source: string }).source,
    edited.replace('input.int(1, "Fast length"', 'input.int(2, "Fast length"').replace('input.int(3, "Slow length"', 'input.int(5, "Slow length"'));
});

test("a run that answers after the source changed does not undo the newer check (PINEOPT-02, review L1)", async () => {
  serveSavable(SOURCE);
  const pending: { answer: (() => void) | null } = { answer: null };
  server.routes.set("POST /api/pine/run", (body) => new Promise((resolve) => {
    pending.answer = () => resolve({ ...compileWithPlaces((body as { source: string }).source), times: [], plots: [],
      metrics: { netProfitPct: 1, maxDrawdownPct: 1, totalTrades: 3, winRatePct: 50, profitFactor: 1.2 } });
  }));
  render(<PineEditor symbol={COINBASE} timeframe="1h" startTime="2026-01-01T00:00:00Z" endTime="2026-02-01T00:00:00Z"
    onApplyToChart={() => {}} appliedCount={0} openScript={{ ...SCRIPT } as never} openParams={{ fastLen: 2, slowLen: 5 }} />);
  await settle(6);
  await advance(600);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Compile" }));
  await settle(2);
  const edited = SOURCE.replace('strategy("MA cross")\n', 'strategy("MA cross")\n// tuned\n');
  fireEvent.change(screen.getByRole("textbox", { name: /^Script source/ }) as HTMLTextAreaElement, { target: { value: edited } });
  await advance(600);
  await settle(6);
  assert.ok(pending.answer, "the run was sent");
  pending.answer();
  await settle(6);
  assert.equal(document.querySelector("[data-pine-save-note]")?.textContent,
    "Save writes Fast length 2 and Slow length 5 into the script as its defaults.");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle(6);
  assert.equal(pineWrites().length, 1, "Save is not stuck on an older check");
});

test("editing an applied study: the editor says Save keeps the script's defaults and saves the source as typed (PINEOPT-02)", async () => {
  serveSavable(SOURCE);
  render(<PineEditor symbol={COINBASE} timeframe="1h" startTime="2026-01-01T00:00:00Z" endTime="2026-02-01T00:00:00Z"
    onApplyToChart={() => {}} appliedCount={1} editingApplied openScript={{ ...SCRIPT } as never} openParams={{ fastLen: 2 }} />);
  await settle(6);
  await advance(600);
  await settle(6);
  assert.equal(document.querySelector("[data-pine-save-note]")?.textContent,
    "Save keeps the script's own defaults; Update on chart keeps Fast length 2 with the chart's study.");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle(6);
  assert.equal((pineWrites()[0]!.body as { source: string }).source, SOURCE);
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

test("R23 recheck LOW: a kept editor draft is not dropped when a search hands a script over on arrival — the user chooses", async () => {
  servePine();
  server.setDefaultCandles(compactSeries(300, { intervalMs: 3_600_000 }));
  const draftSource = '//@version=5\nindicator("My draft")\nplot(close)\n// unsaved';
  window.sessionStorage.setItem("tv.pineDraft", JSON.stringify({ scriptId: null, builtin: false, name: "My draft",
    source: draftSource, savedSource: null, baseline: { source: "x", name: "My draft" } }));
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(createWorkspace({ symbol: "SOLUSDT", interval: "15m" })));
  const q = new URLSearchParams({ source: "pine-search", pineScript: ID, symbol: "BTCUSDT", interval: "1h",
    pineParams: btoa(JSON.stringify({ fastLen: 2, slowLen: 5 })).replace(/=+$/, "") });
  window.history.replaceState(null, "", `/chart?${q.toString()}`);
  await mountChart();
  await settle(10);
  const dialog = screen.getByRole("dialog");
  assert.match(dialog.textContent ?? "", /You have unsaved changes to “My draft”/);
  fireEvent.click(screen.getByRole("button", { name: "Keep my changes" }));
  await settle(6);
  assert.equal((screen.getByRole("textbox", { name: /^Script source/ }) as HTMLTextAreaElement).value, draftSource,
    "the draft is in the editor; the handed-over script did not replace it");
  assert.ok(window.sessionStorage.getItem("tv.pineDraft"), "and it is still kept");
  assert.equal(server.callsTo("/api/pine/run").length, 0, "nothing ran");
});
