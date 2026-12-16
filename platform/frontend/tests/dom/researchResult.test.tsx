/*
 * Quick backtest results, read as a person reads them.
 *
 * A fresh reviewer measured these on a default run, against the live product:
 *
 *   - the headline said 242 trades at 17.4 % — exit LEGS — over windows of
 *     68 / 148 / 26 legs whose win rates were over 60 / 128 / 20 ENTRIES;
 *   - the last window was "Holdout (frozen) — report it, never select on it",
 *     and it is neither frozen nor withheld;
 *   - the result page showed symbol, timeframe and dates, and nothing else a
 *     reader would need to reproduce it;
 *   - a run with no data said "Hover for the reason", and the list printed the
 *     engine's `invalid SOLUSDT 1h backfill: empty_series` as its body;
 *   - a zero-trade run's profit factor was a green ∞;
 *   - the form accepted a negative capital.
 *
 * Each test mounts the real component or page against the fixture origin.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathParamsContext, PathnameContext, SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { assertAbsent, assertPresent, closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { RunWindows } from "@/components/RunWindows";
import { Metrics } from "@/components/Metrics";
import { TradeList } from "@/components/TradeList";
import BacktestDetail from "@/app/research/[id]/page";
import BacktestsPage from "@/app/research/page";
import type { Backtest, BacktestMetrics, Strategy } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const DAY = 86_400_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const ID = "8f6d2c1e-3b4a-4f5e-9a7b-1c2d3e4f5a6b";
const ID2 = "1a2b3c4d-1111-4222-8333-444455556666";

function metrics(over: Partial<BacktestMetrics> = {}): BacktestMetrics {
  return {
    netProfit: 0, netProfitPct: 0, grossProfit: 0, grossLoss: 0, profitFactor: null,
    totalTrades: 0, winningTrades: 0, losingTrades: 0, winRatePct: 0, maxDrawdownPct: 0,
    avgTradePct: 0, avgBarsInTrade: 0, commissionPaid: 0, ...over,
  };
}

/** A window in entries, with its legs, as the engine records it now. */
function windowMetrics(entries: number, legs: number, wins: number): BacktestMetrics {
  return metrics({
    totalTrades: legs, entries, winningEntries: wins, losingEntries: entries - wins,
    entryWinRatePct: (wins / entries) * 100, entryProfitFactor: 1.2,
    winRatePct: (wins / entries) * 100, winningTrades: wins, losingTrades: entries - wins, profitFactor: 1.2,
    netProfitPct: 1,
  });
}

const STRATEGIES: Strategy[] = [
  { id: 3, key: "srtrend_v10", name: "SR Trend v10", description: null, pineSource: null },
];

function run(over: Partial<Backtest> = {}): Backtest {
  return {
    id: ID, strategyId: 3, configId: null, symbol: "SOLUSDT", timeframe: "1h",
    startTime: new Date(T0).toISOString(), endTime: new Date(T0 + 100 * DAY).toISOString(),
    params: { rrRatio: 2, qty_cash: 930, qty_pct_equity: 0 },
    initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
    status: "done", error: null,
    metrics: metrics({
      totalTrades: 242, winRatePct: 17.4, entries: 208, winningEntries: 40, losingEntries: 168,
      entryWinRatePct: 19.2, entryProfitFactor: 0.9, netProfitPct: -3,
    }),
    equityCurve: [], holdoutFraction: 0.2,
    segments: {
      available: true, holdoutFraction: 0.2,
      split: {
        inSample: { startMs: T0, endMs: T0 + 40 * DAY },
        outOfSample: { startMs: T0 + 40 * DAY, endMs: T0 + 80 * DAY },
        holdout: { startMs: T0 + 80 * DAY, endMs: T0 + 100 * DAY },
      },
      inSample: windowMetrics(60, 68, 15),
      outOfSample: windowMetrics(128, 148, 20),
      holdout: windowMetrics(20, 26, 5),
    },
    executionTruth: null, stressRunId: null,
    engineFingerprint: "corrections:v7:abc123", semanticsStatus: "reproducible",
    resultProvenance: { engineVersion: "v2-corrected", providerId: "binance-spot", feedId: "binance-public-klines" },
    createdAt: "2026-09-02T08:15:00.000Z",
    ...over,
  };
}

const pushes: string[] = [];
const ROUTER = {
  push: (href: string) => { pushes.push(href); }, replace: () => {}, prefetch: () => {},
  back: () => {}, forward: () => {}, refresh: () => {}, hmrRefresh: () => {},
};

