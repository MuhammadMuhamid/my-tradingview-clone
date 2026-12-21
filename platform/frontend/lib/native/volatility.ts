"use client";
import { resolutionMs } from "@/lib/resolution";
/**
 * Volatility, channels, volume flow and the statistical chart tools.
 *
 * ── The statistical ones, and where they stop ──────────────────────────────
 *
 * Standard deviation, variance, z-score, percentile rank, regression slope,
 * R-squared and historical volatility are here because each is a legible LINE
 * about the instrument on screen: "how far from its own mean is this", "how
 * reliable is this trend", "how volatile has this been".
 *
 * Covariance, skewness, kurtosis, downside deviation, Sharpe, Sortino,
 * autocorrelation and return distributions are NOT here, and that is a
 * decision rather than an omission. They are either two-series or
 * whole-distribution concepts; forcing them onto a price chart would produce a
 * line in units nobody can read against a price axis, purely so a feature list
 * could claim them. The shared maths implements covariance because correlation
 * and beta are defined in terms of it; the rest belong to Research and the
 * Backtester, and the final report records that.
 */
import {
  accumulationDistribution, bollingerBandWidth, bollingerPercentB, chaikinMoneyFlow,
  chaikinOscillator, choppiness, donchian, easeOfMovement, hlc3, historicalVolatility,
  keltner, linregSlope, massIndex, mfi, percentileRank, priceVolumeTrend, rSquared, stdev,
  ulcerIndex, variance, volumeFlowIndicator, volumeOscillator, zscore,
  type GenericMaType,
} from "@/lib/ta/core";
import type { NativeStudyDef } from "@/lib/native/registry";
import {
  ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, bool, lengthInput, num, ohlcv,
  resolveSource, sourceInput, str, zeroLevel, MA_TYPE_OPTIONS,
} from "@/lib/native/shared";

// ── volatility and channels ────────────────────────────────────────────────

export const bbPercentBStudy: NativeStudyDef = {
  id: "bbpercent",
  name: "Bollinger Bands %b",
  aliases: ["%B", "percent b", "bollinger bands %b", "bollinger %b"],
  category: "volatility",
  overlay: false,
  description: "Where price sits across the Bollinger band: 0 at the lower, 1 at the upper.",
  inputs: [
    lengthInput(20),
    { kind: "number", key: "mult", title: "Std dev", defval: 2, min: 0.001, max: 50, integer: false, step: 0.1 },
    sourceInput,
  ],
  plots: [{ id: "b", title: "%B", style: "line", color: ACCENT, width: 2 }],
  levels: [
    { id: "upper", title: "1", value: 1, color: MUTED, dashed: true },
    { id: "mid", title: "0.5", value: 0.5, color: MUTED, dashed: true },
    { id: "lower", title: "0", value: 0, color: MUTED, dashed: true },
  ],
  precision: 4,
  warmup: (p) => num(p, "length", 20) * 4,
  compute: ({ candles, params, sources }) => ({
    plots: {
      b: bollingerPercentB(
        resolveSource(candles, str(params, "source", "close"), sources),
        num(params, "length", 20), num(params, "mult", 2)),
    },
  }),
};

export const bbWidthStudy: NativeStudyDef = {
  id: "bbwidth",
  name: "Bollinger BandWidth",
  aliases: ["BBW", "band width", "squeeze", "bollinger bandwidth", "bollinger band width"],
  category: "volatility",
  overlay: false,
  description: "Band width as a percentage of the basis — a squeeze reads as a trough.",
  inputs: [
    lengthInput(20),
    { kind: "number", key: "mult", title: "Std dev", defval: 2, min: 0.001, max: 50, integer: false, step: 0.1 },
    sourceInput,
  ],
  plots: [{ id: "w", title: "Width", style: "line", color: VIOLET, width: 2 }],
  precision: 4,
  warmup: (p) => num(p, "length", 20) * 4,
  compute: ({ candles, params, sources }) => ({
    plots: {
      w: bollingerBandWidth(
        resolveSource(candles, str(params, "source", "close"), sources),
        num(params, "length", 20), num(params, "mult", 2)),
    },
  }),
};

