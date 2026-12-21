/*
 * R20-10 added an optional near-black chart canvas; R22-03 makes it the
 * DEFAULT dark canvas for new and default-following charts (`theme`), keeps a
 * stored `black` near-black, and offers `graphite` for the previous dark-grey
 * canvas. A pinned colour still wins; the light theme is untouched; a stored
 * grid style or candle colour is never rewritten; switching canvas turns the
 * grid's style with it, visibly, in the same dialog.
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act, screen } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { chooseInDropdown } from "./harness/chart";
import { CandleChart } from "@/components/CandleChart";
import { ChartSettingsModal } from "@/components/tv/ChartSettingsModal";
import { CANDLE_DOWN, CANDLE_UP, DEFAULT_CHART_SETTINGS, isDefaultChartSettings, normalizeChartSettings, type ChartSettings } from "@/lib/chartSettings";
import { CHART_BLACK_GRID, CHART_BLACK_GROUND, CHART_GRAPHITE_GRID, CHART_GRAPHITE_GROUND, CHART_GRID } from "@/lib/chartTheme";
import { DEFAULT_PRICE_SCALE } from "@/lib/priceScale";

beforeEach(() => { resetBrowser(); server.setDefaultCandles(compactSeries(60)); });
afterEach(() => { delete document.documentElement.dataset.theme; });
after(() => closeBrowser());

const bars = compactSeries(60, { intervalMs: 3_600_000 })
  .map(([openTime, open, high, low, close, volume]) => ({
    symbol: "BTCUSDT", interval: "1h" as const, openTime, open, high, low, close, volume,
    closeTime: openTime + 3_600_000 - 1,
  }));

interface Fiber { child: Fiber | null; sibling: Fiber | null; type: unknown;
  memoizedState: { memoizedState: unknown; next: unknown } | null }
interface ChartOptionsLike {
  layout: { background: { color?: string } };
  grid: { vertLines: { color: string; style: number }; horzLines: { color: string; style: number } };
}

/** The price chart's applied options, read from CandleChart's own chart ref. */
function chartOptions(container: Element): ChartOptionsLike {
  const node = container.querySelector("*")!;
  const key = Object.keys(node).find((k) => k.startsWith("__reactFiber$"))!;
  let fiber = (node as unknown as Record<string, Fiber & { return: Fiber | null }>)[key]!;
  while ((fiber as { return: Fiber | null }).return) fiber = (fiber as unknown as { return: Fiber }).return as typeof fiber;
  const stack: Fiber[] = [fiber];
  while (stack.length) {
    const f = stack.pop()!;
    if (typeof f.type === "function" && (f.type as { name?: string }).name === "CandleChart") {
      for (let hook = f.memoizedState; hook; hook = hook.next as typeof hook) {
        const cur = (hook.memoizedState as { current?: Record<string, unknown> } | null)?.current;
        if (cur && typeof cur.timeScale === "function" && typeof cur.chartElement === "function") {
          return (cur.options as () => ChartOptionsLike)();
        }
      }
    }
    if (f.child) stack.push(f.child);
    if (f.sibling) stack.push(f.sibling);
  }
  throw new Error("no chart found");
}

test("a new or default-following chart draws the near-black canvas with a fine dotted grid", async () => {
  assert.equal(normalizeChartSettings({}).canvasTone, "theme");
  assert.equal(normalizeChartSettings({ canvasTone: "neon" }).canvasTone, "theme");
  assert.ok(isDefaultChartSettings(normalizeChartSettings({})), "an empty blob is still exactly the default");
  assert.equal(DEFAULT_CHART_SETTINGS.gridVertStyle, "dotted");
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} />);
  await settle(3);
  const options = chartOptions(view.container);
  assert.equal(options.layout.background.color, CHART_BLACK_GROUND);
  assert.equal(options.grid.vertLines.color, CHART_BLACK_GRID);
  // R25: a `dotted` GRID is the sparse dot, 1 on / 4 off.
  assert.equal(options.grid.vertLines.style, 4, "LineStyle.SparseDotted");
  assert.equal(options.grid.horzLines.style, 4, "LineStyle.SparseDotted");
  assert.equal(CHART_BLACK_GRID, CHART_GRID, "R25: one grid, not a near-black second one");

  // A stored `theme` (what every saved chart carried) follows the default too.
  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false}
    chartSettings={normalizeChartSettings({ ...DEFAULT_CHART_SETTINGS, canvasTone: "theme", statusVolume: true })} />);
  await settle(3);
  assert.equal(chartOptions(view.container).layout.background.color, CHART_BLACK_GROUND);
});

