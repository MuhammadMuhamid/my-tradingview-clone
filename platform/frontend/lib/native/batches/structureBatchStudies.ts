"use client";
/**
 * TA-05 structure batch: Zig Zag, Williams Fractals, Auto Fib Extension, Auto
 * Trendlines, Auto Pitchfork, RSI Divergence and Pivot Points DM.
 *
 * The maths is in `lib/ta/batches/structure`, which reads only `lib/ta/core`.
 * The three zig-zag studies use the same `zigZagLegs` as `auto_fib`. With the
 * same Deviation and Depth they therefore show the same swings.
 *
 * ── Two kinds of output, and what "no lookahead" means for each ────────────
 *
 *  - EVENT SERIES (fractals, divergences). The value is stored at the bar at
 *    which it became knowable, so a bar's value never changes once that bar
 *    has closed. Fractals are drawn back on their own bar by a plot offset.
 *    The array itself is not shifted.
 *  - CURRENT-STATE DRAWINGS (zig-zag lines, fib extension, trendlines,
 *    pitchfork). These are drawn from past pivots to the newest bar, as
 *    TradingView draws them, and are redrawn when a newer pivot confirms. No
 *    pivot appears before its confirmation bar. A zig-zag's newest point can
 *    still move to a more extreme bar until price reverses by the deviation.
 *
 * Level-type studies spread `LEVELS`, which declares `autoscale: "exclude"`
 * (CHART-01). With that flag a level far from the bars on screen cannot squash
 * the candles. Until CHART-01's registry field lands, the extra key does
 * nothing.
 */
import type { PineDrawings } from "@/lib/api";
import type { NativeStudyDef, PlotDef } from "@/lib/native/registry";
import { fibPlotId, periodBounds, pivotPeriodFor } from "@/lib/native/levels";
import {
  DOWN, MUTED, UP, VIOLET, bool, num, ohlcv, quotedDecimals, resolveSource, sourceInput, str,
} from "@/lib/native/shared";
import { resolutionMs, type Resolution } from "@/lib/resolution";
import { INTERVAL_MS, type Candle } from "@/lib/types";
import {
  FIB_EXTENSION_LEVELS, autoFibExtension, autoPitchfork, autoTrendlines, demarkPivotLevels,
  fibExtensionPrice, pitchforkAt, rsiDivergence, trendLineAt, williamsFractals, zigZagPivots,
} from "@/lib/ta/batches/structure";

/**
 * CHART-01's level flag. It is a spread rather than a literal key so that it
 * type-checks both before and after that field exists on NativeStudyDef.
 */
const LEVELS = { autoscale: "exclude" } as const;

/** The published defaults of TradingView's zig-zag scripts: Deviation 3 (× ATR %), Depth 10. */
const ZZ_DEVIATION = 3;
const ZZ_DEPTH = 10;

const zigZagInputs = [
  {
    kind: "number" as const, key: "deviation", title: "Deviation", defval: ZZ_DEVIATION,
    min: 0, max: 100, step: 0.1, integer: false,
    tooltip: "Reversal size, in multiples of ATR(10) as a percent of price, as in Auto Fib.",
  },
  {
    kind: "number" as const, key: "depth", title: "Depth", defval: ZZ_DEPTH, min: 4, max: 500, integer: true,
    tooltip: "A pivot needs Depth/2 bars on each side.",
  },
];

/** Bar index → chart time in seconds, extrapolated past either end. */
function timeOf(candles: readonly Candle[], interval: Resolution) {
  const step = resolutionMs(interval);
  const last = candles.length - 1;
  return (i: number): number => {
    const k = Math.round(i);
    if (k >= 0 && k <= last) return Math.floor(candles[k]!.openTime / 1000);
    if (k < 0) return Math.floor((candles[0]!.openTime + k * step) / 1000);
    return Math.floor((candles[last]!.openTime + (k - last) * step) / 1000);
  };
}

const emptyDrawings = (): PineDrawings => ({ lines: [], boxes: [], labels: [], tables: [] });
const nanSeries = (n: number): number[] => new Array<number>(n).fill(NaN);

// ── Zig Zag ─────────────────────────────────────────────────────────────────

