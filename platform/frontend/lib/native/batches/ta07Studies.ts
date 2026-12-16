"use client";
/**
 * TA-07: studies added by reusing published implementations (see the licence
 * and attribution notes at the top of `lib/ta/batches/ta07`).
 *
 * Each entry is inputs, plots and one call into `lib/ta/batches/ta07`.
 * Reference vectors for every study here are written by TA-Lib (with
 * pandas-ta-classic as a recorded cross-check) into `tests/fixtures/ta07/` and
 * checked by `tests/ta07ReferenceVectors.test.ts`.
 *
 * Nothing here is read by an alert, a strategy or the server, so the maths is
 * frontend-only, as TA-04/05/06's batches are.
 */
import type { NativeParams, NativeStudyDef } from "@/lib/native/registry";
import { annualFactorFor } from "@/lib/native/annualisation";
import {
  ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, num, ohlcv, resolveSource, sourceInput, str, zeroLevel,
} from "@/lib/native/shared";
import {
  HT_LONG, HT_SHORT, accelerationBands, acceleratorOscillator, bandPassFilter, butterworthFilter,
  centerOfGravity, chaikinVolatility, derivativeOscillator, gaussianFilter, marketFacilitationIndex,
  meanDeviation, percentileNearestRank, rogersSatchell, rollingKurtosis, rollingSharpe, rollingSkew,
  rollingSortino, williamsAccumDist, brar, evenBetterSinewave, gannHiLo, internalBarStrength, laguerreRsi,
  prettyGoodOscillator,
  efficiencyRatio, forecastOscillator, frama, hilbertTransform, intradayMomentumIndex, kdj, macdV,
  mesaAdaptiveMa, premierStochastic, psychologicalLine, qstick, schaffTrendCycle, squeezeMomentum,
  superSmoother, t3, trima, verticalHorizontalFilter, vidya, waveTrend, zlema,
} from "@/lib/ta/batches/ta07";

const int = (key: string, title: string, defval: number, min = 1, max = 2000) =>
  ({ kind: "number", key, title, defval, min, max, integer: true } as const);
/**
 * "Periods per year": 0 (the default) means the chart's own — its timeframe
 * on its market's trading calendar (`lib/native/annualisation`).
 */
export const annualFactorInput = {
  kind: "number", key: "annualFactor", title: "Periods per year (0 = from chart)", defval: 0, min: 0,
  max: 1_000_000, integer: true,
  tooltip: "0 annualises by the chart's timeframe and market hours (e.g. 4h crypto = 2190, 1D stock = 252).",
} as const;

const dec = (key: string, title: string, defval: number, min: number, max: number, step: number) =>
  ({ kind: "number", key, title, defval, min, max, step, integer: false } as const);

const src = (candles: Parameters<NativeStudyDef["compute"]>[0]["candles"], params: NativeParams,
  sources: Parameters<NativeStudyDef["compute"]>[0]["sources"]) =>
  resolveSource(candles, str(params, "source", "close"), sources);

// ── batch 1: moving averages and adaptive filters ───────────────────────────

/** One single-line average over a source: the shape most of this batch has. */
function lineMa(opts: {
  id: string; name: string; aliases: string[]; description: string; length: number;
  color?: string; extra?: NativeStudyDef["inputs"];
  warmup: NativeStudyDef["warmup"]; unbounded?: boolean;
  fn: (s: number[], p: NativeParams) => number[];
}): NativeStudyDef {
  return {
    id: opts.id,
    name: opts.name,
    aliases: opts.aliases,
    category: "moving-average",
    overlay: true,
    description: opts.description,
    inputs: [int("length", "Length", opts.length), ...(opts.extra ?? []), sourceInput],
    plots: [{ id: opts.id, title: opts.name.replace(/ Moving Average$/, ""), style: "line", color: opts.color ?? ACCENT, width: 2 }],
    precision: null,
    warmup: opts.warmup,
    ...(opts.unbounded ? { unbounded: true } : {}),
    compute: ({ candles, params, sources }) =>
      ({ plots: { [opts.id]: opts.fn(src(candles, params, sources), params) } }),
  };
}

export const t3Study = lineMa({
  id: "t3", name: "T3 Moving Average", aliases: ["T3", "Tillson T3", "T3 MA"],
  description: "Tillson's smooth, low-lag average: six chained EMAs blended by a volume factor.",
  length: 5, color: AMBER,
  extra: [dec("vfactor", "Volume factor", 0.7, 0, 1, 0.05)],
  warmup: (p) => num(p, "length", 5) * 26,
  fn: (s, p) => t3(s, num(p, "length", 5), num(p, "vfactor", 0.7)),
});

export const trimaStudy = lineMa({
  id: "trima", name: "Triangular Moving Average", aliases: ["TRIMA", "TMA", "triangular MA"],
  description: "An average of an average: weights rise to the middle of the window and fall again.",
  length: 20,
  warmup: (p) => num(p, "length", 20) + 2,
  fn: (s, p) => trima(s, num(p, "length", 20)),
});

export const zlemaStudy = lineMa({
  id: "zlema", name: "Zero Lag EMA", aliases: ["ZLEMA", "ZLMA", "zero lag exponential moving average"],
  description: "An EMA of price plus its own momentum, which removes most of the EMA's lag in a trend.",
  length: 20, color: VIOLET,
  warmup: (p) => num(p, "length", 20) * 21,
  fn: (s, p) => zlema(s, num(p, "length", 20)),
});

export const vidyaStudy = lineMa({
  id: "vidya", name: "Variable Index Dynamic Average", aliases: ["VIDYA", "Chande VIDYA", "variable index dynamic average"],
  description: "Chande's adaptive EMA: it speeds up in a directional move and nearly stops sideways.",
  length: 20, color: AMBER,
  extra: [int("cmoLength", "CMO length", 9)],
  // Adaptive: when |CMO| is near zero the average barely moves, so a window
  // started elsewhere can stay apart from the full history for a long time.
  warmup: () => 0, unbounded: true,
  fn: (s, p) => vidya(s, num(p, "length", 20), num(p, "cmoLength", 9)),
});