/** The App Router's contexts, with a router that records where it was sent. */
function Route({ path, params = {}, children }: { path: string; params?: Record<string, string>; children: ReactNode }) {
  return (
    <AppRouterContext.Provider value={ROUTER as never}>
      <PathnameContext.Provider value={path}>
        <PathParamsContext.Provider value={params}>
          <SearchParamsContext.Provider value={new URLSearchParams() as never}>
            {children}
          </SearchParamsContext.Provider>
        </PathParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

function serve(rows: Backtest[]): void {
  server.routes.set("GET /api/strategies", () => STRATEGIES);
  server.routes.set("GET /api/backtests", () => rows);
  for (const r of rows) {
    server.routes.set(`GET /api/backtests/${r.id}`, () => r);
    server.routes.set(`GET /api/backtests/${r.id}/trades`, () => []);
  }
}

// ── C-1 / C-3 / C-15: the windows table ─────────────────────────────────────

test("every row of the windows table is in entries, and says so", () => {
  render(<RunWindows segments={run().segments} execution={null} initialCapital={1000} />);
  const table = screen.getByRole("table");
  assertPresent(within(table).queryByRole("columnheader", { name: "Entries" }),
    "the count column must name its unit — 'Trades' above an entry count was half the defect");
  const validation = table.querySelector('[data-window="validation"]');
  assertPresent(validation, "the validation row must be set apart");
  const cells = [...validation!.querySelectorAll("td")].map((td) => td.textContent ?? "");
  assert.match(cells[4] ?? "", /^20/, "the count is ENTRIES (20), not legs (26)");
  assert.equal(cells[5], "25.0%", "and the rate is over the same twenty");
});

test("the last window is called validation, and is not claimed to be withheld", () => {
  render(<RunWindows segments={run().segments} execution={null} initialCapital={1000} />);
  assertAbsent(screen.queryByText(/frozen/i), "nothing freezes it");
  assertAbsent(screen.queryByText(/never select on it/i), "nothing enforces that, so the page must not imply it");
  assert.ok(screen.queryAllByText(/last 20% of the window/).length > 0, "it is the last N% of THIS range");
  assertPresent(screen.queryByText(/headline\s+figures and the equity curve include it/),
    "and the headline's relationship to it is stated");
});

test("a validation window with a handful of entries is marked low sample", () => {
  render(<RunWindows segments={run().segments} execution={null} initialCapital={1000} />);
  const validation = document.querySelector('[data-window="validation"]')!;
  assertPresent(within(validation as HTMLElement).queryByText("low sample"), "twenty entries is not a rate");
  const outOfSample = document.querySelectorAll('[data-window="development"]')[1]!;
  assertAbsent(within(outOfSample as HTMLElement).queryByText("low sample"), "128 entries is");
});

test("the headline is the same population as the windows, and covers validation", () => {
  render(<Metrics m={run().metrics!} initialCapital={1000} />);
  assertPresent(screen.queryByText("Trades (entries)"), "the tile names its unit");
  assertPresent(screen.queryByText("208"), "208 entries, not 242 legs");
  assertAbsent(screen.queryByText("242"), "the leg count must not be the headline");
  assertPresent(screen.queryByText("19.2%"), "the entry win rate, not the leg one");
  assertPresent(screen.queryByText(/including the validation window/), "and it says it covers the whole window");
});

test("a run that took nothing does not claim an infinite profit factor", () => {
  render(<Metrics m={metrics({ entries: 0, entryWinRatePct: 0, entryProfitFactor: null })} initialCapital={1000} />);
  assertAbsent(screen.queryByText("∞"), "a zero-trade run must not show ∞");
  assertPresent(screen.queryByText("no trades"), "it says why there is no figure");
});

test("C-01 entries the account could not pay for are counted where a structural zero is said", () => {
  const execution = {
    requested: { startMs: T0, endMs: T0 + 100 * DAY },
    covered: { startMs: T0, endMs: T0 + 100 * DAY },
    barsProcessed: 2400,
    sizing: { mode: "fixed_cash" as const, value: 930 },
    fillTiming: "next_bar_open" as const,
    skippedEntries: { count: 12, cash: 930, equity: 812.4, firstMs: T0 + 30 * DAY },
  };
  render(<RunWindows segments={run().segments} execution={execution} initialCapital={1000} />);
  assertPresent(screen.queryByText("This run could not have taken 12 of its entries."),
    "a run that ran out of money must not read like a strategy that grew quieter");
  assertPresent(screen.queryByText(/would have spent 930 while the account held less — 812\.40 at the first, on 2026-01-31/),
    "and it says why, with the first one");
});

test("C-01 a run that skipped every entry says so once, in the engine's sentence", () => {
  const execution = {
    requested: { startMs: T0, endMs: T0 + 100 * DAY },
    covered: { startMs: T0, endMs: T0 + 100 * DAY },
    barsProcessed: 2400,
    sizing: { mode: "fixed_cash" as const, value: 930 },
    fillTiming: "next_bar_open" as const,
    noEntryReason: "Every entry would have spent 930 while the account held 100. A spot account has no margin, so all 39 entries were skipped.",
    skippedEntries: { count: 39, cash: 930, equity: 100, firstMs: T0 },
  };
  render(<RunWindows segments={run().segments} execution={execution} initialCapital={100} />);
  assert.equal(screen.queryAllByText(/could not have taken/).length, 1, "one notice, not two");
  assertPresent(screen.queryByText(/all 39 entries were skipped/), "the engine's own sentence carries the count");
});

test("UNITSKIP-01 entries below one whole ounce say the order size was short, never that the account held less", () => {
  const execution = {
    requested: { startMs: T0, endMs: T0 + 100 * DAY },
    covered: { startMs: T0, endMs: T0 + 100 * DAY },
    barsProcessed: 2400,
    sizing: { mode: "fixed_cash" as const, value: 1_000 },
    fillTiming: "next_bar_open" as const,
    belowOneUnit: { count: 4, unit: "ounce" as const, price: 2650.15, unitCost: 2652.8, orderCash: 1_000, equity: 10_000,
      firstMs: T0 + 30 * DAY },
  };
  render(<RunWindows segments={run().segments} execution={execution} initialCapital={10_000} />);
  assertPresent(screen.queryByText("This run could not have taken 4 of its entries."), "the count is said");
  assertPresent(screen.queryByText(/Each order of 1,000 bought less than one whole ounce \(2,650\.15 per ounce at the first, on 2026-01-31\), and this market trades in whole ounces only/),
    "the reason is the order size, with the price");
  assertPresent(screen.queryByText(/Raise the order size to at least 2,653 \(one ounce at that price, fees included\)\./),
    "and the order size that buys one");
  assertAbsent(screen.queryByText(/held less|no margin/), "not the account's reason");
});

test("UNITSKIP-01 a run that took nothing below one whole unit says it once, in the engine's sentence", () => {
  const execution = {
    requested: { startMs: T0, endMs: T0 + 100 * DAY },
    covered: { startMs: T0, endMs: T0 + 100 * DAY },
    barsProcessed: 2400,
    sizing: { mode: "fixed_cash" as const, value: 1_000 },
    fillTiming: "next_bar_open" as const,
    noEntryReason: "An order of 1,000 buys less than one whole ounce at 2,650, and this market trades in whole ounces only, "
      + "so all 6 entries were skipped. Raise the order size to at least 2,653 (one ounce at that price, fees included).",
    belowOneUnit: { count: 6, unit: "ounce" as const, price: 2650.15, unitCost: 2652.8, orderCash: 1_000, equity: 10_000, firstMs: T0 },
  };
  render(<RunWindows segments={run().segments} execution={execution} initialCapital={10_000} />);
  assert.equal(screen.queryAllByText(/could not have taken/).length, 1, "one notice, not two");
  assertPresent(screen.queryByText(/all 6 entries were skipped\. Raise the order size to at least 2,653/), "the engine's own sentence carries the advice");
});

test("C-05 every screen-reader-only label on the result page's chart has a positioned ancestor", async () => {
  /*
   * `sr-only` is `position: absolute`. Without a positioned ancestor its
   * containing block is the viewport's, so the chart footer's " — chart
   * display timezone" — far down inside the scrolling <main> — extended the
   * DOCUMENT, and a wheel over the top nav or End scrolled the page 1,091px
   * into blank grey. jsdom has no layout, so the rule is held structurally.
   */
  server.setCandles("SOLUSDT", "1h", compactSeries(300, { intervalMs: 3_600_000, endMs: T0 + 50 * DAY }));
  serve([run()]);
  render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
  await settle(6);
  const labels = [...document.querySelectorAll<HTMLElement>(".sr-only")];
  assert.ok(labels.some((el) => el.textContent === " — chart display timezone"),
    "the chart's footer did not render — this test did not reach the label it is about");
  const POSITIONED = /(^|\s)(relative|absolute|fixed|sticky)(\s|$)/;
  for (const label of labels) {
    let at: HTMLElement | null = label.parentElement;
    while (at && at !== document.body && !POSITIONED.test(at.className)) at = at.parentElement;
    assert.ok(at && at !== document.body,
      `"${label.textContent}" has no positioned ancestor, so it is placed against the viewport`);
  }
});

test("C-08 the trade list's P/L % is net, beside the net P/L, with the move kept on hover", () => {
  render(<TradeList trades={[{
    tradeNo: 1, direction: "long", entryTime: T0, entryPrice: 100, exitTime: T0 + DAY, exitPrice: 100.16,
    qty: 9.3, pnl: -0.33, pnlPct: 0.16, exitReason: "TP", runUpPct: null, drawdownPct: null, cumProfit: -0.33,
  }]} />);
  const header = screen.getByRole("columnheader", { name: "P/L %" });
  assert.match(header.getAttribute("title") ?? "", /net of costs/i);
  const cells = [...document.querySelectorAll("tbody td")].map((td) => td as HTMLElement);
  const pct = cells[6]!;
  assert.equal(pct.textContent, "-0.04%", "+0.16% beside -0.33 read as a winning trade");
  assert.match(pct.getAttribute("title") ?? "", /\+0\.16% price move before costs/);
});

// ── C-2: reproducible from the page ─────────────────────────────────────────

test("the result page states its settings and re-runs the same request", async () => {
  serve([run()]);
  server.routes.set("POST /api/backtests", () => ({ ...run(), id: ID2, status: "queued" }));
  pushes.length = 0;
  render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
  await settle(6);

  const card = screen.getByRole("heading", { name: "Run settings" }).closest(".rounded-md") as HTMLElement;
  for (const text of ["SR Trend v10", "0.1% per fill", "2 ticks per fill", "last 20% of the window",
    "Binance Spot", "v2-corrected", "2026-09-02 08:15 UTC"]) {
    assertPresent(within(card).queryByText(text), `the settings card must state ${text}`);
  }
  assertPresent(within(card).queryByText(/Strategy parameters \(3\)/), "and disclose the parameters");

  const stress = within(card).getByRole("link", { name: "Stress this run" });
  assert.equal(stress.getAttribute("href"), `/stress?from=${ID}`);
  assert.equal(within(card).getByRole("link", { name: "Edit and re-run" }).getAttribute("href"), `/research?from=${ID}`);

  fireEvent.click(within(card).getByRole("button", { name: "Re-run with these settings" }));
  await settle(4);
  const posts = server.callsTo("/api/backtests").filter((c) => c.method === "POST");
  assert.equal(posts.length, 1, "re-running must queue exactly one run");
  const body = posts[0]!.body as Record<string, unknown>;
  assert.equal(body.strategyKey, "srtrend_v10");
  assert.equal(body.startTime, run().startTime);
  assert.equal(body.endTime, run().endTime);
  assert.deepEqual(body.params, run().params);
  assert.equal(body.commissionPct, 0.1);
  assert.equal(body.slippageTicks, 2);
  assert.equal(body.holdoutFraction, 0.2);
  assert.deepEqual(pushes, [`/research/${ID2}`], "and open the new run");
});

test("the equity card can show the drawdown, and shades the validation window", async () => {
  const curve = Array.from({ length: 101 }, (_, i) => ({ t: T0 + i * DAY, equity: 1000 + i, drawdownPct: i % 7 }));
  serve([run({ equityCurve: curve })]);
  render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
  await settle(6);
  const chart = document.querySelector("[data-view]")!;
  assert.equal(chart.getAttribute("data-validation-shaded"), "true");
  assert.equal(chart.getAttribute("data-view"), "equity");
  fireEvent.click(screen.getByRole("button", { name: "Drawdown" }));
  await settle();
  assert.equal(document.querySelector("[data-view]")!.getAttribute("data-view"), "drawdown");
  assert.equal(screen.getByRole("button", { name: "Drawdown" }).getAttribute("aria-pressed"), "true");
});

// ── C-10: a failure in the reader's words ───────────────────────────────────

test("a run with no data says what happened and what to do, and keeps the cause", async () => {
  const raw = "invalid SOLUSDT 1h backfill: empty_series";
  serve([run({ status: "error", error: raw, metrics: null, segments: null })]);
  render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
  await settle(6);
  const alert = screen.getByRole("alert");
  assert.match(alert.textContent ?? "", /no candles for SOLUSDT 1h in the window you chose/);
  assert.match(alert.textContent ?? "", /trading history/);
  assertAbsent(screen.queryByText(/Hover for the reason/), "the old non-answer is gone");
  const detail = within(alert).getByText("Technical detail").closest("details")!;
  assert.match(detail.textContent ?? "", /empty_series/, "the engine's words are kept, behind a disclosure");
  assert.ok(!(alert.querySelector("p")?.textContent ?? "").includes("empty_series"),
    "and are never the headline");
});

// ── The list: strategy, stress, failures, comparison ────────────────────────

test("the list names the strategy, marks stress windows, and never prints the engine's words", async () => {
  serve([
    run(),
    run({ id: ID2, stressRunId: "s1" }),
    run({ id: "33333333-3333-4333-8333-333333333333", status: "error", metrics: null,
      error: "invalid SOLUSDT 1h backfill: empty_series" }),
  ]);
  render(<Route path="/research"><BacktestsPage /></Route>);
  await settle(6);
  const table = screen.getAllByRole("table")[0]!;
  assert.ok(within(table).getAllByText("SR Trend v10").length >= 2, "the Strategy column carries the name");
  assert.equal(within(table).getAllByText("Stress").length, 1, "exactly the stress window is marked");
  assertAbsent(within(table).queryByText(/empty_series/), "the raw engine string is not page copy");
  assertPresent(within(table).queryByText(/There were no candles/), "the row says what happened");
});

test("two ticked runs are compared side by side, and a third cannot be ticked", async () => {
  const third = "44444444-4444-4444-8444-444444444444";
  serve([run(), run({ id: ID2, commissionPct: 0.2 }), run({ id: third })]);
  render(<Route path="/research"><BacktestsPage /></Route>);
  await settle(6);
  const boxes = screen.getAllByRole("checkbox", { name: /^Compare/ }) as HTMLInputElement[];
  assert.equal(boxes.length, 3);
  fireEvent.click(boxes[0]!);
  fireEvent.click(boxes[1]!);
  await settle();
  assert.equal(boxes[2]!.disabled, true, "at most two at once");
  const cmp = screen.getByRole("table", { name: "Two runs compared" });
  const commission = within(cmp).getByRole("rowheader", { name: "Commission" }).closest("tr")!;
  assert.equal(commission.getAttribute("data-differs"), "true", "the differing setting is flagged");
  assert.match(commission.textContent ?? "", /0\.1% per fill.*0\.2% per fill/);
  assertPresent(within(cmp).queryByRole("rowheader", { name: /^Validation — Net profit/ }),
    "the windows are compared too, not only the headline");
});

// ── C-9 / C-3: the form ─────────────────────────────────────────────────────

test("the form refuses a negative capital before sending, and sends the validation share", async () => {
  serve([]);
  server.routes.set("POST /api/backtests", () => ({ ...run(), id: ID2, status: "queued" }));
  pushes.length = 0;
  render(<Route path="/research"><BacktestsPage /></Route>);
  await settle(6);

  const capital = screen.getByLabelText("Initial capital") as HTMLInputElement;
  assert.equal(capital.getAttribute("min"), "1", "the field states its own bound");
  fireEvent.change(capital, { target: { value: "-5" } });
  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle();
  assertPresent(screen.queryByText(/Initial capital must be greater than 0/), "the reason is said");
  assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "POST").length, 0,
    "and nothing is queued");

  fireEvent.change(capital, { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText(/Validation window/), { target: { value: "0.3" } });
  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle(4);
  const posts = server.callsTo("/api/backtests").filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal((posts[0]!.body as Record<string, unknown>).holdoutFraction, 0.3);
  // Run lands on the run it queued, exactly as Re-run on a result page does,
  // rather than leaving the reader to find it in the list (C-04).
  assert.deepEqual(pushes, [`/research/${ID2}`], "a queued run opens its own page");
});

test("'Edit and re-run' fills the form from the earlier run", async () => {
  serve([run({ initialCapital: 2500, commissionPct: 0.05, holdoutFraction: 0.4 })]);
  window.history.pushState({}, "", `/research?from=${ID}`);
  try {
    render(<Route path="/research"><BacktestsPage /></Route>);
    await settle(8);
    assert.equal((screen.getByLabelText("Initial capital") as HTMLInputElement).value, "2500");
    assert.equal((screen.getByLabelText("Commission % per fill") as HTMLInputElement).value, "0.05");
    assert.equal((screen.getByLabelText(/Validation window/) as HTMLSelectElement).value, "0.4");
    assert.equal((screen.getByLabelText("Strategy") as HTMLSelectElement).value, "srtrend_v10");
  } finally {
    window.history.pushState({}, "", "/");
  }
});

// ── Product-readiness reviewer: engine, legacy settings, export, the list ──

const KEYS = ["executableCloseFills", "netAvgTrade", "exchangeFilters", "leanWarmupFloor",
  "zeroPnlIsScratch", "assertSegmentValidity", "entryBarBrackets", "barMagnifier", "lotDustExit", "affordableEntries"];
const ACTIVE_FP = `engine:v2-corrected:${KEYS.join("+")}`;
const PRE_DUST_FP = `engine:v2-corrected:${KEYS.filter((k) => k !== "lotDustExit" && k !== "affordableEntries").join("+")}`;
const OLDER = { activeFingerprint: ACTIVE_FP, current: false, missing: ["lotDustExit", "affordableEntries"], extra: [] };
const CURRENT = { activeFingerprint: ACTIVE_FP, current: true, missing: [], extra: [] };

test("C-01 a run compared with its re-run names the engine corrections only one of them applied", async () => {
  serve([
    run({ engineFingerprint: PRE_DUST_FP, engineCurrency: OLDER, metrics: metrics({ netProfitPct: -44 }) }),
    run({ id: ID2, engineFingerprint: ACTIVE_FP, engineCurrency: CURRENT, metrics: metrics({ netProfitPct: -7.26 }) }),
  ]);
  render(<Route path="/research"><BacktestsPage /></Route>);
  await settle(6);
  const boxes = screen.getAllByRole("checkbox", { name: /^Compare/ });
  fireEvent.click(boxes[0]!);
  fireEvent.click(boxes[1]!);
  await settle();
  const cmp = screen.getByRole("table", { name: "Two runs compared" });
  const row = within(cmp).getByRole("rowheader", { name: "Engine corrections — only in B" }).closest("tr")!;
  assert.equal(row.getAttribute("data-differs"), "true");
  assert.match(row.textContent ?? "", /not applied.*Sub-lot remainder closes the position/);
  assert.equal(within(cmp).getByRole("rowheader", { name: "Engine corrections" }).closest("tr")!
    .getAttribute("data-differs"), "true", "the settings no longer all read 'same'");
});

test("C-02 a run from an older engine says so on its page and in the list, and is not 'Reproducible'", async () => {
  serve([run({ engineFingerprint: PRE_DUST_FP, engineCurrency: OLDER })]);
  render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
  await settle(6);
  const notice = document.querySelector("[data-older-engine]");
  assertPresent(notice, "the page leads with the older-engine notice");
  assert.match(notice!.textContent ?? "",
    /^This run used an older engine \(missing: Sub-lot remainder closes the position; Entries the account cannot pay for are skipped\)\. Re-run to get figures from the current engine\.$/);
  const card = screen.getByRole("heading", { name: "Run settings" }).closest(".rounded-md") as HTMLElement;
  assertAbsent(within(card).queryByText(/^Reproducible/), "it is not reproducible as the current engine");
  assertPresent(within(card).queryByText(/Older engine/), "the provenance row says older engine");
  assertPresent(within(card).queryByText(/Bar magnifier/), "the corrections it did apply are named in words");
  cleanupAndList();
  await settle(6);
  const badge = document.querySelector("[data-older-engine-badge]");
  assertPresent(badge, "the list row carries a badge");
  assert.match(badge!.getAttribute("title") ?? "", /missing: Sub-lot remainder/);
});

/** Unmount the result page and mount the list against the same fixture. */
function cleanupAndList(): void {
  cleanup();
  render(<Route path="/research"><BacktestsPage /></Route>);
}

test("C-07 a run with settings the engine now refuses leads with why, and offers no re-run or stress", async () => {
  const reason = "Initial capital must be a number greater than 0.";
  serve([run({
    initialCapital: -5, commissionPct: -1, slippageTicks: -50, refusedSettings: reason,
    metrics: metrics({ netProfitPct: -320, entries: 4, entryWinRatePct: 100, winningEntries: 4, losingEntries: 0, entryProfitFactor: null }),
  })]);
  render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
  await settle(6);
  const notice = document.querySelector("[data-refused-settings-notice]");
  assertPresent(notice, "the page leads with the refusal");
  assert.match(notice!.textContent ?? "", /^Settings this engine now refuses: Initial capital must be a number greater than 0\./);
  const figures = screen.getByText("Show the recorded figures anyway").closest("details")!;
  assert.equal(figures.open, false, "the impossible figures are behind a deliberate click");
  assert.ok(figures.textContent?.includes("-320"), "and kept, not discarded");
  const card = screen.getByRole("heading", { name: "Run settings" }).closest(".rounded-md") as HTMLElement;
  const rerun = within(card).getByRole("button", { name: "Re-run with these settings" }) as HTMLButtonElement;
  assert.equal(rerun.disabled, true, "re-running would only be refused");
  assert.match(rerun.getAttribute("title") ?? "", /Initial capital must be/);
  assertAbsent(within(card).queryByRole("link", { name: "Stress this run" }), "stress is not offered as a link");
  assert.match(card.querySelector("[data-refused-settings]")?.textContent ?? "", /Re-run and stress are unavailable/);
  assertPresent(within(card).queryByRole("link", { name: "Edit and re-run" }), "the way forward stays");

  cleanupAndList();
  await settle(6);
  const table = screen.getAllByRole("table")[0]!;
  assertPresent(table.querySelector("[data-refused-badge]"), "the list row says so");
  assertAbsent(within(table).queryByText(/-320/), "and does not print the impossible headline");
  assertAbsent(within(table).queryByText("100.0%"), "nor its win rate");
});

test("C-08 a queued run's settings say it has not finished, not that it predates provenance", async () => {
  serve([run({ status: "queued", metrics: null, segments: null, engineFingerprint: null, resultProvenance: null,
    semanticsStatus: "historical_unversioned" })]);
  render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
  await settle(4);
  const card = screen.getByRole("heading", { name: "Run settings" }).closest(".rounded-md") as HTMLElement;
  assert.equal(within(card).getAllByText("Not finished yet").length, 3, "data source, engine and provenance");
  assertAbsent(within(card).queryByText(/Recorded before results carried/), "a queued run is not an old one");
  assertAbsent(within(card).queryByText(/Not recorded on this run/), "nor unrecorded");
});

test("C-09 the form hints when one entry is most of the account, and stops when it is not", async () => {
  serve([]);
  render(<Route path="/research"><BacktestsPage /></Route>);
  await settle(6);
  const hint = () => document.querySelector("[data-order-size-hint]");
  assertPresent(hint(), "the defaults (930 of 1,000) are hinted");
  assert.match(hint()!.textContent ?? "", /After a loss the account may not afford the next entry; skipped entries are counted/);
  fireEvent.change(screen.getByLabelText("Initial capital"), { target: { value: "5000" } });
  await settle();
  assertAbsent(hint(), "a capital the order size is a small share of needs no hint");
});

test("HVBO-3 the result page exports its trades as CSV and copies its link", async () => {
  const trades = [{
    tradeNo: 1, direction: "long" as const, entryTime: T0, entryPrice: 100, exitTime: T0 + DAY, exitPrice: 102,
    qty: 9.3, pnl: 16.5, pnlPct: 2, exitReason: "TP", runUpPct: null, drawdownPct: null, cumProfit: 16.5,
  }];
  serve([run()]);
  server.routes.set(`GET /api/backtests/${ID}/trades`, () => trades);
  const saved: { name: string; blob: Blob | null }[] = [];
  let lastBlob: Blob | null = null;
  const urlApi = URL as unknown as { createObjectURL?: (b: Blob) => string; revokeObjectURL?: () => void };
  const originalCreate = urlApi.createObjectURL;
  const originalRevoke = urlApi.revokeObjectURL;
  const originalClick = HTMLAnchorElement.prototype.click;
  urlApi.createObjectURL = (b: Blob) => { lastBlob = b; return "blob:fixture"; };
  urlApi.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) { saved.push({ name: this.download, blob: lastBlob }); };
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: (t: string) => { copied.push(t); return Promise.resolve(); } },
  });
  try {
    render(<Route path={`/research/${ID}`} params={{ id: ID }}><BacktestDetail /></Route>);
    await settle(6);
    fireEvent.click(screen.getByRole("button", { name: "Export trades (CSV)" }));
    await settle();
    assert.equal(saved.length, 1, "one file is handed over");
    assert.equal(saved[0]!.name, "SOLUSDT-1h-trades-8f6d2c1e.csv");
    const text = await saved[0]!.blob!.text();
    assert.match(text, /^trade,side,entry_time_utc,exit_time_utc,qty,entry_price,exit_price,pnl,pnl_pct_net,fees,exit_reason\r\n/);
    assert.match(text, /\r\n1,long,2026-01-01T00:00:00\.000Z,2026-01-02T00:00:00\.000Z,9\.3,100,102,16\.5,/);
    assertPresent(screen.queryByText("Exported 1 trade."), "the export is acknowledged");

    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    await settle();
    assert.deepEqual(copied, [window.location.href]);
    assertPresent(screen.queryByText("Link copied."), "the copy is acknowledged");
  } finally {
    urlApi.createObjectURL = originalCreate;
    urlApi.revokeObjectURL = originalRevoke;
    HTMLAnchorElement.prototype.click = originalClick;
  }
});

