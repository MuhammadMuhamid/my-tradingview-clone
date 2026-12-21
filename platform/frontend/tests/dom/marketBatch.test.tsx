/*
 * BATCH-01 — one strategy, the same settings, on several markets.
 *
 * Backtest (native): one ordinary queued backtest per market; a refused market
 * is its own row with its own reason; the results sit side by side, each with
 * its own result link and no total. Optimize (Pine here; native uses the same
 * path): one ordinary search per market, started one after another because an
 * account runs one search at a time; a 409 stops the rest.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathParamsContext, PathnameContext, SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { advance, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { BacktestForm } from "@/components/BacktestForm";
import { BacktestBatchResults } from "@/components/research/BatchResults";
import { OptimizeTab } from "@/components/research/OptimizeTab";
import { SEARCH_BATCH_KEY, type BacktestBatchRow } from "@/lib/marketBatch";
import ResearchPage from "@/app/research/page";
import { resetSessionForTests } from "@/lib/session";
import type { Strategy, SymbolInfo } from "@/lib/types";

after(closeBrowser);
beforeEach(resetBrowser);

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const KRAKEN = "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const PERP = "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual";
const NO_DATA = "No 1h prices for this market in the chosen dates.";
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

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

function serveMarkets(): void {
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused_here",
      sentence: "Binance refuses market-data requests from this server's location.", detail: null, checkedAt: "" },
    suggestions: [
      { symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot" },
      { symbol: KRAKEN, label: "Kraken BTC/USD", venueId: "KRAKEN", venueLabel: "Kraken", providerId: "kraken-spot" },
    ],
    defaultMarket: { symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase",
      providerId: "coinbase-spot", reason: "Binance refuses this server, so Coinbase BTC/USD is chosen instead." },
    fees: {},
  }));
}

const symbols = [] as SymbolInfo[];
const strategies: Strategy[] = [{ id: 1, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null }];

test("Backtest on several markets: one ordinary run each, refusals in their own rows, no substitute venue", async () => {
  serveMarkets();
  server.seedWatchlist([KRAKEN, EURUSD, PERP, COINBASE], "Majors");
  let n = 0;
  server.routes.set("POST /api/backtests", (body) => {
    const b = body as { symbol: string };
    if (b.symbol === KRAKEN) return json(400, { error: NO_DATA });
    n += 1;
    return json(201, { id: `run-${n}`, symbol: b.symbol, status: "queued" });
  });
  let got = null as { rows: BacktestBatchRow[]; summary: string } | null;
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => assert.fail("one market was not asked for")}
    onQueuedBatch={(rows, summary) => { got = { rows, summary }; }} />);
  await settle(6);

  fireEvent.change(screen.getByLabelText("Markets"), { target: { value: "several" } });
  await settle(4);
  const list = () => within(screen.getByRole("list", { name: "Markets in this batch" })).getAllByRole("listitem")
    .map((li) => li.textContent ?? "");
  assert.equal(list().length, 1, "the list starts on the market the form was on");
  assert.match(list()[0]!, /BTC/);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  const majors = within(watchlist).getAllByRole("option").find((o) => /Majors/.test(o.textContent ?? ""))!;
  fireEvent.change(watchlist, { target: { value: (majors as HTMLOptionElement).value } });
  await settle(2);
  assert.equal(list().length, 4);
  assert.match(text(), /1 already in the list\./, "the duplicate is said, not silently dropped");
  assert.ok(list().some((t) => /cannot run/.test(t)), "the perpetual is marked before running");

  fireEvent.click(screen.getByRole("button", { name: "Run backtest on 4 markets" }));
  await settle(10);

  const posts = server.callsTo("/api/backtests").filter((c) => c.method === "POST").map((c) => c.body as Record<string, unknown>);
  assert.deepEqual(posts.map((p) => p.symbol), [COINBASE, KRAKEN, EURUSD], "the perpetual is refused here, never sent elsewhere");
  for (const p of posts) {
    assert.deepEqual({ ...p, symbol: null }, { ...posts[0], symbol: null }, "every market runs the same settings");
  }
  assert.ok(got, "the batch was handed to the page");
  const rows = got!.rows;
  assert.deepEqual(rows.map((r) => r.symbol), [COINBASE, KRAKEN, EURUSD, PERP]);
  assert.equal(rows[0]!.run?.id, "run-1");
  assert.equal(rows[1]!.run, null);
  assert.equal(rows[1]!.refusal, NO_DATA, "the server's own sentence for that market");
  assert.equal(rows[2]!.run?.id, "run-2");
  assert.match(rows[3]!.refusal!, /^Backtests run on crypto spot markets/);
  assert.match(got!.summary, /^MA \+ R:R · 5m · /);
});

test("the side-by-side table: each market's own figures and result link, refusals said, nothing totalled", async () => {
  const metrics = { netProfit: 50, netProfitPct: 5, grossProfit: 80, grossLoss: 30, profitFactor: 2.67, totalTrades: 12,
    winningTrades: 7, losingTrades: 5, winRatePct: 58.3, maxDrawdownPct: 3.2, avgTradePct: 0.4, avgBarsInTrade: 6,
    commissionPaid: 2, entries: 12, winningEntries: 7, losingEntries: 5, entryWinRatePct: 58.3, entryProfitFactor: 2.67 };
  const done = (id: string, symbol: string) => ({ id, symbol, timeframe: "1h", status: "done", metrics, error: null,
    createdAt: "", startedAt: null, strategyId: 1 });
  server.routes.set("GET /api/backtests/run-2", () => done("run-2", EURUSD));
  const rows: BacktestBatchRow[] = [
    { symbol: COINBASE, run: done("run-1", COINBASE) as never, refusal: null },
    { symbol: KRAKEN, run: null, refusal: NO_DATA },
    { symbol: EURUSD, run: { id: "run-2", symbol: EURUSD, status: "queued", metrics: null, createdAt: "", startedAt: null } as never, refusal: null },
  ];
  render(<Route><BacktestBatchResults rows={rows} title="Several markets" onClear={() => {}} /></Route>);
  await settle(2);
  const table = document.querySelector("[data-batch-results]")!;
  assert.equal(table.querySelectorAll("tbody tr").length, 3, "one row per market, and no total row");
  assert.match(text(), /Not run\. No 1h prices for this market in the chosen dates\./);
  assert.match(text(), /not added up or averaged/);
  assert.doesNotMatch(text(), /Total|Average|Portfolio/);
  // The queued market is followed until it ends.
  await advance(2600);
  const links = screen.getAllByRole("link", { name: /^Open result for/ }).map((a) => a.getAttribute("href"));
  assert.deepEqual(links, ["/research/run-1", "/research/run-2"]);
  const eur = table.querySelector(`[data-batch-row="${EURUSD}"]`)!;
  assert.match(eur.textContent ?? "", /\+5\.00%.*2\.67.*12.*-3\.20%/);
});

/* ── Optimize: a Pine strategy on several markets ─────────────────────────── */

