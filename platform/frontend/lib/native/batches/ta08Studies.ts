"use client";
/**
 * TA-08: more studies by reuse. The maths, with its sources and licences, is
 * `lib/ta/batches/ta08`; reference vectors for every study here are in
 * `tests/fixtures/ta08/` (TA-Lib, pandas-ta-classic, numpy, or OpenAlgo's MIT
 * JavaScript) and checked by `tests/ta08ReferenceVectors.test.ts`.
 *
 * Frontend-only, as TA-04…07's batches are.
 */
import type { NativeParams, NativeStudyDef } from "@/lib/native/registry";
import {
  ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, num, ohlcv, resolveSource, sourceInput, str, zeroLevel,
} from "@/lib/native/shared";
import {
  adaptivePriceZone, bias, bullBearIndex, coralTrend, cyberCycle, decycler, ehlersHighPass, gatorOscillator,
  laguerreFilter, reflexTrendflex, relativeVolume, standardErrorBands, swingIndex, ttmTrend, ultimateSmoother,
  volumeRoc, vossPredictor,
} from "@/lib/ta/batches/ta08";

const int = (key: string, title: string, defval: number, min = 1, max = 2000) =>
  ({ kind: "number", key, title, defval, min, max, integer: true } as const);
const dec = (key: string, title: string, defval: number, min: number, max: number, step: number) =>
  ({ kind: "number", key, title, defval, min, max, step, integer: false } as const);
const level = (id: string, value: number, color = MUTED) =>
  ({ id, title: String(value), value, color, dashed: true });

type Input = Parameters<NativeStudyDef["compute"]>[0];
const src = (i: Input) => resolveSource(i.candles, str(i.params, "source", "close"), i.sources);
const p = (params: NativeParams, key: string, fallback: number) => num(params, key, fallback);

/** Up when rising, down when falling: for a line whose slope is the signal. */
const slopeColors = (xs: number[]) =>
  xs.map((v, i) => (Number.isNaN(v) ? null : i > 0 && v < xs[i - 1]! ? DOWN : UP));

// ── momentum ────────────────────────────────────────────────────────────────

export const asiStudy: NativeStudyDef = {
  id: "asi",
  name: "Accumulative Swing Index",
  aliases: ["ASI", "swing index", "Wilder ASI", "accumulation swing index", "SI"],
  category: "momentum",
  overlay: false,
  description: "Wilder's running total of each bar's swing, built from opens, highs, lows and closes. "
    + "Its scale is 1/T (the limit move), so read the shape and the sign, not the number.",
  inputs: [{
    ...dec("limitMove", "Limit move (T)", 3, 0.001, 1_000_000, 0.001),
    tooltip: "Wilder's T: the largest move a market may make in one session, in price units. "
      + "Every Swing Index is divided by T, so with the default 3 (TA-Lib's and OpenAlgo's) a $100,000 coin "
      + "shows values in the thousands. Set T to about a typical day's range to get Wilder's ±100 scale. "
      + "The line's shape and its signs do not depend on T.",
  }],
  plots: [
    { id: "asi", title: "ASI", style: "line", color: ACCENT, width: 2 },
    { id: "si", title: "Swing Index", style: "histogram", color: MUTED, hiddenByDefault: true },
  ],
  levels: [zeroLevel],
  precision: 2,
  // A running sum from the first bar: a window would start it at another zero.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params }) => {
    const { open, high, low, close } = ohlcv(candles);
    const r = swingIndex(open, high, low, close, p(params, "limitMove", 3));
    return { plots: { asi: r.asi, si: r.si } };
  },
};

