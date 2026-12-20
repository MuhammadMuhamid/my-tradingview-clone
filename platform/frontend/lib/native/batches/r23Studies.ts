"use client";
/**
 * R23 B1: the standard OHLCV studies the Archive-4 inventory found genuinely
 * missing (everything else it lists maps to an existing study — see the lane
 * report's inventory). Each formula is from a public definition, named in the
 * study's own comment, and tested in `tests/r23Studies.test.ts`.
 *
 *   technical_ratings       the public 26-input method (lib/technicals/ratings)
 *   pring_special_k         Pring's Special K, 12 weighted ROC terms + 2×SMA signal
 *   adr_bars                Advance/Decline Ratio (Bars): up bars / down bars
 *   gaps                    price gaps as boxes until a later bar fills them
 *   volume_24h              rolling 24-hour volume from intraday chart bars
 *   visible_average_price   mean of a source over the bars on screen
 *   vwap_auto_anchored      VWAP from the highest high / lowest low / highest
 *                           volume bar among the latest N bars
 *
 * All six are chart studies. None is wired into alerts or strategies: those
 * read the server's canonical maths, and adding a condition there is a
 * separate, reviewed change (alerts can drive automations).
 */
import type { Candle } from "@/lib/types";
import type { PineDrawings } from "@/lib/api";
import type { NativeStudyDef } from "@/lib/native/registry";
import { ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, bool, num, ohlcv, resolveSource, sourceInput, str, zeroLevel } from "@/lib/native/shared";
import { anchoredVwap, roc, sma } from "@/lib/ta/core";
import { ratingHistory, categoryOf, type RatingCategory } from "@/lib/technicals/ratings";
import { barsInRange } from "@/lib/volumeProfile";
import { resolutionMs } from "@/lib/resolution";

const int = (key: string, title: string, defval: number, min = 1, max = 5000) =>
  ({ kind: "number", key, title, defval, min, max, integer: true } as const);
const dashed = (id: string, value: number, color = MUTED) => ({ id, title: String(value), value, color, dashed: true });

// ── Technical Ratings ───────────────────────────────────────────────────────

const CATEGORY_COLOR: Record<RatingCategory, string> = {
  "Strong Sell": DOWN, Sell: "#f6465d99", Neutral: MUTED, Buy: "#2ebd8599", "Strong Buy": UP,
};

/**
 * The public Technical Ratings method as a series: the selected group's score
 * at every bar, each bar from itself and earlier bars only. A bar where the
 * selected group (or, for All, either group) is incomplete has no value —
 * missing is never drawn as neutral.
 */
export const technicalRatingsStudy: NativeStudyDef = {
  id: "technical_ratings",
  name: "Technical Ratings",
  aliases: ["technical ratings", "ratings", "TR", "technicals", "rating", "technical rating"],
  category: "trend",
  overlay: false,
  description: "The public 26-input Technical Ratings method (15 moving averages, 11 oscillators): −1 strong sell to +1 strong buy. Describes conditions, not a recommendation.",
  inputs: [{
    kind: "select", key: "basedOn", title: "Rating is based on", defval: "all",
    options: [
      { value: "all", label: "All" }, { value: "ma", label: "MAs" }, { value: "osc", label: "Oscillators" },
    ],
  }],
  plots: [{ id: "rating", title: "Rating", style: "columns", color: ACCENT, notASource: true }],
  levels: [dashed("sb", 0.5, UP), dashed("b", 0.1), zeroLevel, dashed("s", -0.1), dashed("ss", -0.5, DOWN)],
  precision: 3,
  warmup: () => 0,
  // EMA 200 converges over the whole history; computed over every bar held.
  unbounded: true,
  compute: ({ candles, params }) => {
    const h = ratingHistory(candles);
    const key = str(params, "basedOn", "all");
    const rating = key === "ma" ? h.ma : key === "osc" ? h.osc : h.all;
    return {
      plots: { rating },
      colors: { rating: rating.map((v) => (Number.isFinite(v) ? CATEGORY_COLOR[categoryOf(v)] : null)) },
      unavailable: candles.length > 0 && rating.every((v) => !Number.isFinite(v))
        ? "Needs at least 200 bars, with volume, before every input of the method has a value."
        : undefined,
    };
  },
};