const ID = "3f2a1b0c-1111-4222-8333-444455556666";
const SOURCE = '//@version=5\nstrategy("MA cross")\nfastLen = input.int(1, "Fast length", minval=1)\n';
const SCRIPT = { id: ID, name: "MA cross", source: SOURCE, kind: "strategy", createdAt: "", updatedAt: "", revision: "4" };
const INPUTS = [{ key: "fastLen", title: "Fast length", type: "int", defval: 1, minval: 1 }];
const META = { kind: "strategy", title: "MA cross", shortTitle: "", overlay: true, format: "price", precision: 2,
  inputs: INPUTS, warnings: [], securityTimeframes: [], strategy: { initialCapital: 10000 } };

function servePineSearch(create: (symbol: string) => Response): void {
  serveMarkets();
  server.routes.set("GET /api/pine", () => [SCRIPT]);
  server.routes.set(`GET /api/pine/${ID}`, () => SCRIPT);
  server.routes.set("POST /api/pine/compile", () => ({ ok: true, meta: META, errors: [] }));
  server.routes.set("POST /api/optimizer/runs/preview", () => ({
    gridSize: 1, total: 1, sampled: false, seed: null, barsPerRun: 200, budget: 50, maxBudget: 200,
    feedBarsPerRun: 400, feedBarsTotal: 400, feeds: [], objectiveText: "Overall score = …", commissionPct: 0.6 }));
  server.routes.set("POST /api/optimizer/runs", (body) => create((body as { symbol: string }).symbol));
  for (const [id, symbol] of [["s-1", COINBASE], ["s-3", EURUSD]] as const) {
    server.routes.set(`GET /api/optimizer/runs/${id}`, () => ({
      run: { id, strategyId: null, pine: { scriptId: ID, name: "MA cross", labels: { fastLen: "Fast length" } }, symbol,
        timeframe: "1h", startTime: "", endTime: "", varied: [{ key: "fastLen", values: [1] }], objectiveText: "", budget: 50,
        gridSize: 1, total: 1, sampled: false, seed: null, holdoutFraction: 0.2, initialCapital: 10000, commissionPct: 0.6,
        slippageTicks: 2, status: "done", error: null, createdAt: "", finishedAt: "" },
      progress: { total: 1, done: 1, failed: 0, cancelled: 0, interrupted: 0, running: 0, waiting: 0, finished: 1 },
      caution: "", rows: [{ rank: 1, backtestId: `${id}-b`, settings: { fastLen: 1 },
        inSample: { netPct: symbol === COINBASE ? 7.9 : -2.5, worstDropPct: 1.2, trades: 40, profitFactor: 1.8 },
        outOfSample: { netPct: 1.5, trades: 9 }, score: 6.7, infinite: false, unscored: null, fewTrades: false }],
    }));
  }
}

