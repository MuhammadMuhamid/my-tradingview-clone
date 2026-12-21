/**
 * OWNER17:BT-03: the owner started chart Strategy Tester runs (Coinbase
 * SOL-USDT 1d, ma_rr_v9), left the chart and came back to an empty tester on
 * default dates — although the server had the run and finished it. The run
 * was kept only in component state. The tester now reattaches the newest
 * server-side run for exactly the chart's market, stored interval and
 * strategy, resumes polling it, restores its dates and trades, and links it
 * to its Research result.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { advance, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { StrategyTester } from "@/components/tv/StrategyTester";
import { DEFAULT_PROPERTIES } from "@/components/tv/StrategySettingsModal";
import type { Backtest, OpenTrade, Strategy, Trade } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const strategy: Strategy = { id: 7, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null };
const other: Strategy = { id: 8, key: "other", name: "Other", description: null, pineSource: null };
const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";

const metrics = {
  netProfit: 120, netProfitPct: 1.2, grossProfit: 200, grossLoss: -80, profitFactor: 2.5,
  totalTrades: 1, winningTrades: 1, losingTrades: 0, winRatePct: 100, maxDrawdownPct: 3,
  avgTradePct: 1.2, avgBarsInTrade: 4, commissionPaid: 1, openTrade: null,
};

function row(over: Partial<Backtest> & { id: string }): Backtest {
  return {
    strategyId: strategy.id, configId: null, symbol: SOL, timeframe: "1d" as never,
    startTime: "2026-11-01T00:00:00.000Z", endTime: "2026-12-17T23:59:59.000Z",
    params: {}, initialCapital: 10_000, commissionPct: 0.6, slippageTicks: 0,
    status: "done", error: null, metrics: null, equityCurve: null, holdoutFraction: null,
    segments: null, executionTruth: null, stressRunId: null, createdAt: "2026-12-17T10:09:35.000Z",
    ...over,
  } as Backtest;
}

const trade: Trade = {
  tradeNo: 1, direction: "long", entryTime: Date.UTC(2026, 10, 3), entryPrice: 150,
  exitTime: Date.UTC(2026, 10, 9), exitPrice: 165, qty: 1, pnl: 15, pnlPct: 10,
  exitReason: "TP", runUpPct: 11, drawdownPct: -1, cumProfit: 15,
};

/** The server's runs: listed newest first, filtered by `?symbol=` as the route does. */
function history(rows: Backtest[]) {
  server.routes.set("GET /api/backtests", (_b, url) => {
    const symbol = url.searchParams.get("symbol");
    return rows.filter((r) => !symbol || r.symbol === symbol);
  });
  for (const r of rows) {
    server.routes.set(`GET /api/backtests/${r.id}`, () => rows.find((x) => x.id === r.id));
    server.routes.set(`GET /api/backtests/${r.id}/trades`, () => [trade]);
  }
}

function spies() {
  const trades: Trade[][] = [];
  const open: (OpenTrade | null)[] = [];
  return { trades, open, onTrades: (t: Trade[]) => { trades.push(t); }, onOpenTrade: (o: OpenTrade | null) => { open.push(o); } };
}

function ui(symbol: string, s: ReturnType<typeof spies>, opts: {
  strat?: Strategy; timeframe?: string;
  requestedRange?: { start: string; end: string; nonce: number; run?: boolean } | null;
} = {}) {
  const strat = opts.strat ?? strategy;
  return (
    <StrategyTester symbol={symbol} timeframe={(opts.timeframe ?? "1d") as never} strategies={[strategy, other]}
      strategy={strat} onStrategyChange={() => {}} onOpenSettings={() => {}} properties={DEFAULT_PROPERTIES}
      params={{}} requestedRange={opts.requestedRange ?? null}
      onTrades={s.onTrades} onOpenTrade={s.onOpenTrade} />
  );
}

/*
 * R24 (owner round 2): the dates live in the "Testing period" chip's popover;
 * the chip's own title carries the next run's dates (UTC).
 */
const dates = () => /(\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2})/.exec(
  screen.getByRole("button", { name: "Testing period" }).getAttribute("title") ?? "")?.slice(1, 3) ?? [];
/** R24: the stored run's Research link ("Research ↗", the run id on hover). */
const runLink = () => document.querySelector<HTMLAnchorElement>("[data-open-in-research]");

