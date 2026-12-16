/* ────────────────────────────────────────────────────────────────────────────
 * TA-08 BATCH: more studies by reuse, each checked against an independent
 * library's output (`tests/fixtures/ta08/`, `tests/ta08ReferenceVectors.test.ts`).
 *
 * Arrays in, arrays out, NaN for na; imports only `../core` and TA-07's
 * Swiss-Army-Knife kernel, so it can be mirrored to the backend like TA-07.
 *
 * ── Where the maths comes from (licences and attribution) ──────────────────
 *
 * Nothing in this file is a line-for-line port. Every function is written
 * from the author's published definition (cited on the function); the
 * references below are what it is CHECKED against, run as separate programs:
 *
 *   TA-Lib 0.8.4 (C library, BSD-3-Clause) — ASI/SI, GATOR, RVOL, SWAK_HP,
 *     SWAK_2PHP. Oracle only; no TA-Lib code is in this repository.
 *   pandas-ta-classic 0.9.0 (MIT) — BIAS, TTM Trend. Oracle only.
 *   OpenAlgo indicator library, `indicators/MIT/` (MIT; ports by marketcalls of
 *     mihakralj/pinescript, MIT) — ASI, BIAS (cross-checks), VROC, BBI, APZ,
 *     Coral, standard error, Ehlers Decycler, Reflex, Trendflex and Ultimate
 *     Smoother. Its JavaScript is run unmodified by
 *     `tests/fixtures/ta08/gen_ta08_oa.mjs`; none of it is copied here. Its
 *     GPL-3.0 and MPL-2.0 directories were not opened for this batch.
 *   numpy 2.5 (`polyfit`, BSD-3-Clause) — the least-squares fit behind the
 *     Standard Error Bands vector.
 *
 * ── Seeding ────────────────────────────────────────────────────────────────
 *
 * Where a reference seeds a recursion differently from the published listing
 * (OpenAlgo's zero-initialised or bias-corrected averages), ours follows the
 * listing and the test compares from the bar where the two have converged to
 * 1e-9; the vector's notes say from which bar and why.
 * ──────────────────────────────────────────────────────────────────────────── */
import { linreg, rma, sma } from "../core";
import { overFinite, swissArmyKnife } from "./ta07";

const finiteOrNaN = (v: number): number => (Number.isFinite(v) ? v : NaN);
const isNum = (v: number): boolean => Number.isFinite(v);

/** Shift a series forward by `k` bars (value at i is src[i − k]). */
function lag(src: readonly number[], k: number): number[] {
  return src.map((_, i) => (i - k >= 0 ? src[i - k]! : NaN));
}

// ── Wilder's Swing Index and Accumulative Swing Index ──────────────────────

/**
 * Welles Wilder's Swing Index (New Concepts in Technical Trading Systems,
 * 1978), and its running total, the Accumulative Swing Index.
 *
 *   SI = 50 · (C − C₁ + ½(C − O) + ¼(C₁ − O₁)) / R · K / T
 *
 * K the larger of |H − C₁| and |L − C₁|, T the limit move, R Wilder's range
 * rule. Bar 0 has no previous bar: SI is na there and ASI 0 (TA-Lib). A bar
 * with a missing price is na and adds nothing.
 */
export function swingIndex(
  open: number[], high: number[], low: number[], close: number[], limitMove = 3
): { si: number[]; asi: number[] } {
  const n = close.length;
  const si = new Array<number>(n).fill(NaN);
  const asi = new Array<number>(n).fill(NaN);
  const t = limitMove > 0 ? limitMove : NaN;
  let acc = 0;
  let started = false;
  for (let i = 0; i < n; i++) {
    const o = open[i]!;
    const h = high[i]!;
    const l = low[i]!;
    const c = close[i]!;
    if (!isNum(o) || !isNum(h) || !isNum(l) || !isNum(c)) continue;
    let s = 0;
    const c1 = i > 0 ? close[i - 1]! : NaN;
    const o1 = i > 0 ? open[i - 1]! : NaN;
    if (started && isNum(c1) && isNum(o1)) {
      const hc = Math.abs(h - c1);
      const lc = Math.abs(l - c1);
      const hl = Math.abs(h - l);
      const co = Math.abs(c1 - o1);
      const k = Math.max(hc, lc);
      const r = hc >= lc && hc >= hl ? hc - 0.5 * lc + 0.25 * co
        : lc >= hc && lc >= hl ? lc - 0.5 * hc + 0.25 * co
          : hl + 0.25 * co;
      const swing = c - c1 + 0.5 * (c - o) + 0.25 * (c1 - o1);
      s = r !== 0 ? finiteOrNaN(((50 * swing) / r) * (k / t)) : 0;
      if (Number.isNaN(s)) s = 0;
    }
    // SI needs a previous bar, so it starts at the second; ASI is 0 on the first.
    if (started) si[i] = s;
    started = true;
    acc += s;
    asi[i] = acc;
  }
  return { si, asi };
}

