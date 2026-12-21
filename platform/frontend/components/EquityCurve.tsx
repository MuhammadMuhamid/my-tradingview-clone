"use client";
import { useEffect, useMemo, useRef } from "react";
import {
  createChart, IChartApi, ISeriesApi, UTCTimestamp, LineStyle, LineType, type SeriesMarker, type Time,
} from "lightweight-charts";
import {
  baseChartOptions, chartInkMuted, chartNegative, chartPositive, chartSurface, mixToward, subscribeChartTheme,
} from "@/lib/chartTheme";
import { equityWindowMarks } from "@/lib/backtestFigures";
import { downsampleExtrema, type SeriesPoint } from "@/lib/strategyReport";
import { fmtNum } from "@/lib/format";
import type { EquityPoint, SegmentWindow } from "@/lib/types";

export type EquityView = "equity" | "realized" | "drawdown";
/** R23 D6: money in the run's currency, or % of the initial capital. Drawdown is always %. */
export type CurveUnit = "money" | "pct";

/**
 * R23 D6: one value of the shown series in the chosen unit. Equity and buy &
 * hold read as a return on the initial capital; realized P&L as a share of
 * it; drawdown is already a % of the running peak.
 */
export function curveValue(view: EquityView, unit: CurveUnit, raw: number, initialCapital: number): number {
  if (unit === "money" || view === "drawdown" || !(initialCapital > 0)) return raw;
  return view === "realized" ? (raw / initialCapital) * 100 : (raw / initialCapital - 1) * 100;
}

