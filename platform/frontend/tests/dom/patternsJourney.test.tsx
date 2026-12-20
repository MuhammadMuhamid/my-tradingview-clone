/** Real chart page, overlay controls, detector request and lightweight-charts viewport. */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { chooseMenuItem, mountChart, press, rightClickRegion } from "./harness/chart";
import { priceView } from "./harness/timeScales";
import { CANDLESTICK_PATTERNS, CHART_PATTERNS } from "@/lib/patternLibrary";
import { createWorkspace, saveWorkspace } from "@/lib/workspace";

const CANDLE_PATH = "/api/scanner/patterns/analyze";
const CLASSICAL_PATH = "/api/scanner/classical-patterns/analyze";
const SELECTED = "1234567890abcdef0123";
const LOOKALIKE = "abcdef01231234567890";
const HOUR = 3_600_000;
// R20-01b: every spot venue, stocks, ETFs, FX and metals now run patterns; an index chart is still refused.
const SPX_INDEX = "instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash";
const hours = compactSeries(300, { intervalMs: HOUR });
const at = hours[60]![0];
const through = hours[75]![0];

type AnalysisRequest = { symbol: string; timeframe: string; settings: Record<string, unknown>;
  candles: { open_time: number }[] };

beforeEach(() => {
  resetBrowser();
  window.history.replaceState(null, "", "/chart");
  server.setCandles("SOLUSDT", "15m", compactSeries(300));
  server.setCandles("BTCUSDT", "1h", hours);
  server.routes.set("/api/scanner/patterns/catalog", () => ({ patterns: CANDLESTICK_PATTERNS }));
  server.routes.set("/api/scanner/classical-patterns/catalog", () => ({ patterns: CHART_PATTERNS, pivot_confirmation: { left_bars: 5, right_bars: 5 } }));
  for (const path of [CANDLE_PATH, CLASSICAL_PATH]) {
    server.routes.set(path, (input) => response(input, []));
  }
});
after(closeBrowser);

function response(input: unknown, patterns: unknown[]) {
  const request = input as AnalysisRequest;
  return { source: { symbol: request.symbol, timeframe: request.timeframe }, patterns,
    input_end_open_time: request.candles.at(-1)?.open_time ?? null };
}

function link(kind: "candles" | "classical", pattern: string, extra: string) {
  window.history.replaceState(null, "", `/chart?source=scanner&symbol=BTCUSDT&interval=1h&patterns=${kind}&pattern=${pattern}${extra}`);
}

const dialog = () => within(screen.getByRole("dialog", { name: "Indicators, metrics, and strategies" }));
const checked = (name: string) => dialog().getByRole("switch", { name }).getAttribute("aria-checked");

async function indicators(container: HTMLElement) {
  fireEvent.click(container.querySelector<HTMLButtonElement>('[data-toolbar-control="indicators"]')!);
  await settle(4);
}

/*
 * R24 C (owner): no permanent pattern chip; details on demand from the legend
 * row. A kind's panel opens from its row's settings verb (a no-op when open).
 */
const KIND_TITLE = { candle: "Candle patterns", chart: "Chart patterns" } as const;
async function patternPanel(kind: keyof typeof KIND_TITLE) {
  if (!document.querySelector(`[data-pattern-panel=${kind}]`)) {
    fireEvent.click(screen.getByRole("button", { name: `${KIND_TITLE[kind]} settings` }));
    await settle();
  }
  return screen.getByRole("dialog", { name: `${KIND_TITLE[kind]} settings` });
}
const countsOf = (panel: HTMLElement) => panel.querySelector("[data-pattern-counts]")?.textContent ?? "";

async function patternsTab() {
  fireEvent.click(dialog().getByRole("tab", { name: "Patterns" }));
  await settle(4);
}

