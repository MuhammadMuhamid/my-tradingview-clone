"use client";
import { useEffect, useRef } from "react";
import {
  createChart, IChartApi, ISeriesApi, UTCTimestamp, LineStyle, LineType, type SeriesMarker, type Time,
} from "lightweight-charts";
import {
  baseChartOptions, chartInkMuted, chartNegative, chartSurface, mixToward, subscribeChartTheme,
} from "@/lib/chartTheme";
import { equityWindowMarks } from "@/lib/backtestFigures";
import { downsampleExtrema, type SeriesPoint } from "@/lib/strategyReport";
import type { EquityPoint, SegmentWindow } from "@/lib/types";

export type EquityView = "equity" | "realized" | "drawdown";

/**
 * Equity over time (single series → no legend needed; the title names it).
 * A dashed baseline marks the initial capital so profit/loss reads at a glance.
 * Series are created once and only their data is updated — never removed
 * individually — so an unmount that disposes the whole chart can't throw.
 *
 * ── Where the windows divide the curve ─────────────────────────────────────
 *
 * The curve was one unbroken area, so nothing on it said where development
 * ended and validation began — the reader had to carry the dates over from
 * the table above and find them on an axis. The validation window is shaded
 * (a neutral band on an overlay scale, behind the line) and the two
 * boundaries carry a marker. Neutral, because the band says "these dates",
 * not "good" or "bad".
 *
 * ── Drawdown ───────────────────────────────────────────────────────────────
 *
 * Every stored point already carries `drawdownPct` against the running peak,
 * and only the single worst value reached the page. `view="drawdown"` draws
 * the whole series, so a reader can see whether a drawdown was one event or a
 * long grind, and where it sat relative to the split. The two series share the
 * right scale and the hidden one is excluded from autoscale.
 *
 * ── R20-03A: realized P&L and buy & hold ──────────────────────────────────
 *
 * `view="realized"` draws cumulative realized P&L (currency, closed legs only)
 * as a STEP line: it changes only at an exit, so a sloped segment between two
 * exits would claim returns at times nothing was realized. `benchmark` is an
 * optional buy-and-hold value of the same capital, on the equity view's scale.
 * Both are downsampled with their extrema kept (`downsampleExtrema`).
 */