// ── momentum ────────────────────────────────────────────────────────────────

/**
 * BIAS (disparity): how far the source is from its simple average, in percent
 * — 100·(src / SMA(src, n) − 1). A common Asian-market oscillator.
 */
export function bias(src: number[], len = 26): number[] {
  const m = sma(src, len);
  return src.map((v, i) => {
    const a = m[i]!;
    return Number.isNaN(a) || a === 0 || Number.isNaN(v) ? NaN : finiteOrNaN(100 * (v / a - 1));
  });
}

/**
 * Bill Williams' Gator Oscillator (New Trading Dimensions, 1998): the distance
 * between the Alligator's jaw and teeth above zero, and between its teeth and
 * lips below, each line being an SMMA of the median price displaced forward.
 *
 * Returned UNdisplaced, as TA-Lib's GATOR: `upper[i]` compares the jaw and
 * teeth that the chart draws `upperOffset` bars later, so the study applies
 * that offset at plot time (registry rule: displacement is never inside the
 * maths). With the defaults that is |jaw[i − 3] − teeth[i]| drawn 5 bars on.
 */
export function gatorOscillator(
  high: number[], low: number[],
  jawLen = 13, jawShift = 8, teethLen = 8, teethShift = 5, lipsLen = 5, lipsShift = 3
): { upper: number[]; lower: number[]; upperOffset: number; lowerOffset: number } {
  const median = high.map((h, i) => (h + low[i]!) / 2);
  const jaw = rma(median, jawLen);
  const teeth = rma(median, teethLen);
  const lips = rma(median, lipsLen);
  const upperOffset = Math.min(jawShift, teethShift);
  const lowerOffset = Math.min(teethShift, lipsShift);
  const j = lag(jaw, jawShift - upperOffset);
  const tU = lag(teeth, teethShift - upperOffset);
  const tL = lag(teeth, teethShift - lowerOffset);
  const l = lag(lips, lipsShift - lowerOffset);
  const upper = j.map((v, i) => Math.abs(v - tU[i]!));
  const lower = tL.map((v, i) => -Math.abs(v - l[i]!));
  // Both reported from the bar the later of the two exists, as TA-Lib does.
  const from = Math.max(upper.findIndex(Number.isFinite), lower.findIndex(Number.isFinite));
  const mask = (s: number[]) => s.map((v, i) => (from < 0 || i < from ? NaN : v));
  return {
    upper: mask(upper),
    lower: mask(lower),
    upperOffset,
    lowerOffset,
  };
}

/**
 * TTM Trend (John Carter, Mastering the Trade): +1 when the close is above the
 * average HL2 of the `len` bars BEFORE it, −1 otherwise.
 */
export function ttmTrend(high: number[], low: number[], close: number[], len = 6): number[] {
  const avg = lag(sma(high.map((h, i) => (h + low[i]!) / 2), len), 1);
  return close.map((c, i) => {
    const a = avg[i]!;
    return Number.isNaN(a) || Number.isNaN(c) ? NaN : c > a ? 1 : -1;
  });
}

// ── volume ──────────────────────────────────────────────────────────────────

/**
 * Relative Volume: this bar's volume over the average volume of the `len`
 * bars before it (TA-Lib RVOL). 1 is ordinary, 2 is twice the recent norm.
 */
export function relativeVolume(volume: number[], len = 20): number[] {
  const prior = lag(sma(volume, len), 1);
  return volume.map((v, i) => {
    const a = prior[i]!;
    return Number.isNaN(a) || a === 0 || Number.isNaN(v) ? NaN : finiteOrNaN(v / a);
  });
}