test("Indicators search, right-click, and both dock managers share the pane’s switches", async () => {
  const chart = await mountChart();
  await indicators(chart.container);
  await patternsTab();
  const search = dialog().getByRole("textbox", { name: "Search indicators" });
  fireEvent.change(search, { target: { value: "bullish engulfing" } });
  fireEvent.keyDown(search, { key: "Enter" });
  assert.equal(checked("Engulfing - Bullish"), "true");
  await press("Escape");
  await rightClickRegion(chart.pane(), "plot");
  assert.equal(screen.getByRole("menuitemcheckbox", { name: "Candlestick patterns" }).getAttribute("aria-checked"), "true");
  await chooseMenuItem("Chart patterns");

  // R24 C: nothing parked on the plot; each kind's manager is in the panel its legend row opens.
  assert.equal(chart.container.querySelector("[data-pattern-dock]"), null);
  for (const kind of ["candle", "chart"] as const) {
    const dock = within(await patternPanel(kind));
    fireEvent.click(dock.getByRole("button", { name: "Manage in Indicators" }));
    await settle(4);
    assert.equal(dialog().getByRole("tab", { name: "Patterns" }).getAttribute("aria-selected"), "true");
    assert.equal(checked("Show all chart patterns"), "true");
    assert.equal(checked("Engulfing - Bullish"), "true");
    assert.equal(checked("Doji"), "false");
    await press("Escape");
    assert.equal(screen.queryByRole("dialog", { name: "Indicators, metrics, and strategies" }), null,
      "Escape closes the Indicators dialog");
  }
  await indicators(chart.container);
  assert.equal(dialog().getByRole("tab", { name: "Indicators" }).getAttribute("aria-selected"), "true");
});

async function runPalette(query: string, option?: string) {
  fireEvent.click(screen.getByRole("button", { name: "Search tool or function" }));
  await settle();
  const field = screen.getByRole("combobox", { name: "Search tool or function" });
  fireEvent.change(field, { target: { value: query } });
  if (!option) { await press("Enter", {}, field); return; }
  // Some pattern names are also drawing tools ("Head and shoulders"): choose
  // the pattern row itself, the way a user picks it from the list.
  const row = screen.getAllByRole("option").find((o) => o.textContent === option);
  assert.ok(row, `palette offers ${option}`);
  fireEvent.click(row);
  await settle();
}

test("palette enables the named chart pattern, not the entire catalog", async () => {
  const chart = await mountChart();
  await runPalette("head and shoulders", "Head And Shoulders");
  await indicators(chart.container);
  await patternsTab();
  assert.equal(checked("Head And Shoulders"), "true");
  assert.equal(checked("Double Top"), "false");
});

test("blocked palette command opens Patterns with its venue reason and does not enable the overlay", async () => {
  saveWorkspace(createWorkspace({ symbol: SPX_INDEX, interval: "15m" }));
  server.setCandles(SPX_INDEX, "15m", compactSeries(300));
  await mountChart();
  // "hammer" also finds TA-09's TA-Lib Hammer study (a native study, listed first):
  // choose the pattern row itself, as with "Head and shoulders" above.
  await runPalette("hammer", "Hammer - Bullish");
  assert.equal(dialog().getByRole("tab", { name: "Patterns" }).getAttribute("aria-selected"), "true");
  assert.match(dialog().getByRole("status").textContent!, /not yet available on index charts/);
  assert.equal(checked("Hammer - Bullish"), "false");
  assert.equal(server.calls.filter((c) => c.path === CANDLE_PATH).length, 0);
});