// ── Pring's Special K ──────────────────────────────────────────────────────

/**
 * Martin Pring's Special K. Terms [ROC length, SMA length, weight], as listed
 * by TradingView's help (43000773011) and StockCharts ChartSchool, which agree.
 */
export const SPECIAL_K_TERMS: readonly [number, number, number][] = [
  [10, 10, 1], [15, 10, 2], [20, 10, 3], [30, 15, 4],
  [40, 50, 1], [65, 65, 2], [75, 75, 3], [100, 100, 4],
  [195, 130, 1], [265, 130, 2], [390, 130, 3], [530, 195, 4],
];

export function specialK(src: number[]): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(0);
  for (const [rocLen, smaLen, weight] of SPECIAL_K_TERMS) {
    const term = sma(roc(src, rocLen), smaLen);
    for (let i = 0; i < n; i++) out[i] = out[i]! + weight * term[i]!;
  }
  return out.map((v) => (Number.isFinite(v) ? v : Number.NaN));
}

export const pringSpecialKStudy: NativeStudyDef = {
  id: "pring_special_k",
  name: "Pring's Special K",
  aliases: ["special k", "pring special k", "pring's special k", "SPK"],
  category: "momentum",
  overlay: false,
  description: "Pring: twelve weighted, smoothed rates of change from short to long cycles, with a twice-smoothed signal. Needs 725 bars.",
  inputs: [int("signal1", "Signal length 1", 100), int("signal2", "Signal length 2", 100), sourceInput],
  plots: [
    { id: "k", title: "Special K", style: "line", color: ACCENT, width: 2 },
    { id: "signal", title: "Signal", style: "line", color: AMBER },
  ],
  levels: [zeroLevel],
  precision: 2,
  // 530-bar ROC smoothed over 195 bars, then the two signal SMAs.
  warmup: (q) => 725 + num(q, "signal1", 100) + num(q, "signal2", 100),
  acceptsStudySource: true,
  compute: ({ candles, params, sources }) => {
    const k = specialK(resolveSource(candles, str(params, "source", "close"), sources));
    const signal = sma(sma(k, num(params, "signal1", 100)), num(params, "signal2", 100));
    return {
      plots: { k, signal },
      unavailable: candles.length < 725 ? "Needs at least 725 bars of history (its longest term is a 195-bar average of a 530-bar rate of change)." : undefined,
    };
  },
};

// ── Advance/Decline Ratio (Bars) ───────────────────────────────────────────

/**
 * Up bars over down bars across the last `len` bars of THIS symbol — not
 * market breadth. Up = close > open (green), down = close < open (red), a
 * doji counts as neither; no down bars → no value rather than infinity.
 * TradingView help 43000644914 ("closed higher … divides … by …").
 */
export function advanceDeclineBars(open: number[], close: number[], len: number): number[] {
  const n = close.length;
  const out = new Array<number>(n).fill(Number.NaN);
  let up = 0, down = 0;
  for (let i = 0; i < n; i++) {
    if (close[i]! > open[i]!) up++; else if (close[i]! < open[i]!) down++;
    if (i >= len) {
      const j = i - len;
      if (close[j]! > open[j]!) up--; else if (close[j]! < open[j]!) down--;
    }
    if (i >= len - 1 && down > 0) out[i] = up / down;
  }
  return out;
}

