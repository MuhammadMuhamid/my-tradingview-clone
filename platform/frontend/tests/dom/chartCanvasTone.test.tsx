/*
 * R20-10: an optional near-black chart canvas with a quieter grid, beside the
 * theme's own. Existing preferences keep the theme canvas; a pinned colour
 * still wins; the light theme is untouched; choosing it turns a solid grid
 * dotted, visibly, in the same dialog.
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act, screen } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { chooseInDropdown } from "./harness/chart";
import { CandleChart } from "@/components/CandleChart";
import { ChartSettingsModal } from "@/components/tv/ChartSettingsModal";
import { DEFAULT_CHART_SETTINGS, normalizeChartSettings, type ChartSettings } from "@/lib/chartSettings";
import { CHART_BLACK_GRID, CHART_BLACK_GROUND, CHART_GRID } from "@/lib/chartTheme";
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
  grid: { vertLines: { color: string; style: number }; horzLines: { color: string } };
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

test("an existing preference keeps the theme canvas", async () => {
  assert.equal(normalizeChartSettings({}).canvasTone, "theme");
  assert.equal(normalizeChartSettings({ canvasTone: "neon" }).canvasTone, "theme");
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} />);
  await settle(3);
  const options = chartOptions(view.container);
  assert.equal(options.layout.background.color, "rgba(0,0,0,0)");
  assert.equal(options.grid.vertLines.color, CHART_GRID);
});

test("near-black paints the dark ground and the quiet grid; a pinned colour wins; light is untouched", async () => {
  const black: ChartSettings = { ...DEFAULT_CHART_SETTINGS, canvasTone: "black" };
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartSettings={black} />);
  await settle(3);
  let options = chartOptions(view.container);
  assert.equal(options.layout.background.color, CHART_BLACK_GROUND);
  assert.equal(options.grid.vertLines.color, CHART_BLACK_GRID);
  assert.equal(options.grid.horzLines.color, CHART_BLACK_GRID);

  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false}
    chartSettings={{ ...black, backgroundColor: "#112233", gridHorzColor: "#445566" }} />);
  await settle(3);
  options = chartOptions(view.container);
  assert.equal(options.layout.background.color, "#112233", "a pinned background wins");
  assert.equal(options.grid.horzLines.color, "#445566", "a pinned grid colour wins");
  assert.equal(options.grid.vertLines.color, CHART_BLACK_GRID);

  // Light theme: the option changes nothing.
  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartSettings={black} />);
  await act(async () => {
    document.documentElement.dataset.theme = "light";
    window.dispatchEvent(new window.CustomEvent("trading-scene-theme", { detail: "light" }));
  });
  await settle(3);
  options = chartOptions(view.container);
  assert.equal(options.layout.background.color, "rgba(0,0,0,0)");
  assert.notEqual(options.grid.vertLines.color, CHART_BLACK_GRID);

  // And leaving near-black in the dark theme puts the theme's grid back.
  await act(async () => {
    delete document.documentElement.dataset.theme;
    window.dispatchEvent(new window.CustomEvent("trading-scene-theme", { detail: "dark" }));
  });
  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartSettings={DEFAULT_CHART_SETTINGS} />);
  await settle(3);
  options = chartOptions(view.container);
  assert.equal(options.grid.vertLines.color, CHART_GRID);
  assert.equal(options.layout.background.color, "rgba(0,0,0,0)");
});

test("the Canvas row chooses the tone and turns a solid grid dotted, and back", async () => {
  const changes: ChartSettings[] = [];
  let current: ChartSettings = DEFAULT_CHART_SETTINGS;
  const dialog = () => (
    <ChartSettingsModal open onClose={() => {}} symbol="BTCUSDT" interval="1h" chartType="candles"
      scale={DEFAULT_PRICE_SCALE} onScale={() => {}} onReset={() => {}} initialTab="canvas"
      settings={current} onSettings={(next) => { changes.push(next); current = next; }} />
  );
  const view = render(dialog());
  await settle();
  await chooseInDropdown("Canvas", "Near-black");
  assert.deepEqual([changes.at(-1)?.canvasTone, changes.at(-1)?.gridVertStyle, changes.at(-1)?.gridHorzStyle],
    ["black", "dotted", "dotted"]);
  view.rerender(dialog());
  await settle();
  assert.ok(screen.getByText(/Near-black applies in the dark theme/));
  await chooseInDropdown("Canvas", "Theme");
  assert.deepEqual([changes.at(-1)?.canvasTone, changes.at(-1)?.gridVertStyle, changes.at(-1)?.gridHorzStyle],
    ["theme", "solid", "solid"]);
});