async function openSeveral(): Promise<void> {
  window.history.replaceState(null, "", `/research?tab=optimize&pine=${ID}&symbol=${encodeURIComponent(COINBASE)}&timeframe=1h`);
  server.seedWatchlist([KRAKEN, EURUSD], "Mixed");
  render(<Route><OptimizeTab strategies={strategies} symbols={symbols} /></Route>);
  await settle(10);
  fireEvent.change(screen.getByRole("textbox", { name: "Values to try for Fast length" }), { target: { value: "1" } });
  fireEvent.change(screen.getByLabelText("Markets to search"), { target: { value: "several" } });
  await settle(4);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  const mixed = within(watchlist).getAllByRole("option").find((o) => /Mixed/.test(o.textContent ?? ""))!;
  fireEvent.change(watchlist, { target: { value: (mixed as HTMLOptionElement).value } });
  await advance(350);
  await settle(4);
}

test("Optimize a Pine strategy on several markets: one search each, in turn, refusals in their own rows", async () => {
  servePineSearch((symbol) => symbol === KRAKEN ? json(400, { error: NO_DATA })
    : json(201, { run: { id: symbol === COINBASE ? "s-1" : "s-3" }, progress: {}, inputs: null }));
  await openSeveral();
  fireEvent.click(screen.getByRole("button", { name: "Test 1 setting on each of 3 markets" }));
  await settle(20);

  const creates = server.callsTo("/api/optimizer/runs").filter((c) => c.method === "POST" && c.path.endsWith("/runs"))
    .map((c) => c.body as Record<string, unknown>);
  assert.deepEqual(creates.map((c) => c.symbol), [COINBASE, KRAKEN, EURUSD]);
  for (const c of creates) {
    assert.equal(c.pineScriptId, ID);
    assert.deepEqual(c.varied, [{ key: "fastLen", values: [1] }], "one value: each search is a single backtest");
  }
  const table = document.querySelector("[data-batch-results]")!;
  assert.equal(table.querySelectorAll("tbody tr").length, 3);
  assert.match(table.querySelector(`[data-batch-row="${KRAKEN}"]`)!.textContent ?? "", /Not run.*No 1h prices/);
  assert.match(table.querySelector(`[data-batch-row="${COINBASE}"]`)!.textContent ?? "", /\+7\.9 %.*1\.2 %.*40.*1\.80.*\+1\.5 %.*9/);
  assert.match(table.querySelector(`[data-batch-row="${EURUSD}"]`)!.textContent ?? "", /-2\.5 %/);
  assert.equal(screen.getAllByRole("button", { name: /^Open the search for/ }).length, 2);
  assert.doesNotMatch(table.textContent ?? "", /Total|Average/);
});

test("a search already running for this account stops the batch: later markets are not started", async () => {
  servePineSearch(() => json(409, { error: "You already have a search running. Wait for it to finish or cancel it, then start the next one." }));
  await openSeveral();
  fireEvent.click(screen.getByRole("button", { name: "Test 1 setting on each of 3 markets" }));
  await settle(10);
  const creates = server.callsTo("/api/optimizer/runs").filter((c) => c.method === "POST" && c.path.endsWith("/runs"));
  assert.equal(creates.length, 1, "the one-search-at-a-time rule is respected, not retried around");
  const rows = [...document.querySelectorAll("[data-batch-results] tbody tr")].map((r) => r.textContent ?? "");
  assert.equal(rows.length, 3);
  for (const r of rows) assert.match(r, /Not started/);
  assert.match(rows[1]!, /You already have a search running/);
});

/* ── Review fixes (REVIEW-BATCH-01) ────────────────────────────────────────── */

const USDJPY = "instrument:v1:OANDA:fx_pair:USD:JPY:JPY:cash";
const creates = () => server.callsTo("/api/optimizer/runs")
  .filter((c) => c.method === "POST" && c.path.endsWith("/runs")).map((c) => c.body as Record<string, unknown>);
const cancels = () => server.calls.filter((c) => c.method === "POST" && /\/cancel$/.test(c.path)).map((c) => c.path);
const running = (id: string, symbol: string) => ({
  run: { id, strategyId: 1, symbol, timeframe: "15m", startTime: "", endTime: "", varied: [], objectiveText: "", budget: 50,
    gridSize: 1, total: 1, sampled: false, seed: null, holdoutFraction: 0.2, initialCapital: 1000, commissionPct: 0.6,
    slippageTicks: 2, status: "running", error: null, createdAt: "", finishedAt: null },
  progress: { total: 1, done: 0, failed: 0, cancelled: 0, interrupted: 0, running: 1, waiting: 0, finished: 0 }, caution: "", rows: [] });