test("leaving and coming back reattaches the running run, which then finishes and draws its trades", async () => {
  const rows: Backtest[] = [];
  history(rows);
  server.routes.set("POST /api/backtests", (body) => {
    const b = body as { symbol: string; timeframe: string; startTime: string; endTime: string };
    const created = row({ id: "9f44fe34-aaaa-bbbb-cccc-000000000001", status: "queued",
      symbol: b.symbol, timeframe: b.timeframe as never, startTime: b.startTime, endTime: b.endTime });
    rows.unshift(created);
    history(rows);
    return created;
  });
  const first = spies();
  const view = render(ui(SOL, first));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Testing period" }));
  fireEvent.change(screen.getByLabelText("Backtest start date"), { target: { value: "2026-11-01" } });
  fireEvent.change(screen.getByLabelText("Backtest end date"), { target: { value: "2026-12-17" } });
  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle();
  assert.equal(rows.length, 1, "the run was queued on the server");
  view.unmount(); // the owner leaves the chart

  rows[0] = { ...rows[0]!, status: "running" };
  const back = spies();
  render(ui(SOL, back));
  await settle();
  assert.equal(screen.getByRole("button", { name: "Running…" }) !== null, true, "the running run is shown again");
  assert.deepEqual(dates(), ["2026-11-01", "2026-12-17"], "the run's own dates, not the defaults");
  const link = runLink();
  assert.equal(link?.getAttribute("href"), "/research/9f44fe34-aaaa-bbbb-cccc-000000000001");
  assert.match(link?.getAttribute("title") ?? "", /^Open run 9f44fe34-aaaa-bbbb-cccc-000000000001 in Research/);

  rows[0] = { ...rows[0]!, status: "done", metrics: metrics as never };
  await advance(2600);
  assert.deepEqual(back.trades.at(-1), [trade], "the finished run's trades reach the chart");
  assert.equal(back.open.at(-1), null);
  assert.equal(screen.getByText("Net P&L") !== null, true);
  assert.equal(server.calls.some((c) => c.method !== "GET" && c.path.includes("cancel")), false,
    "leaving the page cancelled nothing");
});

test("a finished run is reattached with its dates, its results and its chart markers", async () => {
  history([row({ id: "done-0001-x", metrics: metrics as never })]);
  const s = spies();
  render(ui(SOL, s));
  await settle();
  assert.deepEqual(dates(), ["2026-11-01", "2026-12-17"]);
  assert.equal(screen.getByText("Net P&L") !== null, true);
  assert.deepEqual(s.trades.at(-1), [trade]);
  assert.equal(runLink()?.getAttribute("href"), "/research/done-0001-x");
});

test("an error run shows its stored error", async () => {
  history([row({ id: "err-0001", status: "error", error: "No candles for SOL-USDT in that window." })]);
  render(ui(SOL, spies()));
  await settle();
  // R25 review: the reader's sentence leads (runFailure); the stored words are one hover away.
  const detail = document.querySelector("[data-failure-detail]");
  assert.equal(detail?.getAttribute("title"), "No candles for SOL-USDT in that window.");
  assert.ok((detail?.textContent ?? "").length > 0);
  assert.equal(runLink()?.getAttribute("href"), "/research/err-0001");
});

test("another market's, interval's or strategy's run is never attached", async () => {
  history([
    row({ id: "sol-1d-ma" }),
    row({ id: "sol-4h-ma", timeframe: "4h" as never }),
    row({ id: "sol-1d-other", strategyId: other.id }),
  ]);
  const s = spies();
  const view = render(ui(BTC, s));
  await settle();
  assert.equal(runLink() === null, true, "nothing for BTC");
  assert.notDeepEqual(dates(), ["2026-11-01", "2026-12-17"]);

  view.rerender(ui(SOL, s, { timeframe: "4h" }));
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/sol-4h-ma");

  view.rerender(ui(SOL, s, { strat: other }));
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/sol-1d-other");
});