export const adrBarsStudy: NativeStudyDef = {
  id: "adr_bars",
  name: "Advance/Decline Ratio (Bars)",
  aliases: ["advance decline ratio bars", "advance-decline ratio (bars)", "A/D ratio bars", "up down bars"],
  category: "momentum",
  overlay: false,
  description: "This symbol's up (green) bars divided by its down (red) bars over the last N bars. Above 1, more up bars. Not market breadth.",
  inputs: [int("length", "Length", 9, 1, 1000)],
  plots: [{ id: "ratio", title: "A/D ratio", style: "line", color: ACCENT, width: 2 }],
  levels: [dashed("one", 1)],
  precision: 2,
  warmup: (q) => num(q, "length", 9),
  compute: ({ candles, params }) => {
    const { open, close } = ohlcv(candles);
    return { plots: { ratio: advanceDeclineBars(open, close, num(params, "length", 9)) } };
  },
};

// ── Gaps ────────────────────────────────────────────────────────────────────

export interface Gap {
  /** Index of the bar that opened the gap. */
  start: number;
  /** Index of the bar that filled it, or −1 while open. */
  end: number;
  top: number;
  bottom: number;
  up: boolean;
}

/**
 * Price gaps, as the public Gaps help (43000675999) describes them: a bar
 * whose low is above the previous high (up) or whose high is below the
 * previous low (down), kept only when at least `minDeviationPct`% of the
 * 14-bar average high–low range wide. A gap closes when a later bar enters
 * it (`partial` off), or shrinks to its uncovered part (`partial` on), and is
 * dropped after `maxTrail` bars open.
 */
export function findGaps(
  candles: readonly Candle[], minDeviationPct: number, partial: boolean, maxTrail: number,
): Gap[] {
  const { high, low } = ohlcv(candles);
  const avgRange = sma(high.map((h, i) => h - low[i]!), 14);
  const out: Gap[] = [];
  const open: Gap[] = [];
  for (let i = 1; i < candles.length; i++) {
    // Fill first: a gap is filled by bars AFTER the one that made it.
    for (let g = open.length - 1; g >= 0; g--) {
      const gap = open[g]!;
      if (i - gap.start > maxTrail) { gap.end = i; open.splice(g, 1); continue; }
      const enters = low[i]! < gap.top && high[i]! > gap.bottom;
      if (!enters) continue;
      if (!partial) { gap.end = i; open.splice(g, 1); continue; }
      if (gap.up) gap.top = Math.min(gap.top, low[i]!); else gap.bottom = Math.max(gap.bottom, high[i]!);
      if (gap.top <= gap.bottom) { gap.end = i; open.splice(g, 1); }
    }
    const width = Math.max(low[i]! - high[i - 1]!, low[i - 1]! - high[i]!);
    const threshold = (minDeviationPct / 100) * avgRange[i - 1]!;
    if (!(width > 0) || !Number.isFinite(threshold) || width < threshold) continue;
    const up = low[i]! > high[i - 1]!;
    const gap: Gap = {
      start: i, end: -1, up,
      top: up ? low[i]! : low[i - 1]!,
      bottom: up ? high[i - 1]! : high[i]!,
    };
    out.push(gap);
    open.push(gap);
  }
  return out;
}