test("REVIEW MED-1: Stop pressed while a search is being created cancels that search once it exists", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  servePineSearch(() => json(201, { run: { id: "s-1" }, progress: {}, inputs: null }));
  server.routes.set("POST /api/optimizer/runs", async () => { await gate; return json(201, { run: { id: "s-1" }, progress: {}, inputs: null }); });
  server.routes.set("GET /api/optimizer/runs/s-1", () => running("s-1", COINBASE));
  server.routes.set("POST /api/optimizer/runs/s-1/cancel", () => ({ ok: true }));
  await openSeveral();
  fireEvent.click(screen.getByRole("button", { name: "Test 1 setting on each of 3 markets" }));
  await settle(3);
  fireEvent.click(screen.getByRole("button", { name: "Stop the remaining markets" }));
  release();
  await settle(8);
  assert.deepEqual(cancels(), ["/api/optimizer/runs/s-1/cancel"], "the search that started anyway is cancelled");
  // Once the cancelled search reads as ended, the rest are said not started.
  server.routes.set("GET /api/optimizer/runs/s-1", () => ({ ...running("s-1", COINBASE),
    run: { ...running("s-1", COINBASE).run, status: "cancelled" },
    progress: { total: 1, done: 0, failed: 0, cancelled: 1, interrupted: 0, running: 0, waiting: 0, finished: 1 } }));
  await advance(2600);
  await settle(4);
  assert.equal(creates().length, 1, "no further market is started");
  const rows = [...document.querySelectorAll("[data-batch-results] tbody tr")].map((r) => r.textContent ?? "");
  assert.match(rows[1]!, /Not started: the batch was stopped\./);
});

test("REVIEW: Stop while a search runs cancels it; a 409 because it just ended is not shown as an error", async () => {
  servePineSearch(() => json(201, { run: { id: "s-1" }, progress: {}, inputs: null }));
  server.routes.set("GET /api/optimizer/runs/s-1", () => running("s-1", COINBASE));
  server.routes.set("POST /api/optimizer/runs/s-1/cancel", () => json(409, { error: "This search has already ended." }));
  await openSeveral();
  fireEvent.click(screen.getByRole("button", { name: "Test 1 setting on each of 3 markets" }));
  await settle(8);
  fireEvent.click(screen.getByRole("button", { name: "Stop the remaining markets" }));
  await settle(6);
  assert.deepEqual(cancels(), ["/api/optimizer/runs/s-1/cancel"]);
  assert.equal(screen.queryByRole("alert"), null, "the batch stopped; there is nothing to report");
  // The search is then read as ended; the rest never start.
  server.routes.set("GET /api/optimizer/runs/s-1", () => ({ ...running("s-1", COINBASE),
    run: { ...running("s-1", COINBASE).run, status: "cancelled" },
    progress: { total: 1, done: 0, failed: 0, cancelled: 1, interrupted: 0, running: 0, waiting: 0, finished: 1 } }));
  await advance(2600);
  await settle(4);
  assert.equal(creates().length, 1);
  assert.equal(screen.getByRole("button", { name: "Close" }).textContent, "Close", "the batch has finished");
});

test("REVIEW: leaving the tab mid-search stops following it and starts no further market", async () => {
  servePineSearch(() => json(201, { run: { id: "s-1" }, progress: {}, inputs: null }));
  server.routes.set("GET /api/optimizer/runs/s-1", () => running("s-1", COINBASE));
  window.history.replaceState(null, "", `/research?tab=optimize&pine=${ID}&symbol=${encodeURIComponent(COINBASE)}&timeframe=1h`);
  server.seedWatchlist([KRAKEN, EURUSD], "Mixed");
  const view = render(<Route><OptimizeTab strategies={strategies} symbols={symbols} /></Route>);
  await settle(10);
  fireEvent.change(screen.getByRole("textbox", { name: "Values to try for Fast length" }), { target: { value: "1" } });
  fireEvent.change(screen.getByLabelText("Markets to search"), { target: { value: "several" } });
  await settle(4);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  fireEvent.change(watchlist, { target: { value: (within(watchlist).getAllByRole("option").find((o) => /Mixed/.test(o.textContent ?? "")) as HTMLOptionElement).value } });
  await advance(350);
  await settle(4);
  fireEvent.click(screen.getByRole("button", { name: "Test 1 setting on each of 3 markets" }));
  await settle(8);
  view.unmount();
  const polls = server.callsTo("/api/optimizer/runs/s-1").length;
  await advance(5200);
  assert.equal(server.callsTo("/api/optimizer/runs/s-1").length, polls, "no polling after the tab is gone");
  assert.equal(creates().length, 1, "no further market is started");
  assert.deepEqual(cancels(), [], "leaving is not Stop: the started search finishes on the server");
});