test("HVBO-4 the list filters by symbol, strategy and status", async () => {
  serve([
    run(),
    run({ id: ID2, symbol: "BTCUSDT" }),
    run({ id: "33333333-3333-4333-8333-333333333333", status: "error", metrics: null, error: "boom" }),
  ]);
  render(<Route path="/research"><BacktestsPage /></Route>);
  await settle(6);
  const rowsShown = () => screen.getAllByRole("table")[0]!.querySelectorAll("tbody tr").length;
  assert.equal(rowsShown(), 3);
  fireEvent.change(screen.getByLabelText("Filter runs"), { target: { value: "btc" } });
  await settle();
  assert.equal(rowsShown(), 1);
  assertPresent(screen.queryByText("1 of 3 runs"), "the count says the list is filtered");
  fireEvent.change(screen.getByLabelText("Filter runs"), { target: { value: "sr trend" } });
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "error" } });
  await settle();
  assert.equal(rowsShown(), 1, "the strategy name and the status narrow together");
  fireEvent.change(screen.getByLabelText("Filter runs"), { target: { value: "nothing-like-this" } });
  await settle();
  assertPresent(screen.queryByText("No run matches this filter."), "an empty filter result is not 'no backtests yet'");
  fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
  await settle();
  assert.equal(rowsShown(), 3);
});