export const superSmootherStudy = lineMa({
  id: "super_smoother", name: "Ehlers Super Smoother", aliases: ["SSF", "super smoother filter", "Ehlers smoother"],
  description: "Ehlers' two-pole filter: very smooth, with less lag than an average of the same length.",
  length: 10, color: VIOLET,
  warmup: (p) => num(p, "length", 10) * 12 + 10,
  fn: (s, p) => superSmoother(s, num(p, "length", 10)),
});

export const framaStudy: NativeStudyDef = {
  id: "frama",
  name: "Fractal Adaptive Moving Average",
  aliases: ["FRAMA", "Ehlers FRAMA", "fractal adaptive"],
  category: "moving-average",
  overlay: true,
  description: "Ehlers' average on HL2 that follows price closely in trends and flattens in ranges.",
  inputs: [{ ...int("length", "Length (even)", 16, 2, 2000), step: 2 }],
  plots: [{ id: "frama", title: "FRAMA", style: "line", color: AMBER, width: 2 }],
  precision: null,
  // Adaptive down to alpha 0.01: a window would take ~1 400 bars to agree.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    return { plots: { frama: frama(high, low, num(params, "length", 16)) } };
  },
};

export const mamaStudy: NativeStudyDef = {
  id: "mama",
  name: "MESA Adaptive Moving Average",
  aliases: ["MAMA", "FAMA", "MESA", "MESA adaptive"],
  category: "moving-average",
  overlay: true,
  description: "Ehlers' MAMA and its slower follower FAMA; the speed adapts to the measured cycle phase.",
  inputs: [
    dec("fastLimit", "Fast limit", 0.5, 0.01, 0.99, 0.01),
    dec("slowLimit", "Slow limit", 0.05, 0.01, 0.99, 0.01),
    sourceInput,
  ],
  plots: [
    { id: "mama", title: "MAMA", style: "line", color: UP, width: 2 },
    { id: "fama", title: "FAMA", style: "line", color: DOWN, width: 2 },
  ],
  precision: null,
  // Starts at zero from the first bar and adapts down to the slow limit.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, sources }) => {
    const r = mesaAdaptiveMa(src(candles, params, sources),
      num(params, "fastLimit", 0.5), num(params, "slowLimit", 0.05));
    return { plots: { mama: r.mama, fama: r.fama } };
  },
};

export const accbandsStudy: NativeStudyDef = {
  id: "accbands",
  name: "Acceleration Bands",
  aliases: ["ACCBANDS", "Headley acceleration bands", "acceleration band"],
  category: "volatility",
  overlay: true,
  description: "Headley's bands: averages of high and low widened by each bar's relative range.",
  inputs: [int("length", "Length", 20), dec("factor", "Width factor", 4, 0.1, 50, 0.1)],
  plots: [
    { id: "upper", title: "Upper", style: "line", color: UP },
    { id: "middle", title: "Middle", style: "line", color: MUTED },
    { id: "lower", title: "Lower", style: "line", color: DOWN },
  ],
  fills: [{ id: "band", firstPlotId: "upper", secondPlotId: "lower", color: "#4f8cff14" }],
  precision: null,
  warmup: (p) => num(p, "length", 20) + 1,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const b = accelerationBands(high, low, close, num(params, "length", 20), num(params, "factor", 4));
    return { plots: { upper: b.upper, middle: b.middle, lower: b.lower } };
  },
};

// ── batch 1: Ehlers' Hilbert-transform cycle studies ────────────────────────

/**
 * Bars of history the Hilbert recursion needs before a window agrees with the
 * full history. Its state is smoothed at 0.2/0.8 and its period clamped
 * relative to the previous bar, so it forgets its start geometrically.
 */
const HT_WARMUP = 400;

export const htTrendlineStudy: NativeStudyDef = {
  id: "ht_trendline",
  name: "Hilbert Instantaneous Trendline",
  aliases: ["HT_TRENDLINE", "instantaneous trendline", "Ehlers trendline", "HT trendline"],
  category: "moving-average",
  overlay: true,
  description: "Ehlers' trendline: an average over the dominant cycle the Hilbert transform measures.",
  inputs: [sourceInput],
  plots: [{ id: "trendline", title: "Trendline", style: "line", color: VIOLET, width: 2 }],
  precision: null,
  warmup: () => HT_WARMUP,
  compute: ({ candles, params, sources }) =>
    ({ plots: { trendline: hilbertTransform(src(candles, params, sources), HT_LONG).trendline } }),
};

export const htDcPeriodStudy: NativeStudyDef = {
  id: "ht_dcperiod",
  name: "Hilbert Dominant Cycle Period",
  aliases: ["HT_DCPERIOD", "dominant cycle", "cycle period", "HT period"],
  category: "cycles",
  overlay: false,
  description: "The length, in bars, of the cycle the Hilbert transform finds in price (6 to 50).",
  inputs: [sourceInput],
  plots: [{ id: "period", title: "Period", style: "line", color: ACCENT, width: 2 }],
  precision: 2,
  warmup: () => HT_WARMUP,
  compute: ({ candles, params, sources }) =>
    ({ plots: { period: hilbertTransform(src(candles, params, sources), HT_SHORT).period } }),
};

