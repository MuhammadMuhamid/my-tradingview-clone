/*
 * R20-10: OANDA FX and metals carry a tick COUNT in the bar's volume field.
 * The chart does not draw it as traded volume: the histogram is empty for them
 * until the user turns on `Tick volume`, which is offered only for them and is
 * named as what it is. Crypto and stock volume is unchanged.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { CandleChart } from "@/components/CandleChart";
import { ChartSettingsModal } from "@/components/tv/ChartSettingsModal";
import { DEFAULT_CHART_SETTINGS, normalizeChartSettings, type ChartSettings } from "@/lib/chartSettings";
import { DEFAULT_PRICE_SCALE } from "@/lib/priceScale";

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

test("an FX or metals chart draws no histogram from tick counts until Tick volume is on", async () => {
  for (const symbol of [EURUSD, XAUUSD]) {
    const view = render(<CandleChart symbol={symbol} interval="1h" candles={bars(symbol)} live={false} />);
    await settle(3);
    assert.equal(volumeBars(view.container), 0, `${symbol}: tick counts drawn as volume`);
    const on: ChartSettings = { ...DEFAULT_CHART_SETTINGS, tickVolume: true };
    view.rerender(<CandleChart symbol={symbol} interval="1h" candles={bars(symbol)} live={false} chartSettings={on} />);
    await settle(3);
    assert.equal(volumeBars(view.container), 60, `${symbol}: Tick volume on draws the histogram`);
    view.unmount();
  }
});

test("crypto volume is unchanged", async () => {
  const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars("BTCUSDT")} live={false} />);
  await settle(3);
  assert.equal(volumeBars(view.container), 60);
});

test("Tick volume is off for an existing saved preference and is offered only where it applies", async () => {
  assert.equal(normalizeChartSettings({}).tickVolume, false);
  assert.equal(normalizeChartSettings({ tickVolume: true }).tickVolume, true);

  const changes: ChartSettings[] = [];
  const dialog = (symbol: string) => (
    <ChartSettingsModal open onClose={() => {}} symbol={symbol} interval="1h" chartType="candles"
      scale={DEFAULT_PRICE_SCALE} onScale={() => {}} onReset={() => {}}
      settings={DEFAULT_CHART_SETTINGS} onSettings={(next) => changes.push(next)} />
  );
  const crypto = render(dialog("BTCUSDT"));
  await settle();
  assertAbsent(screen.queryByRole("checkbox", { name: "Tick volume" }), "Tick volume on a crypto chart");
  crypto.unmount();

  render(dialog(EURUSD));
  await settle();
  const box = screen.getByRole("checkbox", { name: "Tick volume" });
  assert.equal((box as HTMLInputElement).checked ?? box.getAttribute("aria-checked") === "true", false);
  assert.ok(screen.getByText(/price updates per bar, not traded volume/));
  fireEvent.click(box);
  await settle();
  assert.equal(changes.at(-1)?.tickVolume, true);
});
