/**
 * OWNER17 CH-04, on the real chart page: a busy pattern study reads as one
 * compact legend row per KIND, offers Recent / Active / All and per-pattern
 * choices, and keeps those choices across a reload. The detectors are the
 * fixture origin's; nothing here decides what a pattern is.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { chooseMenuItem, mountChart, rightClickRegion } from "./harness/chart";
import { CANDLESTICK_PATTERNS, CHART_PATTERNS } from "@/lib/patternLibrary";

const CANDLE_PATH = "/api/scanner/patterns/analyze";
const CLASSICAL_PATH = "/api/scanner/classical-patterns/analyze";

type AnalysisRequest = { symbol: string; timeframe: string; candles: { open_time: number }[] };

function chartPattern(id: string, status: string, openTime: number) {
  return { occurrence_id: id, id: "double_top", name: "Double Top", status, formation: "formed",
    direction: "bear", anchors: [], boundaries: {}, prospective_targets: [],
    breakout: null, detected_open_time: openTime, target: null,
    invalidation: { price: null, basis: "x", triggered: null }, quality: { score: 0.8 } };
}

beforeEach(() => {
  resetBrowser();
  window.history.replaceState(null, "", "/chart");
  server.setDefaultCandles(compactSeries(300));
  server.routes.set("/api/scanner/patterns/catalog", () => ({ patterns: CANDLESTICK_PATTERNS }));
  server.routes.set("/api/scanner/classical-patterns/catalog",
    () => ({ patterns: CHART_PATTERNS, pivot_confirmation: { left_bars: 5, right_bars: 5 } }));
  // A detector that finds a Doji on EVERY bar and a Hammer on every third:
  // the density that produced "974 detected patterns" on a live pane.
  server.routes.set(CANDLE_PATH, (input) => {
    const request = input as AnalysisRequest;
    const patterns = request.candles.flatMap(({ open_time }, index) => [
      { id: "doji", name: "Doji", direction: "none", open_time, strength: 0.6 },
      ...(index % 3 === 0
        ? [{ id: "hammer_bullish", name: "Hammer - Bullish", direction: "bull", open_time, strength: 0.7 }]
        : []),
    ]);
    return { source: { symbol: request.symbol, timeframe: request.timeframe }, patterns,
      input_end_open_time: request.candles.at(-1)?.open_time ?? null };
  });
  server.routes.set(CLASSICAL_PATH, (input) => {
    const request = input as AnalysisRequest;
    const times = request.candles.map((c) => c.open_time);
    return { source: { symbol: request.symbol, timeframe: request.timeframe },
      patterns: [
        chartPattern("old-awaiting", "awaiting", times[10]!),
        chartPattern("new-reached", "reached", times[times.length - 5]!),
        chartPattern("new-failed", "failed", times[times.length - 8]!),
      ],
      input_end_open_time: times.at(-1) ?? null };
  });
});
after(closeBrowser);

const legendRows = (container: HTMLElement): string[] =>
  [...container.querySelectorAll<HTMLElement>("[title]")]
    .map((el) => el.getAttribute("title") ?? "")
    .filter((title) => /patterns|Double Top|Target/.test(title));

async function enableBoth(container: HTMLElement, pane: () => HTMLElement): Promise<void> {
  await rightClickRegion(pane(), "plot");
  await chooseMenuItem("Candlestick patterns");
  await rightClickRegion(pane(), "plot");
  await chooseMenuItem("Chart patterns");
  await settle(6);
  void container;
}

const dock = (name: RegExp) => within(screen.getByText(name).closest("details")!);

test("CH-04: one legend row per kind, grouped name × count; no per-plot or per-target rows", async () => {
  const chart = await mountChart();
  await enableBoth(chart.container, chart.pane);
  const titles = legendRows(chart.container);
  const candleRow = titles.filter((t) => t.startsWith("Candle patterns "));
  const chartRow = titles.filter((t) => t.startsWith("Chart patterns "));
  assert.equal(candleRow.length, 1, `one candle row, got ${JSON.stringify(titles)}`);
  assert.equal(chartRow.length, 1, `one chart row, got ${JSON.stringify(titles)}`);
  // Recent (the default) is the last 100 loaded bars — 99 completed ones
  // when the newest is still forming — so 99 or 100 Doji and ~33 Hammers.
  assert.match(candleRow[0]!, /^Candle patterns Doji ×(99|100) · Hammer - Bullish ×3[34]$/);
  // Active (the default) is the detector's own `awaiting`: the old one only.
  assert.equal(chartRow[0], "Chart patterns Double Top ×1");
  assert.equal(titles.some((t) => /^Target|upper$|lower$/.test(t)), false,
    "no boundary or target gets a legend row of its own");
  // The panels say what was detected and what is shown, by kind.
  // R23 A6: the chip counts what is drawn; the totals are explained on demand (its tooltip).
  const summaryTitle = (kind: RegExp) => [...document.querySelectorAll("details > summary")]
    .find((el) => kind.test(el.firstElementChild?.textContent ?? ""))?.getAttribute("title") ?? "";
  assert.match(screen.getByText(/^Candle patterns · \d+$/).textContent ?? "", /· 13[234]$/);
  assert.match(summaryTitle(/^Candle patterns/), /^(399|400) found in the loaded bars · 13[234] drawn in the Recent view/);
  assert.ok(screen.getByText(/^Chart patterns · 1$/));
  assert.equal(summaryTitle(/^Chart patterns/),
    "3 found in the loaded bars · 1 drawn in the Active view with the patterns switched on · 1 awaiting a breakout or invalidation");
});

test("CH-04: views and per-pattern choices change what is drawn, and survive a reload", async () => {
  const chart = await mountChart();
  await enableBoth(chart.container, chart.pane);
  const candles = dock(/^Candle patterns ·/);
  fireEvent.click(screen.getByText(/^Candle patterns ·/));
  // Candles offer Recent and All only, and say why.
  const candleViews = candles.getByRole("group", { name: "Candle patterns view" });
  assert.deepEqual(within(candleViews).getAllByRole("button").map((b) => b.textContent), ["Recent", "All"]);
  assert.ok(candles.getByText(/no target or invalidation to resolve/));
  assert.equal(within(candleViews).getByRole("button", { name: "Recent" }).getAttribute("aria-pressed"), "true");
  // Counts lead the per-pattern rows: the legend and the switch are one list.
  const firstRows = [...chart.container.querySelectorAll("[data-pattern-row]")].slice(0, 2)
    .map((row) => row.getAttribute("data-pattern-row"));
  assert.deepEqual(firstRows, ["doji", "hammer_bullish"]);
  fireEvent.click(candles.getByRole("checkbox", { name: "Doji" }));
  fireEvent.click(within(candleViews).getByRole("button", { name: "All" }));
  await settle(4);
  assert.ok(legendRows(chart.container).includes("Candle patterns Hammer - Bullish ×100"));

  const charts = dock(/^Chart patterns ·/);
  fireEvent.click(screen.getByText(/^Chart patterns ·/));
  const chartViews = charts.getByRole("group", { name: "Chart patterns view" });
  assert.deepEqual(within(chartViews).getAllByRole("button").map((b) => b.textContent),
    ["Recent", "Active", "All"]);
  fireEvent.click(within(chartViews).getByRole("button", { name: "Recent" }));
  await settle(4);
  assert.ok(legendRows(chart.container).includes("Chart patterns Double Top ×2"),
    "the two recent ones, resolved or not");
  assert.equal((charts.getByRole("checkbox", { name: "Measured targets" }) as HTMLInputElement).checked, false,
    "targets are optional and start off");

  // Reload: the same pane comes back showing what it showed.
  cleanup();
  const again = await mountChart();
  await settle(6);
  const titles = legendRows(again.container);
  assert.ok(titles.includes("Candle patterns Hammer - Bullish ×100"), JSON.stringify(titles));
  assert.ok(titles.includes("Chart patterns Double Top ×2"), JSON.stringify(titles));
});

test("CH-04 review L2: the Active view asks the detector for the awaiting set", async () => {
  const chart = await mountChart();
  await enableBoth(chart.container, chart.pane);
  const requests = server.calls.filter((c) => c.path === CLASSICAL_PATH)
    .map((c) => (c.body as { settings: Record<string, unknown> }).settings);
  assert.ok(requests.length > 0);
  assert.equal(requests.at(-1)!.status_filter, "awaiting",
    "the detector caps at its newest 100 AFTER filtering; Active must not lose old awaiting ones");
  fireEvent.click(screen.getByText(/^Chart patterns ·/));
  fireEvent.click(within(screen.getByRole("group", { name: "Chart patterns view" }))
    .getByRole("button", { name: "All" }));
  await settle(6);
  const after = server.calls.filter((c) => c.path === CLASSICAL_PATH)
    .map((c) => (c.body as { settings: Record<string, unknown> }).settings);
  assert.equal(after.at(-1)!.status_filter, "all");
});

test("CH-04 review H1: a Screener link scopes the pane for the visit only — a reload restores the user's choices", async () => {
  // The user's own study: candle patterns on, every pattern, the All view.
  const first = await mountChart();
  await rightClickRegion(first.pane(), "plot");
  await chooseMenuItem("Candlestick patterns");
  await settle(6);
  fireEvent.click(screen.getByText(/^Candle patterns ·/));
  fireEvent.click(within(screen.getByRole("group", { name: "Candle patterns view" }))
    .getByRole("button", { name: "All" }));
  await settle(4);
  cleanup();

  // A Screener link narrows the pane to Hammer - Bullish for this visit.
  window.history.replaceState(null, "", "/chart?source=scanner&symbol=SOLUSDT&interval=15m&patterns=candles&pattern=hammer_bullish");
  const linked = await mountChart();
  await settle(6);
  assert.ok(legendRows(linked.container).some((t) => t.startsWith("Candle patterns Hammer - Bullish")),
    JSON.stringify(legendRows(linked.container)));
  assert.equal(legendRows(linked.container).some((t) => /Doji/.test(t)), false, "the link scopes the visit");
  cleanup();

  // Reload without the link: the user's choices, not the link's.
  window.history.replaceState(null, "", "/chart");
  const again = await mountChart();
  await settle(6);
  const titles = legendRows(again.container);
  assert.ok(titles.includes("Candle patterns Doji ×299 · Hammer - Bullish ×100"), JSON.stringify(titles));
  const saved = JSON.parse(window.localStorage.getItem(
    Object.keys(window.localStorage).find((k) => k.startsWith("tv.candleOverlay.v2:") && k.endsWith(":settings"))
      ?? "") ?? "{}") as { selectedIds?: unknown; view?: unknown };
  assert.equal(saved.selectedIds, null, "the link's narrowing never reached the saved choices");
  assert.equal(saved.view, "all");
});