export const htDcPhaseStudy: NativeStudyDef = {
  id: "ht_dcphase",
  name: "Hilbert Dominant Cycle Phase",
  aliases: ["HT_DCPHASE", "cycle phase", "HT phase"],
  category: "cycles",
  overlay: false,
  description: "Where price is within its dominant cycle, in degrees (−45 to 315).",
  inputs: [sourceInput],
  plots: [{ id: "phase", title: "Phase", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: 2,
  warmup: () => HT_WARMUP,
  compute: ({ candles, params, sources }) =>
    ({ plots: { phase: hilbertTransform(src(candles, params, sources), HT_LONG).phase } }),
};

export const htPhasorStudy: NativeStudyDef = {
  id: "ht_phasor",
  name: "Hilbert Phasor Components",
  aliases: ["HT_PHASOR", "inphase quadrature", "phasor"],
  category: "cycles",
  overlay: false,
  description: "The in-phase and quadrature parts of detrended price, the raw output of the Hilbert transform.",
  inputs: [sourceInput],
  plots: [
    { id: "inphase", title: "In-phase", style: "line", color: ACCENT, width: 2 },
    { id: "quadrature", title: "Quadrature", style: "line", color: AMBER },
  ],
  levels: [zeroLevel],
  precision: null,
  warmup: () => HT_WARMUP,
  compute: ({ candles, params, sources }) => {
    const r = hilbertTransform(src(candles, params, sources), HT_SHORT);
    return { plots: { inphase: r.inphase, quadrature: r.quadrature } };
  },
};

export const htSineStudy: NativeStudyDef = {
  id: "ht_sine",
  name: "Hilbert Sine Wave",
  aliases: ["HT_SINE", "Ehlers sine wave", "sinewave", "sine wave"],
  category: "cycles",
  overlay: false,
  description: "Sine of the cycle phase and a 45° lead; crossings mark cycle turns in a ranging market.",
  inputs: [sourceInput],
  plots: [
    { id: "sine", title: "Sine", style: "line", color: ACCENT, width: 2 },
    { id: "leadsine", title: "Lead sine", style: "line", color: AMBER },
  ],
  levels: [zeroLevel],
  precision: 4,
  warmup: () => HT_WARMUP,
  compute: ({ candles, params, sources }) => {
    const r = hilbertTransform(src(candles, params, sources), HT_LONG);
    return { plots: { sine: r.sine, leadsine: r.leadsine } };
  },
};

export const htTrendModeStudy: NativeStudyDef = {
  id: "ht_trendmode",
  name: "Hilbert Trend vs Cycle Mode",
  aliases: ["HT_TRENDMODE", "trend mode", "cycle mode", "trend vs cycle"],
  category: "cycles",
  overlay: false,
  description: "1 while the Hilbert transform judges price to be trending, 0 while it is cycling.",
  inputs: [sourceInput],
  plots: [{ id: "mode", title: "Trend mode", style: "columns", color: ACCENT, notASource: true }],
  precision: 0,
  warmup: () => HT_WARMUP,
  compute: ({ candles, params, sources }) => {
    const mode = hilbertTransform(src(candles, params, sources), HT_LONG).trendmode;
    return {
      plots: { mode },
      colors: { mode: mode.map((m) => (Number.isNaN(m) ? null : m === 1 ? UP : MUTED)) },
    };
  },
};


// ── batch 2: momentum and trend oscillators ─────────────────────────────────

const level = (id: string, value: number, color = MUTED) =>
  ({ id, title: String(value), value, color, dashed: true });

/** Rising bars one colour, falling the other — the AO/AC convention. */
const risingColors = (xs: number[]) =>
  xs.map((v, i) => (Number.isNaN(v) ? null : i > 0 && v < xs[i - 1]! ? DOWN : UP));

export const kdjStudy: NativeStudyDef = {
  id: "kdj",
  name: "KDJ",
  aliases: ["KDJ", "KDJ stochastic", "random index"],
  category: "momentum",
  overlay: false,
  description: "A stochastic with an extra J line (3K − 2D) that leads K and D and can leave 0–100.",
  inputs: [int("length", "Length", 9), int("kSmooth", "K smoothing", 3), int("dSmooth", "D smoothing", 3)],
  plots: [
    { id: "k", title: "K", style: "line", color: ACCENT, width: 2 },
    { id: "d", title: "D", style: "line", color: AMBER },
    { id: "j", title: "J", style: "line", color: VIOLET },
  ],
  levels: [level("upper", 80), level("lower", 20)],
  precision: 2,
  warmup: (p) => num(p, "length", 9) + (num(p, "kSmooth", 3) + num(p, "dSmooth", 3)) * 20,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const r = kdj(high, low, close, num(params, "length", 9), num(params, "kSmooth", 3), num(params, "dSmooth", 3));
    return { plots: { k: r.k, d: r.d, j: r.j } };
  },
};

export const stcStudy: NativeStudyDef = {
  id: "stc",
  name: "Schaff Trend Cycle",
  aliases: ["STC", "Schaff", "schaff trend"],
  category: "momentum",
  overlay: false,
  description: "The MACD line run through a double stochastic: a 0–100 trend oscillator that turns early.",
  inputs: [
    int("cycleLength", "Cycle length", 10), int("fastLength", "Fast length", 23),
    int("slowLength", "Slow length", 50), sourceInput,
  ],
  plots: [{ id: "stc", title: "STC", style: "line", color: ACCENT, width: 2 }],
  levels: [level("upper", 75), level("lower", 25)],
  precision: 2,
  warmup: (p) => num(p, "slowLength", 50) * 20 + num(p, "cycleLength", 10) * 6,
  compute: ({ candles, params, sources }) => ({
    plots: {
      stc: schaffTrendCycle(src(candles, params, sources), num(params, "cycleLength", 10),
        num(params, "fastLength", 23), num(params, "slowLength", 50)),
    },
  }),
};

/** LazyBear's histogram shades: bright while momentum grows, dark while it fades. */
const SQZ_COLORS = { upUp: "#00e676", upDown: "#2e7d32", downDown: "#ff1744", downUp: "#8e0000" } as const;
/** Squeeze dots: on (bands inside the channel), off (fired), none. */
export const SQUEEZE_STATE_COLORS = { on: "#131722", off: "#9c9c9c", none: ACCENT } as const;

export const squeezeMomentumStudy: NativeStudyDef = {
  id: "squeeze_momentum",
  name: "Squeeze Momentum",
  aliases: ["SQZMOM", "TTM squeeze", "squeeze momentum indicator", "LazyBear squeeze", "squeeze"],
  category: "momentum",
  overlay: false,
  description: "Momentum histogram plus dots that show when Bollinger Bands sit inside Keltner Channels (a squeeze).",
  inputs: [
    int("bbLength", "BB length", 20), dec("bbMult", "BB multiplier", 2, 0.1, 10, 0.1),
    int("kcLength", "KC length", 20), dec("kcMult", "KC multiplier", 1.5, 0.1, 10, 0.1),
  ],
  plots: [
    { id: "momentum", title: "Momentum", style: "histogram", color: UP },
    { id: "squeeze", title: "Squeeze", style: "circles", color: MUTED, width: 2, notASource: true },
  ],
  precision: null,
  warmup: (p) => Math.max(num(p, "bbLength", 20), num(p, "kcLength", 20)) * 2 + 2,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const r = squeezeMomentum(high, low, close, num(params, "bbLength", 20), num(params, "bbMult", 2),
      num(params, "kcLength", 20), num(params, "kcMult", 1.5));
    const m = r.momentum;
    return {
      plots: { momentum: m, squeeze: r.squeeze.map((q) => (Number.isNaN(q) ? NaN : 0)) },
      colors: {
        momentum: m.map((v, i) => {
          if (Number.isNaN(v)) return null;
          const prev = i > 0 ? m[i - 1]! : NaN;
          const growing = Number.isNaN(prev) || (v > 0 ? v > prev : v < prev);
          return v > 0 ? (growing ? SQZ_COLORS.upUp : SQZ_COLORS.upDown) : (growing ? SQZ_COLORS.downDown : SQZ_COLORS.downUp);
        }),
        squeeze: r.squeeze.map((q) => (Number.isNaN(q) ? null
          : q === 1 ? SQUEEZE_STATE_COLORS.on : q === -1 ? SQUEEZE_STATE_COLORS.off : SQUEEZE_STATE_COLORS.none)),
      },
    };
  },
};