test("switching symbol drops the run; switching back reattaches it", async () => {
  history([row({ id: "sol-run-1", metrics: metrics as never })]);
  const s = spies();
  const view = render(ui(SOL, s));
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/sol-run-1");

  view.rerender(ui(BTC, s));
  await settle();
  assert.equal(runLink() === null, true, "the SOL run is not shown on BTC");
  assert.equal(screen.queryByText("Net P&L") === null, true);
  assert.deepEqual(s.trades.at(-1), [], "SOL's markers are cleared from the BTC chart");

  view.rerender(ui(SOL, s));
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/sol-run-1");
  assert.deepEqual(s.trades.at(-1), [trade]);
});

test("a slow history read for the previous symbol does not overwrite the current one", async () => {
  let releaseSol: () => void = () => {};
  const solRows = [row({ id: "sol-late" })];
  const btcRows = [row({ id: "btc-now", symbol: BTC, startTime: "2026-10-01T00:00:00.000Z", endTime: "2026-10-31T23:59:59.000Z" })];
  server.routes.set("GET /api/backtests", (_b, url) => {
    if (url.searchParams.get("symbol") === SOL) {
      return new Promise((resolve) => { releaseSol = () => resolve(solRows); });
    }
    return btcRows;
  });
  server.routes.set("GET /api/backtests/sol-late/trades", () => [trade]);
  server.routes.set("GET /api/backtests/btc-now/trades", () => []);
  const s = spies();
  const view = render(ui(SOL, s));
  await settle();
  view.rerender(ui(BTC, s));
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/btc-now");
  releaseSol();
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/btc-now", "the late SOL answer is dropped");
  assert.deepEqual(dates(), ["2026-10-01", "2026-10-31"]);
  assert.equal(server.callsTo("sol-late").length, 0);
});

test("a range applied upstream still wins: it auto-runs, and a late reattach does not replace the new run", async () => {
  // The tester's reattach read is held; the auto-run's own read answers.
  let releaseList: () => void = () => {};
  let listCalls = 0;
  const old = [row({ id: "old-run", metrics: metrics as never })];
  server.routes.set("GET /api/backtests", () => (listCalls++ === 0
    ? new Promise((resolve) => { releaseList = () => resolve(old); })
    : old));
  let posted: Record<string, unknown> | null = null;
  server.routes.set("POST /api/backtests", (body) => {
    posted = body as Record<string, unknown>;
    return row({ id: "new-run-1", status: "queued", startTime: "2025-01-01T00:00:00.000Z", endTime: "2025-06-30T23:59:59.000Z" });
  });
  const s = spies();
  render(ui(SOL, s, { requestedRange: { start: "2025-01-01", end: "2025-06-30", nonce: 1, run: true } }));
  await settle();
  assert.equal((posted as { startTime?: string } | null)?.startTime, new Date("2025-01-01").toISOString());
  releaseList();
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/new-run-1", "the launched run stays");
  assert.deepEqual(dates(), ["2025-01-01", "2025-06-30"]);
});

test("a range applied upstream without a run keeps its dates; a run over other dates is not attached", async () => {
  history([row({ id: "old-run" })]);
  render(ui(SOL, spies(), { requestedRange: { start: "2025-01-01", end: "2025-06-30", nonce: 1 } }));
  await settle();
  assert.deepEqual(dates(), ["2025-01-01", "2025-06-30"]);
  assert.equal(runLink() === null, true);
});

test("remounting the tester with the same applied range does not start a second run", async () => {
  // The chart page keeps its applied range (`bestRange`, `run: true`) while the
  // tester is unmounted by a tab switch or Replay; coming back must reattach
  // the run that range started, not queue another one on the server.
  const rows: Backtest[] = [];
  history(rows);
  server.routes.set("POST /api/backtests", () => {
    const created = row({ id: `auto-${rows.length + 1}`, status: "queued",
      startTime: "2025-02-01T00:00:00.000Z", endTime: "2025-03-31T23:59:59.000Z" });
    rows.unshift(created);
    history(rows);
    return created;
  });
  const range = { start: "2025-02-01", end: "2025-03-31", nonce: 4242, run: true };
  const first = render(ui(SOL, spies(), { requestedRange: range }));
  await settle();
  assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "POST").length, 1, "the applied range runs once");
  first.unmount();

  render(ui(SOL, spies(), { requestedRange: range }));
  await settle();
  assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "POST").length, 1,
    "a remount with the same range queued a second server run");
  assert.equal(runLink()?.getAttribute("href"), "/research/auto-1", "the first run is reattached");

  // A new application (new nonce) still runs, exactly once.
  render(ui(SOL, spies(), { requestedRange: { ...range, nonce: 4243 } }));
  await settle();
  assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "POST").length, 2);
});