export const gapsStudy: NativeStudyDef = {
  id: "gaps",
  name: "Gaps",
  aliases: ["gap", "gaps", "price gaps", "gap up", "gap down", "window"],
  category: "levels",
  overlay: true,
  description: "Price gaps between consecutive bars, boxed until a later bar fills them. Small gaps under a share of the average bar range are ignored.",
  inputs: [
    { kind: "number", key: "deviation", title: "Minimal deviation (% of 14-bar avg range)", defval: 30, min: 0, max: 1000, step: 1, integer: false },
    { kind: "boolean", key: "partial", title: "Close gaps partially", defval: false },
    int("maxTrail", "Max gap trail length (bars)", 300, 1, 5000),
  ],
  plots: [
    { id: "up", title: "Gap up", style: "line", color: UP, drawingOnly: true },
    { id: "down", title: "Gap down", style: "line", color: DOWN, drawingOnly: true },
  ],
  precision: null,
  autoscale: "exclude",
  // Gap state carries until it is filled, so the whole series is computed.
  unbounded: true,
  warmup: () => 15,
  compute: ({ candles, params, styles }) => {
    const gaps = findGaps(candles, num(params, "deviation", 30), bool(params, "partial", false),
      num(params, "maxTrail", 300));
    const drawings: PineDrawings = { lines: [], boxes: [], labels: [], tables: [] };
    const t = (i: number) => Math.floor(candles[Math.min(i, candles.length - 1)]!.openTime / 1000);
    for (const g of gaps.slice(-500)) {
      const look = styles?.[g.up ? "up" : "down"];
      if (look && !look.visible) continue;
      const color = look?.color ?? (g.up ? UP : DOWN);
      drawings.boxes.push({
        left: t(g.start - 1), top: g.top, right: t(g.end < 0 ? candles.length - 1 : g.end), bottom: g.bottom,
        borderColor: color, borderWidth: 1, borderStyle: "solid", bgColor: `${color.slice(0, 7)}33`,
        text: "", textColor: color, extend: g.end < 0 ? "right" : "none",
      });
    }
    return { plots: {}, drawings };
  },
};

// ── 24-hour Volume ─────────────────────────────────────────────────────────

/**
 * Volume of the bars that OPENED in the 24 hours ending at each bar's close,
 * from the chart's own intraday bars (a 24-hour window is a whole number of
 * them for every intraday resolution this chart offers up to 12h). Base-unit
 * volume as the venue reports it — no currency conversion is invented.
 */
export function rollingVolume24h(candles: readonly Candle[], stepMs: number): number[] {
  const n = candles.length;
  const out = new Array<number>(n).fill(Number.NaN);
  const window = 86_400_000;
  let sum = 0;
  let from = 0;
  for (let i = 0; i < n; i++) {
    sum += candles[i]!.volume;
    const end = candles[i]!.openTime + stepMs;
    while (from <= i && candles[from]!.openTime < end - window) { sum -= candles[from]!.volume; from++; }
    // Only once a full 24 hours of bars is held.
    if (candles[0]!.openTime <= end - window) out[i] = sum;
  }
  return out;
}

export const volume24hStudy: NativeStudyDef = {
  id: "volume_24h",
  name: "24-hour Volume",
  aliases: ["24h volume", "24 hour volume", "24-hour volume", "rolling 24h volume", "daily rolling volume"],
  category: "volume",
  overlay: false,
  description: "Rolling volume of the last 24 hours at every bar, from this chart's intraday bars, in the units the venue reports.",
  inputs: [],
  plots: [{ id: "v24", title: "24h volume", style: "columns", color: VIOLET }],
  precision: 0,
  warmup: () => 0,
  unbounded: true,
  compute: ({ candles, interval }) => {
    const step = resolutionMs(interval);
    if (step >= 86_400_000) {
      return { plots: { v24: candles.map(() => Number.NaN) }, unavailable: "Needs intraday bars: a 24-hour window cannot be built from daily or longer bars." };
    }
    if (candles.length > 0 && candles.every((c) => !(c.volume > 0))) {
      return { plots: { v24: candles.map(() => Number.NaN) }, unavailable: "This instrument reports no traded volume." };
    }
    return { plots: { v24: rollingVolume24h(candles, step) } };
  },
};

// ── Visible Average Price ──────────────────────────────────────────────────