export const waveTrendStudy: NativeStudyDef = {
  id: "wavetrend",
  name: "WaveTrend",
  aliases: ["WT", "WaveTrend oscillator", "LazyBear WaveTrend", "wave trend"],
  category: "momentum",
  overlay: false,
  description: "A smoothed channel index of the typical price with a 4-bar signal; extremes near ±60.",
  inputs: [int("channelLength", "Channel length", 10, 2), int("averageLength", "Average length", 21), int("signalLength", "Signal length", 4)],
  plots: [
    { id: "wt1", title: "WT1", style: "line", color: UP, width: 2 },
    { id: "wt2", title: "WT2", style: "line", color: DOWN },
    { id: "hist", title: "WT1 − WT2", style: "area", color: ACCENT, hiddenByDefault: true },
  ],
  levels: [level("ob1", 60, DOWN), level("ob2", 53), level("os2", -53), level("os1", -60, UP), zeroLevel],
  precision: 2,
  warmup: (p) => num(p, "channelLength", 10) * 40 + num(p, "averageLength", 21) * 20 + num(p, "signalLength", 4),
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const r = waveTrend(high, low, close, num(params, "channelLength", 10), num(params, "averageLength", 21),
      num(params, "signalLength", 4));
    return { plots: { wt1: r.wt1, wt2: r.wt2, hist: r.wt1.map((v, i) => v - r.wt2[i]!) } };
  },
};

export const acceleratorStudy: NativeStudyDef = {
  id: "accelerator",
  name: "Accelerator Oscillator",
  aliases: ["AC", "accelerator", "accelerator decelerator", "Bill Williams AC"],
  category: "momentum",
  overlay: false,
  description: "Bill Williams' AC: the Awesome Oscillator minus its 5-bar average — momentum of momentum.",
  inputs: [int("fast", "Fast length", 5), int("slow", "Slow length", 34), int("signal", "Signal length", 5)],
  plots: [{ id: "ac", title: "AC", style: "histogram", color: UP }],
  levels: [zeroLevel],
  precision: null,
  warmup: (p) => num(p, "slow", 34) + num(p, "signal", 5) + 1,
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    const ac = acceleratorOscillator(high, low, num(params, "fast", 5), num(params, "slow", 34), num(params, "signal", 5));
    return { plots: { ac }, colors: { ac: risingColors(ac) } };
  },
};

export const imiStudy: NativeStudyDef = {
  id: "imi",
  name: "Intraday Momentum Index",
  aliases: ["IMI", "intraday momentum"],
  category: "momentum",
  overlay: false,
  description: "An RSI of candle bodies (close − open) rather than of close-to-close changes.",
  inputs: [int("length", "Length", 14)],
  plots: [{ id: "imi", title: "IMI", style: "line", color: VIOLET, width: 2 }],
  levels: [level("upper", 70), level("lower", 30)],
  precision: 2,
  warmup: (p) => num(p, "length", 14) + 1,
  compute: ({ candles, params }) => {
    const { open, close } = ohlcv(candles);
    return { plots: { imi: intradayMomentumIndex(open, close, num(params, "length", 14)) } };
  },
};