test("REVIEW: a native strategy's search on several markets, and the form speaks for each market", async () => {
  serveMarkets();
  server.routes.set("GET /api/pine", () => []);
  server.routes.set("POST /api/optimizer/runs/preview", () => ({
    gridSize: 9, total: 9, sampled: false, seed: null, barsPerRun: 200, budget: 50, maxBudget: 200,
    feedBarsPerRun: 400, feedBarsTotal: 3600, feeds: [], objectiveText: "Overall score = …", commissionPct: 0.6,
    dataSource: { venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot", providerLabel: "Coinbase", providerSymbol: "BTC-USD" } }));
  let n = 0;
  server.routes.set("POST /api/optimizer/runs", () => { n += 1; return json(201, { run: { id: `n-${n}` }, progress: {}, inputs: null }); });
  for (const [id, symbol] of [["n-1", COINBASE], ["n-2", USDJPY]] as const) {
    server.routes.set(`GET /api/optimizer/runs/${id}`, () => ({ ...running(id, symbol),
      run: { ...running(id, symbol).run, status: "done" },
      progress: { total: 9, done: 9, failed: 0, cancelled: 0, interrupted: 0, running: 0, waiting: 0, finished: 9 } }));
  }
  server.seedWatchlist([USDJPY], "Yen");
  window.history.replaceState(null, "", "/research?tab=optimize");
  render(<Route><OptimizeTab strategies={strategies} symbols={symbols} /></Route>);
  await settle(10);
  fireEvent.change(screen.getByLabelText("Markets to search"), { target: { value: "several" } });
  await settle(4);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  fireEvent.change(watchlist, { target: { value: (within(watchlist).getAllByRole("option").find((o) => /Yen/.test(o.textContent ?? "")) as HTMLOptionElement).value } });
  await advance(350);
  await settle(4);
  // MED-2: nothing about the first market is stated as if it held for all.
  const defaults = document.querySelector("[data-optimize-defaults]")?.textContent ?? "";
  assert.match(defaults, /\(each market's own currency\) starting balance/);
  assert.match(defaults, /fees each market's own venue default/);
  assert.doesNotMatch(defaults, /0\.6 % per order/);
  const review = document.querySelector("[data-optimize-review]")?.textContent ?? "";
  assert.match(review, /on each of 2 markets, 15m,/);
  assert.doesNotMatch(review, /Prices from Coinbase/);
  assert.match(text(), /priced in USD, JPY/);

  fireEvent.click(screen.getByRole("button", { name: "Test 9 settings on each of 2 markets" }));
  await settle(20);
  assert.deepEqual(creates().map((c) => c.symbol), [COINBASE, USDJPY]);
  for (const c of creates()) {
    assert.equal(c.strategyKey, "ma_rr_v9");
    assert.equal("pineScriptId" in c, false);
    assert.equal("commissionPct" in c, false, "each venue's own fee: none is sent");
    assert.deepEqual({ ...c, symbol: null }, { ...creates()[0], symbol: null });
  }
  assert.equal(document.querySelectorAll("[data-batch-results] tbody tr").length, 2);
  assert.ok(document.querySelector("[data-batch-results]")?.closest("div.space-y-4")?.querySelector("[data-batch-currency]"),
    "the results say the currencies differ too");
});

test("REVIEW L2: a full server (429) stops a backtest batch instead of asking once per market", async () => {
  serveMarkets();
  server.seedWatchlist([KRAKEN, EURUSD], "Majors");
  server.routes.set("POST /api/backtests", () => json(429, { error: "The backtest queue is full. Try again later." }));
  let got = null as BacktestBatchRow[] | null;
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} onQueuedBatch={(rows) => { got = rows; }} />);
  await settle(6);
  fireEvent.change(screen.getByLabelText("Markets"), { target: { value: "several" } });
  await settle(4);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  fireEvent.change(watchlist, { target: { value: (within(watchlist).getAllByRole("option").find((o) => /Majors/.test(o.textContent ?? "")) as HTMLOptionElement).value } });
  await settle(2);
  fireEvent.click(screen.getByRole("button", { name: "Run backtest on 3 markets" }));
  await settle(10);
  assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "POST").length, 1);
  assert.deepEqual(got!.map((r) => r.refusal), ["The backtest queue is full. Try again later.",
    "Not queued: The backtest queue is full. Try again later.", "Not queued: The backtest queue is full. Try again later."]);
});

test("REVIEW L1: a backtest form that goes away mid-batch queues no further market", async () => {
  serveMarkets();
  server.seedWatchlist([KRAKEN, EURUSD], "Majors");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  server.routes.set("POST /api/backtests", async () => { await gate; return json(201, { id: "run-1", status: "queued" }); });
  const view = render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}}
    onQueuedBatch={() => assert.fail("the page that asked is gone")} />);
  await settle(6);
  fireEvent.change(screen.getByLabelText("Markets"), { target: { value: "several" } });
  await settle(4);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  fireEvent.change(watchlist, { target: { value: (within(watchlist).getAllByRole("option").find((o) => /Majors/.test(o.textContent ?? "")) as HTMLOptionElement).value } });
  await settle(2);
  fireEvent.click(screen.getByRole("button", { name: "Run backtest on 3 markets" }));
  await settle(3);
  view.unmount();
  release();
  await settle(8);
  assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "POST").length, 1);
});

