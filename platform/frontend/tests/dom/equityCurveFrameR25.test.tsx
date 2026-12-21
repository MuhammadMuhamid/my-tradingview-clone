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
import { fireEvent, screen, within } from "@testing-library/react";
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

test("All frames the whole run, also after Buy & hold is drawn", async () => {
  const view = render(<Host />);
  await settle(4);
  const chart = curveChart(view.container);
  const full = t1 - t0;
  assert.ok(span(chart) >= full * 0.95, `before: ${span(chart)} of ${full}`);
  fireEvent.click(screen.getByRole("button", { name: /Buy & hold/ }));
  // The candles resolve, buy & hold is derived, then the curve repaints — wait for it, a loaded machine is slow.
  for (let i = 0; i < 20 && document.querySelector("[data-view]")!.getAttribute("data-benchmark") !== "shown"; i++) await settle(2);
  await settle(2);
  assert.equal(document.querySelector("[data-view]")!.getAttribute("data-benchmark"), "shown");
  assert.equal(within(screen.getByRole("group", { name: "Date range" })).getByRole("button", { name: "All" }).getAttribute("aria-pressed"), "true");
  assert.ok(span(chart) >= full * 0.95, `after buy & hold: ${(span(chart) / 86_400_000).toFixed(0)} d of ${(full / 86_400_000).toFixed(0)} d`);
});