export const forecastOscStudy: NativeStudyDef = {
  id: "forecast_osc",
  name: "Chande Forecast Oscillator",
  aliases: ["FOSC", "CFO", "forecast oscillator"],
  category: "momentum",
  overlay: false,
  description: "Percent gap between the close and the linear-regression forecast for it made one bar earlier.",
  inputs: [int("length", "Length", 14, 2), sourceInput],
  plots: [{ id: "fosc", title: "FOSC", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: 3,
  warmup: (p) => num(p, "length", 14) + 2,
  compute: ({ candles, params, sources }) =>
    ({ plots: { fosc: forecastOscillator(src(candles, params, sources), num(params, "length", 14)) } }),
};

export const psychologicalLineStudy: NativeStudyDef = {
  id: "psychological_line",
  name: "Psychological Line",
  aliases: ["PSY", "PSL", "psychological"],
  category: "momentum",
  overlay: false,
  description: "The percent of recent bars that closed higher — a simple gauge of crowd optimism.",
  inputs: [int("length", "Length", 12), sourceInput],
  plots: [{ id: "psy", title: "PSY", style: "line", color: ACCENT, width: 2 }],
  levels: [level("upper", 75), level("mid", 50), level("lower", 25)],
  precision: 2,
  warmup: (p) => num(p, "length", 12) + 2,
  compute: ({ candles, params, sources }) =>
    ({ plots: { psy: psychologicalLine(src(candles, params, sources), num(params, "length", 12)) } }),
};

export const qstickStudy: NativeStudyDef = {
  id: "qstick",
  name: "QStick",
  aliases: ["QSTICK", "Q stick", "Chande QStick"],
  category: "trend",
  overlay: false,
  description: "The average candle body (close − open): above zero, bars have mostly closed above their open.",
  inputs: [int("length", "Length", 10)],
  plots: [{ id: "qstick", title: "QStick", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: null,
  warmup: (p) => num(p, "length", 10) + 1,
  compute: ({ candles, params }) => {
    const { open, close } = ohlcv(candles);
    return { plots: { qstick: qstick(open, close, num(params, "length", 10)) } };
  },
};

export const efficiencyRatioStudy: NativeStudyDef = {
  id: "efficiency_ratio",
  name: "Kaufman Efficiency Ratio",
  aliases: ["ER", "efficiency ratio", "KER"],
  category: "trend",
  overlay: false,
  description: "Net move divided by the path taken: 1 is a straight line, near 0 is noise.",
  inputs: [int("length", "Length", 10), sourceInput],
  plots: [{ id: "er", title: "ER", style: "line", color: ACCENT, width: 2 }],
  precision: 4,
  warmup: (p) => num(p, "length", 10) + 2,
  compute: ({ candles, params, sources }) =>
    ({ plots: { er: efficiencyRatio(src(candles, params, sources), num(params, "length", 10)) } }),
};

export const vhfStudy: NativeStudyDef = {
  id: "vhf",
  name: "Vertical Horizontal Filter",
  aliases: ["VHF", "vertical horizontal"],
  category: "trend",
  overlay: false,
  description: "The price range over the window divided by the path taken; rising means a trend is forming.",
  inputs: [int("length", "Length", 28), sourceInput],
  plots: [{ id: "vhf", title: "VHF", style: "line", color: AMBER, width: 2 }],
  precision: 4,
  warmup: (p) => num(p, "length", 28) + 2,
  compute: ({ candles, params, sources }) =>
    ({ plots: { vhf: verticalHorizontalFilter(src(candles, params, sources), num(params, "length", 28)) } }),
};

export const centerOfGravityStudy: NativeStudyDef = {
  id: "center_of_gravity",
  name: "Center of Gravity",
  aliases: ["CG", "COG", "Ehlers center of gravity", "centre of gravity"],
  category: "cycles",
  overlay: false,
  description: "Ehlers' weighted position of price in the window; it turns at swing points with little lag.",
  inputs: [int("length", "Length", 10), sourceInput],
  plots: [
    { id: "cg", title: "CG", style: "line", color: ACCENT, width: 2 },
    { id: "signal", title: "Signal", style: "line", color: AMBER },
  ],
  precision: 4,
  warmup: (p) => num(p, "length", 10) + 2,
  compute: ({ candles, params, sources }) => {
    const cg = centerOfGravity(src(candles, params, sources), num(params, "length", 10));
    // Ehlers' trigger: the CG one bar ago.
    return { plots: { cg, signal: cg.map((_, i) => (i > 0 ? cg[i - 1]! : NaN)) } };
  },
};

export const derivativeOscStudy: NativeStudyDef = {
  id: "derivative_osc",
  name: "Derivative Oscillator",
  aliases: ["DOSC", "derivative oscillator", "Constance Brown"],
  category: "momentum",
  overlay: false,
  description: "A double-smoothed RSI minus its own average, drawn as a histogram around zero.",
  inputs: [
    int("rsiLength", "RSI length", 14), int("firstLength", "First smoothing", 5),
    int("secondLength", "Second smoothing", 3), int("signalLength", "Signal length", 9), sourceInput,
  ],
  plots: [{ id: "dosc", title: "DOSC", style: "histogram", color: UP }],
  levels: [zeroLevel],
  precision: 3,
  warmup: (p) => (num(p, "rsiLength", 14) + num(p, "firstLength", 5) + num(p, "secondLength", 3)) * 20
    + num(p, "signalLength", 9),
  compute: ({ candles, params, sources }) => {
    const d = derivativeOscillator(src(candles, params, sources), num(params, "rsiLength", 14),
      num(params, "firstLength", 5), num(params, "secondLength", 3), num(params, "signalLength", 9));
    return { plots: { dosc: d }, colors: { dosc: d.map((v) => (Number.isNaN(v) ? null : v >= 0 ? UP : DOWN)) } };
  },
};

export const macdVStudy: NativeStudyDef = {
  id: "macd_v",
  name: "MACD-V",
  aliases: ["MACDV", "MACD-V", "volatility normalised MACD", "volatility normalized MACD"],
  category: "momentum",
  overlay: false,
  description: "MACD divided by ATR (×100), so readings compare across markets; beyond ±150 is stretched.",
  inputs: [int("fast", "Fast length", 12), int("slow", "Slow length", 26), int("signal", "Signal length", 9)],
  plots: [
    { id: "hist", title: "Histogram", style: "histogram", color: MUTED },
    { id: "macdv", title: "MACD-V", style: "line", color: ACCENT, width: 2 },
    { id: "signal", title: "Signal", style: "line", color: AMBER },
  ],
  levels: [level("ob", 150, DOWN), level("upper", 50), zeroLevel, level("lower", -50), level("os", -150, UP)],
  precision: 2,
  warmup: (p) => (num(p, "slow", 26) + num(p, "signal", 9)) * 20,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const r = macdV(high, low, close, num(params, "fast", 12), num(params, "slow", 26), num(params, "signal", 9));
    return { plots: { macdv: r.macdv, signal: r.signal, hist: r.hist } };
  },
};

export const premierStochStudy: NativeStudyDef = {
  id: "premier_stoch",
  name: "Premier Stochastic Oscillator",
  aliases: ["PSO", "premier stochastic", "Leibfarth"],
  category: "momentum",
  overlay: false,
  description: "A smoothed stochastic squashed to ±1; readings beyond ±0.9 mark strong extremes.",
  inputs: [int("length", "Stochastic length", 8), int("smoothing", "Smoothing", 5)],
  plots: [{ id: "pso", title: "PSO", style: "line", color: ACCENT, width: 2 }],
  levels: [level("ob1", 0.9, DOWN), level("ob2", 0.2), zeroLevel, level("os2", -0.2), level("os1", -0.9, UP)],
  precision: 3,
  warmup: (p) => num(p, "length", 8) + num(p, "smoothing", 5) * 40,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    return { plots: { pso: premierStochastic(high, low, close, num(params, "length", 8), num(params, "smoothing", 5)) } };
  },
};

// ── batch 3: volatility, volume, statistics, Ehlers filters ─────────────────

export const chaikinVolatilityStudy: NativeStudyDef = {
  id: "chaikin_volatility",
  name: "Chaikin Volatility",
  aliases: ["CV", "CVI", "Chaikin volatility"],
  category: "volatility",
  overlay: false,
  description: "Percent change in the average bar range over 10 bars: positive while ranges widen.",
  inputs: [int("length", "Length", 10), int("rocLength", "Rate of change length", 10)],
  plots: [{ id: "cv", title: "CV", style: "line", color: AMBER, width: 2 }],
  levels: [zeroLevel],
  precision: 2,
  warmup: (p) => num(p, "length", 10) * 20 + num(p, "rocLength", 10),
  compute: ({ candles, params }) => {
    const { high, low } = ohlcv(candles);
    return { plots: { cv: chaikinVolatility(high, low, num(params, "length", 10), num(params, "rocLength", 10)) } };
  },
};

export const rogersSatchellStudy: NativeStudyDef = {
  id: "rogers_satchell",
  name: "Rogers-Satchell Volatility",
  aliases: ["RS volatility", "Rogers Satchell", "OHLC volatility"],
  category: "volatility",
  overlay: false,
  description: "Annualised volatility (%) from each bar's open, high, low and close; not biased by trend.",
  inputs: [int("length", "Length", 10), annualFactorInput],
  plots: [{ id: "rs", title: "RS volatility", style: "line", color: AMBER, width: 2 }],
  precision: 2,
  warmup: (p) => num(p, "length", 10) + 1,
  compute: ({ candles, params, interval }) => {
    const { open, high, low, close } = ohlcv(candles);
    const k = annualFactorFor(num(params, "annualFactor", 0), interval, candles[0]?.symbol);
    return { plots: { rs: rogersSatchell(open, high, low, close, num(params, "length", 10), k) } };
  },
};

/** Bill Williams' four bar types, by the direction of MFI and of volume. */
export const MFI_ZONE_COLORS = { green: UP, fade: "#8d6e63", fake: ACCENT, squat: "#f48fb1" } as const;

export const marketFacilitationStudy: NativeStudyDef = {
  id: "market_facilitation",
  name: "Market Facilitation Index",
  aliases: ["BW MFI", "market facilitation", "Bill Williams MFI"],
  category: "volume",
  overlay: false,
  description: "Price range per unit of volume, coloured by Bill Williams' green, fade, fake and squat bars.",
  inputs: [],
  plots: [{ id: "mfi", title: "MFI", style: "columns", color: UP }],
  precision: 8,
  warmup: () => 2,
  compute: ({ candles }) => {
    const { high, low, volume } = ohlcv(candles);
    const mfi = marketFacilitationIndex(high, low, volume);
    const colors = mfi.map((m, i) => {
      if (Number.isNaN(m) || i === 0 || Number.isNaN(mfi[i - 1]!)) return null;
      const up = m > mfi[i - 1]!;
      const volUp = volume[i]! > volume[i - 1]!;
      return up ? (volUp ? MFI_ZONE_COLORS.green : MFI_ZONE_COLORS.fake)
        : (volUp ? MFI_ZONE_COLORS.squat : MFI_ZONE_COLORS.fade);
    });
    return { plots: { mfi }, colors: { mfi: colors } };
  },
};

export const williamsAdStudy: NativeStudyDef = {
  id: "williams_ad",
  name: "Williams Accumulation/Distribution",
  aliases: ["WAD", "Williams AD", "Williams A/D"],
  category: "volume",
  overlay: false,
  description: "Running total of each close's distance from the true low (up bars) or true high (down bars).",
  inputs: [],
  plots: [{ id: "wad", title: "WAD", style: "line", color: ACCENT, width: 2 }],
  precision: null,
  // A running total from the first bar; a window would start it elsewhere.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles }) => {
    const { high, low, close } = ohlcv(candles);
    return { plots: { wad: williamsAccumDist(high, low, close) } };
  },
};

const statStudy = (opts: {
  id: string; name: string; aliases: string[]; description: string; length: number; plot: string;
  title: string; precision: number | null; levels?: NativeStudyDef["levels"];
  fn: (s: number[], len: number) => number[];
}): NativeStudyDef => ({
  id: opts.id,
  name: opts.name,
  aliases: opts.aliases,
  category: "statistics",
  overlay: false,
  description: opts.description,
  inputs: [int("length", "Length", opts.length, 2), sourceInput],
  plots: [{ id: opts.plot, title: opts.title, style: "line", color: ACCENT, width: 2 }],
  ...(opts.levels ? { levels: opts.levels } : {}),
  precision: opts.precision,
  warmup: (p) => num(p, "length", opts.length) + 1,
  compute: ({ candles, params, sources }) =>
    ({ plots: { [opts.plot]: opts.fn(src(candles, params, sources), num(params, "length", opts.length)) } }),
});

export const kurtosisStudy = statStudy({
  id: "kurtosis", name: "Rolling Kurtosis", aliases: ["kurtosis", "excess kurtosis", "KURT"],
  description: "Excess kurtosis of recent values: above 0 means fatter tails (more extreme moves) than normal.",
  length: 30, plot: "kurtosis", title: "Kurtosis", precision: 3, levels: [zeroLevel],
  fn: (s, len) => rollingKurtosis(s, Math.max(4, len)),
});

export const skewnessStudy = statStudy({
  id: "skewness", name: "Rolling Skewness", aliases: ["skew", "skewness"],
  description: "Asymmetry of recent values: positive when the long tail is on the upside.",
  length: 30, plot: "skew", title: "Skewness", precision: 3, levels: [zeroLevel],
  fn: (s, len) => rollingSkew(s, Math.max(3, len)),
});

export const meanDeviationStudy = statStudy({
  id: "mean_deviation", name: "Mean Absolute Deviation", aliases: ["MAD", "mean deviation", "average deviation", "AVGDEV"],
  description: "Average distance of recent values from their mean — a robust cousin of standard deviation.",
  length: 20, plot: "mad", title: "MAD", precision: null,
  fn: (s, len) => meanDeviation(s, len),
});

export const rollingPercentileStudy: NativeStudyDef = {
  id: "rolling_percentile",
  name: "Rolling Percentile",
  aliases: ["percentile nearest rank", "rolling quantile", "quantile", "percentile line"],
  category: "statistics",
  overlay: true,
  description: "The value below which the chosen percent of the last N closes fall (nearest rank).",
  inputs: [
    int("length", "Length", 100, 1), dec("percentile", "Percentile", 50, 0, 100, 1), sourceInput,
  ],
  plots: [{ id: "value", title: "Percentile", style: "line", color: VIOLET, width: 2 }],
  precision: null,
  warmup: (p) => num(p, "length", 100) + 1,
  compute: ({ candles, params, sources }) => ({
    plots: {
      value: percentileNearestRank(src(candles, params, sources), num(params, "length", 100), num(params, "percentile", 50)),
    },
  }),
};

const ratioStudy = (kind: "sharpe" | "sortino"): NativeStudyDef => ({
  id: kind === "sharpe" ? "sharpe_ratio" : "sortino_ratio",
  name: kind === "sharpe" ? "Rolling Sharpe Ratio" : "Rolling Sortino Ratio",
  aliases: kind === "sharpe" ? ["sharpe", "Sharpe ratio"] : ["sortino", "Sortino ratio"],
  category: "statistics",
  overlay: false,
  description: kind === "sharpe"
    ? "Average return over its volatility for the last N bars, annualised for the chart's timeframe; risk-free rate 0."
    : "Average return over its downside volatility for the last N bars, annualised for the chart's timeframe; target 0.",
  inputs: [int("length", "Length", 20, 2), annualFactorInput, sourceInput],
  plots: [{ id: kind, title: kind === "sharpe" ? "Sharpe" : "Sortino", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: 2,
  warmup: (p) => num(p, "length", 20) + 2,
  compute: ({ candles, params, sources, interval }) => {
    const s = src(candles, params, sources);
    const len = num(params, "length", 20);
    const k = annualFactorFor(num(params, "annualFactor", 0), interval, candles[0]?.symbol);
    return { plots: { [kind]: kind === "sharpe" ? rollingSharpe(s, len, k) : rollingSortino(s, len, k) } };
  },
});

export const sharpeStudy = ratioStudy("sharpe");
export const sortinoStudy = ratioStudy("sortino");

export const butterworthStudy = lineMa({
  id: "butterworth", name: "Ehlers Butterworth Filter", aliases: ["Butterworth", "Butterworth filter", "SWAK butterworth"],
  description: "Ehlers' two-pole Butterworth low-pass: a very smooth line with a sharp cut-off.",
  length: 20, color: VIOLET,
  warmup: (p) => num(p, "length", 20) * 10 + 10,
  fn: (s, p) => butterworthFilter(s, Math.max(3, num(p, "length", 20))),
});

export const gaussianStudy = lineMa({
  id: "gaussian_filter", name: "Ehlers Gaussian Filter", aliases: ["Gaussian", "Gaussian filter", "SWAK gaussian"],
  description: "Ehlers' two-pole Gaussian low-pass: smooth, with less lag than an SMA of the same length.",
  length: 20, color: AMBER,
  warmup: (p) => num(p, "length", 20) * 10 + 10,
  fn: (s, p) => gaussianFilter(s, Math.max(3, num(p, "length", 20))),
});

export const bandPassStudy: NativeStudyDef = {
  id: "bandpass",
  name: "Ehlers Band-Pass Filter",
  aliases: ["band pass", "bandpass", "SWAK band-pass"],
  category: "cycles",
  overlay: false,
  description: "Keeps only the cycle near the chosen period, so its swings show that cycle's turns.",
  inputs: [int("length", "Period", 20, 3), dec("bandwidth", "Bandwidth", 0.1, 0.01, 1, 0.01), sourceInput],
  plots: [{ id: "bp", title: "Band-pass", style: "line", color: ACCENT, width: 2 }],
  levels: [zeroLevel],
  precision: null,
  // A resonant filter with a pole near the unit circle: a window start rings
  // for hundreds of bars before it settles on the full-history values.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, sources }) => ({
    plots: { bp: bandPassFilter(src(candles, params, sources), num(params, "length", 20), num(params, "bandwidth", 0.1)) },
  }),
};

// ── batch 4: pandas-ta-classic references (and IBS) ─────────────────────────

export const laguerreRsiStudy: NativeStudyDef = {
  id: "laguerre_rsi",
  name: "Laguerre RSI",
  aliases: ["LRSI", "Laguerre", "Ehlers Laguerre RSI"],
  category: "momentum",
  overlay: false,
  description: "Ehlers' fast RSI built from a four-stage Laguerre filter; gamma sets smoothness instead of a length.",
  inputs: [dec("gamma", "Gamma", 0.5, 0.05, 0.95, 0.05), sourceInput],
  plots: [{ id: "lrsi", title: "LRSI", style: "line", color: ACCENT, width: 2 }],
  levels: [level("upper", 80), level("lower", 20)],
  precision: 2,
  // The filter forgets its seed by a factor of gamma per bar.
  warmup: (p) => Math.ceil(21 / -Math.log(Math.min(0.95, Math.max(0.05, num(p, "gamma", 0.5))))) + 10,
  compute: ({ candles, params, sources }) =>
    ({ plots: { lrsi: laguerreRsi(src(candles, params, sources), num(params, "gamma", 0.5)) } }),
};

export const brarStudy: NativeStudyDef = {
  id: "brar",
  name: "BRAR",
  aliases: ["BR AR", "AR BR", "popularity willingness", "emotion indicator"],
  category: "momentum",
  overlay: false,
  description: "Two sentiment ratios: AR compares highs and lows with the open, BR with the previous close; 100 is neutral.",
  inputs: [int("length", "Length", 26)],
  plots: [
    { id: "ar", title: "AR", style: "line", color: AMBER, width: 2 },
    { id: "br", title: "BR", style: "line", color: ACCENT, width: 2 },
  ],
  levels: [level("neutral", 100)],
  precision: 2,
  warmup: (p) => num(p, "length", 26) + 2,
  compute: ({ candles, params }) => {
    const { open, high, low, close } = ohlcv(candles);
    const r = brar(open, high, low, close, num(params, "length", 26));
    return { plots: { ar: r.ar, br: r.br } };
  },
};

export const ebswStudy: NativeStudyDef = {
  id: "ebsw",
  name: "Even Better Sinewave",
  aliases: ["EBSW", "Ehlers even better sinewave", "even better sine wave"],
  category: "cycles",
  overlay: false,
  description: "Ehlers' filtered, normalised wave: near ±1 while trending, swinging between them in a cycle.",
  inputs: [int("length", "High-pass length", 40, 3), int("bars", "Smoothing length", 10), sourceInput],
  plots: [{ id: "ebsw", title: "EBSW", style: "line", color: ACCENT, width: 2 }],
  levels: [level("upper", 0.85), zeroLevel, level("lower", -0.85)],
  precision: 4,
  warmup: (p) => num(p, "length", 40) * 10 + 100,
  compute: ({ candles, params, sources }) => ({
    plots: { ebsw: evenBetterSinewave(src(candles, params, sources), num(params, "length", 40), num(params, "bars", 10)) },
  }),
};

export const ibsStudy: NativeStudyDef = {
  id: "ibs",
  name: "Internal Bar Strength",
  aliases: ["IBS", "bar strength"],
  category: "momentum",
  overlay: false,
  description: "Where each bar closed within its own range: 0 at the low, 1 at the high.",
  inputs: [],
  plots: [{ id: "ibs", title: "IBS", style: "line", color: ACCENT, width: 2 }],
  levels: [level("upper", 0.8), level("mid", 0.5), level("lower", 0.2)],
  precision: 3,
  warmup: () => 1,
  compute: ({ candles }) => {
    const { high, low, close } = ohlcv(candles);
    return { plots: { ibs: internalBarStrength(high, low, close) } };
  },
};

export const gannHiLoStudy: NativeStudyDef = {
  id: "gann_hilo",
  name: "Gann HiLo Activator",
  aliases: ["HiLo", "Gann HiLo", "HiLo activator", "Gann high low"],
  category: "trend",
  overlay: true,
  description: "A trailing line under price (average of lows) in an uptrend and over it (average of highs) in a downtrend.",
  inputs: [int("highLength", "High length", 13), int("lowLength", "Low length", 21)],
  plots: [{ id: "hilo", title: "HiLo", style: "stepline", color: ACCENT, width: 2 }],
  precision: null,
  // The line holds its value until the next breakout, which may be far back.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    const r = gannHiLo(high, low, close, num(params, "highLength", 13), num(params, "lowLength", 21));
    return {
      plots: { hilo: r.hilo },
      colors: { hilo: r.direction.map((d) => (Number.isNaN(d) ? null : d > 0 ? UP : DOWN)) },
    };
  },
};

