"use client";
import { useEffect, useMemo, useRef } from "react";
import {
  createChart, IChartApi, ISeriesApi, UTCTimestamp, LineStyle, LineType, TickMarkType, type SeriesMarker, type Time,
} from "lightweight-charts";
import {
  baseChartOptions, chartInk, chartInkMuted, chartNegative, chartPositive, chartSurface, mixToward, subscribeChartTheme,
} from "@/lib/chartTheme";
import { equityWindowMarks } from "@/lib/backtestFigures";
import { downsampleExtrema, type SeriesPoint } from "@/lib/strategyReport";
import { fmtNum } from "@/lib/format";
import type { EquityPoint, SegmentWindow } from "@/lib/types";

export type EquityView = "equity" | "realized" | "drawdown";
/** R23 D6: money in the run's currency, or % of the initial capital. Drawdown is always %. */
export type CurveUnit = "money" | "pct";

/**
 * R25: a closed entry marked on the curve, at its last exit — the curve's own
 * link to the list of trades. `key` is the trade list's row key.
 */
export interface CurveMark { key: string; t: number; outcome: "win" | "loss" | "breakeven"; label: string }

/**
 * R23 D6: one value of the shown series in the chosen unit. Equity and buy &
 * hold read as a return on the initial capital; realized P&L as a share of
 * it; drawdown is already a % of the running peak.
 */
export function curveValue(view: EquityView, unit: CurveUnit, raw: number, initialCapital: number): number {
  if (unit === "money" || view === "drawdown" || !(initialCapital > 0)) return raw;
  return view === "realized" ? (raw / initialCapital) * 100 : (raw / initialCapital - 1) * 100;
}

/**
 * R25 review: a stored point's drawdown in money — peak − trough, where the
 * trough is the point's LOW-marked equity and the peak follows from the
 * point's own stored % (peak = trough / (1 − dd%)), the same derivation as the
 * headline amount (`markedDrawdown`). Null without a stored low: the % was
 * measured from a low that is not on record, so the amount is unknown.
 */
export function drawdownAmount(p: EquityPoint & { low?: number }): number | null {
  if (typeof p.low !== "number" || !Number.isFinite(p.low)) return null;
  const pct = Math.abs(p.drawdownPct);
  if (!(pct < 100)) return null;
  const trough = Math.min(p.equity, p.low);
  return pct === 0 ? 0 : (trough * pct) / (100 - pct);
}

/** True when every stored point can say its drawdown in money. */
export function drawdownHasAmounts(points: readonly EquityPoint[]): boolean {
  return points.length > 0 && points.every((p) => drawdownAmount(p) !== null);
}

/** The crosshair's moment, said in UTC: a date for daily bars, the minute otherwise. */
function readoutTime(ms: number, intraday: boolean): string {
  const iso = new Date(ms).toISOString();
  return intraday ? `${iso.slice(0, 16).replace("T", " ")} UTC` : iso.slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * R25: the time axis in UTC words. The library's default printed a bare day
 * number where a month began between two ticks ("Jun · 3 · Aug"), which read
 * as a defect; a day early in a month now carries its month.
 */
export function curveTick(time: Time, type: TickMarkType): string | null {
  if (typeof time !== "number") return null;
  const d = new Date(time * 1000);
  const mon = MONTHS[d.getUTCMonth()]!;
  if (type === TickMarkType.Year) return String(d.getUTCFullYear());
  if (type === TickMarkType.Month) return mon;
  if (type === TickMarkType.DayOfMonth) return d.getUTCDate() <= 7 ? `${mon} ${d.getUTCDate()}` : String(d.getUTCDate());
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

/** The nearest stored curve time at or before `t` (a mark sits ON the drawn line). */
function snapTo(times: readonly number[], t: number): number | null {
  if (times.length === 0) return null;
  let lo = 0;
  let hi = times.length - 1;
  if (t <= times[0]!) return times[0]!;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid]! <= t) lo = mid; else hi = mid - 1;
  }
  return times[lo]!;
}

