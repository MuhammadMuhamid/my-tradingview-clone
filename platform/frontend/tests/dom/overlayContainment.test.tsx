/*
 * R20-01: one overlay the chart library refuses does not take the chart down.
 *
 * Owner crash 2026-12-18 (Coinbase BTC/USDT 4h, chart patterns on): an overlay
 * series reached lightweight-charts with two points at one time; its dev-build
 * assertion threw out of an effect and the route's error page replaced the
 * whole chart. The root cause is fixed in `classicalOverlays`; this holds the
 * containment for any other overlay that is refused — the candles and the
 * other overlays stay drawn and the failure is reported by its owner's name.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { CandleChart, type OverlayFailure } from "@/components/CandleChart";
import type { ChartOverlay } from "@/lib/chartSeries";

beforeEach(() => { resetBrowser(); server.setDefaultCandles(compactSeries(60)); });
after(() => closeBrowser());

test("a refused overlay is left out and named; the chart and its other overlays stay", async () => {
  const bars = compactSeries(60, { intervalMs: 3_600_000 }).map(([openTime, open, high, low, close, volume]) => ({
    symbol: "BTCUSDT", interval: "1h" as const, openTime, open, high, low, close, volume,
    closeTime: openTime + 3_600_000 - 1,
  }));
  const t = (i: number) => Math.floor(bars[i]!.openTime / 1000);
  const good: ChartOverlay = { id: "study:ma", title: "MA 20", color: "#fff", paneId: "price",
    data: [{ time: t(10), value: 1 }, { time: t(20), value: 2 }] };
  const bad: ChartOverlay = { id: "classical:x:price", title: "Double Top", instanceTitle: "Chart patterns",
    color: "#fff", paneId: "price",
    data: [{ time: t(30), value: 3 }, { time: t(30), value: 1 }, { time: t(40), value: 2 }] };
  const reports: OverlayFailure[][] = [];
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent) => { errors.push(event.error); };
  window.addEventListener("error", onError);
  try {
    const view = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false}
      overlays={[good, bad]} onOverlayFailures={(list) => reports.push(list)} />);
    await settle(3);
    assert.equal(errors.length, 0, "nothing escaped to the page");
    const last = reports[reports.length - 1] ?? [];
    assert.deepEqual(last.map((item) => [item.id, item.owner]), [["classical:x:price", "Chart patterns"]]);
    assert.match(last[0]!.message, /asc ordered by time/);
    // The chart is still mounted (its pane table is there).
    assert.ok(view.container.querySelector("table"), "the chart is still drawn");

    // Fixed input on the next pass clears the report.
    view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false}
      overlays={[good, { ...bad, data: [bad.data[1]!, bad.data[2]!] }]}
      onOverlayFailures={(list) => reports.push(list)} />);
    await settle(3);
    assert.deepEqual(reports[reports.length - 1], []);

    // Review: failures withdrawn on unmount (error-boundary reset, loading remount) and under Renko.
    view.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false}
      overlays={[good, bad]} onOverlayFailures={(list) => reports.push(list)} />);
    await settle(3);
    assert.equal(reports[reports.length - 1]!.length, 1);
    view.unmount();
    assert.deepEqual(reports[reports.length - 1], [], "an unmounted chart withdraws its failures");
    const renko = render(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false}
      overlays={[good, bad]} onOverlayFailures={(list) => reports.push(list)} />);
    await settle(3);
    assert.equal(reports[reports.length - 1]!.length, 1);
    renko.rerender(<CandleChart symbol="BTCUSDT" interval="1h" candles={bars} live={false} chartType="renko"
      overlays={[good, bad]} onOverlayFailures={(list) => reports.push(list)} />);
    await settle(3);
    assert.deepEqual(reports[reports.length - 1], [], "nothing is drawn under Renko, so nothing failed");
    renko.unmount();
  } finally {
    window.removeEventListener("error", onError);
  }
});
