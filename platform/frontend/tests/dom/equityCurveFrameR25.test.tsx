/*
 * R25 re-review MAJOR 1: with "All" pressed the curve must frame the whole run,
 * also after Buy & hold adds its (denser) series — the plot showed 3–6 months.
 * And a reader's own zoom is kept across a data change. Real stored run fixture;
 * the buy & hold candles are synthetic hourly bars over the run's window (fixture).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, screen, within } from "@testing-library/react";
import type { IChartApi } from "lightweight-charts";
import { closeBrowser, render, resetBrowser, settle } from "./harness/env";
import { StrategyReportView, useReportModel } from "@/components/report/StrategyReport";
import type { Backtest, BacktestMetrics, Candle, Trade } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const fx = JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "r25-msb-sr-btcusd-1h.json"), "utf8")) as {
  run: Backtest & { metrics: BacktestMetrics }; trades: Trade[];
};
const curve = fx.run.equityCurve!;
const t0 = curve[0]!.t;
const t1 = curve[curve.length - 1]!.t;
const candles: Candle[] = [];
for (let t = t0; t <= t1; t += 3_600_000) candles.push({ openTime: t, open: 100, high: 101, low: 99, close: 100 + ((t - t0) / 3_600_000) * 0.001, volume: 1 } as Candle);

function Host() {
  const model = useReportModel(fx.run, fx.trades);
  if (!model) return null;
  return <StrategyReportView bt={fx.run} trades={fx.trades} strategies={[]} model={model} loadCandles={() => Promise.resolve(candles)} />;
}

/** The EquityCurve's chart, from its refs (the canvas draws nothing here). */
function curveChart(container: Element): IChartApi {
  const node = container.querySelector("[data-view]")!;
  const key = Object.keys(node).find((k) => k.startsWith("__reactFiber$"))!;
  let fiber = (node as unknown as Record<string, { return: unknown; type: unknown; memoizedState: unknown }>)[key] as
    { return: unknown; type: unknown; memoizedState: { memoizedState: unknown; next: unknown } | null } | null;
  while (fiber && (fiber.type as { name?: string })?.name !== "EquityCurve") fiber = fiber.return as typeof fiber;
  let hook = fiber!.memoizedState;
  while (hook) {
    const ref = hook.memoizedState as { current?: IChartApi } | null;
    if (ref && typeof ref === "object" && ref.current && typeof ref.current.timeScale === "function") return ref.current;
    hook = hook.next as typeof hook;
  }
  throw new Error("no chart");
}
const span = (c: IChartApi): number => { const r = c.timeScale().getVisibleRange()!; return (Number(r.to) - Number(r.from)) * 1000; };
/*
 * R26: the library applies a fit or a range on its next animation frame, before drawing it — between the
 * request and that frame its model still holds the old range, which is never on screen. Measure what is
 * drawn: let two frames pass (frame callbacks run in the order asked for, so the library's draw is first).
 */
async function drawn(): Promise<void> {
  for (let i = 0; i < 2; i++) await act(async () => { await new Promise<void>((r) => { window.requestAnimationFrame(() => r()); }); });
}
const allPressed = (): string | null =>
  within(screen.getByRole("group", { name: "Date range" })).getByRole("button", { name: "All" }).getAttribute("aria-pressed");
async function showBuyAndHold(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: /Buy & hold/ }));
  // The candles resolve, buy & hold is derived, then the curve repaints — wait for it, a loaded machine is slow.
  for (let i = 0; i < 20 && document.querySelector("[data-view]")!.getAttribute("data-benchmark") !== "shown"; i++) await settle(2);
  assert.equal(document.querySelector("[data-view]")!.getAttribute("data-benchmark"), "shown");
}

test("All frames the whole run, also after Buy & hold is drawn", async () => {
  const view = render(<Host />);
  await settle(4);
  await drawn();
  const chart = curveChart(view.container);
  const full = t1 - t0;
  assert.ok(span(chart) >= full * 0.95, `before: ${span(chart)} of ${full}`);
  await showBuyAndHold();
  await drawn();
  assert.equal(allPressed(), "true");
  assert.ok(span(chart) >= full * 0.95, `after buy & hold: ${(span(chart) / 86_400_000).toFixed(0)} d of ${(full / 86_400_000).toFixed(0)} d`);
});

test("a slow frame does not turn the curve's own fit into the reader's zoom", async () => {
  // R26: a frame later than 400 ms after the data (a loaded machine; a background tab pauses frames) used to
  // report the fit as a wheel zoom: "All" went unpressed with nobody touching the curve.
  const view = render(<Host />);
  await settle(4);
  await drawn();
  const chart = curveChart(view.container);
  const raf = window.requestAnimationFrame;
  const caf = window.cancelAnimationFrame;
  window.requestAnimationFrame = (cb: FrameRequestCallback): number => window.setTimeout(() => cb(performance.now()), 600) as unknown as number;
  window.cancelAnimationFrame = (id: number): void => window.clearTimeout(id);
  try {
    await showBuyAndHold();
    await act(async () => { await new Promise((r) => setTimeout(r, 1_500)); });
  } finally {
    window.requestAnimationFrame = raf;
    window.cancelAnimationFrame = caf;
  }
  await drawn();
  assert.equal(allPressed(), "true", "All is still pressed: the reader did not zoom");
  assert.ok(span(chart) >= (t1 - t0) * 0.95, `${(span(chart) / 86_400_000).toFixed(0)} d of ${((t1 - t0) / 86_400_000).toFixed(0)} d`);
});

test("the reader's own wheel zoom still unpresses All and is kept across Buy & hold", async () => {
  const view = render(<Host />);
  await settle(4);
  await drawn();
  const chart = curveChart(view.container);
  await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
  const el = view.container.querySelector(".tv-lightweight-charts")!;
  for (let i = 0; i < 4; i++) {
    await act(async () => { el.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -300, clientX: 600, bubbles: true, cancelable: true })); });
  }
  await drawn();
  assert.equal(allPressed(), "false");
  const zoomed = span(chart);
  assert.ok(zoomed < (t1 - t0) * 0.9, `zoomed in: ${(zoomed / 86_400_000).toFixed(0)} d`);
  await showBuyAndHold();
  await drawn();
  assert.equal(allPressed(), "false");
  assert.ok(span(chart) < (t1 - t0) * 0.9, `the reader's zoom is kept: ${(span(chart) / 86_400_000).toFixed(0)} d`);
});
