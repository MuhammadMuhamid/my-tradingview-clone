"use client";
/**
 * TA-06: the TradingView built-ins that were still missing from the catalog.
 *
 * Each entry is inputs, plots and one call into `lib/ta/batches/ta06`. The
 * defaults are TradingView's. Reference vectors for every study here live in
 * `tests/fixtures/ta06/` (written by an independent Python implementation) and
 * are checked by `tests/ta06ReferenceVectors.test.ts`.
 *
 * Nothing here is read by an alert, a strategy or the server, so the maths is
 * frontend-only, as TA-04/05's batches are.
 */
import type { NativeParams, NativeStudyDef, SelectInput } from "@/lib/native/registry";
import {
  ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, lengthInput, num, ohlcv, resolveSource, sourceInput,
  str, zeroLevel,
} from "@/lib/native/shared";
import type { GenericMaType } from "@/lib/ta/core";
import { ema, genericMa } from "@/lib/ta/core";
import {
  bbTrend, chopZoneAngle, chopZoneBand, klingerOscillator, maCross, medianBands, netVolume,
  percentageVolumeOscillator, priceMomentumOscillator, rankCorrelationIndex,
  relativeVolatilityIndex, smiErgodic, trendStrengthIndex, volumeIndex, woodiesCci,
} from "@/lib/ta/batches/ta06";

const int = (key: string, title: string, defval: number, min = 1, max = 2000) =>
  ({ kind: "number", key, title, defval, min, max, integer: true } as const);

/** The averages TradingView's MA Ribbon and MA Cross offer, in its order. */
const RIBBON_MA_OPTIONS = [
  { value: "SMA", label: "SMA" },
  { value: "EMA", label: "EMA" },
  { value: "RMA", label: "SMMA (RMA)" },
  { value: "WMA", label: "WMA" },
  { value: "VWMA", label: "VWMA" },
] as const;

const maTypeInput = (key: string, title: string, defval = "SMA"): SelectInput =>
  ({ kind: "select", key, title, defval, options: RIBBON_MA_OPTIONS });

/**
 * Bars a moving average of this type needs before a window agrees with the
 * full history to one part in a million: the window itself for SMA/WMA/VWMA,
 * and enough lengths for the seed of a recursive one to decay.
 */
const maWarmup = (type: string, len: number): number =>
  type === "RMA" ? len * 14 + len : type === "EMA" ? len * 8 + len : len * 2;

const LIGHT_UP = "#a5d6a7";
const LIGHT_DOWN = "#ef9a9a";

// ── volume ──────────────────────────────────────────────────────────────────