export const biasStudy: NativeStudyDef = {
  id: "bias",
  name: "BIAS",
  aliases: ["BIAS", "disparity index", "disparity", "bias ratio", "乖离率"],
  category: "momentum",
  overlay: false,
  description: "How far price is from its simple average, in percent.",
  inputs: [int("length", "Length", 26), sourceInput],
  plots: [{ id: "bias", title: "BIAS", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: 2,
  warmup: (q) => p(q, "length", 26),
  compute: (i) => ({ plots: { bias: bias(src(i), p(i.params, "length", 26)) } }),
};

export const gatorStudy: NativeStudyDef = {
  id: "gator",
  name: "Gator Oscillator",
  aliases: ["Gator", "Bill Williams gator", "gator oscillator"],
  category: "momentum",
  overlay: false,
  description: "Bill Williams' Alligator as two histograms: jaw–teeth gap above zero, teeth–lips below.",
  inputs: [
    int("jawLength", "Jaw length", 13), int("jawShift", "Jaw offset", 8, 0, 500),
    int("teethLength", "Teeth length", 8), int("teethShift", "Teeth offset", 5, 0, 500),
    int("lipsLength", "Lips length", 5), int("lipsShift", "Lips offset", 3, 0, 500),
  ],
  plots: [
    { id: "upper", title: "Upper", style: "histogram", color: UP },
    { id: "lower", title: "Lower", style: "histogram", color: DOWN },
  ],
  levels: [zeroLevel],
  precision: null,
  warmup: (q) => Math.max(p(q, "jawLength", 13), p(q, "teethLength", 8), p(q, "lipsLength", 5)) * 20
    + p(q, "jawShift", 8) + p(q, "teethShift", 5) + p(q, "lipsShift", 3),
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    const g = gatorOscillator(high, low, p(params, "jawLength", 13), p(params, "jawShift", 8),
      p(params, "teethLength", 8), p(params, "teethShift", 5), p(params, "lipsLength", 5), p(params, "lipsShift", 3));
    // Williams: a bar is green when its gap widened, red when it narrowed.
    const widening = (xs: number[]) => xs.map((v, i) => (Number.isNaN(v) ? null
      : i > 0 && Math.abs(v) < Math.abs(xs[i - 1]!) ? DOWN : UP));
    return {
      plots: { upper: g.upper, lower: g.lower },
      colors: { upper: widening(g.upper), lower: widening(g.lower) },
      plotOffsets: { upper: g.upperOffset, lower: g.lowerOffset },
    };
  },
};

// ── trend ───────────────────────────────────────────────────────────────────

export const ttmTrendStudy: NativeStudyDef = {
  id: "ttm_trend",
  name: "TTM Trend",
  aliases: ["TTM trend", "John Carter trend", "TTM"],
  category: "trend",
  overlay: false,
  description: "+1 (green) when the close is above the average HL2 of the previous bars, −1 (red) below.",
  inputs: [int("length", "Length", 6)],
  plots: [{ id: "trend", title: "Trend", style: "columns", color: UP, notASource: true }],
  levels: [zeroLevel],
  precision: 0,
  warmup: (q) => p(q, "length", 6) + 1,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const t = ttmTrend(high, low, close, p(params, "length", 6));
    return { plots: { trend: t }, colors: { trend: t.map((v) => (Number.isNaN(v) ? null : v > 0 ? UP : DOWN)) } };
  },
};

export const coralTrendStudy: NativeStudyDef = {
  id: "coral_trend",
  name: "Coral Trend",
  aliases: ["Coral", "coral trend indicator", "LazyBear coral"],
  category: "trend",
  overlay: true,
  description: "A smooth, low-lag trend line from six cascaded EMAs; green while rising, red while falling.",
  inputs: [int("length", "Smoothing period", 21), dec("cd", "Constant D", 0.4, 0, 1, 0.01), sourceInput],
  plots: [{ id: "coral", title: "Coral", style: "line", color: ACCENT, width: 2 }],
  precision: null,
  warmup: (q) => Math.ceil(p(q, "length", 21) * 20),
  compute: (i) => {
    const c = coralTrend(src(i), p(i.params, "length", 21), p(i.params, "cd", 0.4));
    return { plots: { coral: c }, colors: { coral: slopeColors(c) } };
  },
};

// ── moving averages and filters ─────────────────────────────────────────────

export const bbiStudy: NativeStudyDef = {
  id: "bbi",
  name: "Bull and Bear Index",
  aliases: ["BBI", "bull bear index", "多空指标", "multi-average"],
  category: "moving-average",
  overlay: true,
  description: "The mean of four simple averages (3, 6, 12, 24): one line for short to medium trend.",
  inputs: [int("p1", "Length 1", 3), int("p2", "Length 2", 6), int("p3", "Length 3", 12), int("p4", "Length 4", 24), sourceInput],
  plots: [{ id: "bbi", title: "BBI", style: "line", color: AMBER, width: 2 }],
  precision: null,
  warmup: (q) => Math.max(p(q, "p1", 3), p(q, "p2", 6), p(q, "p3", 12), p(q, "p4", 24)),
  compute: (i) => ({
    plots: { bbi: bullBearIndex(src(i), p(i.params, "p1", 3), p(i.params, "p2", 6), p(i.params, "p3", 12), p(i.params, "p4", 24)) },
  }),
};