/** The crosshair's moment, said in UTC: a date for daily bars, the minute otherwise. */
function readoutTime(ms: number, intraday: boolean): string {
  const iso = new Date(ms).toISOString();
  return intraday ? `${iso.slice(0, 16).replace("T", " ")} UTC` : iso.slice(0, 10);
}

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
  realized = null, benchmark = null, unit = "money", currency = null,
}: {
  /** R23 D6: money or % of the initial capital (equity, realized, buy & hold). */
  unit?: CurveUnit;
  /** The run's currency, for the crosshair readout. */
  currency?: string | null;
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
  /** R24 tester: a baseline series — green above the starting capital, red below (the reference's equity fill). */
  const areaRef = useRef<ISeriesApi<"Baseline"> | null>(null);
  const baseRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bandRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ddRef = useRef<ISeriesApi<"Area"> | null>(null);
  const realizedRef = useRef<ISeriesApi<"Baseline"> | null>(null);
  const benchRef = useRef<ISeriesApi<"Line"> | null>(null);
  /*
   * The data pass, kept for the theme event. A histogram carries one colour
   * PER BAR and `applyOptions` cannot recolour bars already drawn (contract
   * §2), so a theme change has to re-run the data pass, not just the options.
   */
  const repaint = useRef<() => void>(() => {});
  /** The series on screen and how its value is said, for the crosshair readout. */
  const shownRef = useRef<ISeriesApi<"Area"> | ISeriesApi<"Baseline"> | null>(null);
  const readoutRef = useRef<HTMLSpanElement>(null);
  const readoutLabel = useRef<(ms: number, value: number) => string>(() => "");
  /** A run on bars shorter than a day says the minute; a daily run, the date. */
  const intraday = useMemo(() => points.some((p, i) => i > 0 && p.t - points[i - 1]!.t < 86_400_000), [points]);

  useEffect(() => {
    if (!ref.current) return;
    const chart = createChart(ref.current, baseChartOptions());
    const unsubscribeTheme = subscribeChartTheme(chart);
    // Created first, so it sits behind the line.
    bandRef.current = chart.addHistogramSeries({
      priceScaleId: "windows", lastValueVisible: false, priceLineVisible: false,
    });
    chart.priceScale("windows").applyOptions({ scaleMargins: { top: 0, bottom: 0 }, visible: false });
    // R24: gain/loss tokens, not literals (repainted on a theme flip below).
    areaRef.current = chart.addBaselineSeries({ lineWidth: 2 });
    baseRef.current = chart.addLineSeries({
      lineWidth: 1, lineStyle: LineStyle.Dashed, crosshairMarkerVisible: false,
      priceLineVisible: false, lastValueVisible: false,
    });
    ddRef.current = chart.addAreaSeries({
      lineWidth: 2, visible: false,
      priceFormat: { type: "custom", formatter: (v: number) => `${v.toFixed(1)}%`, minMove: 0.01 },
    });
    realizedRef.current = chart.addBaselineSeries({
      lineWidth: 2, visible: false, lineType: LineType.WithSteps, baseValue: { type: "price", price: 0 },
    });
    benchRef.current = chart.addLineSeries({
      lineWidth: 1, visible: false, lineStyle: LineStyle.Dotted, priceLineVisible: false, lastValueVisible: false,
      title: "Buy & hold",
    });
    chartRef.current = chart;
    /*
     * R23 D6: the crosshair says the shown series' value and its moment
     * (UTC), in the chosen unit — the axis label alone gave a price-like
     * number with no date.
     */
    chart.subscribeCrosshairMove((param) => {
      const out = readoutRef.current;
      if (!out) return;
      const series = shownRef.current;
      const datum = series && param.time !== undefined ? param.seriesData.get(series) as { value?: number } | undefined : undefined;
      if (!datum || typeof datum.value !== "number" || param.time === undefined) { out.textContent = ""; return; }
      out.textContent = readoutLabel.current(Number(param.time) * 1000, datum.value);
    });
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
      const pct = unit === "pct" && initialCapital > 0;
      const v = (which: EquityView, raw: number): number => curveValue(which, unit, raw, initialCapital);
      /*
       * R24 (owner round 2): the curve is filled green above the starting
       * capital (zero for realized P&L) and red below it, as the reference
       * draws it — a flat accent area did not say "above or below where it
       * started" at a glance. The base follows the unit (0 % in % mode).
       */
      const up = chartPositive();
      const dn = chartNegative();
      const ground = chartSurface();
      const fills = {
        topLineColor: up, topFillColor1: mixToward(up, ground, 0.28), topFillColor2: mixToward(up, ground, 0.04),
        bottomLineColor: dn, bottomFillColor1: mixToward(dn, ground, 0.04), bottomFillColor2: mixToward(dn, ground, 0.28),
      };
      area.applyOptions({ ...fills, baseValue: { type: "price", price: v("equity", initialCapital) } });
      real.applyOptions({ ...fills, baseValue: { type: "price", price: 0 } });
      base.applyOptions({ color: chartInkMuted() });
      const percent = { type: "custom" as const, formatter: (x: number) => `${x.toFixed(2)}%`, minMove: 0.01 };
      const money = { type: "price" as const, precision: 2, minMove: 0.01 };
      for (const s of [area, base, real, bench]) s.applyOptions({ priceFormat: pct ? percent : money });
      area.setData(points.map((p) => ({ time: time(p.t), value: v("equity", p.equity) })));
      base.setData([
        { time: time(points[0].t), value: v("equity", initialCapital) },
        { time: time(points[points.length - 1].t), value: v("equity", initialCapital) },
      ]);
      const down = chartNegative();
      dd.applyOptions({
        lineColor: down, topColor: mixToward(down, chartSurface(), 0.05), bottomColor: mixToward(down, chartSurface(), 0.3),
      });
      dd.setData(points.map((p) => ({ time: time(p.t), value: -Math.abs(p.drawdownPct) })));
      const muted0 = chartInkMuted();
      real.setData(downsampleExtrema(realized ?? []).map((p) => ({ time: time(p.t), value: v("realized", p.value) })));
      bench.applyOptions({ color: muted0 });
      // R24: on the cumulative P&L view buy & hold is drawn as its P&L (value − the same capital).
      bench.setData(downsampleExtrema(benchmark ?? []).map((p) => ({
        time: time(p.t), value: view === "realized" ? v("realized", p.value - initialCapital) : v("equity", p.value),
      })));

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
      shownRef.current = shown;
      const name = view === "equity" ? "Equity" : view === "drawdown" ? "Drawdown" : "Cumulative P&L";
      readoutLabel.current = (ms, value) => `${readoutTime(ms, intraday)} · ${name} ${
        view === "drawdown" || pct ? `${fmtNum(value)}%` : `${fmtNum(value)}${currency ? ` ${currency}` : ""}`}`;
      if (readoutRef.current) readoutRef.current.textContent = "";
      for (const s of [area, dd, real]) s.setMarkers(s === shown ? markers : []);

      area.applyOptions({ visible: view === "equity" });
      base.applyOptions({ visible: view === "equity" });
      dd.applyOptions({ visible: view === "drawdown" });
      real.applyOptions({ visible: view === "realized" });
      bench.applyOptions({ visible: view !== "drawdown" && (benchmark?.length ?? 0) > 0 });
      chart.timeScale().fitContent();
    };
    repaint.current = paint;
    paint();
  }, [points, initialCapital, split, view, realized, benchmark, unit, currency, intraday]);

  return (
    <div className={`relative ${className} w-full`}>
      <div ref={ref} className="h-full w-full"
        data-view={view} data-unit={unit} data-validation-shaded={split ? "true" : "false"}
        data-benchmark={benchmark && benchmark.length > 0 ? "shown" : undefined} />
      <span ref={readoutRef} aria-live="off" data-curve-readout=""
        className="pointer-events-none absolute left-2 top-1 z-10 rounded bg-surface/80 px-1 text-xs tabular text-ink empty:hidden" />
    </div>
  );
}