export const zigZagStudy: NativeStudyDef = {
  id: "zigzag",
  name: "Zig Zag",
  aliases: ["zig zag", "zigzag", "zz", "swing legs"],
  category: "levels",
  overlay: true,
  description:
    "Lines between alternating swing highs and lows. Marks appear after Depth/2 bars of confirmation, and the newest point can still move.",
  inputs: [
    ...zigZagInputs,
    { kind: "boolean", key: "showPrice", title: "Display reversal price", defval: true },
    { kind: "boolean", key: "showChange", title: "Display reversal price change (%)", defval: true },
  ],
  plots: [{ id: "zigzag", title: "Zig Zag", style: "line", color: "#2962ff", width: 2, drawingOnly: true }],
  precision: null,
  warmup: () => 0,
  // Path-dependent: each leg starts where the last one ended, back to the first.
  unbounded: true,
  compute: ({ candles, params, interval, styles }) => {
    const out = emptyDrawings();
    if (candles.length === 0) return { plots: {}, drawings: out };
    const { high, low, close } = ohlcv(candles);
    const points = zigZagPivots(high, low, close,
      num(params, "deviation", ZZ_DEVIATION), Math.round(num(params, "depth", ZZ_DEPTH)));
    const look = styles?.zigzag ?? { color: "#2962ff", width: 2, visible: true };
    if (!look.visible) return { plots: {}, drawings: out };
    const t = timeOf(candles, interval);
    const showPrice = bool(params, "showPrice", true);
    const showChange = bool(params, "showChange", true);
    const decimals = quotedDecimals(candles);
    for (let k = 0; k < points.length; k++) {
      const p = points[k]!;
      if (k > 0) {
        const q = points[k - 1]!;
        out.lines.push({
          x1: t(q.index), y1: q.price, x2: t(p.index), y2: p.price,
          color: look.color, width: look.width, style: "solid", extend: "none",
        });
      }
      const parts: string[] = [];
      if (showPrice) parts.push(p.price.toFixed(decimals));
      if (showChange && Number.isFinite(p.changePct)) {
        parts.push(`(${p.changePct >= 0 ? "+" : ""}${p.changePct.toFixed(2)}%)`);
      }
      if (parts.length === 0) continue;
      out.labels.push({
        x: t(p.index), y: p.price, text: parts.join(" "), color: "", textColor: look.color,
        style: p.isHigh ? "style_label_down" : "style_label_up", size: "small",
      });
    }
    return { plots: {}, drawings: out };
  },
};

// ── Williams Fractals ───────────────────────────────────────────────────────

export const williamsFractalsStudy: NativeStudyDef = {
  id: "williams_fractals",
  name: "Williams Fractals",
  aliases: ["williams fractal", "williams fractals", "fractal", "fractals", "bill williams"],
  category: "levels",
  overlay: true,
  description:
    "A high with lower highs on both sides, or the mirror-image low. Marks appear after 2 bars of confirmation (Periods), on the fractal bar.",
  inputs: [{ kind: "number", key: "periods", title: "Periods", defval: 2, min: 2, max: 50, integer: true }],
  plots: [
    { id: "up", title: "Up fractal", style: "circles", color: DOWN, width: 2, notASource: true },
    { id: "down", title: "Down fractal", style: "circles", color: UP, width: 2, notASource: true },
  ],
  precision: null,
  // A value at bar t reads bars t - (2n + 4) … t, and nothing earlier.
  warmup: (p) => 2 * Math.round(num(p, "periods", 2)) + 5,
  compute: ({ candles, params }) => {
    const n = Math.round(num(params, "periods", 2));
    const { high, low } = ohlcv(candles);
    const { up, down } = williamsFractals(high, low, n);
    // Stored at the confirming bar, drawn on the fractal bar.
    return { plots: { up, down }, plotOffsets: { up: -n, down: -n } };
  },
};

// ── Auto Fib Extension ──────────────────────────────────────────────────────