export const decyclerStudy: NativeStudyDef = {
  id: "decycler",
  name: "Ehlers Decycler",
  aliases: ["decycler", "Ehlers decycler", "simple decycler"],
  category: "moving-average",
  overlay: true,
  description: "Price minus its high-pass: the trend with cycles shorter than the period removed, almost without lag.",
  inputs: [int("period", "High-pass period", 60, 2), sourceInput],
  plots: [{ id: "decycler", title: "Decycler", style: "line", color: VIOLET, width: 2 }],
  precision: null,
  warmup: (q) => p(q, "period", 60) * 12,
  compute: (i) => ({ plots: { decycler: decycler(src(i), p(i.params, "period", 60)) } }),
};

export const ultimateSmootherStudy: NativeStudyDef = {
  id: "ultimate_smoother",
  name: "Ehlers Ultimate Smoother",
  aliases: ["ultimate smoother", "Ehlers US", "USF"],
  category: "moving-average",
  overlay: true,
  description: "Ehlers' 2024 smoother: price minus a high-pass, so it is smooth with no lag in the pass band.",
  inputs: [int("length", "Length", 20, 2), sourceInput],
  plots: [{ id: "us", title: "US", style: "line", color: AMBER, width: 2 }],
  precision: null,
  warmup: (q) => p(q, "length", 20) * 12 + 3,
  compute: (i) => ({ plots: { us: ultimateSmoother(src(i), p(i.params, "length", 20)) } }),
};

export const laguerreFilterStudy: NativeStudyDef = {
  id: "laguerre_filter",
  name: "Ehlers Laguerre Filter",
  aliases: ["Laguerre filter", "Laguerre average", "Laguerre MA"],
  category: "moving-average",
  overlay: true,
  description: "A four-stage Laguerre average: one damping factor (gamma) sets smoothness against lag.",
  inputs: [dec("gamma", "Gamma", 0.8, 0, 0.99, 0.01), sourceInput],
  plots: [{ id: "laguerre", title: "Laguerre", style: "line", color: VIOLET, width: 2 }],
  precision: null,
  // The slowest stage decays by gamma per bar: 0.99 needs ~2 500 bars for 1e-9.
  warmup: (q) => Math.ceil(Math.log(1e-10) / Math.log(Math.min(0.99, Math.max(0.01, p(q, "gamma", 0.8))))) * 2 + 10,
  compute: (i) => ({ plots: { laguerre: laguerreFilter(src(i), p(i.params, "gamma", 0.8)) } }),
};

// ── volatility ──────────────────────────────────────────────────────────────

export const apzStudy: NativeStudyDef = {
  id: "apz",
  name: "Adaptive Price Zone",
  aliases: ["APZ", "adaptive price zone", "Leibfarth APZ"],
  category: "volatility",
  overlay: true,
  description: "Leibfarth's bands: a fast double EMA of price, widened by a double EMA of the bar range.",
  inputs: [int("length", "Length", 20, 2), dec("bandPct", "Band width", 2, 0.1, 20, 0.1), sourceInput],
  plots: [
    { id: "upper", title: "Upper", style: "line", color: DOWN },
    { id: "middle", title: "Middle", style: "line", color: MUTED, hiddenByDefault: true },
    { id: "lower", title: "Lower", style: "line", color: UP },
  ],
  fills: [{ id: "band", firstPlotId: "upper", secondPlotId: "lower", color: "#4f8cff14" }],
  precision: null,
  // Reads high and low as well as the source.
  acceptsStudySource: false,
  warmup: (q) => Math.ceil(Math.sqrt(p(q, "length", 20)) * 40),
  compute: (i) => {
    const { high, low } = ohlcv(i.candles);
    const z = adaptivePriceZone(src(i), high, low, p(i.params, "length", 20), p(i.params, "bandPct", 2));
    return { plots: { upper: z.upper, middle: z.middle, lower: z.lower } };
  },
};