export const keltnerStudy: NativeStudyDef = {
  id: "keltner",
  name: "Keltner Channels",
  aliases: ["keltner", "KC"],
  category: "volatility",
  overlay: true,
  description: "An EMA with ATR envelopes — volatility bands that do not breathe with outliers.",
  inputs: [
    lengthInput(20),
    { kind: "number", key: "mult", title: "Multiplier", defval: 2, min: 0.001, max: 50, integer: false, step: 0.1 },
    { kind: "number", key: "atrLength", title: "ATR length", defval: 10, min: 1, max: 1000, integer: true },
  ],
  plots: [
    { id: "upper", title: "Upper", style: "line", color: ACCENT },
    { id: "basis", title: "Basis", style: "line", color: AMBER },
    { id: "lower", title: "Lower", style: "line", color: ACCENT },
  ],
  fills: [{ id: "band", firstPlotId: "upper", secondPlotId: "lower", color: "rgba(79,140,255,0.06)" }],
  precision: null,
  warmup: (p) => Math.max(num(p, "length", 20), num(p, "atrLength", 10)) * 20,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const k = keltner(
      high, low, close,
      num(params, "length", 20), num(params, "mult", 2), num(params, "atrLength", 10));
    return { plots: { upper: k.upper, basis: k.middle, lower: k.lower } };
  },
};

export const donchianStudy: NativeStudyDef = {
  id: "donchian",
  name: "Donchian Channels",
  aliases: ["donchian", "price channel", "DC"],
  category: "volatility",
  overlay: true,
  description: "The highest high and lowest low of the window, with their midpoint.",
  inputs: [lengthInput(20)],
  plots: [
    { id: "upper", title: "Upper", style: "line", color: UP },
    { id: "basis", title: "Basis", style: "line", color: MUTED, hiddenByDefault: true },
    { id: "lower", title: "Lower", style: "line", color: DOWN },
  ],
  fills: [{ id: "band", firstPlotId: "upper", secondPlotId: "lower", color: "rgba(139,147,167,0.06)" }],
  precision: null,
  warmup: (p) => num(p, "length", 20) * 2,
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    const d = donchian(high, low, num(params, "length", 20));
    return { plots: { upper: d.upper, basis: d.middle, lower: d.lower } };
  },
};

/**
 * Annualised close-to-close volatility, on the reference's convention.
 *
 * The annualisation factor is derived from the chart's own interval rather
 * than being an input, because it is a property of the TIMEFRAME and not a
 * preference. TVP8 changed WHICH derivation: see `historicalVolatility` in
 * `lib/ta/core.ts`. The default length moved 20 → 10 for the same reason.
 */
export const historicalVolatilityStudy: NativeStudyDef = {
  id: "hv",
  name: "Historical Volatility",
  aliases: ["HV", "volatility", "realised volatility"],
  category: "statistics",
  overlay: false,
  description: "Annualised close-to-close volatility, in percent.",
  inputs: [lengthInput(10)],
  plots: [{ id: "hv", title: "HV", style: "line", color: AMBER, width: 2 }],
  precision: 2,
  warmup: (p) => num(p, "length", 10) * 3,
  compute: ({ candles, params, interval }) => {
    const { close } = ohlcv(candles);
    /*
     * TVP8: the reference's annualisation, not a true one.
     *
     *     annual = 365
     *     per    = intraday or 1d ? 1 : 7
     *     hv     = 100 * stdev(log(close/close[1]), length) * sqrt(annual/per)
     *
     * This used to divide a year by the bar size — defensible, and 2.45x the
     * reference's number on 4h, 38x on 1m. A study whose entire purpose is to
     * be read against the same study elsewhere has to agree with it.
     */
    const weekOrLonger = resolutionMs(interval) > 24 * 60 * 60 * 1000;
    const annualFactor = 365 / (weekOrLonger ? 7 : 1);
    return { plots: { hv: historicalVolatility(close, num(params, "length", 10), annualFactor) } };
  },
};