export const autoFibExtensionStudy: NativeStudyDef = {
  ...LEVELS,
  id: "auto_fib_ext",
  name: "Auto fib extension",
  aliases: ["auto fib extension", "fib extension", "fibonacci extension", "trend-based fib extension", "fib targets"],
  category: "levels",
  overlay: true,
  description:
    "Trend-based Fibonacci targets from the last three zig-zag points. Marks appear after Depth/2 bars of confirmation and are redrawn as swings confirm.",
  inputs: [
    ...zigZagInputs,
    { kind: "boolean", key: "extendLeft", title: "Extend Left", defval: false },
    { kind: "boolean", key: "showSwings", title: "Show the A-B-C swing", defval: true },
  ],
  plots: [
    ...FIB_EXTENSION_LEVELS.map((l): PlotDef => ({
      id: fibPlotId(l.value),
      title: String(l.value),
      style: "line",
      color: l.value === 0 || l.value === 1 ? "#787b86" : "#ffffff",
      width: 1,
      hiddenByDefault: !l.on,
      notASource: true,
    })),
  ],
  precision: null,
  warmup: () => 0,
  unbounded: true,
  compute: ({ candles, params, interval }) => {
    const { high, low, close } = ohlcv(candles);
    const n = candles.length;
    const plots: Record<string, number[]> = {};
    for (const l of FIB_EXTENSION_LEVELS) plots[fibPlotId(l.value)] = nanSeries(n);
    const ext = autoFibExtension(high, low, close,
      num(params, "deviation", ZZ_DEVIATION), Math.round(num(params, "depth", ZZ_DEPTH)));
    if (!ext) return { plots };
    const from = bool(params, "extendLeft", false) ? 0 : ext.c.index;
    for (const l of FIB_EXTENSION_LEVELS) {
      const price = fibExtensionPrice(ext, l.value);
      const series = plots[fibPlotId(l.value)]!;
      for (let i = from; i < n; i++) series[i] = price;
    }
    if (!bool(params, "showSwings", true)) return { plots };
    const t = timeOf(candles, interval);
    const drawings = emptyDrawings();
    for (const [p, q] of [[ext.a, ext.b], [ext.b, ext.c]] as const) {
      drawings.lines.push({
        x1: t(p.index), y1: p.price, x2: t(q.index), y2: q.price,
        color: MUTED, width: 1, style: "dashed", extend: "none",
      });
    }
    return { plots, drawings };
  },
};

// ── Auto Trendlines ─────────────────────────────────────────────────────────

const TRENDLINE_SLOTS = 3;
const slotIds = (kind: "up" | "down") =>
  Array.from({ length: TRENDLINE_SLOTS }, (_, k) => `${kind}${k + 1}`);

export const autoTrendlinesStudy: NativeStudyDef = {
  ...LEVELS,
  id: "auto_trendlines",
  name: "Auto Trendlines",
  aliases: ["auto trendlines", "auto trend lines", "trendline", "trendlines", "trend lines"],
  category: "levels",
  overlay: true,
  description:
    "Rising support through consecutive higher swing lows and falling resistance through lower swing highs. Marks appear after Right bars of confirmation.",
  inputs: [
    { kind: "number", key: "left", title: "Left bars", defval: 10, min: 1, max: 200, integer: true },
    { kind: "number", key: "right", title: "Right bars", defval: 10, min: 1, max: 200, integer: true },
    { kind: "number", key: "count", title: "Lines per side", defval: 2, min: 1, max: TRENDLINE_SLOTS, integer: true },
  ],
  plots: [
    ...slotIds("up").map((id, k): PlotDef => ({
      id, title: k === 0 ? "Up line (newest)" : `Up line ${k + 1}`, style: "line", color: UP, width: 1, notASource: true,
    })),
    ...slotIds("down").map((id, k): PlotDef => ({
      id, title: k === 0 ? "Down line (newest)" : `Down line ${k + 1}`, style: "line", color: DOWN, width: 1, notASource: true,
    })),
  ],
  precision: null,
  warmup: () => 0,
  // A line's pivots may be any distance back; a window that misses them
  // cannot know the line exists.
  unbounded: true,
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    const n = candles.length;
    const count = Math.max(1, Math.min(TRENDLINE_SLOTS, Math.round(num(params, "count", 2))));
    const lines = autoTrendlines(high, low,
      Math.round(num(params, "left", 10)), Math.round(num(params, "right", 10)));
    const plots: Record<string, number[]> = {};
    for (const kind of ["up", "down"] as const) {
      const ids = slotIds(kind);
      const newest = lines[kind].slice(-count).reverse();
      ids.forEach((id, k) => {
        const series = nanSeries(n);
        const line = newest[k];
        if (line) for (let i = line.x1; i < n; i++) series[i] = trendLineAt(line, i);
        plots[id] = series;
      });
    }
    return { plots };
  },
};

// ── Auto Pitchfork ──────────────────────────────────────────────────────────