export const standardErrorBandsStudy: NativeStudyDef = {
  id: "standard_error_bands",
  name: "Standard Error Bands",
  aliases: ["SEB", "standard error", "standard error bands", "Andersen bands", "STDERR"],
  category: "volatility",
  overlay: true,
  description: "Linear regression ± its standard error, smoothed: tight in a clean trend, wide in noise.",
  inputs: [int("length", "Length", 21, 3), dec("mult", "Standard errors", 2, 0.1, 20, 0.1), int("smoothing", "Smoothing", 3), sourceInput],
  plots: [
    { id: "upper", title: "Upper", style: "line", color: DOWN },
    { id: "middle", title: "Regression", style: "line", color: ACCENT },
    { id: "lower", title: "Lower", style: "line", color: UP },
    { id: "stderr", title: "Standard error", style: "line", color: MUTED, hiddenByDefault: true },
  ],
  precision: null,
  warmup: (q) => p(q, "length", 21) + p(q, "smoothing", 3),
  compute: (i) => {
    const b = standardErrorBands(src(i), p(i.params, "length", 21), p(i.params, "mult", 2), p(i.params, "smoothing", 3));
    return { plots: { upper: b.upper, middle: b.middle, lower: b.lower, stderr: b.stderr } };
  },
};

// ── volume ──────────────────────────────────────────────────────────────────

export const relativeVolumeStudy: NativeStudyDef = {
  id: "relative_volume",
  // "(Prior Bars)" because TradingView's RVOL is Relative Volume at Time
  // (`rvol_at_time`), which compares the same time of day. A bare "RVOL" or
  // "relative volume" still finds that one first and this one second
  // (REVIEW-TA-08 L3).
  name: "Relative Volume (Prior Bars)",
  aliases: ["RVOL bars", "RVOL prior bars", "relative volume bars", "TA-Lib RVOL", "volume ratio"],
  category: "volume",
  overlay: false,
  description: "This bar's volume over the average of the bars just before it: 1 is normal, 2 is double. "
    + "For the same time of day, use Relative Volume at Time.",
  inputs: [int("length", "Length", 20)],
  plots: [{ id: "rvol", title: "RVOL", style: "columns", color: ACCENT }],
  levels: [level("one", 1), level("two", 2, AMBER)],
  precision: 2,
  warmup: (q) => p(q, "length", 20) + 1,
  compute: ({ candles, params }) => {
    const { volume } = ohlcv(candles);
    const r = relativeVolume(volume, p(params, "length", 20));
    return { plots: { rvol: r }, colors: { rvol: r.map((v) => (Number.isNaN(v) ? null : v >= 2 ? AMBER : v >= 1 ? ACCENT : MUTED)) } };
  },
};

export const volumeRocStudy: NativeStudyDef = {
  id: "volume_roc",
  name: "Volume Rate of Change",
  aliases: ["VROC", "volume ROC", "volume rate of change"],
  category: "volume",
  overlay: false,
  description: "Percent change in volume over the length: surges in participation stand out.",
  inputs: [int("length", "Length", 12)],
  plots: [{ id: "vroc", title: "VROC", style: "histogram", color: ACCENT }],
  levels: [zeroLevel],
  precision: 2,
  warmup: (q) => p(q, "length", 12) + 1,
  compute: ({ candles, params }) => {
    const { volume } = ohlcv(candles);
    const r = volumeRoc(volume, p(params, "length", 12));
    return { plots: { vroc: r }, colors: { vroc: r.map((v) => (Number.isNaN(v) ? null : v >= 0 ? UP : DOWN)) } };
  },
};

// ── cycles ──────────────────────────────────────────────────────────────────