/** Volume Rate of Change: percent change of volume over `len` bars. */
export function volumeRoc(volume: number[], len = 12): number[] {
  return volume.map((v, i) => {
    const p = i >= len ? volume[i - len]! : NaN;
    return Number.isNaN(p) || p === 0 || Number.isNaN(v) ? NaN : finiteOrNaN((100 * (v - p)) / p);
  });
}

// ── moving averages and bands ───────────────────────────────────────────────

/**
 * Bull and Bear Index (多空指标): the mean of four simple averages, 3, 6, 12
 * and 24 bars by default. Price above it reads bullish.
 */
export function bullBearIndex(src: number[], p1 = 3, p2 = 6, p3 = 12, p4 = 24): number[] {
  const a = sma(src, p1);
  const b = sma(src, p2);
  const c = sma(src, p3);
  const d = sma(src, p4);
  return a.map((v, i) => (v + b[i]! + c[i]! + d[i]!) / 4);
}

/** An EMA with a real-valued alpha, seeded at the first finite value. */
function emaAlpha(src: readonly number[], alpha: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let s = NaN;
  for (let i = 0; i < src.length; i++) {
    const v = src[i]!;
    if (Number.isNaN(v)) continue;
    s = Number.isNaN(s) ? v : alpha * v + (1 - alpha) * s;
    out[i] = s;
  }
  return out;
}

/**
 * Lee Leibfarth's Adaptive Price Zone (TASC, September 2006): a double EMA of
 * price with period √n, and bands `bandPct` double EMAs of the bar range
 * either side. The EMAs are seeded at the first value.
 */
export function adaptivePriceZone(
  src: number[], high: number[], low: number[], len = 20, bandPct = 2
): { middle: number[]; upper: number[]; lower: number[] } {
  const alpha = 2 / (Math.sqrt(len) + 1);
  const mid = emaAlpha(emaAlpha(src, alpha), alpha);
  const rng = emaAlpha(emaAlpha(high.map((h, i) => h - low[i]!), alpha), alpha);
  return {
    middle: mid,
    upper: mid.map((m, i) => m + bandPct * rng[i]!),
    lower: mid.map((m, i) => m - bandPct * rng[i]!),
  };
}

/**
 * Coral Trend: six cascaded EMAs (alpha 2/(d+1), d = (n−1)/2 + 1) recombined
 * with Tillson-style weights of the constant `cd` — the MT4 "Coral" filter as
 * published by LazyBear on TradingView. Each stage is seeded at the first
 * price rather than at 0, so the line starts on the price instead of rising
 * from zero; the two agree to 1e-9 after a few hundred bars.
 */
export function coralTrend(src: number[], len = 21, cd = 0.4): number[] {
  const di = (len - 1) / 2 + 1;
  const c1 = 2 / (di + 1);
  const cd2 = cd * cd;
  const cd3 = cd2 * cd;
  const w3 = 3 * (cd2 + cd3);
  const w4 = -3 * (2 * cd2 + cd + cd3);
  const w5 = 3 * cd + 1 + cd3 + 3 * cd2;
  const e1 = emaAlpha(src, c1);
  const e2 = emaAlpha(e1, c1);
  const e3 = emaAlpha(e2, c1);
  const e4 = emaAlpha(e3, c1);
  const e5 = emaAlpha(e4, c1);
  const e6 = emaAlpha(e5, c1);
  return e6.map((v, i) => (Number.isNaN(src[i]!) ? NaN : -cd3 * v + w3 * e5[i]! + w4 * e4[i]! + w5 * e3[i]!));
}

/**
 * The standard error of a rolling least-squares line: √(SSE / (n − 2)) of the
 * residuals over the last `len` bars. Needs n ≥ 3.
 */
export function standardError(src: number[], len = 21): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  if (len < 3) return out;
  const sumX = (len * (len - 1)) / 2;
  const sumX2 = ((len - 1) * len * (2 * len - 1)) / 6;
  const denom = len * sumX2 - sumX * sumX;
  outer: for (let i = len - 1; i < n; i++) {
    let sumY = 0;
    let sumXY = 0;
    for (let k = 0; k < len; k++) {
      const v = src[i - len + 1 + k]!;
      if (!isNum(v)) continue outer;
      sumY += v;
      sumXY += k * v;
    }
    const slope = (len * sumXY - sumX * sumY) / denom;
    const intercept = (sumY - slope * sumX) / len;
    let sse = 0;
    for (let k = 0; k < len; k++) {
      const r = src[i - len + 1 + k]! - (intercept + slope * k);
      sse += r * r;
    }
    out[i] = Math.sqrt(Math.max(0, sse / (len - 2)));
  }
  return out;
}

