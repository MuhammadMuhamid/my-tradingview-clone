/**
 * OWNER17 CH-04, on the real chart page: a busy pattern study reads as one
 * compact legend row per KIND, offers Recent / Active / All and per-pattern
 * choices, and keeps those choices across a reload. The detectors are the
 * fixture origin's; nothing here decides what a pattern is.
 *
 * R24 C (owner): no permanent pattern chip; details on demand from the legend
 * row. The row is the kind's title alone (no counts, no state); what is found
 * and drawn, per pattern and in total, is read from the panel the row's
 * settings opens.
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

/** Every `title` on the page — for the "no per-plot / per-target rows" sweep. */
const allTitles = (container: HTMLElement): string[] =>
  [...container.querySelectorAll<HTMLElement>("[title]")]
    .map((el) => el.getAttribute("title") ?? "")
    .filter((title) => /patterns|Double Top|Target/.test(title));

/** The legend's study rows (a drawn row's title span; a hidden row's own title). */
const legendRows = (container: HTMLElement): string[] =>
  [...container.querySelectorAll<HTMLElement>(".group\\/study")]
    .map((row) => row.getAttribute("title")
      ?? row.querySelector(":scope > span > span[title]")?.getAttribute("title") ?? "")
    .filter((title) => /patterns/.test(title));

type Kind = "candle" | "chart";
const TITLE: Record<Kind, string> = { candle: "Candle patterns", chart: "Chart patterns" };

/** Open a kind's details panel from its legend row's settings verb (a no-op if open). */
async function panel(kind: Kind) {
  if (!document.querySelector(`[data-pattern-panel=${kind}]`)) {
    fireEvent.click(screen.getByRole("button", { name: `${TITLE[kind]} settings` }));
    await settle();
  }
  const el = screen.getByRole("dialog", { name: `${TITLE[kind]} settings` });
  return Object.assign(within(el), { el });
}

/** The panel's counts line, and each pattern row's count in the view. */
const countsOf = (el: HTMLElement) => el.querySelector("[data-pattern-counts]")?.textContent ?? "";
const rowCount = (el: HTMLElement, id: string) =>
  el.querySelector(`[data-pattern-row=${id}] [data-pattern-count]`)?.textContent ?? "";

async function enableBoth(container: HTMLElement, pane: () => HTMLElement): Promise<void> {
  await rightClickRegion(pane(), "plot");
  await chooseMenuItem("Candlestick patterns");
  await rightClickRegion(pane(), "plot");
  await chooseMenuItem("Chart patterns");
  await settle(6);
  void container;
}

test("CH-04: one legend row per kind, the kind alone; name × count in its panel; no per-plot or per-target rows", async () => {
  const chart = await mountChart();
  await enableBoth(chart.container, chart.pane);
  const rows = legendRows(chart.container);
  // R24 C (owner): no permanent pattern chip; details on demand from the legend row.
  assert.deepEqual(rows.filter((t) => t.startsWith("Candle patterns")), ["Candle patterns"],
    `one candle row, the title alone, got ${JSON.stringify(rows)}`);
  assert.deepEqual(rows.filter((t) => t.startsWith("Chart patterns")), ["Chart patterns"],
    `one chart row, the title alone, got ${JSON.stringify(rows)}`);
  assert.equal(chart.container.querySelector("[data-pattern-dock]"), null, "nothing parked on the default plot");
  assert.equal(screen.queryByText(/patterns ·|none in view|scanning…|none found/), null,
    "no counts or scan state on the default plot");
  assert.equal(allTitles(chart.container).some((t) => /^Target|upper$|lower$/.test(t)), false,
    "no boundary or target gets a legend row of its own");

  // The panels say what was detected and what is shown, by kind and by pattern.
  const candles = await panel("candle");
  // Recent (the default) is the last 100 loaded bars — 99 completed ones
  // when the newest is still forming — so 99 or 100 Doji and ~33 Hammers.
  assert.match(rowCount(candles.el, "doji"), /^×(99|100)$/);
  assert.match(rowCount(candles.el, "hammer_bullish"), /^×3[34]$/);
  assert.match(countsOf(candles.el), /^(399|400) found in the loaded bars · 13[234] drawn in the Recent view/);
  const charts = await panel("chart");
  assert.equal(document.querySelector("[data-pattern-panel=candle]"), null, "one panel at a time");
  // Active (the default) is the detector's own `awaiting`: the old one only.
  assert.equal(rowCount(charts.el, "double_top"), "×1");
  assert.equal(countsOf(charts.el),
    "3 found in the loaded bars · 1 drawn in the Active view with the patterns switched on · 1 awaiting a breakout or invalidation");
});

