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
import {
  ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, num, ohlcv, resolveSource, sourceInput, str, zeroLevel,
} from "@/lib/native/shared";
import {
  HT_LONG, HT_SHORT, accelerationBands, frama, hilbertTransform, mesaAdaptiveMa, superSmoother, t3,
  trima, vidya, zlema,
} from "@/lib/ta/batches/ta07";

const int = (key: string, title: string, defval: number, min = 1, max = 2000) =>
  ({ kind: "number", key, title, defval, min, max, integer: true } as const);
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

export const TA07_STUDIES: readonly NativeStudyDef[] = [
  // batch 1 — moving averages, adaptive filters, bands, Hilbert cycle studies
  t3Study, trimaStudy, zlemaStudy, vidyaStudy, framaStudy, mamaStudy, superSmootherStudy,
  htTrendlineStudy, accbandsStudy,
  htDcPeriodStudy, htDcPhaseStudy, htPhasorStudy, htSineStudy, htTrendModeStudy,
];