export const autoPitchforkStudy: NativeStudyDef = {
  ...LEVELS,
  id: "auto_pitchfork",
  name: "Auto Pitchfork",
  aliases: ["auto pitchfork", "pitchfork", "andrews pitchfork", "median line"],
  category: "levels",
  overlay: true,
  description:
    "Andrews pitchfork on the last three zig-zag points. Marks appear after Depth/2 bars of confirmation and are redrawn as swings confirm.",
  inputs: [...zigZagInputs],
  plots: [
    { id: "median", title: "Median line", style: "line", color: "#f0b90b", width: 1, notASource: true },
    { id: "upper", title: "Upper tine", style: "line", color: DOWN, width: 1, notASource: true },
    { id: "lower", title: "Lower tine", style: "line", color: UP, width: 1, notASource: true },
  ],
  precision: null,
  warmup: () => 0,
  unbounded: true,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const n = candles.length;
    const median = nanSeries(n);
    const upper = nanSeries(n);
    const lower = nanSeries(n);
    const fork = autoPitchfork(high, low, close,
      num(params, "deviation", ZZ_DEVIATION), Math.round(num(params, "depth", ZZ_DEPTH)));
    if (fork) {
      const upperFrom = fork.p2IsHigh ? fork.p2.index : fork.p3.index;
      const lowerFrom = fork.p2IsHigh ? fork.p3.index : fork.p2.index;
      for (let i = fork.p1.index; i < n; i++) {
        const v = pitchforkAt(fork, i);
        median[i] = v.median;
        if (i >= upperFrom) upper[i] = v.upper;
        if (i >= lowerFrom) lower[i] = v.lower;
      }
    }
    return { plots: { median, upper, lower } };
  },
};

// ── RSI Divergence ──────────────────────────────────────────────────────────

export const rsiDivergenceStudy: NativeStudyDef = {
  id: "rsi_divergence",
  name: "RSI Divergence",
  aliases: ["rsi divergence", "divergence", "hidden divergence", "bullish divergence", "bearish divergence"],
  category: "momentum",
  overlay: false,
  description:
    "Regular and hidden divergence between price and RSI pivots. Marks appear after 5 bars of confirmation (Pivot Lookback Right), at the confirming bar.",
  inputs: [
    { kind: "number", key: "length", title: "RSI Length", defval: 14, min: 1, max: 2000, integer: true },
    sourceInput,
    { kind: "number", key: "left", title: "Pivot Lookback Left", defval: 5, min: 1, max: 100, integer: true },
    { kind: "number", key: "right", title: "Pivot Lookback Right", defval: 5, min: 1, max: 100, integer: true },
    { kind: "number", key: "rangeLower", title: "Min of Lookback Range", defval: 5, min: 0, max: 1000, integer: true },
    { kind: "number", key: "rangeUpper", title: "Max of Lookback Range", defval: 60, min: 1, max: 1000, integer: true },
  ],
  plots: [
    { id: "rsi", title: "RSI", style: "line", color: VIOLET, width: 2 },
    { id: "bull", title: "Bullish", style: "circles", color: UP, width: 3, notASource: true },
    { id: "hiddenBull", title: "Hidden Bullish", style: "circles", color: UP, width: 2, notASource: true, hiddenByDefault: true },
    { id: "bear", title: "Bearish", style: "circles", color: DOWN, width: 3, notASource: true },
    { id: "hiddenBear", title: "Hidden Bearish", style: "circles", color: DOWN, width: 2, notASource: true, hiddenByDefault: true },
  ],
  levels: [
    { id: "upper", title: "70", value: 70, color: MUTED, dashed: true },
    { id: "middle", title: "50", value: 50, color: MUTED, dashed: true },
    { id: "lower", title: "30", value: 30, color: MUTED, dashed: true },
  ],
  precision: 2,
  // RSI convergence, plus the two pivots' windows and the lookback range.
  warmup: (p) =>
    num(p, "length", 14) * 20 + num(p, "left", 5) + 2 * num(p, "right", 5) + num(p, "rangeUpper", 60) + 2,
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    const src = resolveSource(candles, str(params, "source", "close"));
    const d = rsiDivergence(src, high, low,
      Math.round(num(params, "length", 14)),
      Math.round(num(params, "left", 5)), Math.round(num(params, "right", 5)),
      Math.round(num(params, "rangeLower", 5)), Math.round(num(params, "rangeUpper", 60)));
    return {
      plots: { rsi: d.rsi, bull: d.bull, hiddenBull: d.hiddenBull, bear: d.bear, hiddenBear: d.hiddenBear },
    };
  },
};