test("a Stress window over the same market and strategy is never attached as the chart's run", async () => {
  history([
    row({ id: "stress-window-1", stressRunId: "sr-1",
      startTime: "2026-03-01T00:00:00.000Z", endTime: "2026-03-22T23:59:59.000Z" }),
    row({ id: "chart-run" }),
  ]);
  const s = spies();
  render(ui(SOL, s));
  await settle();
  assert.equal(runLink()?.getAttribute("href"), "/research/chart-run");
  assert.deepEqual(dates(), ["2026-11-01", "2026-12-17"]);
  assert.equal(server.callsTo("stress-window-1").length, 0, "the window's trades were never drawn");
});

test("a tester unmounted while its history read is in flight sends nothing to the chart", async () => {
  let release: () => void = () => {};
  server.routes.set("GET /api/backtests", () =>
    new Promise((resolve) => { release = () => resolve([row({ id: "late-done", metrics: metrics as never })]); }));
  server.routes.set("GET /api/backtests/late-done/trades", () => [trade]);
  const s = spies();
  const view = render(ui(SOL, s));
  await settle();
  view.unmount();
  release();
  await settle();
  assert.equal(s.trades.length, 0, "an unmounted tester pushed trades to the chart");
  assert.equal(s.open.length, 0);
});

/** The run the server stores for a request, as `POST /api/backtests` does (venue fee when none is sent). */
function storingServer(rows: Backtest[]) {
  history(rows);
  server.routes.set("GET /api/optimizer/runs/markets", () => ({
    fees: { COINBASE: { venueId: "COINBASE", takerPct: 0.6, basis: "published", source: "coinbase", checked: "2026-12-01" } },
  }));
  server.routes.set("POST /api/backtests", (body) => {
    const b = body as Record<string, unknown>;
    const created = row({ id: `stored-${rows.length + 1}`, status: "queued", symbol: b.symbol as string,
      timeframe: b.timeframe as never, startTime: b.startTime as string, endTime: b.endTime as string,
      params: b.params as never, initialCapital: b.initialCapital as number,
      commissionPct: (b.commissionPct as number | undefined) ?? 0.6, slippageTicks: b.slippageTicks as number });
    rows.unshift(created);
    history(rows);
    return created;
  });
}
const posts = () => server.calls.filter((c) => c.method === "POST" && c.path === "/api/backtests").length;

test("a page load with an identical layout reuses its run; a changed setting queues a new one", async () => {
  const rows: Backtest[] = [];
  storingServer(rows);
  const params = { ma1_len: 200, rr: 2 };
  const at = (nonce: number, p = params) => (
    <StrategyTester symbol={SOL} timeframe={"1d" as never} strategies={[strategy]} strategy={strategy}
      onStrategyChange={() => {}} onOpenSettings={() => {}} properties={DEFAULT_PROPERTIES} params={p}
      requestedRange={{ start: "2025-11-01", end: "2026-12-17", nonce, run: true }}
      onTrades={() => {}} onOpenTrade={() => {}} />
  );
  const first = render(at(9001));
  await settle();
  assert.equal(posts(), 1, "the first load queues the layout's run");
  first.unmount();

  // Reload: the page applies the same layout again, with a new nonce.
  rows[0] = { ...rows[0]!, status: "done", metrics: metrics as never, finishedAt: new Date().toISOString() };
  const again = render(at(9002));
  await settle();
  assert.equal(posts(), 1, "an identical reload queued a duplicate run");
  assert.equal(runLink()?.getAttribute("href"), "/research/stored-1");
  assert.equal(screen.getByText("Net P&L") !== null, true);
  again.unmount();

  render(at(9003, { ...params, rr: 3 }));
  await settle();
  assert.equal(posts(), 2, "a changed parameter queues its own run");
  assert.equal(runLink()?.getAttribute("href"), "/research/stored-2");
});

test("the Run button always queues, even when an identical run exists", async () => {
  const rows: Backtest[] = [];
  storingServer(rows);
  render(ui(SOL, spies()));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle();
  rows[0] = { ...rows[0]!, status: "done" };
  await advance(2600);
  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle();
  assert.equal(posts(), 2);
});