/**
 * Jon Andersen's Standard Error Bands (TASC, September 1996): the linear
 * regression end point ± `mult` standard errors, each line then smoothed by an
 * SMA of `smooth` bars (1 = unsmoothed).
 */
export function standardErrorBands(
  src: number[], len = 21, mult = 2, smooth = 3
): { middle: number[]; upper: number[]; lower: number[]; stderr: number[] } {
  const reg = linreg(src, len, 0);
  const se = standardError(src, len);
  const up = reg.map((r, i) => r + mult * se[i]!);
  const dn = reg.map((r, i) => r - mult * se[i]!);
  const s = (x: number[]) => (smooth > 1 ? sma(x, smooth) : x);
  return { middle: s(reg), upper: s(up), lower: s(dn), stderr: se };
}

// ── Ehlers filters ──────────────────────────────────────────────────────────

const DEG = Math.PI / 180;

/**
 * Ehlers' Swiss Army Knife high-pass filters (TASC, January 2006), as TA-Lib's
 * SWAK_HP (one pole) and SWAK_2PHP (two poles): the source with its cycles
 * longer than `len` bars removed, oscillating around zero.
 */
export function ehlersHighPass(src: number[], len = 20, poles: 1 | 2 = 1): number[] {
  if (poles === 1) {
    const c = Math.cos((360 / len) * DEG);
    const alpha = (c + Math.sin((360 / len) * DEG) - 1) / c;
    return swissArmyKnife(src, 1 - alpha / 2, 1, -1, 0, 1 - alpha, 0, "zero");
  }
  const beta = 2.415 * (1 - Math.cos((360 / len) * DEG));
  const alpha = -beta + Math.sqrt(beta * beta + 2 * beta);
  return swissArmyKnife(src, (1 - alpha / 2) * (1 - alpha / 2), 1, -2, 1, 2 * (1 - alpha), -(1 - alpha) * (1 - alpha), "zero");
}

/**
 * Ehlers' Decycler (TASC, September 2015): the source minus its two-pole
 * high-pass at `period` (0.707 critical damping), i.e. the trend with the
 * cycles shorter than `period` removed and almost no lag. The high-pass is 0
 * on the first two bars, as in Ehlers' listing.
 */
export function decycler(src: number[], period = 60): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const arg = (0.707 * 2 * Math.PI) / period;
  const alpha = (Math.cos(arg) + Math.sin(arg) - 1) / Math.cos(arg);
  const a = (1 - alpha / 2) * (1 - alpha / 2);
  const b = 2 * (1 - alpha);
  const c = -(1 - alpha) * (1 - alpha);
  let hp1 = 0;
  let hp2 = 0;
  let x1 = NaN;
  let x2 = NaN;
  let seen = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i]!;
    if (!isNum(x)) continue;
    const hp = seen < 2 ? 0 : a * (x - 2 * x1 + x2) + b * hp1 + c * hp2;
    hp2 = hp1;
    hp1 = hp;
    x2 = x1;
    x1 = x;
    seen++;
    out[i] = finiteOrNaN(x - hp);
  }
  return out;
}

/** Ehlers' Super Smoother coefficients with exact π (TASC 2020 listings). */
function superSmootherCoefs(period: number): { c1: number; c2: number; c3: number } {
  const a1 = Math.exp((-1.414 * Math.PI) / period);
  const c2 = 2 * a1 * Math.cos((1.414 * Math.PI) / period);
  const c3 = -a1 * a1;
  return { c1: 1 - c2 - c3, c2, c3 };
}

/** Super Smoother of the two-bar average, seeded at the price for two bars. */
function smoothedForFlex(src: number[], len: number): number[] {
  const { c1, c2, c3 } = superSmootherCoefs(0.5 * len);
  const out = new Array<number>(src.length).fill(NaN);
  let f1 = NaN;
  let f2 = NaN;
  let x1 = NaN;
  let seen = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i]!;
    if (!isNum(x)) continue;
    const f = seen < 2 ? x : (c1 * (x + x1)) / 2 + c2 * f1 + c3 * f2;
    f2 = f1;
    f1 = f;
    x1 = x;
    seen++;
    out[i] = f;
  }
  return out;
}