export const choppinessStudy: NativeStudyDef = {
  id: "chop",
  name: "Choppiness Index",
  aliases: ["CHOP", "choppiness"],
  category: "volatility",
  overlay: false,
  description: "Ground covered against distance travelled — high is chop, low is trend.",
  inputs: [lengthInput(14)],
  plots: [{ id: "chop", title: "CHOP", style: "line", color: VIOLET, width: 2 }],
  levels: [
    { id: "upper", title: "61.8", value: 61.8, color: MUTED, dashed: true },
    { id: "lower", title: "38.2", value: 38.2, color: MUTED, dashed: true },
  ],
  precision: 2,
  warmup: (p) => num(p, "length", 14) * 3,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    return { plots: { chop: choppiness(high, low, close, num(params, "length", 14)) } };
  },
};

// ── volume and flow ────────────────────────────────────────────────────────

export const mfiStudy: NativeStudyDef = {
  id: "mfi",
  name: "Money Flow Index",
  aliases: ["MFI", "money flow", "money flow index"],
  category: "volume",
  overlay: false,
  description: "RSI weighted by volume — a 0–100 read on money moving in or out.",
  inputs: [lengthInput(14)],
  plots: [{ id: "mfi", title: "MFI", style: "line", color: ACCENT, width: 2 }],
  levels: [
    { id: "upper", title: "80", value: 80, color: MUTED, dashed: true },
    { id: "lower", title: "20", value: 20, color: MUTED, dashed: true },
  ],
  precision: 2,
  warmup: (p) => num(p, "length", 14) * 3,
  compute: ({ candles, params }) => {
    const { high, low, close, volume } = ohlcv(candles);
    return { plots: { mfi: mfi(hlc3(high, low, close), volume, num(params, "length", 14)) } };
  },
};

export const cmfStudy: NativeStudyDef = {
  id: "cmf",
  name: "Chaikin Money Flow",
  aliases: ["CMF"],
  category: "volume",
  overlay: false,
  description: "Where each bar closed within its range, weighted by volume and averaged.",
  inputs: [lengthInput(20)],
  plots: [{ id: "cmf", title: "CMF", style: "line", color: VIOLET, width: 2 }],
  levels: [zeroLevel],
  precision: 4,
  warmup: (p) => num(p, "length", 20) * 2,
  compute: ({ candles, params }) => {
    const { high, low, close, volume } = ohlcv(candles);
    return {
      plots: { cmf: chaikinMoneyFlow(high, low, close, volume, num(params, "length", 20)) },
    };
  },
};

export const adStudy: NativeStudyDef = {
  id: "ad",
  name: "Accumulation/Distribution",
  aliases: ["A/D", "accumulation", "distribution", "accumulation distribution", "accumulation / distribution", "ADL", "accumulation/distribution line"],
  category: "volume",
  overlay: false,
  description: "The money-flow multiplier, accumulated bar by bar.",
  inputs: [],
  plots: [{ id: "ad", title: "A/D", style: "line", color: ACCENT, width: 2 }],
  precision: 0,
  // A running total from the first bar; a window would start it elsewhere.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles }) => {
    const { high, low, close, volume } = ohlcv(candles);
    return { plots: { ad: accumulationDistribution(high, low, close, volume) } };
  },
};

export const volumeOscStudy: NativeStudyDef = {
  id: "volosc",
  name: "Volume Oscillator",
  aliases: ["volume oscillator", "vol osc"],
  category: "volume",
  overlay: false,
  description: "The spread between a fast and a slow volume average, in percent.",
  inputs: [
    { kind: "number", key: "fast", title: "Fast", defval: 5, min: 1, max: 1000, integer: true },
    { kind: "number", key: "slow", title: "Slow", defval: 10, min: 1, max: 2000, integer: true },
  ],
  plots: [{ id: "osc", title: "Volume Osc", style: "line", color: AMBER, width: 2 }],
  levels: [zeroLevel],
  precision: 2,
  warmup: (p) => num(p, "slow", 10) * 20,
  compute: ({ candles, params }) => {
    const { volume } = ohlcv(candles);
    return {
      plots: { osc: volumeOscillator(volume, num(params, "fast", 5), num(params, "slow", 10)) },
    };
  },
};