export const visibleAveragePriceStudy: NativeStudyDef = {
  id: "visible_average_price",
  name: "Visible Average Price",
  aliases: ["visible average price", "VAP", "average price visible", "visible range average"],
  category: "levels",
  overlay: true,
  description: "The arithmetic mean of the chosen source over the bars currently on screen; recomputed as you pan and zoom.",
  inputs: [sourceInput],
  plots: [{ id: "avg", title: "Average", style: "line", color: AMBER, width: 2 }],
  precision: null,
  warmup: () => 0,
  usesVisibleRange: true,
  compute: ({ candles, params, visibleRange }) => {
    const shown = visibleRange ? barsInRange(candles, visibleRange.fromMs, visibleRange.toMs) : candles;
    const src = resolveSource(shown as Candle[], str(params, "source", "close"));
    const finite = src.filter(Number.isFinite);
    const mean = finite.length > 0 ? finite.reduce((a, b) => a + b, 0) / finite.length : Number.NaN;
    const from = shown.length > 0 ? shown[0]!.openTime : Infinity;
    const to = shown.length > 0 ? shown[shown.length - 1]!.openTime : -Infinity;
    return { plots: { avg: candles.map((c) => (c.openTime >= from && c.openTime <= to ? mean : Number.NaN)) } };
  },
};

// ── VWAP Auto Anchored ─────────────────────────────────────────────────────

/**
 * The anchor bar among the LATEST `length` bars, as TradingView's help
 * (43000652199) describes VWAP Auto Anchored's Highest High / Lowest Low /
 * Highest Volume anchors. The first such bar wins a tie. −1 when none.
 */
export function autoAnchorIndex(candles: readonly Candle[], mode: string, length: number): number {
  const n = candles.length;
  let best = -1;
  for (let i = Math.max(0, n - length); i < n; i++) {
    const c = candles[i]!;
    const v = mode === "lowestLow" ? -c.low : mode === "highestVolume" ? c.volume : c.high;
    if (!Number.isFinite(v)) continue;
    if (best < 0) { best = i; continue; }
    const b = candles[best]!;
    const bv = mode === "lowestLow" ? -b.low : mode === "highestVolume" ? b.volume : b.high;
    if (v > bv) best = i;
  }
  return best;
}

export const vwapAutoAnchoredStudy: NativeStudyDef = {
  id: "vwap_auto_anchored",
  name: "VWAP Auto Anchored",
  aliases: ["vwap auto-anchored", "auto anchored vwap", "auto vwap", "anchored vwap highest high", "anchored vwap lowest low"],
  category: "volume",
  overlay: true,
  description: "VWAP started at the highest high, lowest low or highest-volume bar of the latest N bars. The anchor moves as new bars arrive, so it describes the current window only.",
  inputs: [
    {
      kind: "select", key: "anchor", title: "Anchor", defval: "highestHigh",
      options: [
        { value: "highestHigh", label: "Highest High" },
        { value: "lowestLow", label: "Lowest Low" },
        { value: "highestVolume", label: "Highest Volume" },
      ],
    },
    int("length", "Length (bars)", 100, 2, 5000),
    { kind: "source", key: "source", title: "Source", defval: "hlc3" },
  ],
  plots: [{ id: "vwap", title: "VWAP", style: "line", color: ACCENT, width: 2 }],
  precision: null,
  warmup: () => 0,
  // The anchor is chosen from the newest bars, so every bar is needed as given.
  unbounded: true,
  compute: ({ candles, params }) => {
    const volume = candles.map((c) => c.volume);
    if (candles.length > 0 && volume.every((v) => !(v > 0))) {
      return { plots: { vwap: candles.map(() => Number.NaN) }, unavailable: "This instrument reports no traded volume." };
    }
    const anchor = autoAnchorIndex(candles, str(params, "anchor", "highestHigh"), num(params, "length", 100));
    const src = resolveSource(candles, str(params, "source", "hlc3"));
    return { plots: { vwap: anchoredVwap(src, volume, anchor) } };
  },
};

export const R23_STUDIES: readonly NativeStudyDef[] = [
  technicalRatingsStudy, pringSpecialKStudy, adrBarsStudy, gapsStudy, volume24hStudy, visibleAveragePriceStudy,
  vwapAutoAnchoredStudy,
];
