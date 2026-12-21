/*
 * R25 review (theme-B-J #2): Columns are drawn in the chart's OWN up/down pair,
 * column by column — asserted on the data the main series actually HOLDS after
 * mount, after a type switch from candles and after the pair changes, not on
 * the pure `mainSeriesDatum` alone.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { CandleChart } from "@/components/CandleChart";
import { DEFAULT_CHART_SETTINGS, type ChartSettings } from "@/lib/chartSettings";

beforeEach(() => { resetBrowser(); server.setDefaultCandles(compactSeries(60)); });
after(() => closeBrowser());

const bars = compactSeries(60, { intervalMs: 3_600_000 })
  .map(([openTime, open, high, low, close, volume]) => ({
    symbol: "BTCUSDT", interval: "1h" as const, openTime, open, high, low, close, volume,
    closeTime: openTime + 3_600_000 - 1,
  }));

interface Fiber { child: Fiber | null; sibling: Fiber | null; type: unknown;
  memoizedState: { memoizedState: unknown; next: unknown } | null }
interface SeriesLike { seriesType(): string; data(): readonly { time: unknown; value?: number; color?: string }[] }

/** The main series CandleChart holds, read from its own ref. */
function mainSeries(container: Element): SeriesLike {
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
        if (cur && typeof cur.seriesType === "function" && typeof cur.data === "function"
          && (cur.seriesType as () => string)() === "Histogram") return cur as unknown as SeriesLike;
      }
    }
    if (f.child) stack.push(f.child);
    if (f.sibling) stack.push(f.sibling);
  }
  throw new Error("no histogram main series found");
}

function expectDirectional(series: SeriesLike, up: string, down: string): void {
  const rows = series.data();
  assert.ok(rows.length >= 50, `the series holds the bars (${rows.length})`);
  for (const row of rows) {
    const bar = bars.find((b) => b.openTime / 1000 === row.time)!;
    assert.equal(row.color, bar.close >= bar.open ? up : down, `column at ${String(row.time)}`);
  }
  assert.ok(rows.some((r) => r.color === up) && rows.some((r) => r.color === down), "both directions present");
}

test("Columns: every column carries the chart's up/down colour — on mount, after a type switch, after a colour change", async () => {
  const custom: ChartSettings = { ...DEFAULT_CHART_SETTINGS, upColor: "#00c2ff", downColor: "#ff00aa" };
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartType="columns" chartSettings={custom} />);
  await settle(3);
  expectDirectional(mainSeries(view.container), "#00c2ff", "#ff00aa");

  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartType="candles" chartSettings={custom} />);
  await settle(3);
  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartType="columns" chartSettings={custom} />);
  await settle(3);
  expectDirectional(mainSeries(view.container), "#00c2ff", "#ff00aa");

  const recoloured: ChartSettings = { ...custom, upColor: "#11aa11", downColor: "#aa1111" };
  view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartType="columns" chartSettings={recoloured} />);
  await settle(3);
  expectDirectional(mainSeries(view.container), "#11aa11", "#aa1111");
});