export const pvtStudy: NativeStudyDef = {
  id: "pvt",
  name: "Price Volume Trend",
  aliases: ["price-volume trend", "PVT"],
  category: "volume",
  overlay: false,
  description: "OBV weighted by the SIZE of each move rather than only its sign.",
  inputs: [],
  plots: [{ id: "pvt", title: "PVT", style: "line", color: UP, width: 2 }],
  precision: 0,
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles }) => {
    const { close, volume } = ohlcv(candles);
    return { plots: { pvt: priceVolumeTrend(close, volume) } };
  },
};

export const vfiStudy: NativeStudyDef = {
  id: "vfi",
  name: "Volume Flow Indicator",
  aliases: ["VFI", "LazyBear VFI", "Volume Flow Indicator [LazyBear]"],
  category: "volume",
  overlay: false,
  description: "LazyBear's VFI: cutoff-filtered, volume-capped money flow, with its EMA signal line.",
  // The reference script's inputs and defaults (platform/indicators2.rtf).
  inputs: [
    { kind: "number", key: "length", title: "VFI length", defval: 130, min: 2, max: 2000, integer: true },
    { kind: "number", key: "coef", title: "Coef", defval: 0.2, min: 0.01, max: 10, integer: false, step: 0.05 },
    { kind: "number", key: "volumeCoef", title: "Max. vol. cutoff", defval: 2.5, min: 0.1, max: 20, integer: false, step: 0.1 },
    { kind: "number", key: "signalLength", title: "Signal length", defval: 5, min: 1, max: 500, integer: true },
    { kind: "boolean", key: "smoothVFI", title: "Smooth VFI", defval: false },
  ],
  plots: [
    { id: "vfi", title: "VFI", style: "line", color: "#4caf50", width: 2 },
    { id: "vfima", title: "EMA of VFI", style: "line", color: "#ff9800", width: 1 },
  ],
  levels: [zeroLevel],
  precision: 4,
  warmup: (p) => num(p, "length", 130) * 3 + num(p, "signalLength", 5) * 20,
  compute: ({ candles, params }) => {
    const { high, low, close, volume } = ohlcv(candles);
    const out = volumeFlowIndicator(
      high, low, close, volume,
      num(params, "length", 130), num(params, "coef", 0.2), num(params, "volumeCoef", 2.5),
      num(params, "signalLength", 5), bool(params, "smoothVFI", false));
    return { plots: { vfi: out.vfi, vfima: out.vfima } };
  },
};

// ── statistical chart tools ────────────────────────────────────────────────

/**
 * Standard deviation, with variance as a style option rather than a second
 * study.
 *
 * They are the same measurement squared, so two entries would be two ways to
 * read one line and would invite the reader to compare them as if they were
 * independent. `variance` is exactly `stdev²` here by construction — the
 * shared maths derives one from the other.
 */
export const stdevStudy: NativeStudyDef = {
  id: "stdev",
  name: "Standard Deviation",
  aliases: ["stdev", "variance", "sigma"],
  category: "statistics",
  overlay: false,
  description: "Rolling dispersion of the source, or its square as variance.",
  inputs: [
    lengthInput(20),
    {
      kind: "select", key: "output", title: "Output", defval: "stdev",
      options: [
        { value: "stdev", label: "Standard deviation" },
        { value: "variance", label: "Variance" },
      ],
    },
    sourceInput,
  ],
  plots: [{ id: "value", title: "Std dev", style: "line", color: VIOLET, width: 2 }],
  precision: null,
  warmup: (p) => num(p, "length", 20) * 2,
  compute: ({ candles, params, sources }) => {
    const src = resolveSource(candles, str(params, "source", "close"), sources);
    const len = num(params, "length", 20);
    return {
      plots: {
        value: str(params, "output", "stdev") === "variance"
          ? variance(src, len) : stdev(src, len),
      },
    };
  },
};