test("HVBO-4 a run is deleted after a confirmation; a running run cannot be, and a refusal is said", async () => {
  const running = "55555555-5555-4555-8555-555555555555";
  serve([run(), run({ id: ID2 }), run({ id: running, status: "running", metrics: null })]);
  server.routes.set(`DELETE /api/backtests/${ID}`, () => new Response(null, { status: 204 }));
  server.routes.set(`DELETE /api/backtests/${ID2}`, () => new Response(
    JSON.stringify({ error: "This run is still running. It can be deleted once it has finished." }),
    { status: 409, headers: { "content-type": "application/json" } }));
  render(<Route path="/research"><BacktestsPage /></Route>);
  await settle(6);
  const deletes = () => screen.getAllByRole("button", { name: /^Delete .* run from/ }) as HTMLButtonElement[];
  assert.equal(deletes().length, 3);
  assert.equal(deletes()[2]!.disabled, true, "a running run's delete is unavailable");
  assert.match(deletes()[2]!.getAttribute("title") ?? "", /running/);

  // Cancelling sends nothing.
  fireEvent.click(deletes()[0]!);
  await settle();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await settle();
  assert.equal(server.callsTo("/api/backtests").filter((c) => c.method === "DELETE").length, 0);

  fireEvent.click(deletes()[0]!);
  await settle();
  const dialog = screen.getByRole("dialog");
  assert.match(dialog.textContent ?? "", /This cannot be undone/);
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete run" }));
  await settle(4);
  assert.equal(server.callsTo(`/api/backtests/${ID}`).filter((c) => c.method === "DELETE").length, 1);
  assert.equal(deletes().length, 2, "the deleted run leaves the list");

  fireEvent.click(deletes()[0]!);
  await settle();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete run" }));
  await settle(4);
  const alert = screen.getByRole("alert");
  assert.match(alert.textContent ?? "", /^Could not delete the run\. This run is still running/);
  assert.equal(deletes().length, 2, "a refused delete keeps the row");
});
