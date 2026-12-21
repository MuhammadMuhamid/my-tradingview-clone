/*
 * R23 S1 — the chart canvas derives its defaults from the SAME resolved design
 * tokens as the chrome around it, and a colour the user chose wins.
 *
 * The tokens are injected as a stylesheet with values the product never ships
 * (#010203 …), so a pass proves the canvas READ the document rather than
 * falling back to its literals; then the theme flips and the canvas follows,
 * while a pinned background survives the flip.
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { CandleChart } from "@/components/CandleChart";
import { DEFAULT_CHART_SETTINGS, normalizeChartSettings, type ChartSettings } from "@/lib/chartSettings";

const TOKENS = `
:root { --ts-plot: #010203; --ts-chart-black-grid: #040506; --ts-ink-muted: #a1a2a3; --ts-line: #0a0b0c;
  --ts-chart-crosshair: #707172; --ts-chart-label: #202122; --ts-chart-grid: #0d0e0f; --ts-surface: #111213; }
:root[data-theme="light"] { --ts-plot: #fefdfc; --ts-chart-black-grid: #e1e2e3; --ts-ink-muted: #414243;
  --ts-line: #d1d2d3; --ts-chart-crosshair: #919293; --ts-chart-label: #515253; --ts-chart-grid: #e4e5e6; --ts-surface: #ffffff; }
`;
let style: HTMLStyleElement | null = null;
beforeEach(() => {
  resetBrowser(); server.setDefaultCandles(compactSeries(60));
  style = document.createElement("style"); style.textContent = TOKENS; document.head.appendChild(style);
});
afterEach(() => { style?.remove(); delete document.documentElement.dataset.theme; });
after(() => closeBrowser());

const bars = compactSeries(60, { intervalMs: 3_600_000 })
  .map(([openTime, open, high, low, close, volume]) => ({
    symbol: "BTCUSDT", interval: "1h" as const, openTime, open, high, low, close, volume,
    closeTime: openTime + 3_600_000 - 1,
  }));

interface Fiber { child: Fiber | null; sibling: Fiber | null; type: unknown;
  memoizedState: { memoizedState: unknown; next: unknown } | null }
interface ChartOptionsLike {
  layout: { background: { color?: string }; textColor: string };
  crosshair: { vertLine: { color: string; labelBackgroundColor: string } };
  rightPriceScale: { borderColor: string };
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

const flipTo = async (theme: "light" | "dark"): Promise<void> => {
  await act(async () => {
    document.documentElement.dataset.theme = theme;
    window.dispatchEvent(new window.CustomEvent("trading-scene-theme", { detail: theme }));
  });
  await settle(3);
};

test("a default chart paints the plot, grid, scales and crosshair from the resolved tokens, in both themes", async () => {
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} />);
  await settle(3);
  let o = chartOptions(view.container);
  assert.equal(o.layout.background.color, "#010203", "the plot role, read off the document");
  // R25: ONE grid token (`--ts-chart-grid`); the old near-black grid token is no longer read.
  assert.equal(o.grid.vertLines.color, "#0d0e0f");
  assert.equal(o.grid.vertLines.style, 4, "R25: the grid is the sparse dot (LineStyle.SparseDotted)");
  assert.equal(o.layout.textColor, "#a1a2a3", "scale labels are the secondary-text role");
  assert.equal(o.rightPriceScale.borderColor, "#0a0b0c", "the scale border is the border role");
  assert.equal(o.crosshair.vertLine.color, "#707172");
  assert.equal(o.crosshair.vertLine.labelBackgroundColor, "#202122");

  await flipTo("light");
  o = chartOptions(view.container);
  assert.equal(o.layout.textColor, "#414243", "a theme change re-reads the tokens");
  assert.equal(o.rightPriceScale.borderColor, "#d1d2d3");
  assert.equal(o.grid.vertLines.color, "#e4e5e6", "the light grid token, after the flip");
  assert.equal(o.grid.vertLines.style, 4, "a theme change keeps the grid's style");
  assert.notEqual(o.layout.background.color, "#010203", "the dark plot does not follow into light");
});

test("a colour the user chose wins over the token default, before and after a theme change", async () => {
  const pinned: ChartSettings = normalizeChartSettings({
    ...DEFAULT_CHART_SETTINGS, backgroundColor: "#123456", gridVertColor: "#654321", upColor: "#00ff88",
  });
  assert.equal(pinned.upColor, "#00ff88", "a stored candle colour is kept as it is");
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartSettings={pinned} />);
  await settle(3);
  let o = chartOptions(view.container);
  assert.equal(o.layout.background.color, "#123456");
  assert.equal(o.grid.vertLines.color, "#654321");
  assert.equal(o.grid.horzLines.color, "#0d0e0f", "an unpinned direction still follows the token");

  await flipTo("light");
  o = chartOptions(view.container);
  assert.equal(o.layout.background.color, "#123456", "the pinned background survives the theme change");
  assert.equal(o.grid.vertLines.color, "#654321");
  await flipTo("dark");
  assert.equal(chartOptions(view.container).layout.background.color, "#123456");
});