export const zScoreStudy: NativeStudyDef = {
  id: "zscore",
  name: "Z-Score",
  aliases: ["z-score", "zscore", "standard score"],
  category: "statistics",
  overlay: false,
  description: "How many standard deviations the source is from its own rolling mean.",
  inputs: [lengthInput(20), sourceInput],
  plots: [{ id: "z", title: "Z-Score", style: "line", color: ACCENT, width: 2 }],
  levels: [
    { id: "upper", title: "2", value: 2, color: MUTED, dashed: true },
    { id: "zero", title: "0", value: 0, color: MUTED, dashed: true },
    { id: "lower", title: "-2", value: -2, color: MUTED, dashed: true },
  ],
  precision: 4,
  warmup: (p) => num(p, "length", 20) * 2,
  compute: ({ candles, params, sources }) => ({
    plots: {
      z: zscore(resolveSource(candles, str(params, "source", "close"), sources), num(params, "length", 20)),
    },
  }),
};

export const percentileStudy: NativeStudyDef = {
  id: "percentile",
  name: "Percentile Rank",
  aliases: ["percentile", "rank"],
  category: "statistics",
  overlay: false,
  description: "Where the current value sits within its own window, as a percentage.",
  inputs: [lengthInput(100), sourceInput],
  plots: [{ id: "pr", title: "Percentile", style: "line", color: AMBER, width: 2 }],
  levels: [
    { id: "upper", title: "80", value: 80, color: MUTED, dashed: true },
    { id: "mid", title: "50", value: 50, color: MUTED, dashed: true },
    { id: "lower", title: "20", value: 20, color: MUTED, dashed: true },
  ],
  precision: 2,
  warmup: (p) => num(p, "length", 100) * 2,
  compute: ({ candles, params, sources }) => ({
    plots: {
      pr: percentileRank(
        resolveSource(candles, str(params, "source", "close"), sources), num(params, "length", 100)),
    },
  }),
};

export const slopeStudy: NativeStudyDef = {
  id: "linregslope",
  name: "Linear Regression Slope",
  aliases: ["slope", "regression slope"],
  category: "statistics",
  overlay: false,
  description: "The gradient of the rolling least-squares fit, in source units per bar.",
  inputs: [lengthInput(100), sourceInput],
  plots: [{ id: "slope", title: "Slope", style: "line", color: VIOLET, width: 2 }],
  levels: [zeroLevel],
  precision: null,
  warmup: (p) => num(p, "length", 100) * 2,
  compute: ({ candles, params, sources }) => ({
    plots: {
      slope: linregSlope(
        resolveSource(candles, str(params, "source", "close"), sources), num(params, "length", 100)),
    },
  }),
};

/**
 * R-squared.
 *
 * A flat window has no fit to score, so the value is `na` there rather than 1.
 * Reporting a perfect fit at the moment there is no trend is exactly backwards
 * from what the reader would conclude.
 */
export const rSquaredStudy: NativeStudyDef = {
  id: "rsquared",
  name: "R-Squared",
  aliases: ["r2", "r-squared", "fit quality"],
  category: "statistics",
  overlay: false,
  description: "How well the rolling straight-line fit explains the window, 0 to 1.",
  inputs: [lengthInput(100), sourceInput],
  plots: [{ id: "r2", title: "R²", style: "line", color: ACCENT, width: 2 }],
  levels: [
    { id: "strong", title: "0.8", value: 0.8, color: MUTED, dashed: true },
    { id: "weak", title: "0.2", value: 0.2, color: MUTED, dashed: true },
  ],
  precision: 4,
  warmup: (p) => num(p, "length", 100) * 2,
  compute: ({ candles, params, sources }) => ({
    plots: {
      r2: rSquared(
        resolveSource(candles, str(params, "source", "close"), sources), num(params, "length", 100)),
    },
  }),
};

// ── TA-01 additions ─────────────────────────────────────────────────────────
//
// Reference vectors for every study below: `tests/fixtures/ta01/<id>.json`,
// checked by `tests/ta01ReferenceVectors.test.ts`.

export const ulcerStudy: NativeStudyDef = {
  id: "ulcer",
  name: "Ulcer Index",
  aliases: ["UI", "ulcer", "drawdown"],
  category: "volatility",
  overlay: false,
  description: "The depth and duration of drawdowns from the recent high, in percent.",
  inputs: [lengthInput(14), sourceInput],
  plots: [{ id: "ui", title: "Ulcer Index", style: "line", color: DOWN, width: 2 }],
  precision: 2,
  warmup: (p) => num(p, "length", 14) * 3,
  compute: ({ candles, params, sources }) => ({
    plots: {
      ui: ulcerIndex(
        resolveSource(candles, str(params, "source", "close"), sources), num(params, "length", 14)),
    },
  }),
};