/**
 * Equity over time of one stored run.
 *
 * Series are created once and only their data is updated — never removed
 * individually — so an unmount that disposes the whole chart can't throw.
 *
 * ── Where the windows divide the curve ─────────────────────────────────────
 *
 * The validation window is shaded (a neutral band on an overlay scale, behind
 * the line) and the two boundaries carry a marker. Neutral, because the band
 * says "these dates", not "good" or "bad".
 *
 * ── Drawdown ───────────────────────────────────────────────────────────────
 *
 * Every stored point carries `drawdownPct` against the running peak.
 * `view="drawdown"` draws the whole series. R25: on the Equity and Cumulative
 * P&L views the same series is drawn as an UNDERWATER band under the curve
 * (`underwater`), on its own scale in the lower fifth of the plot — the reader
 * sees when the result was earned and what it cost at the same time.
 *
 * ── Realized P&L and buy & hold ───────────────────────────────────────────
 *
 * `view="realized"` draws cumulative realized P&L as a STEP line: it changes
 * only at an exit. `benchmark` is an optional buy-and-hold value of the same
 * capital. Both are downsampled with their extrema kept (`downsampleExtrema`).
 *
 * ── R25: trades and navigation ────────────────────────────────────────────
 *
 * `marks` puts each closed entry on the line at its exit (green won, red
 * lost, grey breakeven); a click on one calls `onMarkClick`, and `selected`
 * draws that one larger with its label. `zoom` frames the last N days of the
 * run (null: the whole run); the mouse wheel and a drag zoom and pan as on
 * the price chart.
 */