export const netVolumeStudy: NativeStudyDef = {
  id: "net_volume",
  name: "Net Volume",
  aliases: ["net volume", "NV", "signed volume"],
  category: "volume",
  overlay: false,
  description: "Each bar's volume, positive on an up close and negative on a down close.",
  inputs: [],
  plots: [{ id: "nv", title: "Net Volume", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: 0,
  warmup: () => 2,
  compute: ({ candles }) => {
    const { close, volume } = ohlcv(candles);
    return { plots: { nv: netVolume(close, volume) } };
  },
};

const volumeIndexStudy = (kind: "negative" | "positive"): NativeStudyDef => {
  const neg = kind === "negative";
  return {
    id: neg ? "nvi" : "pvi",
    name: neg ? "Negative Volume Index" : "Positive Volume Index",
    aliases: neg ? ["NVI", "negative volume"] : ["PVI", "positive volume"],
    category: "volume",
    overlay: false,
    description: neg
      ? "Starts at 1000 and adds the close's percent change on bars where volume fell — the quiet days."
      : "Starts at 1000 and adds the close's percent change on bars where volume rose — the busy days.",
    inputs: [int("emaLength", "EMA length", 255)],
    plots: [
      { id: "index", title: neg ? "NVI" : "PVI", style: "line", color: neg ? DOWN : UP, width: 2 },
      { id: "ema", title: neg ? "NVI-based EMA" : "PVI-based EMA", style: "line", color: ACCENT },
    ],
    precision: 2,
    // A running total from the first bar; a window would start it elsewhere.
    unbounded: true,
    warmup: () => 0,
    compute: ({ candles, params }) => {
      const { close, volume } = ohlcv(candles);
      const index = volumeIndex(close, volume, kind);
      return { plots: { index, ema: ema(index, num(params, "emaLength", 255)) } };
    },
  };
};

export const nviStudy = volumeIndexStudy("negative");
export const pviStudy = volumeIndexStudy("positive");

export const klingerStudy: NativeStudyDef = {
  id: "klinger",
  name: "Klinger Oscillator",
  aliases: ["KO", "KVO", "klinger", "klinger volume oscillator"],
  category: "volume",
  overlay: false,
  description: "Fast minus slow EMA of volume signed by the typical price's direction, with a signal.",
  inputs: [
    int("fast", "Fast length", 34), int("slow", "Slow length", 55), int("signal", "Signal length", 13),
  ],
  plots: [
    { id: "kvo", title: "Klinger Oscillator", style: "line", color: ACCENT, width: 2 },
    { id: "signal", title: "Signal", style: "line", color: UP },
  ],
  levels: [zeroLevel],
  precision: 0,
  warmup: (p) => (Math.max(num(p, "fast", 34), num(p, "slow", 55)) + num(p, "signal", 13)) * 20,
  compute: ({ candles, params }) => {
    const { high, low, close, volume } = ohlcv(candles);
    const k = klingerOscillator(high, low, close, volume,
      num(params, "fast", 34), num(params, "slow", 55), num(params, "signal", 13));
    return { plots: { kvo: k.kvo, signal: k.signal } };
  },
};

export const pvoStudy: NativeStudyDef = {
  id: "pvo",
  name: "Percentage Volume Oscillator",
  aliases: ["PVO", "percentage volume oscillator", "volume ppo"],
  category: "volume",
  overlay: false,
  description: "The PPO of volume: fast minus slow volume EMA as a percent of the slow, with signal.",
  inputs: [
    int("fast", "Short length", 12), int("slow", "Long length", 26), int("signal", "Signal length", 9),
  ],
  plots: [
    { id: "hist", title: "Histogram", style: "histogram", color: MUTED },
    { id: "pvo", title: "PVO", style: "line", color: ACCENT, width: 2 },
    { id: "signal", title: "Signal", style: "line", color: AMBER },
  ],
  levels: [zeroLevel],
  precision: 2,
  warmup: (p) => (Math.max(num(p, "fast", 12), num(p, "slow", 26)) + num(p, "signal", 9)) * 20,
  compute: ({ candles, params }) => {
    const { volume } = ohlcv(candles);
    const o = percentageVolumeOscillator(volume,
      num(params, "fast", 12), num(params, "slow", 26), num(params, "signal", 9));
    return {
      plots: { pvo: o.pvo, signal: o.signal, hist: o.hist },
      colors: { hist: o.hist.map((v) => (Number.isNaN(v) ? null : v >= 0 ? UP : DOWN)) },
    };
  },
};

// ── trend and volatility ────────────────────────────────────────────────────

export const trendStrengthStudy: NativeStudyDef = {
  id: "trend_strength",
  name: "Trend Strength Index",
  aliases: ["trend strength", "trend strength index", "price time correlation"],
  category: "trend",
  overlay: false,
  description: "Correlation of price with time over the window: +1 a straight rise, −1 a straight fall.",
  inputs: [lengthInput(14), sourceInput],
  plots: [{ id: "tsi", title: "Trend Strength", style: "line", color: ACCENT, width: 2 }],
  levels: [
    { id: "upper", title: "0.5", value: 0.5, color: MUTED, dashed: true },
    zeroLevel,
    { id: "lower", title: "-0.5", value: -0.5, color: MUTED, dashed: true },
  ],
  precision: 3,
  warmup: (p) => num(p, "length", 14) * 3,
  compute: ({ candles, params, sources }) => ({
    plots: {
      tsi: trendStrengthIndex(
        resolveSource(candles, str(params, "source", "close"), sources), num(params, "length", 14)),
    },
  }),
};

export const relativeVolatilityStudy: NativeStudyDef = {
  id: "relative_volatility",
  name: "Relative Volatility Index",
  aliases: ["RVI", "relative volatility", "relative volatility index", "dorsey"],
  category: "volatility",
  overlay: false,
  description: "The RSI construction applied to standard deviation: is volatility on the up side?",
  inputs: [
    lengthInput(10),
    int("emaLength", "Smoothing length", 14),
    sourceInput,
  ],
  plots: [{ id: "rvi", title: "RVI", style: "line", color: VIOLET, width: 2 }],
  levels: [
    { id: "upper", title: "80", value: 80, color: MUTED, dashed: true },
    { id: "middle", title: "50", value: 50, color: MUTED, dashed: true },
    { id: "lower", title: "20", value: 20, color: MUTED, dashed: true },
  ],
  precision: 2,
  warmup: (p) => (num(p, "length", 10) + num(p, "emaLength", 14)) * 20,
  compute: ({ candles, params, sources }) => ({
    plots: {
      rvi: relativeVolatilityIndex(
        resolveSource(candles, str(params, "source", "close"), sources),
        num(params, "length", 10), num(params, "emaLength", 14)),
    },
  }),
};

export const bbTrendStudy: NativeStudyDef = {
  id: "bbtrend",
  name: "BBTrend",
  aliases: ["BBTrend", "bollinger trend", "bb trend"],
  category: "volatility",
  overlay: false,
  description: "How far a short and a long Bollinger Band have pulled apart, signed by side.",
  inputs: [
    int("shortLength", "Short BB length", 20), int("longLength", "Long BB length", 50),
    { kind: "number", key: "mult", title: "StdDev", defval: 2, min: 0.001, max: 50, step: 0.1, integer: false },
    sourceInput,
  ],
  plots: [{ id: "bbtrend", title: "BBTrend", style: "columns", color: MUTED }],
  levels: [zeroLevel],
  precision: 2,
  warmup: (p) => Math.max(num(p, "shortLength", 20), num(p, "longLength", 50)) * 3,
  compute: ({ candles, params, sources }) => {
    const v = bbTrend(resolveSource(candles, str(params, "source", "close"), sources),
      num(params, "shortLength", 20), num(params, "longLength", 50), num(params, "mult", 2));
    return {
      plots: { bbtrend: v },
      // TradingView's four shades: strong when the reading grows away from zero.
      colors: {
        bbtrend: v.map((x, i) => {
          if (Number.isNaN(x)) return null;
          const prev = i > 0 ? v[i - 1]! : NaN;
          const growing = Number.isNaN(prev) ? true : x >= 0 ? x > prev : x < prev;
          return x >= 0 ? (growing ? UP : LIGHT_UP) : (growing ? DOWN : LIGHT_DOWN);
        }),
      },
    };
  },
};

/** TradingView's nine Chop Zone colours, in `chopZoneBand` order. */
export const CHOP_ZONE_COLORS = [
  "#26c6da", "#43a047", "#a5d6a7", "#009688", "#d50000", "#e91e63", "#ff6d00", "#ffb74d", "#fdd835",
] as const;

export const chopZoneStudy: NativeStudyDef = {
  id: "chop_zone",
  name: "Chop Zone",
  aliases: ["chop zone", "choppy zone", "ema angle"],
  category: "trend",
  overlay: false,
  description: "Colour bands for the angle of EMA(34): blue-greens trend up, reds down, yellow is chop.",
  inputs: [],
  plots: [
    { id: "zone", title: "Chop Zone", style: "columns", color: MUTED, notASource: true },
    { id: "angle", title: "EMA angle (°)", style: "line", color: MUTED, hiddenByDefault: true },
  ],
  precision: 0,
  warmup: () => 34 * 20 + 30,
  compute: ({ candles }) => {
    const { high, low, close } = ohlcv(candles);
    const angle = chopZoneAngle(high, low, close);
    return {
      plots: { zone: angle.map((a) => (Number.isNaN(a) ? NaN : 1)), angle },
      colors: {
        zone: angle.map((a) => {
          const band = chopZoneBand(a);
          return band < 0 ? null : CHOP_ZONE_COLORS[band]!;
        }),
      },
    };
  },
};

// ── momentum ────────────────────────────────────────────────────────────────

export const pmoStudy: NativeStudyDef = {
  id: "pmo",
  name: "Price Momentum Oscillator",
  aliases: ["PMO", "decisionpoint", "price momentum"],
  category: "momentum",
  overlay: false,
  description: "DecisionPoint's doubly smoothed rate of change, with a signal line.",
  inputs: [
    int("firstLength", "1st smoothing length", 35), int("secondLength", "2nd smoothing length", 20),
    int("signal", "Signal length", 10), sourceInput,
  ],
  plots: [
    { id: "pmo", title: "PMO", style: "line", color: ACCENT, width: 2 },
    { id: "signal", title: "Signal", style: "line", color: AMBER },
  ],
  levels: [zeroLevel],
  precision: 3,
  warmup: (p) => (num(p, "firstLength", 35) + num(p, "secondLength", 20) + num(p, "signal", 10)) * 20,
  compute: ({ candles, params, sources }) => {
    const o = priceMomentumOscillator(
      resolveSource(candles, str(params, "source", "close"), sources),
      num(params, "firstLength", 35), num(params, "secondLength", 20), num(params, "signal", 10));
    return { plots: { pmo: o.pmo, signal: o.signal } };
  },
};

const rciLevels = [
  { id: "upper", title: "80", value: 80, color: MUTED, dashed: true },
  zeroLevel,
  { id: "lower", title: "-80", value: -80, color: MUTED, dashed: true },
];

export const rciStudy: NativeStudyDef = {
  id: "rci",
  name: "Rank Correlation Index",
  aliases: ["RCI", "rank correlation", "spearman"],
  category: "momentum",
  overlay: false,
  description: "Spearman rank correlation of price with time, −100 to +100.",
  inputs: [{ ...lengthInput(10), min: 2 }, sourceInput],
  plots: [{ id: "rci", title: "RCI", style: "line", color: ACCENT, width: 2 }],
  levels: rciLevels,
  precision: 2,
  warmup: (p) => num(p, "length", 10) * 3,
  compute: ({ candles, params, sources }) => ({
    plots: {
      rci: rankCorrelationIndex(
        resolveSource(candles, str(params, "source", "close"), sources), num(params, "length", 10)),
    },
  }),
};

export const rciRibbonStudy: NativeStudyDef = {
  id: "rci_ribbon",
  name: "RCI Ribbon",
  aliases: ["RCI ribbon", "rank correlation ribbon"],
  category: "momentum",
  overlay: false,
  description: "Three Rank Correlation Indexes — short, middle and long — in one pane.",
  inputs: [
    int("shortLength", "Short RCI length", 10, 2), int("middleLength", "Middle RCI length", 30, 2),
    int("longLength", "Long RCI length", 50, 2), sourceInput,
  ],
  plots: [
    { id: "short", title: "Short RCI", style: "line", color: DOWN },
    { id: "middle", title: "Middle RCI", style: "line", color: ACCENT },
    { id: "long", title: "Long RCI", style: "line", color: UP },
  ],
  levels: rciLevels,
  precision: 2,
  warmup: (p) => Math.max(
    num(p, "shortLength", 10), num(p, "middleLength", 30), num(p, "longLength", 50)) * 3,
  compute: ({ candles, params, sources }) => {
    const src = resolveSource(candles, str(params, "source", "close"), sources);
    return {
      plots: {
        short: rankCorrelationIndex(src, num(params, "shortLength", 10)),
        middle: rankCorrelationIndex(src, num(params, "middleLength", 30)),
        long: rankCorrelationIndex(src, num(params, "longLength", 50)),
      },
    };
  },
};

const ergodicInputs = [
  int("longLength", "Long length", 20), int("shortLength", "Short length", 5),
  int("signal", "Signal line length", 5), sourceInput,
];
const ergodicWarmup = (p: NativeParams) =>
  (num(p, "longLength", 20) + num(p, "shortLength", 5) + num(p, "signal", 5)) * 20;
const ergodicOf = ({ candles, params, sources }: Parameters<NativeStudyDef["compute"]>[0]) =>
  smiErgodic(resolveSource(candles, str(params, "source", "close"), sources),
    num(params, "longLength", 20), num(params, "shortLength", 5), num(params, "signal", 5));

export const smiErgodicStudy: NativeStudyDef = {
  id: "smi_ergodic",
  name: "SMI Ergodic Indicator",
  aliases: ["SMI ergodic", "SMII", "ergodic", "SMI ergodic indicator", "blau ergodic"],
  category: "momentum",
  overlay: false,
  description: "Blau's True Strength Index on TradingView's 20/5/5 scale (−1 to 1), with a signal.",
  inputs: ergodicInputs,
  plots: [
    { id: "erg", title: "SMI", style: "line", color: ACCENT, width: 2 },
    { id: "signal", title: "Signal", style: "line", color: AMBER },
  ],
  levels: [zeroLevel],
  precision: 4,
  warmup: ergodicWarmup,
  compute: (input) => {
    const o = ergodicOf(input);
    return { plots: { erg: o.erg, signal: o.signal } };
  },
};

export const smiErgodicOscStudy: NativeStudyDef = {
  id: "smi_ergodic_osc",
  name: "SMI Ergodic Oscillator",
  aliases: ["SMIO", "ergodic oscillator", "SMI ergodic oscillator"],
  category: "momentum",
  overlay: false,
  description: "The SMI Ergodic Indicator minus its signal line, as a histogram.",
  inputs: ergodicInputs,
  plots: [{ id: "osc", title: "SMI Ergodic Oscillator", style: "histogram", color: MUTED }],
  levels: [zeroLevel],
  precision: 4,
  warmup: ergodicWarmup,
  compute: (input) => {
    const o = ergodicOf(input);
    return {
      plots: { osc: o.osc },
      colors: { osc: o.osc.map((v) => (Number.isNaN(v) ? null : v >= 0 ? UP : DOWN)) },
    };
  },
};

export const woodiesCciStudy: NativeStudyDef = {
  id: "woodies_cci",
  name: "Woodies CCI",
  aliases: ["woodies", "woodie cci", "turbo cci", "CCI turbo"],
  category: "momentum",
  overlay: false,
  description: "CCI(14) as a coloured histogram with a fast turbo CCI(6), as Ken Wood trades it.",
  inputs: [
    int("turboLength", "CCI Turbo length", 6, 3, 14), int("length", "CCI 14 length", 14, 7, 20), sourceInput,
  ],
  plots: [
    { id: "hist", title: "CCI histogram", style: "columns", color: MUTED },
    { id: "turbo", title: "CCI Turbo", style: "line", color: UP, width: 2 },
    { id: "cci", title: "CCI 14", style: "line", color: DOWN, width: 2 },
  ],
  levels: [
    { id: "upper", title: "100", value: 100, color: MUTED, dashed: true },
    zeroLevel,
    { id: "lower", title: "-100", value: -100, color: MUTED, dashed: true },
  ],
  precision: 2,
  warmup: (p) => Math.max(num(p, "length", 14), num(p, "turboLength", 6)) * 3 + 6,
  compute: ({ candles, params, sources }) => {
    const w = woodiesCci(resolveSource(candles, str(params, "source", "close"), sources),
      num(params, "turboLength", 6), num(params, "length", 14));
    return {
      plots: { hist: w.cci.slice(), turbo: w.turbo, cci: w.cci },
      colors: { hist: w.side.map((s) => (Number.isNaN(s) ? null : s > 0 ? UP : DOWN)) },
    };
  },
};

// ── overlays ────────────────────────────────────────────────────────────────

export const maCrossStudy: NativeStudyDef = {
  id: "ma_cross",
  name: "MA Cross",
  aliases: ["moving average crossover", "MA cross", "moving average cross", "MovingAvg Cross", "MovingAvg2Line Cross", "golden cross", "death cross"],
  category: "moving-average",
  overlay: true,
  description: "A short and a long moving average, with a mark on every bar where they cross.",
  inputs: [
    int("shortLength", "Short MA length", 9), int("longLength", "Long MA length", 21),
    maTypeInput("maType", "MA type"), sourceInput,
  ],
  plots: [
    { id: "short", title: "Short MA", style: "line", color: "#ff6d00", width: 2 },
    { id: "long", title: "Long MA", style: "line", color: "#43a047", width: 2 },
    { id: "cross", title: "Cross", style: "circles", color: ACCENT, width: 4, notASource: true },
  ],
  precision: null,
  warmup: (p) => maWarmup(str(p, "maType", "SMA"),
    Math.max(num(p, "shortLength", 9), num(p, "longLength", 21))) + 2,
  compute: ({ candles, params, sources }) => {
    const src = resolveSource(candles, str(params, "source", "close"), sources);
    const { volume } = ohlcv(candles);
    const o = maCross(src, volume, num(params, "shortLength", 9), num(params, "longLength", 21),
      str(params, "maType", "SMA") as GenericMaType);
    return { plots: { short: o.short, long: o.long, cross: o.cross } };
  },
};

const RIBBON = [
  { n: 1, len: 20, color: "#f6c309" },
  { n: 2, len: 50, color: "#fb9800" },
  { n: 3, len: 100, color: "#fb6500" },
  { n: 4, len: 200, color: "#f60c0c" },
] as const;

export const maRibbonStudy: NativeStudyDef = {
  id: "ma_ribbon",
  name: "Moving Average Ribbon",
  aliases: ["MA ribbon", "moving average ribbon", "ribbon", "4 moving averages"],
  category: "moving-average",
  overlay: true,
  description: "Four moving averages (20, 50, 100, 200) in one study, each with its own type.",
  inputs: RIBBON.flatMap((r) => [
    maTypeInput(`ma${r.n}Type`, `MA #${r.n} type`),
    int(`ma${r.n}Length`, `MA #${r.n} length`, r.len),
  ]),
  plots: RIBBON.map((r) => ({ id: `ma${r.n}`, title: `MA #${r.n}`, style: "line" as const, color: r.color })),
  precision: null,
  warmup: (p) => Math.max(...RIBBON.map((r) =>
    maWarmup(str(p, `ma${r.n}Type`, "SMA"), num(p, `ma${r.n}Length`, r.len)))),
  compute: ({ candles, params }) => {
    const { close, volume } = ohlcv(candles);
    const plots: Record<string, number[]> = {};
    for (const r of RIBBON) {
      const type = str(params, `ma${r.n}Type`, "SMA") as GenericMaType;
      plots[`ma${r.n}`] = genericMa(type, close, num(params, `ma${r.n}Length`, r.len), volume);
    }
    return { plots };
  },
};

export const medianStudy: NativeStudyDef = {
  id: "median",
  name: "Median",
  aliases: ["median", "rolling median", "median bands"],
  category: "moving-average",
  overlay: true,
  description: "The rolling median of price, its EMA, and ATR bands around it.",
  inputs: [
    { kind: "source", key: "source", title: "Source", defval: "hl2" },
    int("length", "Median length", 3),
    int("atrLength", "ATR length", 14),
    { kind: "number", key: "atrMult", title: "ATR multiplier", defval: 2, min: 0, max: 50, step: 0.1, integer: false },
  ],
  plots: [
    { id: "median", title: "Median", style: "line", color: ACCENT, width: 2 },
    { id: "ema", title: "Median EMA", style: "line", color: AMBER },
    { id: "upper", title: "Upper band", style: "line", color: MUTED },
    { id: "lower", title: "Lower band", style: "line", color: MUTED },
  ],
  fills: [{ id: "band", firstPlotId: "upper", secondPlotId: "lower", color: "rgba(79,140,255,0.06)" }],
  precision: null,
  // The ATR is read from the bars, so a study source would mix two series.
  acceptsStudySource: false,
  warmup: (p) => Math.max(num(p, "length", 3) * 20, num(p, "atrLength", 14) * 20),
  compute: ({ candles, params, sources }) => {
    const { high, low, close } = ohlcv(candles);
    const m = medianBands(resolveSource(candles, str(params, "source", "hl2"), sources),
      high, low, close, num(params, "length", 3), num(params, "atrLength", 14), num(params, "atrMult", 2));
    return { plots: { median: m.median, ema: m.ema, upper: m.upper, lower: m.lower } };
  },
};

/** Every TA-06 study, in the order the browser lists them within a category. */
export const TA06_STUDIES: readonly NativeStudyDef[] = [
  // volume
  netVolumeStudy, nviStudy, pviStudy, klingerStudy, pvoStudy,
  // trend / volatility
  trendStrengthStudy, relativeVolatilityStudy, bbTrendStudy, chopZoneStudy,
  // momentum
  pmoStudy, rciStudy, rciRibbonStudy, smiErgodicStudy, smiErgodicOscStudy, woodiesCciStudy,
  // overlays
  maCrossStudy, maRibbonStudy, medianStudy,
];