export const ehlersHighPassStudy: NativeStudyDef = {
  id: "ehlers_highpass",
  name: "Ehlers High-Pass Filter",
  aliases: ["high-pass", "high pass filter", "HPF", "SWAK high-pass", "detrend"],
  category: "cycles",
  overlay: false,
  description: "Price with its long cycles removed: what is left oscillates around zero.",
  inputs: [
    int("length", "Cut-off period", 20, 3),
    { kind: "select", key: "poles", title: "Poles", defval: "1", options: [{ value: "1", label: "1 (gentle)" }, { value: "2", label: "2 (sharp)" }] },
    sourceInput,
  ],
  plots: [{ id: "hp", title: "High-pass", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: null,
  warmup: (q) => p(q, "length", 20) * 12 + 10,
  compute: (i) => ({
    plots: { hp: ehlersHighPass(src(i), p(i.params, "length", 20), str(i.params, "poles", "1") === "2" ? 2 : 1) },
  }),
};

const flexStudy = (kind: "reflex" | "trendflex"): NativeStudyDef => ({
  id: kind,
  name: kind === "reflex" ? "Ehlers Reflex" : "Ehlers Trendflex",
  aliases: kind === "reflex" ? ["Reflex", "Ehlers reflex"] : ["Trendflex", "Ehlers trendflex", "trend flex"],
  category: "cycles",
  overlay: false,
  description: kind === "reflex"
    ? "Ehlers' cycle oscillator with almost no lag: swings around zero, ±1 a typical turn."
    : "Ehlers' trend oscillator: positive while the smoothed price rises over its recent past.",
  inputs: [int("length", "Length", 20, 2), sourceInput],
  plots: [{ id: kind, title: kind === "reflex" ? "Reflex" : "Trendflex", style: "line", color: kind === "reflex" ? VIOLET : ACCENT, width: 2 }],
  levels: [level("upper", 1), zeroLevel, level("lower", -1)],
  precision: 3,
  // The normaliser is an EMA of the square with alpha 0.04 (0.96 memory).
  warmup: (q) => 600 + p(q, "length", 20) * 12,
  compute: (i) => ({ plots: { [kind]: reflexTrendflex(src(i), p(i.params, "length", 20))[kind] } }),
});

export const reflexStudy = flexStudy("reflex");
export const trendflexStudy = flexStudy("trendflex");

export const cyberCycleStudy: NativeStudyDef = {
  id: "cyber_cycle",
  name: "Ehlers Cyber Cycle",
  aliases: ["Cyber Cycle", "Ehlers cyber cycle", "cybernetic cycle"],
  category: "cycles",
  overlay: false,
  description: "Ehlers' smoothed high-pass of price with a one-bar trigger: crossings mark cycle turns.",
  inputs: [dec("alpha", "Alpha", 0.07, 0.01, 0.99, 0.01), { ...sourceInput, defval: "hl2" }],
  plots: [
    { id: "cycle", title: "Cycle", style: "line", color: ACCENT, width: 2 },
    { id: "trigger", title: "Trigger", style: "line", color: AMBER },
  ],
  levels: [zeroLevel],
  precision: null,
  warmup: (q) => Math.ceil(Math.log(1e-10) / Math.log(1 - Math.min(0.99, Math.max(0.01, p(q, "alpha", 0.07))))) * 2 + 10,
  compute: (i) => {
    const r = cyberCycle(resolveSource(i.candles, str(i.params, "source", "hl2"), i.sources), p(i.params, "alpha", 0.07));
    return { plots: { cycle: r.cycle, trigger: r.trigger } };
  },
};

export const vossStudy: NativeStudyDef = {
  id: "voss",
  name: "Ehlers Voss Predictive Filter",
  aliases: ["Voss", "Voss predictor", "Ehlers Voss", "predictive filter"],
  category: "cycles",
  overlay: false,
  description: "A band-pass of price and Voss' predictor, which leads it by a few bars at cycle turns.",
  inputs: [int("period", "Period", 20, 3), int("predict", "Bars of prediction", 3, 1, 100), dec("bandwidth", "Bandwidth", 0.25, 0.01, 0.99, 0.01), sourceInput],
  plots: [
    { id: "voss", title: "Voss", style: "line", color: AMBER, width: 2 },
    { id: "filt", title: "Band-pass", style: "line", color: ACCENT },
  ],
  levels: [zeroLevel],
  precision: null,
  warmup: (q) => p(q, "period", 20) * 40 + p(q, "predict", 3) * 60,
  compute: (i) => {
    const r = vossPredictor(src(i), p(i.params, "period", 20), p(i.params, "predict", 3), p(i.params, "bandwidth", 0.25));
    return { plots: { voss: r.voss, filt: r.filt } };
  },
};

export const TA08_STUDIES: readonly NativeStudyDef[] = [
  // momentum and trend
  asiStudy, biasStudy, gatorStudy, ttmTrendStudy, coralTrendStudy,
  // moving averages and filters
  bbiStudy, decyclerStudy, ultimateSmootherStudy, laguerreFilterStudy,
  // volatility
  apzStudy, standardErrorBandsStudy,
  // volume
  relativeVolumeStudy, volumeRocStudy,
  // cycles
  ehlersHighPassStudy, reflexStudy, trendflexStudy, cyberCycleStudy, vossStudy,
];
