/*
 * R20-10 → R24c (owner round 3): volume is TradingView's `Volume` INDICATOR.
 * No chart draws a volume histogram until the indicator is added
 * (`settings.volume`), crypto and stocks included — the owner: "volume is being
 * shown by default on our charts". OANDA FX and metals carry a tick COUNT in
 * the bar's volume field; added there, the same indicator draws it and its
 * legend row says `Tick vol` (never `Vol`). A stored R20-10 `tickVolume: true`
 * was an explicit choice to see volume and migrates to `volume: true`.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { screen } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { CandleChart } from "@/components/CandleChart";
import { DEFAULT_CHART_SETTINGS, normalizeChartSettings, type ChartSettings } from "@/lib/chartSettings";

const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const XAUUSD = "instrument:v1:OANDA:commodity:XAU:USD:USD:cash";

beforeEach(() => { resetBrowser(); server.setDefaultCandles(compactSeries(60)); });
after(() => closeBrowser());

const bars = (symbol: string) => compactSeries(60, { intervalMs: 3_600_000 })
  .map(([openTime, open, high, low, close, volume]) => ({
    symbol, interval: "1h" as const, openTime, open, high, low, close, volume,
    closeTime: openTime + 3_600_000 - 1,
  }));

interface Fiber { child: Fiber | null; sibling: Fiber | null; type: unknown;
  memoizedState: { memoizedState: unknown; next: unknown } | null }

/** The price chart's volume histogram, read from CandleChart's own refs. */
function volumeBars(container: Element): number {
  const node = container.querySelector("*")!;
  const key = Object.keys(node).find((k) => k.startsWith("__reactFiber$"))!;
  let fiber = (node as unknown as Record<string, Fiber & { return: Fiber | null }>)[key]!;
  while ((fiber as { return: Fiber | null }).return) fiber = (fiber as unknown as { return: Fiber }).return as typeof fiber;
  const stack: Fiber[] = [fiber];
  while (stack.length) {
    const f = stack.pop()!;
    if (typeof f.type === "function" && (f.type as { name?: string }).name === "CandleChart") {
      for (let hook = f.memoizedState; hook; hook = hook.next as typeof hook) {
        const cur = (hook.memoizedState as { current?: { seriesType?: () => string; data?: () => unknown[] } } | null)?.current;
        if (cur && typeof cur.seriesType === "function" && cur.seriesType() === "Histogram") return cur.data!().length;
      }
    }
    if (f.child) stack.push(f.child);
    if (f.sibling) stack.push(f.sibling);
  }
  throw new Error("no volume histogram found");
}

test("no chart draws volume until the Volume indicator is added — crypto, stocks, FX, metals", async () => {
  for (const symbol of ["BTCUSDT", EURUSD, XAUUSD]) {
    const view = render(<CandleChart symbol={symbol} interval="1h" candles={bars(symbol)} live={false} />);
    await settle(3);
    assert.equal(volumeBars(view.container), 0, `${symbol}: volume drawn by default`);
    const on: ChartSettings = { ...DEFAULT_CHART_SETTINGS, volume: true };
    view.rerender(<CandleChart symbol={symbol} interval="1h" candles={bars(symbol)} live={false} chartSettings={on} />);
    await settle(3);
    assert.equal(volumeBars(view.container), 60, `${symbol}: the Volume indicator draws the histogram`);
    view.rerender(<CandleChart symbol={symbol} interval="1h" candles={bars(symbol)} live={false}
      chartSettings={{ ...on, volumeVisible: false }} />);
    await settle(3);
    assert.equal(volumeBars(view.container), 0, `${symbol}: the legend eye hides the columns`);
    view.unmount();
  }
});

test("the Volume legend row names what it counts", async () => {
  const on: ChartSettings = { ...DEFAULT_CHART_SETTINGS, volume: true };
  const crypto = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars("BTCUSDT")} live={false} chartSettings={on} />);
  await settle(3);
  assert.ok(screen.getByText("Vol · BTC"), "crypto: Vol · <base>");
  crypto.unmount();
  const fx = render(<CandleChart symbol={EURUSD} interval="1h" candles={bars(EURUSD)} live={false} chartSettings={on} />);
  await settle(3);
  assert.ok(screen.getByText("Tick vol"), "FX: Tick vol");
  assert.equal(screen.queryByText("Vol"), null);
  fx.unmount();
});

test("off for saved preferences that never chose it; a stored Tick volume choice keeps volume on", () => {
  assert.equal(normalizeChartSettings({}).volume, false);
  assert.equal(normalizeChartSettings({ upColor: "#2ebd85" }).volume, false);
  assert.equal(normalizeChartSettings({ tickVolume: true }).volume, true);
  assert.equal(normalizeChartSettings({ appearanceVersion: 4, volume: true }).volume, true);
  assert.equal(DEFAULT_CHART_SETTINGS.volume, false);
});