export function EquityCurve({
  points, initialCapital, split = null, view = "equity", className = "h-[260px]",
  realized = null, benchmark = null, unit = "money", currency = null,
  underwater = false, marks = null, selected = null, onMarkClick, zoom = null, onUserRange, holdRange = false,
}: {
  /** R25: the reader zoomed / panned — data changes do not re-frame the plot. */
  holdRange?: boolean;
  /** R25 review: the reader zoomed or panned (wheel / drag) — the range buttons stop claiming "All". */
  onUserRange?: () => void;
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
  /** R25: the drawdown band under the Equity / Cumulative P&L line. */
  underwater?: boolean;
  /** R25: closed entries on the line. */
  marks?: readonly CurveMark[] | null;
  selected?: string | null;
  onMarkClick?: (key: string) => void;
  /** R25: frame the last `days` of the run; null frames all of it. A new nonce re-applies. */
  zoom?: { days: number | null; nonce: number } | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  /** R24 tester: a baseline series — green above the starting capital, red below (the reference's equity fill). */
  const areaRef = useRef<ISeriesApi<"Baseline"> | null>(null);
  const baseRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bandRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ddRef = useRef<ISeriesApi<"Area"> | null>(null);
  /** R25: the underwater band (same drawdown points, lower fifth of the plot). */
  const uwRef = useRef<ISeriesApi<"Baseline"> | null>(null);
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
  const readoutLabel = useRef<(ms: number, value: number, dd: number | null) => string>(() => "");
  /** Mark keys by the curve time they sit on, for a click. */
  const marksAt = useRef<Map<number, string>>(new Map());
  const onMarkRef = useRef(onMarkClick);
  onMarkRef.current = onMarkClick;
  const onUserRangeRef = useRef(onUserRange);
  onUserRangeRef.current = onUserRange;
  /*
   * Whether a visible-range change is ours (fit / preset / data) or the reader's (wheel / drag).
   *
   * R26: the library applies a fit or a range on its NEXT animation frame, not when asked, and
   * says the range changed only then. The wall-clock window alone lost that race: a frame later
   * than 400 ms (a loaded machine, a background tab that pauses frames) reported our own fit as
   * the reader's zoom, and "All" was unpressed with nobody touching the curve. So a request is
   * also ours until the library has drawn the frames that apply it; rAF callbacks run in the
   * order they were asked for, so ours run after the library's draw.
   */
  const ownRangeUntil = useRef(0);
  const ownFrames = useRef(0);
  const claimRange = useRef((): void => {
    ownRangeUntil.current = performance.now() + 400;
    ownFrames.current += 1;
    // Two frames: the one that applies the range, and the one a price-axis width change it causes lands in.
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => { ownFrames.current -= 1; }));
  });
  /** A run on bars shorter than a day says the minute; a daily run, the date. */
  const intraday = useMemo(() => points.some((p, i) => i > 0 && p.t - points[i - 1]!.t < 86_400_000), [points]);

  useEffect(() => {
    if (!ref.current) return;
    const chart = createChart(ref.current, {
      ...baseChartOptions(),
      // R25 review: a little room right of the last point, so the right-most time label is not cut at the price scale.
      /*
       * R25 re-review: the library's minimum bar spacing (0.5 px) could not fit a year of
       * hourly buy & hold bars into the plot, so "All" showed a few months. A curve is
       * read as a line, not as bars: let it compress as far as it needs to.
       */
      timeScale: { ...baseChartOptions().timeScale, rightOffset: 3, minBarSpacing: 0.01, tickMarkFormatter: (t: Time, k: TickMarkType) => curveTick(t, k) },
      localization: { timeFormatter: (t: Time) => (typeof t === "number" ? readoutTime(t * 1000, true) : String(t)) },
    });
    const unsubscribeTheme = subscribeChartTheme(chart);
    // Created first, so it sits behind the line.
    bandRef.current = chart.addHistogramSeries({
      priceScaleId: "windows", lastValueVisible: false, priceLineVisible: false,
    });
    chart.priceScale("windows").applyOptions({ scaleMargins: { top: 0, bottom: 0 }, visible: false });
    // A baseline at 0: the band hangs DOWN from zero to the drawdown (an area would fill from the line to the floor).
    uwRef.current = chart.addBaselineSeries({
      priceScaleId: "underwater", lineWidth: 1, visible: false, lastValueVisible: false, priceLineVisible: false,
      crosshairMarkerVisible: false, baseValue: { type: "price", price: 0 },
      priceFormat: { type: "custom", formatter: (v: number) => `${v.toFixed(1)}%`, minMove: 0.01 },
    });
    chart.priceScale("underwater").applyOptions({ scaleMargins: { top: 0.8, bottom: 0.02 }, visible: false });
    // R24: gain/loss tokens, not literals (repainted on a theme flip below).
    // R25 re-review: no last-value badge on the axis (it covered an axis label); the legend says the last value.
    areaRef.current = chart.addBaselineSeries({ lineWidth: 2, lastValueVisible: false });
    baseRef.current = chart.addLineSeries({
      lineWidth: 1, lineStyle: LineStyle.Dashed, crosshairMarkerVisible: false,
      priceLineVisible: false, lastValueVisible: false,
    });
    ddRef.current = chart.addAreaSeries({
      lineWidth: 2, visible: false, lastValueVisible: false,
      priceFormat: { type: "custom", formatter: (v: number) => `${v.toFixed(1)}%`, minMove: 0.01 },
    });
    realizedRef.current = chart.addBaselineSeries({
      lineWidth: 2, visible: false, lineType: LineType.WithSteps, baseValue: { type: "price", price: 0 }, lastValueVisible: false,
    });
    benchRef.current = chart.addLineSeries({
      lineWidth: 1, visible: false, lineStyle: LineStyle.Dotted, priceLineVisible: false, lastValueVisible: false,
      title: "Buy & hold",
    });
    chartRef.current = chart;
    /*
     * R23 D6: the crosshair says the shown series' value and its moment
     * (UTC), in the chosen unit. R25: and the drawdown at that moment.
     */
    chart.subscribeCrosshairMove((param) => {
      const out = readoutRef.current;
      if (!out) return;
      const series = shownRef.current;
      const datum = series && param.time !== undefined ? param.seriesData.get(series) as { value?: number } | undefined : undefined;
      if (!datum || typeof datum.value !== "number" || param.time === undefined) { out.textContent = ""; return; }
      const uw = uwRef.current ? param.seriesData.get(uwRef.current) as { value?: number } | undefined : undefined;
      out.textContent = readoutLabel.current(Number(param.time) * 1000, datum.value, typeof uw?.value === "number" ? uw.value : null);
    });
    chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
      if (ownFrames.current === 0 && performance.now() > ownRangeUntil.current) onUserRangeRef.current?.();
    });
    chart.subscribeClick((param) => {
      if (param.time === undefined) return;
      const key = marksAt.current.get(Number(param.time) * 1000);
      if (key) onMarkRef.current?.(key);
    });
    const onTheme = (): void => { claimRange.current(); repaint.current(); };
    window.addEventListener("trading-scene-theme", onTheme);
    return () => {
      window.removeEventListener("trading-scene-theme", onTheme);
      unsubscribeTheme(); chart.remove();
      chartRef.current = null; areaRef.current = null; baseRef.current = null; uwRef.current = null;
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
      const uw = uwRef.current;
      const real = realizedRef.current;
      const bench = benchRef.current;
      if (!chart || !area || !base || !band || !dd || !uw || !real || !bench || points.length === 0) return;
      const time = (t: number): UTCTimestamp => (t / 1000) as UTCTimestamp;
      const pct = unit === "pct" && initialCapital > 0;
      const v = (which: EquityView, raw: number): number => curveValue(which, unit, raw, initialCapital);
      /*
       * R24 (owner round 2): the curve is filled green above the starting
       * capital (zero for realized P&L) and red below it. The base follows
       * the unit (0 % in % mode).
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
      const percent = { type: "custom" as const, formatter: (x: number) => `${fmtNum(x)}%`, minMove: 0.01 };
      // R25: thousands separated (10,100.00, not 10100.00).
      const money = { type: "custom" as const, formatter: (x: number) => fmtNum(x), minMove: 0.01 };
      for (const s of [area, base, real, bench]) s.applyOptions({ priceFormat: pct ? percent : money });
      area.setData(points.map((p) => ({ time: time(p.t), value: v("equity", p.equity) })));
      base.setData([
        { time: time(points[0]!.t), value: v("equity", initialCapital) },
        { time: time(points[points.length - 1]!.t), value: v("equity", initialCapital) },
      ]);
      const ddMoney = unit === "money" && drawdownHasAmounts(points);
      dd.applyOptions({
        lineColor: dn, topColor: mixToward(dn, ground, 0.05), bottomColor: mixToward(dn, ground, 0.3),
        priceFormat: ddMoney ? money : { type: "custom", formatter: (v: number) => `${v.toFixed(1)}%`, minMove: 0.01 },
      });
      const ddData = points.map((p) => ({ time: time(p.t), value: -Math.abs(p.drawdownPct) }));
      dd.setData(ddMoney ? points.map((p) => ({ time: time(p.t), value: -(drawdownAmount(p) ?? 0) })) : ddData);
      uw.applyOptions({
        topLineColor: "rgba(0,0,0,0)", topFillColor1: "rgba(0,0,0,0)", topFillColor2: "rgba(0,0,0,0)",
        bottomLineColor: mixToward(dn, ground, 0.75), bottomFillColor1: mixToward(dn, ground, 0.12), bottomFillColor2: mixToward(dn, ground, 0.4),
      });
      uw.setData(ddData);
      const muted0 = chartInkMuted();
      real.setData(downsampleExtrema(realized ?? []).map((p) => ({ time: time(p.t), value: v("realized", p.value) })));
      bench.applyOptions({ color: muted0 });
      // R24: on the cumulative P&L view buy & hold is drawn as its P&L (value − the same capital).
      bench.setData(downsampleExtrema(benchmark ?? []).map((p) => ({
        time: time(p.t), value: view === "realized" ? v("realized", p.value - initialCapital) : v("equity", p.value),
      })));

      const windows = equityWindowMarks(points, split);
      const muted = chartInkMuted();
      const tint = mixToward(muted, chartSurface(), 0.14);
      const from = windows.validationStart;
      band.setData(from === null ? [] : points.map((p) => ({
        time: time(p.t),
        value: 1,
        color: p.t >= from ? tint : "rgba(0,0,0,0)",
      })));
      const markers: SeriesMarker<Time>[] = [];
      if (windows.outOfSampleStart !== null) {
        markers.push({ time: time(windows.outOfSampleStart), position: "aboveBar", shape: "arrowDown", color: muted, text: "Out of sample" });
      }
      if (windows.validationStart !== null) {
        markers.push({ time: time(windows.validationStart), position: "aboveBar", shape: "arrowDown", color: muted, text: "Validation" });
      }
      const shown = view === "equity" ? area : view === "drawdown" ? dd : real;
      /*
       * R25: closed entries on the line, at the curve time they sit on (the
       * stored equity curve is sampled; the realized series steps at every
       * exit). Several entries on one sampled point share its dot.
       */
      const at = new Map<number, string>();
      if (marks && marks.length > 0 && view !== "drawdown") {
        const times = view === "equity" ? points.map((p) => p.t) : (realized ?? []).map((p) => p.t);
        const ink = chartInk();
        for (const m of marks) {
          const t = snapTo(times, m.t);
          if (t === null) continue;
          const isSel = m.key === selected;
          if (!at.has(t) || isSel) at.set(t, m.key);
          markers.push({
            time: time(t), position: "inBar", shape: "circle",
            color: isSel ? ink : m.outcome === "win" ? up : m.outcome === "loss" ? dn : muted,
            size: isSel ? 2.4 : 0.6,
            ...(isSel ? { text: m.label } : {}),
          });
        }
      }
      marksAt.current = at;
      markers.sort((a, b) => (a.time as number) - (b.time as number));
      shownRef.current = shown;
      const name = view === "equity" ? "Equity" : view === "drawdown" ? "Drawdown" : "Cumulative P&L";
      const showUw = underwater && view !== "drawdown";
      readoutLabel.current = (ms, value, ddv) => `${readoutTime(ms, intraday)} · ${name} ${
        (view === "drawdown" && !ddMoney) || (view !== "drawdown" && pct) ? `${fmtNum(value)}%` : `${fmtNum(value)}${currency ? ` ${currency}` : ""}`}${
        showUw && ddv !== null ? ` · Drawdown ${fmtNum(ddv)}%` : ""}`;
      if (readoutRef.current) readoutRef.current.textContent = "";
      for (const s of [area, dd, real]) s.setMarkers(s === shown ? markers : []);

      // R25: with the underwater band the line keeps the upper four fifths.
      for (const s of [area, base, real, bench]) {
        s.priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: showUw ? 0.24 : 0.08 } });
      }
      area.applyOptions({ visible: view === "equity" });
      base.applyOptions({ visible: view === "equity" });
      dd.applyOptions({ visible: view === "drawdown" });
      uw.applyOptions({ visible: showUw });
      real.applyOptions({ visible: view === "realized" });
      bench.applyOptions({ visible: view !== "drawdown" && (benchmark?.length ?? 0) > 0 });
    };
    repaint.current = paint;
    claimRange.current();
    paint();
  }, [points, initialCapital, split, view, realized, benchmark, unit, currency, intraday, underwater, marks, selected]);

  // R25: frame the whole run, or its last N days (a new nonce re-applies the same choice).
  const zoomDays = zoom?.days ?? null;
  const zoomNonce = zoom?.nonce ?? 0;
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || points.length === 0 || holdRange) return;
    claimRange.current();
    try {
      if (zoomDays === null) { chart.timeScale().fitContent(); return; }
      const last = points[points.length - 1]!.t;
      const first = Math.max(points[0]!.t, last - zoomDays * 86_400_000);
      chart.timeScale().setVisibleRange({ from: (first / 1000) as UTCTimestamp, to: (last / 1000) as UTCTimestamp });
    } catch { /* not drawn yet: the next paint fits */ }
    // R25 re-review: any series data change (buy & hold, realized, unit, drawdown band) re-frames too — "All" stayed
    // pressed while the plot showed a few months once Buy & hold was drawn. A reader's own zoom (holdRange) is kept.
  }, [zoomDays, zoomNonce, points, view, benchmark, realized, unit, underwater, holdRange]);

  return (
    <div className={`relative ${className} w-full`}>
      <div ref={ref} className="h-full w-full"
        data-view={view} data-unit={unit} data-validation-shaded={split ? "true" : "false"}
        data-underwater={underwater && view !== "drawdown" ? "shown" : undefined}
        data-curve-marks={marks?.length ?? 0}
        data-benchmark={benchmark && benchmark.length > 0 ? "shown" : undefined} />
      {underwater && view !== "drawdown" && (
        <span aria-hidden="true" className="pointer-events-none absolute left-2 z-10 text-[10px] uppercase tracking-wide text-ink-faint"
          style={{ bottom: "calc(26px + (100% - 26px) * 0.19)" }}>Drawdown</span>
      )}
      <span ref={readoutRef} aria-live="off" data-curve-readout=""
        className="pointer-events-none absolute left-2 top-1 z-10 rounded bg-surface/80 px-1 text-xs tabular text-ink empty:hidden" />
    </div>
  );
}