export const massIndexStudy: NativeStudyDef = {
  id: "mass_index",
  name: "Mass Index",
  aliases: ["mass", "dorsey", "range expansion"],
  category: "volatility",
  overlay: false,
  description: "A sum of the ratio of two smoothings of the bar range; bulges flag reversals.",
  inputs: [
    lengthInput(10, "Sum length"),
    { kind: "number", key: "emaLength", title: "EMA length", defval: 9, min: 1, max: 500, integer: true },
  ],
  plots: [{ id: "mi", title: "Mass Index", style: "line", color: ACCENT, width: 2 }],
  precision: 3,
  warmup: (p) => num(p, "length", 10) + num(p, "emaLength", 9) * 40,
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    return { plots: { mi: massIndex(high, low, num(params, "length", 10), num(params, "emaLength", 9)) } };
  },
};

export const chaikinOscStudy: NativeStudyDef = {
  id: "chaikin_osc",
  name: "Chaikin Oscillator",
  aliases: ["chaikin osc", "chaikin oscillator", "ADL oscillator"],
  category: "volume",
  overlay: false,
  description: "The momentum of accumulation/distribution: a fast EMA of it minus a slow one.",
  inputs: [
    { kind: "number", key: "fast", title: "Fast length", defval: 3, min: 1, max: 500, integer: true },
    { kind: "number", key: "slow", title: "Slow length", defval: 10, min: 1, max: 1000, integer: true },
  ],
  plots: [{ id: "osc", title: "Chaikin Osc", style: "line", color: DOWN, width: 2 }],
  levels: [zeroLevel],
  precision: null,
  // The A/D line accumulates from the first bar, but the oscillator is an EMA
  // difference, so the constant it starts from cancels: bounded, not path-dependent.
  warmup: (p) => Math.max(num(p, "fast", 3), num(p, "slow", 10)) * 20,
  compute: ({ candles, params }) => {
    const { high, low, close, volume } = ohlcv(candles);
    return {
      plots: {
        osc: chaikinOscillator(high, low, close, volume, num(params, "fast", 3), num(params, "slow", 10)),
      },
    };
  },
};

export const eomStudy: NativeStudyDef = {
  id: "eom",
  name: "Ease of Movement",
  aliases: ["EOM", "EMV", "ease of movement", "arms"],
  category: "volume",
  overlay: false,
  description: "How far the midpoint moved per unit of volume, averaged.",
  inputs: [
    lengthInput(14),
    { kind: "number", key: "divisor", title: "Divisor", defval: 10000, min: 1, max: 1e12, integer: true },
  ],
  plots: [{ id: "eom", title: "EOM", style: "line", color: UP, width: 2 }],
  levels: [zeroLevel],
  precision: null,
  warmup: (p) => (num(p, "length", 14) + 1) * 2,
  compute: ({ candles, params }) => {
    const { high, low, volume } = ohlcv(candles);
    return {
      plots: {
        eom: easeOfMovement(high, low, volume, num(params, "length", 14), num(params, "divisor", 10000)),
      },
    };
  },
};

export const VOLATILITY_STUDIES: readonly NativeStudyDef[] = [
  bbPercentBStudy, bbWidthStudy, keltnerStudy, donchianStudy, choppinessStudy,
  ulcerStudy, massIndexStudy,
];

export const VOLUME_STUDIES: readonly NativeStudyDef[] = [
  mfiStudy, cmfStudy, adStudy, volumeOscStudy, pvtStudy, vfiStudy,
  chaikinOscStudy, eomStudy,
];

export const STATISTICS_STUDIES: readonly NativeStudyDef[] = [
  stdevStudy, zScoreStudy, percentileStudy, slopeStudy, rSquaredStudy,
  historicalVolatilityStudy,
];

export { bool, MA_TYPE_OPTIONS };
export type { GenericMaType };