test("stored appearance: exact OLD DEFAULT colours migrate (R24 owner decision, backed up); a solid grid, an explicit near-black and a chosen colour are kept", () => {
  const stored = normalizeChartSettings({
    upColor: "#2ebd85", downColor: "#f6465d", gridStyle: "solid", gridVertStyle: "solid", gridHorzStyle: "solid",
    canvasTone: "black",
  });
  assert.deepEqual([stored.upColor, stored.downColor, stored.wickUpColor, stored.gridVertStyle, stored.gridHorzStyle,
    stored.canvasTone], [CANDLE_UP, CANDLE_DOWN, CANDLE_UP, "solid", "solid", "black"]);
  assert.deepEqual(stored.appearanceBackup, { upColor: "#2ebd85", downColor: "#f6465d" },
    "the replaced values are kept so Chart settings can restore them");
  // A colour that was never a default is a choice, and stays.
  assert.equal(normalizeChartSettings({ upColor: "#00ff7f" }).upColor, "#00ff7f");
  // Only the shared legacy key stored: it still seeds both directions.
  assert.equal(normalizeChartSettings({ gridStyle: "dashed" }).gridHorzStyle, "dashed");
  assert.equal(normalizeChartSettings({ canvasTone: "graphite" }).canvasTone, "graphite");
});

test("graphite is its own charcoal canvas; a pinned colour wins; light is untouched", async () => {
  const graphite: ChartSettings = { ...DEFAULT_CHART_SETTINGS, canvasTone: "graphite" };
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartSettings={graphite} />);
  await settle(3);
  let options = chartOptions(view.container);
  // R25: since R24 made the surface black, "graphite" drew the same black as near-black; it is now its own pair.
  assert.equal(options.layout.background.color, CHART_GRAPHITE_GROUND);
  assert.equal(options.grid.vertLines.color, CHART_GRAPHITE_GRID);

  const black: ChartSettings = { ...DEFAULT_CHART_SETTINGS, canvasTone: "black" };
  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false}
    chartSettings={{ ...black, backgroundColor: "#112233", gridHorzColor: "#445566" }} />);
  await settle(3);
  options = chartOptions(view.container);
  assert.equal(options.layout.background.color, "#112233", "a pinned background wins");
  assert.equal(options.grid.horzLines.color, "#445566", "a pinned grid colour wins");
  assert.equal(options.grid.vertLines.color, CHART_BLACK_GRID);

  // Light theme: the near-black canvas does not apply (the light sheet is the plot).
  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartSettings={black} />);
  await act(async () => {
    document.documentElement.dataset.theme = "light";
    window.dispatchEvent(new window.CustomEvent("trading-scene-theme", { detail: "light" }));
  });
  await settle(3);
  options = chartOptions(view.container);
  assert.equal(options.layout.background.color, "rgba(0,0,0,0)");
  // The light grid value itself is proven against injected tokens in tests/dom/designTokens.test.tsx.
});

test("the Canvas row chooses Graphite or Near-black and turns the grid's style with it", async () => {
  const changes: ChartSettings[] = [];
  let current: ChartSettings = DEFAULT_CHART_SETTINGS;
  const dialog = () => (
    <ChartSettingsModal open onClose={() => {}} symbol="BTCUSDT" interval="1h" chartType="candles"
      scale={DEFAULT_PRICE_SCALE} onScale={() => {}} onReset={() => {}} initialTab="canvas"
      settings={current} onSettings={(next) => { changes.push(next); current = next; }} />
  );
  const view = render(dialog());
  await settle();
  // R25: the note describes the CHOSEN canvas.
  assert.ok(screen.getByText(/Near-black: the plot is the darkest surface/));
  await chooseInDropdown("Canvas", "Graphite");
  assert.deepEqual([changes.at(-1)?.canvasTone, changes.at(-1)?.gridVertStyle, changes.at(-1)?.gridHorzStyle],
    ["graphite", "solid", "solid"]);
  view.rerender(dialog());
  await settle();
  await chooseInDropdown("Canvas", "Near-black");
  assert.deepEqual([changes.at(-1)?.canvasTone, changes.at(-1)?.gridVertStyle, changes.at(-1)?.gridHorzStyle],
    ["theme", "dotted", "dotted"]);
});