export function EquityCurve({
  points, initialCapital, split = null, view = "equity", className = "h-[260px]",
  realized = null, benchmark = null,
}: {
  points: EquityPoint[];
  initialCapital: number;
  /** Cumulative realized P&L, a step per exit (`realizedSeries`). */
  realized?: SeriesPoint[] | null;
  /** Buy-and-hold value of the same capital, drawn on the equity view. */
  benchmark?: SeriesPoint[] | null;
  /** The run's window split, when it has one. */
  split?: { inSample: SegmentWindow; outOfSample: SegmentWindow; holdout: SegmentWindow } | null;
  view?: EquityView;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const areaRef = useRef<ISeriesApi<"Area"> | null>(null);
  const baseRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bandRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ddRef = useRef<ISeriesApi<"Area"> | null>(null);
  const realizedRef = useRef<ISeriesApi<"Line"> | null>(null);
  const benchRef = useRef<ISeriesApi<"Line"> | null>(null);
  /*
   * The data pass, kept for the theme event. A histogram carries one colour
   * PER BAR and `applyOptions` cannot recolour bars already drawn (contract
   * §2), so a theme change has to re-run the data pass, not just the options.
   */
  const repaint = useRef<() => void>(() => {});

  useEffect(() => {
    if (!ref.current) return;
    const chart = createChart(ref.current, baseChartOptions());
    const unsubscribeTheme = subscribeChartTheme(chart);
    // Created first, so it sits behind the line.
    bandRef.current = chart.addHistogramSeries({
      priceScaleId: "windows", lastValueVisible: false, priceLineVisible: false,
    });
    chart.priceScale("windows").applyOptions({ scaleMargins: { top: 0, bottom: 0 }, visible: false });
    areaRef.current = chart.addAreaSeries({
      lineColor: "#4f8cff", topColor: "rgba(79,140,255,0.25)", bottomColor: "rgba(79,140,255,0.02)",
      lineWidth: 2,
    });
    baseRef.current = chart.addLineSeries({
      color: "#8c8c8c", lineWidth: 1, lineStyle: LineStyle.Dashed, crosshairMarkerVisible: false,
    });
    ddRef.current = chart.addAreaSeries({
      lineWidth: 2, visible: false,
      priceFormat: { type: "custom", formatter: (v: number) => `${v.toFixed(1)}%`, minMove: 0.01 },
    });
    realizedRef.current = chart.addLineSeries({
      lineWidth: 2, visible: false, lineType: LineType.WithSteps, color: "#4f8cff",
    });
    benchRef.current = chart.addLineSeries({
      lineWidth: 1, visible: false, lineStyle: LineStyle.Dotted, priceLineVisible: false, lastValueVisible: false,
      title: "Buy & hold",
    });
    chartRef.current = chart;
    const onTheme = (): void => repaint.current();
    window.addEventListener("trading-scene-theme", onTheme);
    return () => {
      window.removeEventListener("trading-scene-theme", onTheme);
      unsubscribeTheme(); chart.remove();
      chartRef.current = null; areaRef.current = null; baseRef.current = null;
      bandRef.current = null; ddRef.current = null; realizedRef.current = null; benchRef.current = null;
    };
  }, []);

  useEffect(() => {
    const paint = (): void => {
      const chart = chartRef.current;
      const area = areaRef.current;
      const base = baseRef.current;
      const band = bandRef.current;
      const dd = ddRef.current;
      const real = realizedRef.current;
      const bench = benchRef.current;
      if (!chart || !area || !base || !band || !dd || !real || !bench || points.length === 0) return;
      const time = (t: number): UTCTimestamp => (t / 1000) as UTCTimestamp;
      area.setData(points.map((p) => ({ time: time(p.t), value: p.equity })));
      base.setData([
        { time: time(points[0].t), value: initialCapital },
        { time: time(points[points.length - 1].t), value: initialCapital },
      ]);
      const down = chartNegative();
      dd.applyOptions({
        lineColor: down, topColor: mixToward(down, chartSurface(), 0.05), bottomColor: mixToward(down, chartSurface(), 0.3),
      });
      dd.setData(points.map((p) => ({ time: time(p.t), value: -Math.abs(p.drawdownPct) })));
      const muted0 = chartInkMuted();
      real.setData(downsampleExtrema(realized ?? []).map((p) => ({ time: time(p.t), value: p.value })));
      bench.applyOptions({ color: muted0 });
      bench.setData(downsampleExtrema(benchmark ?? []).map((p) => ({ time: time(p.t), value: p.value })));

      const marks = equityWindowMarks(points, split);
      const muted = chartInkMuted();
      const tint = mixToward(muted, chartSurface(), 0.14);
      const from = marks.validationStart;
      band.setData(from === null ? [] : points.map((p) => ({
        time: time(p.t),
        value: 1,
        color: p.t >= from ? tint : "rgba(0,0,0,0)",
      })));
      const markers: SeriesMarker<Time>[] = [];
      if (marks.outOfSampleStart !== null) {
        markers.push({ time: time(marks.outOfSampleStart), position: "aboveBar", shape: "arrowDown", color: muted, text: "Out of sample" });
      }
      if (marks.validationStart !== null) {
        markers.push({ time: time(marks.validationStart), position: "aboveBar", shape: "arrowDown", color: muted, text: "Validation" });
      }
      const shown = view === "equity" ? area : view === "drawdown" ? dd : real;
      for (const s of [area, dd, real]) s.setMarkers(s === shown ? markers : []);

      area.applyOptions({ visible: view === "equity" });
      base.applyOptions({ visible: view === "equity" });
      dd.applyOptions({ visible: view === "drawdown" });
      real.applyOptions({ visible: view === "realized" });
      bench.applyOptions({ visible: view === "equity" && (benchmark?.length ?? 0) > 0 });
      chart.timeScale().fitContent();
    };
    repaint.current = paint;
    paint();
  }, [points, initialCapital, split, view, realized, benchmark]);

  return (
    <div ref={ref} className={`${className} w-full`}
      data-view={view} data-validation-shaded={split ? "true" : "false"}
      data-benchmark={benchmark && benchmark.length > 0 ? "shown" : undefined} />
  );
}