test("REVIEW: the 20-market cap holds in the form and says what was left out", async () => {
  serveMarkets();
  const many = Array.from({ length: 25 }, (_, i) => `instrument:v1:ALPACA:stock:T${String.fromCharCode(65 + i)}:USD:USD:cash`);
  server.seedWatchlist(many, "Big list");
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} onQueuedBatch={() => {}} />);
  await settle(6);
  fireEvent.change(screen.getByLabelText("Markets"), { target: { value: "several" } });
  await settle(4);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  fireEvent.change(watchlist, { target: { value: (within(watchlist).getAllByRole("option").find((o) => /Big list/.test(o.textContent ?? "")) as HTMLOptionElement).value } });
  await settle(2);
  assert.equal(within(screen.getByRole("list", { name: "Markets in this batch" })).getAllByRole("listitem").length, 20);
  // The list started on the form's market, so 19 of the 25 fit.
  const note = document.querySelector("[data-market-list-note]")?.textContent ?? "";
  assert.match(note, /^6 not added: a batch holds at most 20 markets \(TT, TU, TV, TW, TX, TY\)\./);
  assert.doesNotMatch(note, /instrument:v1/i, "tickers, never canonical ids");
  assert.equal((screen.getByLabelText("Add a market") as HTMLSelectElement).disabled, true, "a full list takes no more");
  assert.ok(screen.getByRole("button", { name: "Run backtest on 20 markets" }));
});

/* J-BATCH (live, 92d5f12): a Pine script that declares no commission was described as
   "fees 0.6 % per order on every market" — the first market's venue default — while each
   search was charged its own venue's fee (Coinbase 0.6 %, Nasdaq 0 %, OANDA 0 %). */
function pinePreviewWith(effectiveCommission: number): void {
  server.routes.set("POST /api/optimizer/runs/preview", () => ({
    gridSize: 1, total: 1, sampled: false, seed: null, barsPerRun: 200, budget: 50, maxBudget: 200,
    feedBarsPerRun: 400, feedBarsTotal: 400, feeds: [], objectiveText: "Overall score = …", commissionPct: effectiveCommission,
    pine: { inputs: [], settings: {}, effective: { initialCapital: 10000, commissionType: "percent",
      commissionValue: effectiveCommission, slippageTicks: 2, qtyType: "cash", qtyValue: 1000, processOrdersOnClose: false } } }));
}