/**
 * Ehlers' Reflex and Trendflex (TASC, February 2020). Both smooth the source
 * with a Super Smoother of half the length, then measure, over `len` bars,
 *
 *   Reflex     the filter's deviation from the straight line joining its
 *              value `len` bars ago to now (the cycle component), and
 *   Trendflex  the filter's average rise over its own past values (the trend),
 *
 * each normalised by its root-mean-square (an EMA of the square, alpha 0.04),
 * so ±1 is a typical swing. First value at bar `len`.
 */
export function reflexTrendflex(src: number[], len = 20): { reflex: number[]; trendflex: number[] } {
  const f = smoothedForFlex(src, len);
  const n = src.length;
  const reflex = new Array<number>(n).fill(NaN);
  const trendflex = new Array<number>(n).fill(NaN);
  let msR = 0;
  let msT = 0;
  for (let i = len; i < n; i++) {
    let ok = isNum(f[i]!) && isNum(f[i - len]!);
    for (let k = 1; ok && k < len; k++) ok = isNum(f[i - k]!);
    if (!ok) continue;
    const slope = (f[i - len]! - f[i]!) / len;
    let sumR = 0;
    let sumT = 0;
    for (let k = 1; k <= len; k++) {
      sumR += f[i]! + k * slope - f[i - k]!;
      sumT += f[i]! - f[i - k]!;
    }
    sumR /= len;
    sumT /= len;
    msR = 0.04 * sumR * sumR + 0.96 * msR;
    msT = 0.04 * sumT * sumT + 0.96 * msT;
    reflex[i] = msR > 0 ? sumR / Math.sqrt(msR) : 0;
    trendflex[i] = msT > 0 ? sumT / Math.sqrt(msT) : 0;
  }
  return { reflex, trendflex };
}

/**
 * Ehlers' Ultimate Smoother (TASC, April 2024): a two-pole filter built as
 * the source minus a high-pass, so it has no lag in the pass band.
 *
 *   US = (1−c1)·x + (2c1−c2)·x₁ − (c1+c3)·x₂ + c2·US₁ + c3·US₂
 *
 * with the Super Smoother's c2, c3 and c1 = (1 + c2 − c3)/4. As in Ehlers'
 * listing the output is the price itself on the first three bars.
 */
export function ultimateSmoother(src: number[], len = 20): number[] {
  const arg = (Math.SQRT2 * Math.PI) / len;
  const a1 = Math.exp(-arg);
  const c2 = 2 * a1 * Math.cos(arg);
  const c3 = -a1 * a1;
  const c1 = (1 + c2 - c3) / 4;
  const out = new Array<number>(src.length).fill(NaN);
  let x1 = NaN;
  let x2 = NaN;
  let u1 = NaN;
  let u2 = NaN;
  let seen = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i]!;
    if (!isNum(x)) continue;
    const u = seen < 3 ? x : (1 - c1) * x + (2 * c1 - c2) * x1 - (c1 + c3) * x2 + c2 * u1 + c3 * u2;
    x2 = x1;
    x1 = x;
    u2 = u1;
    u1 = u;
    seen++;
    out[i] = finiteOrNaN(u);
  }
  return out;
}

/**
 * Ehlers' Cyber Cycle (Cybernetic Analysis for Stocks and Futures, 2004): a
 * two-pole high-pass of a 4-bar FIR smoothing of price, with the previous
 * bar's value as its trigger. Ehlers' start-up rule: (P − 2P₁ + P₂)/4 for the
 * first six bars, then the recursion. First value at bar 2 (needs P₂).
 */
export function cyberCycle(src: number[], alpha = 0.07): { cycle: number[]; trigger: number[] } {
  // An na bar (a study source's warm-up, a gap) is skipped, not carried.
  return overFinite(src, (c) => cyberCycleCore(c, alpha));
}