export const pgoStudy: NativeStudyDef = {
  id: "pgo",
  name: "Pretty Good Oscillator",
  aliases: ["PGO", "pretty good"],
  category: "momentum",
  overlay: false,
  description: "Distance of the close from its average, in ATRs; beyond ±3 is Johnson's breakout signal.",
  inputs: [int("length", "Length", 14)],
  plots: [{ id: "pgo", title: "PGO", style: "line", color: ACCENT, width: 2 }],
  levels: [level("upper", 3, DOWN), zeroLevel, level("lower", -3, UP)],
  precision: 3,
  warmup: (p) => num(p, "length", 14) * 40,
  compute: ({ candles, params }) => {
    const { high, low, close } = ohlcv(candles);
    return { plots: { pgo: prettyGoodOscillator(high, low, close, num(params, "length", 14)) } };
  },
};

export const TA07_STUDIES: readonly NativeStudyDef[] = [
  // batch 1 — moving averages, adaptive filters, bands, Hilbert cycle studies
  t3Study, trimaStudy, zlemaStudy, vidyaStudy, framaStudy, mamaStudy, superSmootherStudy,
  htTrendlineStudy, accbandsStudy,
  htDcPeriodStudy, htDcPhaseStudy, htPhasorStudy, htSineStudy, htTrendModeStudy,
  // batch 2 — momentum and trend oscillators
  kdjStudy, stcStudy, squeezeMomentumStudy, waveTrendStudy, acceleratorStudy, imiStudy, forecastOscStudy,
  psychologicalLineStudy, qstickStudy, efficiencyRatioStudy, vhfStudy, centerOfGravityStudy,
  derivativeOscStudy, macdVStudy, premierStochStudy,
  // batch 3 — volatility, volume, statistics, Ehlers filters
  chaikinVolatilityStudy, rogersSatchellStudy, marketFacilitationStudy, williamsAdStudy, kurtosisStudy,
  skewnessStudy, meanDeviationStudy, rollingPercentileStudy, sharpeStudy, sortinoStudy, butterworthStudy,
  gaussianStudy, bandPassStudy,
  // batch 4 — pandas-ta-classic references, corroborated by OpenAlgo's ports; IBS (TA-Lib)
  laguerreRsiStudy, brarStudy, ebswStudy, ibsStudy, gannHiLoStudy, pgoStudy,
];