test("J-BATCH: a Pine script with no fee of its own, on several markets, is charged each venue's default — and says so", async () => {
  servePineSearch(() => json(201, { run: { id: "s-1" }, progress: {}, inputs: null }));
  pinePreviewWith(0.6);
  await openSeveral();
  const defaults = (document.querySelector("[data-optimize-defaults]")?.textContent ?? "").replace(/\s+/g, " ");
  assert.match(defaults, /fees each market's own venue default/);
  assert.doesNotMatch(defaults, /0\.6 % per order/);
  assert.doesNotMatch(defaults, /thefirst/);
  assert.match(defaults, /trades in the first part/);
});

test("J-BATCH: a Pine script that declares its commission is charged it on every market, and the form says it is the script's", async () => {
  servePineSearch(() => json(201, { run: { id: "s-1" }, progress: {}, inputs: null }));
  server.routes.set("POST /api/pine/compile", () => ({ ok: true, errors: [],
    meta: { ...META, strategy: { initialCapital: 10000, commissionType: "percent", commissionValue: 0.1 } } }));
  pinePreviewWith(0.1);
  await openSeveral();
  const defaults = (document.querySelector("[data-optimize-defaults]")?.textContent ?? "").replace(/\s+/g, " ");
  assert.match(defaults, /fees 0\.1 % per order on every market, as the script declares/);
  assert.doesNotMatch(defaults, /own venue default/);
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  await settle(2);
  assert.doesNotMatch(text(), /Each market is charged its own venue's default fee/);
  assert.match(text(), /The script's own fee \(its strategy\(\) commission\) is charged on every market in the list\./);
});

/* ── RESFIN-01: the batch table survives a reload ─────────────────────────── */

const U1 = "11111111-aaaa-4bbb-8ccc-000000000001";
const U2 = "11111111-aaaa-4bbb-8ccc-000000000002";
const U3 = "11111111-aaaa-4bbb-8ccc-000000000003";
const DONE_METRICS = { netProfit: 50, netProfitPct: 5, grossProfit: 80, grossLoss: 30, profitFactor: 2.67, totalTrades: 12,
  winningTrades: 7, losingTrades: 5, winRatePct: 58.3, maxDrawdownPct: 3.2, avgTradePct: 0.4, avgBarsInTrade: 6,
  commissionPaid: 2, entries: 12, winningEntries: 7, losingEntries: 5, entryWinRatePct: 58.3, entryProfitFactor: 2.67 };
const batchRows = () => [...document.querySelectorAll("[data-batch-results] tbody tr")];

test("RESFIN-01: a reload brings back the several-markets backtest table, every figure read again from the server", async () => {
  resetSessionForTests();
  window.history.replaceState(null, "", "/research");
  serveMarkets();
  server.routes.set("GET /api/strategies", () => strategies);
  server.routes.set("GET /api/backtests", () => []);
  server.seedWatchlist([KRAKEN, EURUSD], "Mixed");
  const ids: Record<string, string> = { [COINBASE]: U1, [EURUSD]: U2 };
  server.routes.set("POST /api/backtests", (body) => {
    const b = body as { symbol: string };
    if (b.symbol === KRAKEN) return json(400, { error: NO_DATA });
    return json(201, { id: ids[b.symbol], symbol: b.symbol, timeframe: "1h", status: "queued", metrics: null, createdAt: "", startedAt: null });
  });
  // On the server, by the time of the reload: Coinbase finished, the EUR/USD run was deleted.
  server.routes.set(`GET /api/backtests/${U1}`, () => ({ id: U1, symbol: COINBASE, timeframe: "1h", status: "done",
    metrics: DONE_METRICS, error: null, createdAt: "", startedAt: null, strategyId: 1 }));
  server.routes.set(`GET /api/backtests/${U2}`, () => json(404, { error: "backtest not found" }));

  render(<Route><ResearchPage /></Route>);
  await settle(10);
  fireEvent.change(screen.getByLabelText("Markets"), { target: { value: "several" } });
  await settle(4);
  const watchlist = screen.getByLabelText("Add a watchlist") as HTMLSelectElement;
  const mixed = within(watchlist).getAllByRole("option").find((o) => /Mixed/.test(o.textContent ?? ""))!;
  fireEvent.change(watchlist, { target: { value: (mixed as HTMLOptionElement).value } });
  await settle(2);
  fireEvent.click(screen.getByRole("button", { name: "Run backtest on 3 markets" }));
  await settle(10);
  assert.equal(batchRows().length, 3, "the table is shown after the batch");

  // The reload: the page goes away and comes back; storage (this account's) stays.
  cleanup();
  const readsBefore = server.callsTo(`/api/backtests/${U1}`).length;
  render(<Route><ResearchPage /></Route>);
  await settle(12);
  const rows = batchRows();
  assert.equal(rows.length, 3, "the table is back, one row per market in the original order");
  assert.deepEqual(rows.map((r) => r.getAttribute("data-batch-row")), [COINBASE, KRAKEN, EURUSD]);
  assert.ok(server.callsTo(`/api/backtests/${U1}`).length > readsBefore, "the run was read again from the server");
  assert.match(rows[0]!.textContent ?? "", /done.*\+5\.00%.*2\.67.*12/i, "the server's figures, not stored ones");
  assert.match(rows[1]!.textContent ?? "", /Not run\. No 1h prices for this market in the chosen dates\./);
  assert.match(rows[2]!.textContent ?? "", /This run no longer exists \(it was deleted\)\./);
  assert.match(text(), /Several markets · MA \+ R:R/);

  // Close forgets it: the next reload has no table.
  fireEvent.click(within(document.querySelector("[data-batch-results]")!.closest("section, div.rounded-md, [class*=card]") ?? document.body)
    .getAllByRole("button", { name: "Close" })[0]!);
  await settle(2);
  assert.equal(batchRows().length, 0);
  cleanup();
  render(<Route><ResearchPage /></Route>);
  await settle(10);
  assert.equal(batchRows().length, 0, "a closed table stays closed");
});

test("RESFIN-01: a reload brings back the several-markets search table; searches are read again by id", async () => {
  servePineSearch((symbol) => symbol === KRAKEN ? json(400, { error: NO_DATA })
    : json(201, { run: { id: symbol === COINBASE ? U1 : U3 }, progress: {}, inputs: null }));
  for (const [uuid, fixture] of [[U1, "s-1"], [U3, "s-3"]] as const) {
    const answer = server.routes.get(`GET /api/optimizer/runs/${fixture}`)!;
    server.routes.set(`GET /api/optimizer/runs/${uuid}`, (...a: unknown[]) => {
      const d = (answer as (...x: unknown[]) => { run: Record<string, unknown> })(...a);
      return { ...d, run: { ...d.run, id: uuid } };
    });
  }
  await openSeveral();
  fireEvent.click(screen.getByRole("button", { name: "Test 1 setting on each of 3 markets" }));
  await settle(20);
  assert.equal(batchRows().length, 3);

  cleanup();
  const reads = server.callsTo(`/api/optimizer/runs/${U1}`).length;
  render(<Route><OptimizeTab strategies={strategies} symbols={symbols} /></Route>);
  await settle(12);
  const rows = batchRows();
  assert.deepEqual(rows.map((r) => r.getAttribute("data-batch-row")), [COINBASE, KRAKEN, EURUSD]);
  assert.ok(server.callsTo(`/api/optimizer/runs/${U1}`).length > reads, "the search was read again from the server");
  assert.match(rows[0]!.textContent ?? "", /\+7\.9 %.*1\.2 %.*40.*1\.80.*\+1\.5 %.*9/);
  assert.match(rows[1]!.textContent ?? "", /Not run.*No 1h prices/);
  assert.match(rows[2]!.textContent ?? "", /-2\.5 %/);
  assert.equal(screen.getAllByRole("button", { name: /^Open the search for/ }).length, 2);
});

test("RESFIN-01: markets still waiting when the page went away are said not to have started; a started one is followed", async () => {
  servePineSearch(() => json(500, {}));
  let finished = false;
  const answer = server.routes.get("GET /api/optimizer/runs/s-1")!;
  server.routes.set(`GET /api/optimizer/runs/${U1}`, (...a: unknown[]) => {
    const d = (answer as (...x: unknown[]) => { run: Record<string, unknown>; progress: Record<string, number> })(...a);
    return finished ? { ...d, run: { ...d.run, id: U1 } }
      : { ...d, run: { ...d.run, id: U1, status: "running" }, progress: { ...d.progress, done: 0, running: 1, finished: 0 } };
  });
  window.localStorage.setItem(SEARCH_BATCH_KEY, JSON.stringify({ rows: [
    { symbol: COINBASE, state: "running", runId: U1, note: null },
    { symbol: EURUSD, state: "waiting", runId: null, note: null },
  ] }));
  render(<Route><OptimizeTab strategies={strategies} symbols={symbols} /></Route>);
  await settle(12);
  let rows = batchRows();
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.textContent ?? "", /Tested 0 of 1 settings/, "the started search, as the server says now");
  assert.match(rows[1]!.textContent ?? "", /Not started: the page was closed or reloaded before this market's turn\./);
  assert.equal(server.callsTo("/api/optimizer/runs").filter((c) => c.method === "POST" && c.path.endsWith("/runs")).length, 0,
    "nothing is started on its own after a reload");
  finished = true;
  await advance(2600);
  await settle(6);
  rows = batchRows();
  assert.match(rows[0]!.textContent ?? "", /\+7\.9 %/, "followed until it ended");
});

test("E-16: the open search's follower survives a transient read error and keeps following", async () => {
  serveMarkets();
  let reads = 0;
  server.routes.set("GET /api/optimizer/runs/f-1", () => {
    reads += 1;
    if (reads === 2) return json(502, { error: "Bad gateway" });
    return running("f-1", COINBASE);
  });
  window.history.replaceState(null, "", "/research?tab=optimize&run=f-1");
  render(<Route><OptimizeTab strategies={strategies} symbols={symbols} initialRunId="f-1" /></Route>);
  await settle(6);
  assert.equal(reads, 1);
  await advance(2600); // the poll that fails
  await settle(2);
  assert.equal(reads, 2);
  await advance(2600); // first retry (backoff 1 × POLL_MS)
  await settle(2);
  assert.equal(reads, 3, "the follower retried after the 502 instead of stopping");
  await advance(2600);
  await settle(2);
  assert.equal(reads, 4, "and keeps polling while the search runs");
});

test("E-16: the follower gives up after five failed reads in a row, and says so", async () => {
  serveMarkets();
  let reads = 0;
  server.routes.set("GET /api/optimizer/runs/f-2", () => {
    reads += 1;
    return reads === 1 ? running("f-2", COINBASE) : json(502, { error: "Bad gateway" });
  });
  window.history.replaceState(null, "", "/research?tab=optimize&run=f-2");
  render(<Route><OptimizeTab strategies={strategies} symbols={symbols} initialRunId="f-2" /></Route>);
  await settle(6);
  // Delays: 2.5 s, then retries after 2.5, 5, 10, 10 s.
  for (const ms of [2600, 2600, 5100, 10100, 10100]) { await advance(ms); await settle(2); }
  assert.equal(reads, 6);
  await advance(12_000);
  await settle(2);
  assert.equal(reads, 6, "no further reads once it has given up");
  assert.match(text(), /It may still be running; reload the page to follow it again\./);
});