// ── Pivot Points DM ─────────────────────────────────────────────────────────

const DM_LEVELS = ["P", "R1", "S1"] as const;
const PIVOT_ORANGE = "#fb8c00";

/**
 * Pivot Points Standard's DM type, as its own entry. `pivots` keeps its type
 * list in levels.ts, so DM could not be added there from this batch. The
 * periods, the Auto timeframe and the drawing are the same as for `pivots`:
 * one segment per level, over the period it governs, computed from the
 * previous COMPLETED period.
 */
export const pivotPointsDmStudy: NativeStudyDef = {
  id: "pivots_dm",
  name: "Pivot Points DM",
  aliases: ["dm pivots", "demark pivots", "pivot points dm", "tom demark"],
  category: "levels",
  overlay: true,
  description: "DeMark's pivot, R1 and S1, from each completed period's open, high, low and close.",
  inputs: [
    {
      kind: "select", key: "anchor", title: "Pivots Timeframe", defval: "auto",
      options: [
        { value: "auto", label: "Auto" }, { value: "1d", label: "Daily" }, { value: "1w", label: "Weekly" },
        { value: "1M", label: "Monthly" }, { value: "3M", label: "Quarterly" }, { value: "12M", label: "Yearly" },
      ],
    },
    { kind: "number", key: "lookBack", title: "Number of Pivots Back", defval: 15, min: 1, max: 5000, integer: true },
    { kind: "boolean", key: "showLabels", title: "Show Labels", defval: true },
    { kind: "boolean", key: "showPrices", title: "Show Prices", defval: true },
  ],
  plots: DM_LEVELS.map((name): PlotDef => ({
    id: name, title: name, style: "line", color: PIVOT_ORANGE, width: 1, drawingOnly: true,
  })),
  precision: null,
  warmup: () => 0,
  unbounded: true,
  compute: ({ candles, params, interval, styles }) => {
    const intervalMs = (INTERVAL_MS as Record<string, number>)[interval] ?? 60_000;
    const period = pivotPeriodFor(str(params, "anchor", "auto"), intervalMs);
    const lookBack = Math.max(1, Math.round(num(params, "lookBack", 15)));
    const showLabels = bool(params, "showLabels", true);
    const showPrices = bool(params, "showPrices", true);
    const decimals = quotedDecimals(candles);
    const periods: { start: number; end: number; open: number; high: number; low: number; close: number }[] = [];
    for (const c of candles) {
      const last = periods[periods.length - 1];
      if (last && c.openTime < last.end) {
        last.high = Math.max(last.high, c.high);
        last.low = Math.min(last.low, c.low);
        last.close = c.close;
        continue;
      }
      periods.push({ ...periodBounds(c.openTime, period), open: c.open, high: c.high, low: c.low, close: c.close });
    }
    const drawings = emptyDrawings();
    for (let k = Math.max(1, periods.length - lookBack); k < periods.length; k++) {
      const x1 = Math.floor(periods[k]!.start / 1000);
      const x2 = Math.floor(periods[k]!.end / 1000);
      for (const level of demarkPivotLevels(periods[k - 1]!)) {
        const look = styles?.[level.name] ?? { color: PIVOT_ORANGE, width: 1, visible: true };
        if (!look.visible || !Number.isFinite(level.price)) continue;
        drawings.lines.push({
          x1, y1: level.price, x2, y2: level.price,
          color: look.color, width: look.width, style: "solid", extend: "none",
        });
        if (!showLabels && !showPrices) continue;
        const price = `(${level.price.toFixed(decimals)})`;
        const text = showLabels && showPrices ? `${level.name} ${price}` : showLabels ? level.name : price;
        drawings.labels.push({
          x: x1, y: level.price, text, color: "", textColor: look.color,
          style: "style_label_right", size: "normal",
        });
      }
    }
    return { plots: {}, drawings };
  },
};

export const STRUCTURE_BATCH_STUDIES: readonly NativeStudyDef[] = [
  zigZagStudy, williamsFractalsStudy, autoFibExtensionStudy, autoTrendlinesStudy,
  autoPitchforkStudy, rsiDivergenceStudy, pivotPointsDmStudy,
];