test("a candlestick link locates the exact bar inside the real chart range and hides same-type hits", async () => {
  server.routes.set(CANDLE_PATH, (input) => response(input, [at - HOUR, at].map((open_time) => ({
    id: "hammer_bullish", name: "Hammer - Bullish", direction: "bull", open_time, strength: 0.7,
  }))));
  saveWorkspace(createWorkspace({ symbol: "SOLUSDT", interval: "15m", bars: 100 }));
  link("candles", "hammer_bullish", `&at=${at}&through=${through}`);
  const chart = await mountChart();
  await screen.findByText(/^Screener selection: Hammer - Bullish/);
  assert.match(countsOf(await patternPanel("candle")), / · 1 drawn in the /, "the one selected bar is drawn");
  const { from, to } = priceView(chart.container);
  assert.ok(from <= at / 1000 && to >= at / 1000, `selected bar ${at / 1000} is outside ${from}…${to}`);
  assert.ok(to < hours[hours.length - 1]![0] / 1000, "Go to moved away from the latest candle");
  const requests = server.calls.filter((c) => c.path === CANDLE_PATH).map((c) => c.body as AnalysisRequest);
  assert.ok(requests.length);
  for (const req of requests) {
    assert.equal(req.symbol, "BTCUSDT");
    assert.equal(req.timeframe, "1h");
    assert.equal(req.settings.direction, "both");
    assert.equal(req.candles.at(-1)?.open_time, through);
  }
  await indicators(chart.container);
  await patternsTab();
  assert.equal(checked("Hammer - Bullish"), "true");
  assert.equal(checked("Doji"), "false");
});

/** R23 A6 → R24 C: the classical panel's explanation of its numbers (its counts line). */
async function waitForDockTitle(pattern: RegExp): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (pattern.test(countsOf(await patternPanel("chart")))) return;
    await settle();
  }
  assert.fail(`no Chart patterns panel counting ${pattern}`);
}

function doubleTop(id: string) {
  return { occurrence_id: id, id: "double_top", name: "Double Top", status: "reached",
    direction: "bear", anchors: [], boundaries: {}, prospective_targets: [], breakout: { open_time: at, direction: "bear" },
    quality: { score: 0.8 } };
}

test("a classical link uses the exact stable occurrence, then dismissal restores type browsing", async () => {
  server.routes.set(CLASSICAL_PATH, (input) => response(input, [doubleTop(LOOKALIKE), doubleTop(SELECTED)]));
  link("classical", "double_top", `&at=${at}&occurrence=${SELECTED}&through=${through}`);
  const chart = await mountChart();
  await screen.findByText(/^Screener selection: Double Top/);
  assert.match(countsOf(await patternPanel("chart")), / · 1 drawn in the /);
  const { from, to } = priceView(chart.container);
  assert.ok(from <= at / 1000 && at / 1000 <= to);
  assert.ok(to < hours[hours.length - 1]![0] / 1000, "Go to moved to the selected occurrence");
  const req = server.calls.find((c) => c.path === CLASSICAL_PATH)?.body as AnalysisRequest;
  assert.deepEqual(req.settings, { include_developing: true, status_filter: "all" });
  assert.equal(req.candles.at(-1)?.open_time, through);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitForDockTitle(/^2 found in the loaded bars/);
  assert.equal(screen.queryByText(/^Screener selection:/), null);
});

test("classical same-type, same-bar lookalike cannot stand in for a missing occurrence", async () => {
  server.routes.set(CLASSICAL_PATH, (input) => response(input, [doubleTop(LOOKALIKE)]));
  link("classical", "double_top", `&at=${at}&occurrence=${SELECTED}&through=${through}`);
  const chart = await mountChart();
  await screen.findByText(/selected Screener occurrence was not found/);
  // R24 C: the legend row is the kind alone either way; no count anywhere on the plot.
  assert.ok(screen.getByText(/^Chart patterns$/));
  assert.equal(screen.queryByText(/^Chart patterns ·/), null, "nothing drawn: no count");
  // The view stays on the latest candle: a missing hit must not trigger Go to.
  assert.ok(priceView(chart.container).to >= hours[hours.length - 1]![0] / 1000,
    "missing hit must not trigger Go to");
});

test("an out-of-history selection does not fall back to other marks", async () => {
  link("candles", "hammer_bullish", `&at=${hours[0]![0] - HOUR}`);
  await mountChart();
  await screen.findByText(/selected Screener occurrence is outside the loaded completed bars/);
  assert.equal(server.calls.filter((c) => c.path === CANDLE_PATH).length, 0);
});