test("CH-04: views and per-pattern choices change what is drawn, and survive a reload", async () => {
  const chart = await mountChart();
  await enableBoth(chart.container, chart.pane);
  const candles = await panel("candle");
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
  assert.equal(rowCount(candles.el, "hammer_bullish"), "×100");
  assert.match(countsOf(candles.el), / · 100 drawn in the All view/, "Doji off: only the Hammers are drawn");

  const charts = await panel("chart");
  const chartViews = charts.getByRole("group", { name: "Chart patterns view" });
  assert.deepEqual(within(chartViews).getAllByRole("button").map((b) => b.textContent),
    ["Recent", "Active", "All"]);
  fireEvent.click(within(chartViews).getByRole("button", { name: "Recent" }));
  await settle(4);
  assert.equal(rowCount(charts.el, "double_top"), "×2", "the two recent ones, resolved or not");
  assert.match(countsOf(charts.el), / · 2 drawn in the Recent view/);
  assert.equal((charts.getByRole("checkbox", { name: "Measured targets" }) as HTMLInputElement).checked, false,
    "targets are optional and start off");

  // Reload: the same pane comes back showing what it showed.
  cleanup();
  const again = await mountChart();
  await settle(6);
  assert.deepEqual(legendRows(again.container), ["Candle patterns", "Chart patterns"]);
  const candlesAgain = await panel("candle");
  assert.equal(candlesAgain.getByRole("button", { name: "All" }).getAttribute("aria-pressed"), "true");
  assert.equal((candlesAgain.getByRole("checkbox", { name: "Doji" }) as HTMLInputElement).checked, false);
  assert.equal(rowCount(candlesAgain.el, "hammer_bullish"), "×100");
  assert.match(countsOf(candlesAgain.el), / · 100 drawn in the All view/);
  const chartsAgain = await panel("chart");
  assert.equal(chartsAgain.getByRole("button", { name: "Recent" }).getAttribute("aria-pressed"), "true");
  assert.match(countsOf(chartsAgain.el), / · 2 drawn in the Recent view/);
});

test("CH-04 review L2: the Active view asks the detector for the awaiting set", async () => {
  const chart = await mountChart();
  await enableBoth(chart.container, chart.pane);
  const requests = server.calls.filter((c) => c.path === CLASSICAL_PATH)
    .map((c) => (c.body as { settings: Record<string, unknown> }).settings);
  assert.ok(requests.length > 0);
  assert.equal(requests.at(-1)!.status_filter, "awaiting",
    "the detector caps at its newest 100 AFTER filtering; Active must not lose old awaiting ones");
  const charts = await panel("chart");
  fireEvent.click(within(charts.getByRole("group", { name: "Chart patterns view" }))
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
  const candles = await panel("candle");
  fireEvent.click(within(candles.getByRole("group", { name: "Candle patterns view" }))
    .getByRole("button", { name: "All" }));
  await settle(4);
  cleanup();

  // A Screener link narrows the pane to Hammer - Bullish for this visit.
  window.history.replaceState(null, "", "/chart?source=scanner&symbol=SOLUSDT&interval=15m&patterns=candles&pattern=hammer_bullish");
  const linked = await mountChart();
  await settle(6);
  const scoped = await panel("candle");
  assert.equal((scoped.getByRole("checkbox", { name: "Hammer - Bullish" }) as HTMLInputElement).checked, true);
  assert.equal((scoped.getByRole("checkbox", { name: "Doji" }) as HTMLInputElement).checked, false,
    "the link scopes the visit");
  const drawn = /· (\d+) drawn in the/.exec(countsOf(scoped.el))?.[1];
  assert.ok(Number(drawn) > 0, countsOf(scoped.el));
  assert.equal(`×${drawn}`, rowCount(scoped.el, "hammer_bullish"), "only the Hammers are drawn");
  cleanup();

  // Reload without the link: the user's choices, not the link's.
  window.history.replaceState(null, "", "/chart");
  const again = await mountChart();
  await settle(6);
  const restored = await panel("candle");
  assert.equal((restored.getByRole("checkbox", { name: "All catalog patterns" }) as HTMLInputElement).checked, true);
  assert.equal(rowCount(restored.el, "doji"), "×299");
  assert.equal(rowCount(restored.el, "hammer_bullish"), "×100");
  assert.match(countsOf(restored.el), / · 399 drawn in the All view/);
  const saved = JSON.parse(window.localStorage.getItem(
    Object.keys(window.localStorage).find((k) => k.startsWith("tv.candleOverlay.v2:") && k.endsWith(":settings"))
      ?? "") ?? "{}") as { selectedIds?: unknown; view?: unknown };
  assert.equal(saved.selectedIds, null, "the link's narrowing never reached the saved choices");
  assert.equal(saved.view, "all");
});

test("R24 C: the pattern row's eye hides the kind without stopping detection; remove switches the overlay off", async () => {
  const chart = await mountChart();
  await enableBoth(chart.container, chart.pane);
  // The eye: the row becomes the dimmed hidden-study row and the kind draws nothing.
  fireEvent.click(screen.getByRole("button", { name: "Hide Chart patterns" }));
  await settle(2);
  assert.deepEqual(legendRows(chart.container), ["Candle patterns", "Chart patterns — applied, not drawn"]);
  assert.ok(screen.getByRole("button", { name: "Show Chart patterns" }));
  assert.equal(screen.queryByRole("button", { name: "Hide Candle patterns" }) !== null, true,
    "the other kind is untouched");
  fireEvent.click(screen.getByRole("button", { name: "Show Chart patterns" }));
  await settle(2);
  assert.deepEqual(legendRows(chart.container), ["Candle patterns", "Chart patterns"]);
  // The detection never stopped: the panel still has what was found and draws it again.
  assert.equal(countsOf((await panel("chart")).el),
    "3 found in the loaded bars · 1 drawn in the Active view with the patterns switched on · 1 awaiting a breakout or invalidation");
  // Remove: the overlay is off, its row and panel gone, and the chart menu reads it back.
  fireEvent.click(screen.getByRole("button", { name: "Remove Chart patterns" }));
  await settle(2);
  assert.deepEqual(legendRows(chart.container), ["Candle patterns"]);
  assert.equal(document.querySelector("[data-pattern-panel=chart]"), null);
  await rightClickRegion(chart.pane(), "plot");
  assert.equal(screen.getByRole("menuitemcheckbox", { name: "Chart patterns" }).getAttribute("aria-checked"), "false");
  assert.equal(screen.getByRole("menuitemcheckbox", { name: "Candlestick patterns" }).getAttribute("aria-checked"), "true");
});