/** Queue a layout's run, let `change` move the stored row, then reload: how many runs were queued in all. */
async function reloadAfter(change: (r: Backtest) => Backtest, nonce: number): Promise<number> {
  const rows: Backtest[] = [];
  storingServer(rows);
  const at = (n: number) => (
    <StrategyTester symbol={SOL} timeframe={"1h" as never} strategies={[strategy]} strategy={strategy}
      onStrategyChange={() => {}} onOpenSettings={() => {}} properties={DEFAULT_PROPERTIES} params={{ rr: 2 }}
      requestedRange={{ start: "2025-11-01", end: "2026-12-17", nonce: n, run: true }}
      onTrades={() => {}} onOpenTrade={() => {}} />
  );
  const first = render(at(nonce));
  await settle();
  assert.equal(posts(), 1, "the layout's first load queues its run");
  first.unmount();
  rows[0] = change({ ...rows[0]!, status: "done", metrics: metrics as never });
  render(at(nonce + 1));
  await settle();
  return posts();
}
const hourOpen = () => Math.floor(Date.now() / 3_600_000) * 3_600_000;

test("a finished run is reused only while no bar of its interval has closed since it was computed", async () => {
  assert.equal(await reloadAfter((r) => ({ ...r, finishedAt: new Date().toISOString() }), 9100), 1,
    "same bar: the run is reused");
  resetBrowser();
  assert.equal(await reloadAfter((r) => ({ ...r, finishedAt: new Date(hourOpen() - 1).toISOString() }), 9200), 2,
    "a 1h bar closed since the run finished: a fresh run is queued");
  resetBrowser();
  assert.equal(await reloadAfter((r) => ({ ...r, finishedAt: null }), 9300), 2, "no finish time: queue");
});

test("a run from an older engine, or one the server would now refuse, is never reused", async () => {
  const now = new Date().toISOString();
  assert.equal(await reloadAfter((r) => ({ ...r, finishedAt: now,
    engineCurrency: { activeFingerprint: "e2", current: false, missing: ["fix-1"], extra: [] } }), 9400), 2);
  resetBrowser();
  assert.equal(await reloadAfter((r) => ({ ...r, finishedAt: now,
    refusedSettings: "This window is longer than an ordinary account may run." }), 9500), 2);
});

test("an attached run says when its result was computed", async () => {
  const now = new Date();
  history([row({ id: "today-run", finishedAt: now.toISOString() })]);
  const view = render(ui(SOL, spies()));
  await settle();
  assert.equal(screen.getByText(`computed ${now.toISOString().slice(11, 16)} UTC`) !== null, true);
  view.unmount();

  resetBrowser();
  history([row({ id: "older-run", finishedAt: "2026-11-30T08:15:00.000Z" })]);
  render(ui(SOL, spies()));
  await settle();
  assert.equal(screen.getByText("computed 2026-11-30 08:15 UTC") !== null, true);
});

test("R25: a later cancelled run does not hide the last completed report; it is named and one click away, and back", async () => {
  history([
    row({ id: "cancel-0002", status: "error", error: "cancelled", endReason: "cancelled", startTime: "2026-12-14T00:00:00.000Z" } as never),
    row({ id: "done-0001-y", metrics: metrics as never }),
  ]);
  const s = spies();
  render(ui(SOL, s));
  await settle();
  assert.equal(screen.getByText("Net P&L") !== null, true, "the completed run's report is shown");
  assert.equal(runLink()?.getAttribute("href"), "/research/done-0001-y");
  assert.deepEqual(s.trades.at(-1), [trade]);
  const later = document.querySelector<HTMLButtonElement>("[data-later-run]");
  assert.ok(later, "the later cancelled run is named");
  assert.match(later.getAttribute("title") ?? "", /was cancelled/);
  fireEvent.click(later);
  await settle();
  assert.ok(document.querySelector('[data-tester-state="cancelled"]'), "the cancelled run is shown on request");
  fireEvent.click(screen.getByRole("button", { name: /^Show the last completed run \(2026-11-01 → 2026-12-17\)/ }));
  await settle();
  assert.equal(screen.getByText("Net P&L") !== null, true, "and back to the completed report");
  assert.equal(server.calls.filter((c) => c.method === "POST").length, 0, "nothing re-run");
});