function cyberCycleCore(src: number[], alpha: number): { cycle: number[]; trigger: number[] } {
  const n = src.length;
  const cycle = new Array<number>(n).fill(NaN);
  const trigger = new Array<number>(n).fill(NaN);
  const a = (1 - 0.5 * alpha) * (1 - 0.5 * alpha);
  const b = 2 * (1 - alpha);
  const c = -(1 - alpha) * (1 - alpha);
  const smooth = new Array<number>(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const p = src[i]!;
    if (i >= 3) smooth[i] = (p + 2 * src[i - 1]! + 2 * src[i - 2]! + src[i - 3]!) / 6;
    if (i < 2) continue;
    if (i < 6) cycle[i] = (p - 2 * src[i - 1]! + src[i - 2]!) / 4;
    else {
      cycle[i] = a * (smooth[i]! - 2 * smooth[i - 1]! + smooth[i - 2]!) + b * cycle[i - 1]! + c * cycle[i - 2]!;
    }
    cycle[i] = finiteOrNaN(cycle[i]!);
    trigger[i] = cycle[i - 1]!;
  }
  return { cycle, trigger };
}

/**
 * Ehlers' Laguerre Filter (Time Warp — Without Space Travel, 2004): a
 * four-stage Laguerre all-pass cascade of price, averaged with weights
 * 1-2-2-1. `gamma` (0–1) trades lag for smoothness. Every stage starts at the
 * first price (the same seeding as TA-07's Laguerre RSI).
 */
export function laguerreFilter(src: number[], gamma = 0.8): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let l0 = NaN;
  let l1 = NaN;
  let l2 = NaN;
  let l3 = NaN;
  for (let i = 0; i < src.length; i++) {
    const x = src[i]!;
    if (!isNum(x)) continue;
    if (Number.isNaN(l0)) {
      l0 = l1 = l2 = l3 = x;
    } else {
      const p0 = l0;
      const p1 = l1;
      const p2 = l2;
      l0 = (1 - gamma) * x + gamma * p0;
      l1 = -gamma * l0 + p0 + gamma * p1;
      l2 = -gamma * l1 + p1 + gamma * p2;
      l3 = -gamma * l2 + p2 + gamma * l3;
    }
    out[i] = (l0 + 2 * l1 + 2 * l2 + l3) / 6;
  }
  return out;
}

/**
 * Ehlers' Voss Predictive Filter (TASC, August 2019): a band-pass at `period`
 * (fractional `bandwidth`) and the Voss predictor, which leads it by about
 * `predict` bars. Per Ehlers' listing the band-pass is 0 on the first six
 * bars and the predictor's past values before bar 0 are 0. "Bars" are the
 * source's finite values: an na bar is na in both outputs and holds state.
 */
export function vossPredictor(
  src: number[], period = 20, predict = 3, bandwidth = 0.25
): { filt: number[]; voss: number[] } {
  // An na bar (a study source's warm-up, a gap) is skipped and holds the
  // filter's state, as the Cyber Cycle's does (REVIEW-TA-08 L1): reading it
  // as 0 restarted the band-pass from zero after every gap.
  return overFinite(src, (c) => vossCore(c, period, predict, bandwidth));
}

function vossCore(
  src: number[], period: number, predict: number, bandwidth: number
): { filt: number[]; voss: number[] } {
  const n = src.length;
  const filt = new Array<number>(n).fill(NaN);
  const voss = new Array<number>(n).fill(NaN);
  const order = 3 * predict;
  const f1 = Math.cos((2 * Math.PI) / period);
  const g1 = Math.cos((bandwidth * 2 * Math.PI) / period);
  const s1 = 1 / g1 - Math.sqrt(1 / (g1 * g1) - 1);
  if (!isNum(s1)) return { filt, voss };
  const past = (arr: number[], k: number) => (k >= 0 && isNum(arr[k]!) ? arr[k]! : 0);
  for (let i = 0; i < n; i++) {
    if (!isNum(src[i]!)) continue;
    const f = i <= 5 ? 0
      : 0.5 * (1 - s1) * (src[i]! - src[i - 2]!) + f1 * (1 + s1) * past(filt, i - 1) - s1 * past(filt, i - 2);
    filt[i] = finiteOrNaN(f);
    let sumC = 0;
    for (let k = 0; k < order; k++) sumC += ((k + 1) / order) * past(voss, i - (order - k));
    voss[i] = finiteOrNaN(((3 + order) / 2) * f - sumC);
  }
  return { filt, voss };
}
