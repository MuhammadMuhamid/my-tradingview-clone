/* ────────────────────────────────────────────────────────────────────────────
 * TA-07 BATCH: indicators added by REUSE of published, permissively licensed
 * implementations, each checked against an independent library's output.
 *
 * Arrays in, arrays out, NaN for na. The only import is `../core`, so this
 * file can be mirrored into `backend/src/ta/batches/` if an alert ever needs
 * one of these. Nothing reads them on the server today.
 *
 * ── Where the maths comes from (licences and attribution) ──────────────────
 *
 * Ported, with their licence notices kept here as MIT requires:
 *
 *   pandas-ta-classic — MIT. Copyright (c) 2021+ pandas-ta contributors,
 *     Copyright (c) 2024+ pandas-ta-classic contributors
 *     (github.com/xgboosted/pandas-ta-classic). The Hilbert-transform kernel
 *     (`cycles/_hilbert.py`), MAMA (`overlap/mama.py`) and FRAMA
 *     (`overlap/frama.py`) are line-for-line ports of its TA-Lib-compatible
 *     loops; Laguerre RSI (`momentum/lrsi.py`), Even Better Sinewave
 *     (`cycles/ebsw.py`) and BRAR (`momentum/brar.py`) are ports of its own
 *     implementations; other studies follow its published formulas.
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a
 *   copy of this software and associated documentation files (the
 *   "Software"), to deal in the Software without restriction, including
 *   without limitation the rights to use, copy, modify, merge, publish,
 *   distribute, sublicense, and/or sell copies of the Software, and to permit
 *   persons to whom the Software is furnished to do so, subject to the
 *   following conditions:
 *
 *   The above copyright notice and this permission notice shall be included
 *   in all copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
 *   OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 *   MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
 *   NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 *   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
 *   OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
 *   USE OR OTHER DEALINGS IN THE SOFTWARE.
 *
 * Simple compositions of `core` primitives (T3, TRIMA, ZLEMA, Acceleration
 * Bands …) are written from the authors' published definitions; no code was
 * needed for them beyond what `core` already has.
 *
 * ── How it is checked ──────────────────────────────────────────────────────
 *
 * `tests/fixtures/ta07/gen_ta07.py` runs TA-Lib (C library, BSD-3-Clause) on
 * the BTCUSDT 4h fixture and writes vectors; `tests/ta07ReferenceVectors.test.ts`
 * asserts identical na positions and values to 1e-9 relative (1e-8 for the
 * Hilbert studies). TA-Lib is NOT a source of this code — it is a separate C
 * implementation — and pandas-ta-classic's own (talib=False) output is
 * recorded beside it as a cross-check.
 *
 * ── Seeding ────────────────────────────────────────────────────────────────
 *
 * Where a study is a recursion, its seed is TA-Lib's, stated on the function.
 * A study's first value is at TA-Lib's lookback, so the na prefix matches too.
 * ──────────────────────────────────────────────────────────────────────────── */
import {
  ema, highest, linreg, lowest, rma, rollSum, rsi, sma, stdev, stochasticRaw, trueRange,
} from "../core";

const finiteOrNaN = (v: number): number => (Number.isFinite(v) ? v : NaN);

/** Index of the first finite value, or `n` when there is none. */
function firstFinite(src: readonly number[]): number {
  for (let i = 0; i < src.length; i++) if (Number.isFinite(src[i]!)) return i;
  return src.length;
}

/**
 * Run a recursion over the finite values only, and put its outputs back on
 * the bars they came from: an na bar is na in every output and leaves the
 * recursion's state exactly as it was (core's "a NaN input preserves state").
 * For ports whose delay lines would otherwise carry a NaN forward for ever.
 */
export function overFinite<T extends { [K in keyof T]: number[] }>(src: number[], run: (c: number[]) => T): T {
  const at: number[] = [];
  for (let i = 0; i < src.length; i++) if (Number.isFinite(src[i]!)) at.push(i);
  if (at.length === src.length) return run(src);
  const compact = run(at.map((i) => src[i]!));
  const out: Record<string, number[]> = {};
  for (const [key, series] of Object.entries(compact) as [string, number[]][]) {
    const full = new Array<number>(src.length).fill(NaN);
    for (let j = 0; j < at.length; j++) full[at[j]!] = series[j]!;
    out[key] = full;
  }
  return out as unknown as T;
}

// ── moving averages ─────────────────────────────────────────────────────────

/**
 * Tillson T3: the generalised DEMA `GD(x) = EMA(x)·(1+v) − EMA(EMA(x))·v`
 * applied three times, written as the usual six-EMA expansion. Each EMA is
 * `core.ema`, seeded by the SMA of its first window, so the first value is at
 * bar 6·(len − 1), as TA-Lib's.
 */
export function t3(src: number[], len = 5, vfactor = 0.7): number[] {
  const e1 = ema(src, len);
  const e2 = ema(e1, len);
  const e3 = ema(e2, len);
  const e4 = ema(e3, len);
  const e5 = ema(e4, len);
  const e6 = ema(e5, len);
  const v = vfactor;
  const c1 = -v * v * v;
  const c2 = 3 * v * v + 3 * v * v * v;
  const c3 = -6 * v * v - 3 * v - 3 * v * v * v;
  const c4 = 1 + 3 * v + v * v * v + 3 * v * v;
  return e6.map((x, i) => c1 * x + c2 * e5[i]! + c3 * e4[i]! + c4 * e3[i]!);
}

/**
 * Triangular moving average: an SMA of an SMA whose lengths add to `len + 1`,
 * so the weights rise linearly to the middle of the window and fall again.
 * Odd n: SMA((n+1)/2) twice. Even n: SMA(n/2) then SMA(n/2 + 1).
 */
export function trima(src: number[], len = 20): number[] {
  const a = len % 2 === 1 ? (len + 1) / 2 : len / 2;
  const b = len % 2 === 1 ? (len + 1) / 2 : len / 2 + 1;
  return sma(sma(src, a), b);
}

/**
 * Zero-lag EMA (Ehlers & Way): an EMA of `2·src − src[lag]`, lag ⌊(n−1)/2⌋,
 * which removes the EMA's lag on a straight-line trend.
 */
export function zlema(src: number[], len = 20): number[] {
  const lag = Math.floor((len - 1) / 2);
  const de = src.map((v, i) => (i >= lag ? 2 * v - src[i - lag]! : NaN));
  return ema(de, len);
}

/**
 * Chande's Variable Index Dynamic Average: an EMA whose smoothing constant is
 * scaled by |CMO| over `cmoLen` bars, so it speeds up in a directional move
 * and nearly stops in a sideways one.
 *
 * TA-Lib's seeding: the recursion starts from the first price, using the CMO
 * of however many changes exist until `cmoLen` do; values are reported from
 * bar `cmoLen`. A missing price emits na and leaves the average where it was.
 */
export function vidya(src: number[], len = 20, cmoLen = 9): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const start = firstFinite(src);
  if (start >= n) return out;
  const alpha = 2 / (len + 1);
  let prev = src[start]!;
  for (let i = start + 1; i < n; i++) {
    const v = src[i]!;
    if (!Number.isFinite(v)) continue;
    let up = 0;
    let dn = 0;
    for (let k = Math.max(start + 1, i - cmoLen + 1); k <= i; k++) {
      const d = src[k]! - src[k - 1]!;
      if (d > 0) up += d; else if (d < 0) dn -= d;
    }
    const k = up + dn !== 0 ? Math.abs((up - dn) / (up + dn)) : 0;
    prev = alpha * k * v + (1 - alpha * k) * prev;
    if (i - start >= cmoLen) out[i] = prev;
  }
  return out;
}

/**
 * Ehlers' Fractal Adaptive Moving Average on hl2. The fractal dimension of the
 * window comes from the high-low range of each half and of the whole:
 * alpha = exp(−4.6·log2((R1 + R2)/R)), between 0.01 and 1. A window in which
 * either half has no range, or the halves do not overlap enough to give a
 * dimension above 1, follows the price (alpha 1), as TA-Lib's FRAMA does.
 * Seeded with the price at bar `len − 1`; first value at bar `len`. `len` is
 * rounded down to an even number.
 *
 * Port of pandas-ta-classic `_frama_loop` (MIT).
 */
export function frama(high: number[], low: number[], len = 16): number[] {
  const n = high.length;
  const out = new Array<number>(n).fill(NaN);
  const full = Math.max(2, len - (len % 2));
  const half = full / 2;
  const price = high.map((h, i) => (h + low[i]!) / 2);
  const high1 = highest(high, half);
  const low1 = lowest(low, half);
  if (n <= full) return out;
  const expScale = -4.6 / Math.LN2;
  let previous = price[full - 1]!;
  for (let i = full; i < n; i++) {
    const h1 = high1[i]!;
    const l1 = low1[i]!;
    const h2 = high1[i - half]!;
    const l2 = low1[i - half]!;
    const p = price[i]!;
    if ([h1, l1, h2, l2, p].some((x) => !Number.isFinite(x))) continue;
    const r1 = h1 - l1;
    const r2 = h2 - l2;
    const r = Math.max(h1, h2) - Math.min(l1, l2);
    if (r1 > 0 && r2 > 0 && r1 + r2 > r) {
      const alpha = Math.exp(expScale * Math.log((r1 + r2) / r));
      previous = (1 - alpha) * previous + alpha * p;
    } else {
      previous = p;
    }
    out[i] = finiteOrNaN(previous);
  }
  return out;
}

/**
 * Ehlers' two-pole Super Smoother, in his published form and TA-Lib's
 * constants: a = exp(−1.414·3.14159/n), b = 2a·cos(1.414·180°/n), input the
 * average of this and the previous price. The first three bars are the price
 * itself ("if CurrentBar < 3"), and values are reported from bar
 * max(n − 1, 3), as TA-Lib's SSF.
 */
export function superSmoother(src: number[], len = 10): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const start = firstFinite(src);
  if (start >= n) return out;
  const a = Math.exp((-1.414 * 3.14159) / len);
  const c2 = 2 * a * Math.cos((1.414 * Math.PI) / len);
  const c3 = -a * a;
  const c1 = 1 - c2 - c3;
  const report = start + Math.max(len - 1, 3);
  let s1 = NaN; // previous output
  let s2 = NaN; // the one before
  let prevIn = NaN;
  let k = 0; // bars of state so far
  for (let i = start; i < n; i++) {
    const v = src[i]!;
    if (!Number.isFinite(v)) continue;
    const s = k < 3 ? v : c1 * (v + prevIn) / 2 + c2 * s1 + c3 * s2;
    s2 = s1;
    s1 = s;
    prevIn = v;
    k++;
    if (i >= report) out[i] = finiteOrNaN(s);
  }
  return out;
}

// ── bands ───────────────────────────────────────────────────────────────────

/**
 * Price Headley's Acceleration Bands: SMAs of the high and low pushed out by
 * `factor` times the bar's relative range, (high − low)/(high + low), around
 * the SMA of the close. TA-Lib's ACCBANDS is factor 4.
 */
export function accelerationBands(
  high: number[], low: number[], close: number[], len = 20, factor = 4
): { upper: number[]; middle: number[]; lower: number[] } {
  const ratio = high.map((h, i) => {
    const l = low[i]!;
    return h + l === 0 ? NaN : (factor * (h - l)) / (h + l);
  });
  const up = high.map((h, i) => h * (1 + ratio[i]!));
  const dn = low.map((l, i) => l * (1 - ratio[i]!));
  return { upper: sma(up, len), middle: sma(close, len), lower: sma(dn, len) };
}

// ── Ehlers' Hilbert transform (TA-Lib's HT_* family) ────────────────────────

export interface HilbertResult {
  period: number[];
  phase: number[];
  inphase: number[];
  quadrature: number[];
  sine: number[];
  leadsine: number[];
  trendmode: number[];
  trendline: number[];
}

/**
 * TA-Lib's lookbacks: HT_DCPERIOD and HT_PHASOR start their recursion at bar
 * 12 and report from bar 32; HT_DCPHASE, HT_SINE, HT_TRENDMODE and
 * HT_TRENDLINE start at bar 37 and report from bar 63. The start changes the
 * values (it is where the recursion's state begins), so it is a parameter.
 */
export const HT_SHORT = { start: 12, lookback: 32 } as const;
export const HT_LONG = { start: 37, lookback: 63 } as const;

/**
 * Ehlers' Hilbert-transform cycle measurement, every output at once.
 *
 * Port of pandas-ta-classic `_hilbert_transform_loop` (MIT), which reproduces
 * TA-Lib's algorithm: WMA(4) smoothing, the 4-tap FIR Hilbert transform, the
 * homodyne discriminator with its period clamps, the DC phase by DFT over the
 * rounded period, and TA-Lib's four-step trend-mode rule. Bars before the
 * first finite price, and inside the lookback, are na. A missing price makes
 * every output na on that bar and leaves the recursion where it was, so one
 * gap in a `study:` source does not blank everything after it.
 */
export function hilbertTransform(
  src: number[], opts: { start: number; lookback: number } = HT_SHORT
): HilbertResult {
  return overFinite(src, (c) => hilbertCore(c, opts));
}

function hilbertCore(src: number[], opts: { start: number; lookback: number }): HilbertResult {
  const total = src.length;
  const nan = () => new Array<number>(total).fill(NaN);
  const res: HilbertResult = {
    period: nan(), phase: nan(), inphase: nan(), quadrature: nan(),
    sine: nan(), leadsine: nan(), trendmode: nan(), trendline: nan(),
  };
  const first = firstFinite(src);
  const c = src.slice(first);
  const m = c.length;
  if (m === 0) return res;
  const zeros = () => new Float64Array(m);
  const smoothPrice = zeros();
  const detrend = zeros();
  const i1 = zeros();
  const q1 = zeros();
  const ji = zeros();
  const jq = zeros();
  const i2 = zeros();
  const q2 = zeros();
  const re = zeros();
  const im = zeros();
  const period = zeros();
  const smoothPeriod = new Float64Array(m).fill(NaN);
  const itTrend = zeros();
  const cum = new Float64Array(m + 1);
  for (let k = 0; k < m; k++) cum[k + 1] = cum[k]! + c[k]!;
  const htStart = opts.start;
  const report = opts.lookback;
  const fir = (x: Float64Array, i: number) =>
    0.0962 * x[i]! + 0.5769 * x[i - 2]! - 0.5769 * x[i - 4]! - 0.0962 * x[i - 6]!;
  const deg = 180 / Math.PI;

  let daysInTrend = 0;
  let prevSine = 0;
  let prevLeadSine = 0;
  let prevDcPhase = 0;

  for (let i = 0; i < m; i++) {
    if (i >= htStart && i >= 3) {
      smoothPrice[i] = (4 * c[i]! + 3 * c[i - 1]! + 2 * c[i - 2]! + c[i - 3]!) / 10;
    }
    if (i < htStart) {
      period[i] = 0;
      smoothPeriod[i] = 0;
      continue;
    }
    const adj = 0.075 * period[i - 1]! + 0.54;
    detrend[i] = fir(smoothPrice, i) * adj;
    q1[i] = fir(detrend, i) * adj;
    i1[i] = detrend[i - 3]!;
    ji[i] = fir(i1, i) * adj;
    jq[i] = fir(q1, i) * adj;
    i2[i] = i1[i]! - jq[i]!;
    q2[i] = q1[i]! + ji[i]!;
    i2[i] = 0.2 * i2[i]! + 0.8 * i2[i - 1]!;
    q2[i] = 0.2 * q2[i]! + 0.8 * q2[i - 1]!;
    re[i] = i2[i]! * i2[i - 1]! + q2[i]! * q2[i - 1]!;
    im[i] = i2[i]! * q2[i - 1]! - q2[i]! * i2[i - 1]!;
    re[i] = 0.2 * re[i]! + 0.8 * re[i - 1]!;
    im[i] = 0.2 * im[i]! + 0.8 * im[i - 1]!;
    let p = im[i]! !== 0 && re[i]! !== 0 ? 360 / (Math.atan(im[i]! / re[i]!) * deg) : period[i - 1]!;
    p = Math.min(p, 1.5 * period[i - 1]!);
    p = Math.max(p, 0.67 * period[i - 1]!);
    p = Math.max(p, 6);
    p = Math.min(p, 50);
    period[i] = 0.2 * p + 0.8 * period[i - 1]!;
    smoothPeriod[i] = 0.33 * period[i]! + 0.67 * smoothPeriod[i - 1]!;

    const sp = smoothPeriod[i]!;
    if (!Number.isFinite(sp)) continue;
    const dcPeriodInt = Math.max(Math.trunc(sp + 0.5), 1);
    let realPart = 0;
    let imagPart = 0;
    for (let j = 0; j < dcPeriodInt; j++) {
      if (i - j < 0) continue;
      const angle = (2 * Math.PI * j) / dcPeriodInt;
      realPart += Math.sin(angle) * smoothPrice[i - j]!;
      imagPart += Math.cos(angle) * smoothPrice[i - j]!;
    }
    let dcPhase: number;
    if (Math.abs(imagPart) > 0) {
      dcPhase = Math.atan(realPart / imagPart) * deg;
    } else {
      dcPhase = prevDcPhase;
      if (realPart < 0) dcPhase -= 90;
      else if (realPart > 0) dcPhase += 90;
    }
    dcPhase += 90;
    if (sp > 0) dcPhase += 360 / sp;
    if (imagPart < 0) dcPhase += 180;
    if (dcPhase > 315) dcPhase -= 360;

    const sine = Math.sin(dcPhase / deg);
    const leadSine = Math.sin((dcPhase + 45) / deg);

    const startIdx = Math.max(i - dcPeriodInt + 1, 0);
    itTrend[i] = (cum[i + 1]! - cum[startIdx]!) / dcPeriodInt;
    const trendline = (4 * itTrend[i]! + 3 * itTrend[i - 1]!
      + 2 * (i >= 2 ? itTrend[i - 2]! : itTrend[0]!)
      + (i >= 3 ? itTrend[i - 3]! : itTrend[0]!)) / 10;

    let trend = 1;
    if ((sine > leadSine && prevSine <= prevLeadSine) || (sine < leadSine && prevSine >= prevLeadSine)) {
      daysInTrend = 0;
      trend = 0;
    }
    daysInTrend++;
    if (daysInTrend < 0.5 * sp) trend = 0;
    const phaseDiff = dcPhase - prevDcPhase;
    if (sp !== 0 && phaseDiff > (0.67 * 360) / sp && phaseDiff < (1.5 * 360) / sp) trend = 0;
    if (trendline !== 0 && Math.abs((smoothPrice[i]! - trendline) / trendline) >= 0.015) trend = 1;

    prevSine = sine;
    prevLeadSine = leadSine;
    prevDcPhase = dcPhase;

    if (i < report) continue;
    const at = first + i;
    if (!Number.isFinite(src[at]!)) continue;
    res.period[at] = finiteOrNaN(sp);
    res.phase[at] = finiteOrNaN(dcPhase);
    res.inphase[at] = finiteOrNaN(i1[i]!);
    res.quadrature[at] = finiteOrNaN(q1[i]!);
    res.sine[at] = finiteOrNaN(sine);
    res.leadsine[at] = finiteOrNaN(leadSine);
    res.trendmode[at] = trend;
    res.trendline[at] = finiteOrNaN(trendline);
  }
  return res;
}

/**
 * Ehlers' MESA Adaptive Moving Average and its Following average (FAMA).
 *
 * The rate of change of the Hilbert-transform phase sets alpha between
 * `slowLimit` and `fastLimit`; FAMA follows MAMA at half that alpha. Port of
 * pandas-ta-classic `_mama_loop` (MIT), which reproduces TA-Lib's MAMA
 * exactly, including its even/odd-bar Hilbert delay lines. Starts at the first
 * price with MAMA = FAMA = 0, reports from bar 32 (TA-Lib's lookback). An na
 * price is na in both outputs and does not advance the recursion.
 */
export function mesaAdaptiveMa(
  src: number[], fastLimit = 0.5, slowLimit = 0.05
): { mama: number[]; fama: number[] } {
  return overFinite(src, (c) => mamaCore(c, fastLimit, slowLimit));
}

function mamaCore(src: number[], fastLimit: number, slowLimit: number): { mama: number[]; fama: number[] } {
  const total = src.length;
  const mamaOut = new Array<number>(total).fill(NaN);
  const famaOut = new Array<number>(total).fill(NaN);
  const first = firstFinite(src);
  const c = src.slice(first);
  const m = c.length;
  // `overFinite` hands this only finite prices: a gap holds the state.
  if (m < 4) return { mama: mamaOut, fama: famaOut };
  const A = 0.0962;
  const B = 0.5769;
  const rad2deg = 180 / Math.PI;
  /** One of the four Hilbert FIR delay lines, kept per bar parity as TA-Lib does. */
  class Line {
    odd = [0, 0, 0];
    even = [0, 0, 0];
    prevOdd = 0;
    prevEven = 0;
    prevInOdd = 0;
    prevInEven = 0;
    step(x: number, idx: number, even: boolean, adj: number): number {
      const ht = A * x;
      let out: number;
      if (even) {
        out = -this.even[idx]!;
        this.even[idx] = ht;
        out += ht - this.prevEven;
        this.prevEven = B * this.prevInEven;
        out += this.prevEven;
        this.prevInEven = x;
      } else {
        out = -this.odd[idx]!;
        this.odd[idx] = ht;
        out += ht - this.prevOdd;
        this.prevOdd = B * this.prevInOdd;
        out += this.prevOdd;
        this.prevInOdd = x;
      }
      return out * adj;
    }
  }
  const det = new Line();
  const q1Line = new Line();
  const jiLine = new Line();
  const jqLine = new Line();

  let period = 0;
  let prevI2 = 0;
  let prevQ2 = 0;
  let re = 0;
  let im = 0;
  let mama = 0;
  let fama = 0;
  let prevPhase = 0;
  let hilbertIdx = 0;
  let i1OddPrev2 = 0;
  let i1OddPrev3 = 0;
  let i1EvenPrev2 = 0;
  let i1EvenPrev3 = 0;
  const lookback = 32;

  let trailingIdx = 0;
  let wmaSub = c[0]! + c[1]! + c[2]!;
  let wmaSum = c[0]! * 1 + c[1]! * 2 + c[2]! * 3;
  let trailingValue = 0;
  let smoothed = 0;
  for (let idx = 3; idx < 12; idx++) {
    if (idx >= m) return { mama: mamaOut, fama: famaOut };
    const price = c[idx]!;
    wmaSub += price;
    wmaSub -= trailingValue;
    wmaSum += price * 4;
    trailingValue = c[trailingIdx++]!;
    smoothed = wmaSum * 0.1;
    wmaSum -= wmaSub;
  }

  for (let today = 12; today < m; today++) {
    const adj = 0.075 * period + 0.54;
    const value = c[today]!;
    wmaSub += value;
    wmaSub -= trailingValue;
    wmaSum += value * 4;
    trailingValue = c[trailingIdx++]!;
    smoothed = wmaSum * 0.1;
    wmaSum -= wmaSub;

    const even = today % 2 === 0;
    const detrender = det.step(smoothed, hilbertIdx, even, adj);
    const q1 = q1Line.step(detrender, hilbertIdx, even, adj);
    const i1Prev3 = even ? i1EvenPrev3 : i1OddPrev3;
    const jI = jiLine.step(i1Prev3, hilbertIdx, even, adj);
    const jQ = jqLine.step(q1, hilbertIdx, even, adj);
    if (even) {
      hilbertIdx++;
      if (hilbertIdx === 3) hilbertIdx = 0;
    }
    const q2 = 0.2 * (q1 + jI) + 0.8 * prevQ2;
    const i2 = 0.2 * (i1Prev3 - jQ) + 0.8 * prevI2;
    if (even) {
      i1OddPrev3 = i1OddPrev2;
      i1OddPrev2 = detrender;
    } else {
      i1EvenPrev3 = i1EvenPrev2;
      i1EvenPrev2 = detrender;
    }
    const phase = i1Prev3 !== 0 ? Math.atan(q1 / i1Prev3) * rad2deg : 0;

    let deltaPhase = prevPhase - phase;
    prevPhase = phase;
    deltaPhase = Math.max(deltaPhase, 1);
    let alpha: number;
    if (deltaPhase > 1) {
      alpha = Math.max(fastLimit / deltaPhase, slowLimit);
    } else {
      alpha = fastLimit;
    }
    mama = alpha * value + (1 - alpha) * mama;
    fama = 0.5 * alpha * mama + (1 - 0.5 * alpha) * fama;
    if (today >= lookback) {
      mamaOut[first + today] = finiteOrNaN(mama);
      famaOut[first + today] = finiteOrNaN(fama);
    }

    re = 0.2 * (i2 * prevI2 + q2 * prevQ2) + 0.8 * re;
    im = 0.2 * (i2 * prevQ2 - q2 * prevI2) + 0.8 * im;
    prevQ2 = q2;
    prevI2 = i2;
    const prevPeriod = period;
    if (im !== 0 && re !== 0) period = 360 / (Math.atan(im / re) * rad2deg);
    period = Math.min(period, 1.5 * prevPeriod);
    period = Math.max(period, 0.67 * prevPeriod);
    if (period < 6) period = 6;
    else if (period > 50) period = 50;
    period = 0.2 * period + 0.8 * prevPeriod;
  }
  return { mama: mamaOut, fama: famaOut };
}

// ── batch 2: momentum and trend oscillators ─────────────────────────────────

/**
 * Some references report every output of a multi-line study from the bar on
 * which the LAST of them exists (TA-Lib does). Where a study follows that, it
 * says so; the earlier values are not wrong, they are just not reported.
 */
function maskBefore(series: number[], from: number): number[] {
  return series.map((v, i) => (i < from ? NaN : v));
}
const firstValue = (s: readonly number[]): number => {
  const i = s.findIndex((v) => !Number.isNaN(v));
  return i < 0 ? s.length : i;
};

/**
 * KDJ: the stochastic's raw %K (RSV) smoothed into K and D by Wilder's
 * average (alpha 1/smooth, seeded by the SMA of its first window — the
 * "1/3 weighting" of the classic definition), and J = 3K − 2D, which leads
 * both and leaves 0–100. All three are reported from the first bar D exists,
 * as TA-Lib does.
 */
export function kdj(
  high: number[], low: number[], close: number[], len = 9, kSmooth = 3, dSmooth = 3
): { k: number[]; d: number[]; j: number[] } {
  const { raw, flat } = stochasticWithFlat(high, low, close, len);
  // A window with no range has no RSV (na on the chart), but the averages
  // still step, on RSV 0, as TA-Lib's and pandas-ta's do: resuming from the
  // pre-flat state would disagree with both for ~50 bars after the flat.
  const k = rma(raw.map((v, i) => (flat[i] ? 0 : v)), kSmooth);
  const d = rma(k, dSmooth);
  const from = firstValue(d);
  const j = k.map((v, i) => 3 * v - 2 * d[i]!);
  const show = (s: number[]) => maskBefore(s, from).map((v, i) => (flat[i] ? NaN : v));
  return { k: show(k), d: show(d), j: show(j) };
}

/**
 * The stochastic's raw %K, and which bars have a full window with no range
 * (high = low throughout), where %K is undefined and `stochasticRaw` is na.
 */
function stochasticWithFlat(
  high: number[], low: number[], close: number[], len: number
): { raw: number[]; flat: boolean[] } {
  const hh = highest(high, len);
  const ll = lowest(low, len);
  const raw = stochasticRaw(high, low, close, len);
  const flat = raw.map((v, i) =>
    Number.isNaN(v) && !Number.isNaN(close[i]!) && !Number.isNaN(hh[i]!) && hh[i] === ll[i]);
  return { raw, flat };
}

/**
 * One "stochastic of a series, then half-way smoothing" pass of the Schaff
 * Trend Cycle. A window with no range keeps the previous stochastic value.
 * The smoothing is seeded by the first stochastic value.
 */
function stcPass(src: number[], cycle: number, factor: number): number[] {
  const hh = highest(src, cycle);
  const ll = lowest(src, cycle);
  const out = new Array<number>(src.length).fill(NaN);
  let stoch = NaN;
  let smooth = NaN;
  // `highest`/`lowest` skip na, so a window is only full `cycle − 1` bars
  // after the first value.
  const from = firstValue(src) + cycle - 1;
  for (let i = from; i < src.length; i++) {
    const v = src[i]!;
    const h = hh[i]!;
    const l = ll[i]!;
    if (Number.isNaN(v) || Number.isNaN(h) || Number.isNaN(l)) continue;
    if (h - l > 0) stoch = (100 * (v - l)) / (h - l);
    else if (Number.isNaN(stoch)) stoch = 100;
    smooth = Number.isNaN(smooth) ? stoch : smooth + factor * (stoch - smooth);
    out[i] = smooth;
  }
  return out;
}

/**
 * Schaff Trend Cycle: the MACD line put through two stochastic-and-smooth
 * passes over `cycle` bars (factor 0.5), so it swings 0–100 and turns earlier
 * than the MACD it is made from.
 */
export function schaffTrendCycle(src: number[], cycle = 10, fast = 23, slow = 50): number[] {
  const s = ema(src, slow);
  const m = ema(src, fast).map((v, i) => v - s[i]!);
  return stcPass(stcPass(m, cycle, 0.5), cycle, 0.5);
}

/**
 * LazyBear's Squeeze Momentum. `momentum` is the linear-regression value of
 * close minus the mid-point of (the Donchian middle, the SMA), over `kcLen`.
 * `squeeze` is 1 while the Bollinger Bands (SMA ± bbMult·stdev) sit inside the
 * Keltner Channels (SMA ± kcMult·SMA(true range)), −1 while they are fully
 * outside, 0 otherwise.
 */
export function squeezeMomentum(
  high: number[], low: number[], close: number[],
  bbLen = 20, bbMult = 2, kcLen = 20, kcMult = 1.5
): { momentum: number[]; squeeze: number[] } {
  const basis = sma(close, bbLen);
  const dev = stdev(close, bbLen);
  const kcMid = sma(close, kcLen);
  const tr = trueRange(high, low, close);
  if (tr.length > 0) tr[0] = high[0]! - low[0]!;
  const range = sma(tr, kcLen);
  const hh = highest(high, kcLen);
  const ll = lowest(low, kcLen);
  const delta = close.map((c, i) => c - ((hh[i]! + ll[i]!) / 2 + kcMid[i]!) / 2);
  const momentum = linreg(delta, kcLen, 0);
  const squeeze = close.map((_, i) => {
    const b = basis[i]!;
    const d = dev[i]!;
    const m = kcMid[i]!;
    const r = range[i]!;
    if ([b, d, m, r].some(Number.isNaN) || Number.isNaN(momentum[i]!)) return NaN;
    const lowerBB = b - bbMult * d;
    const upperBB = b + bbMult * d;
    const lowerKC = m - kcMult * r;
    const upperKC = m + kcMult * r;
    if (lowerBB > lowerKC && upperBB < upperKC) return 1;
    if (lowerBB < lowerKC && upperBB > upperKC) return -1;
    return 0;
  });
  return { momentum, squeeze };
}

/**
 * LazyBear's WaveTrend: a CCI-like channel index of hlc3 against its EMA,
 * smoothed by an EMA (wt1), with an SMA(4) signal (wt2). Both are reported
 * from the first bar wt2 exists, as TA-Lib does.
 */
export function waveTrend(
  high: number[], low: number[], close: number[], channelLen = 10, averageLen = 21, signalLen = 4
): { wt1: number[]; wt2: number[] } {
  const ap = high.map((h, i) => (h + low[i]! + close[i]!) / 3);
  const esa = ema(ap, channelLen);
  const d = ema(ap.map((v, i) => Math.abs(v - esa[i]!)), channelLen);
  const ci = ap.map((v, i) => {
    const dd = d[i]!;
    return Number.isNaN(dd) || dd === 0 ? NaN : (v - esa[i]!) / (0.015 * dd);
  });
  const wt1 = ema(ci, averageLen);
  const wt2 = sma(wt1, signalLen);
  return { wt1: maskBefore(wt1, firstValue(wt2)), wt2 };
}

/** Bill Williams' Accelerator Oscillator: AO minus its own SMA. */
export function acceleratorOscillator(
  high: number[], low: number[], fast = 5, slow = 34, signal = 5
): number[] {
  const mid = high.map((h, i) => (h + low[i]!) / 2);
  const f = sma(mid, fast);
  const s = sma(mid, slow);
  const ao = f.map((v, i) => v - s[i]!);
  const sig = sma(ao, signal);
  return ao.map((v, i) => v - sig[i]!);
}

/**
 * Chande's Intraday Momentum Index: the RSI construction applied to each
 * bar's body (close − open) instead of the close-to-close change.
 */
export function intradayMomentumIndex(open: number[], close: number[], len = 14): number[] {
  const up = close.map((c, i) => Math.max(c - open[i]!, 0));
  const dn = close.map((c, i) => Math.max(open[i]! - c, 0));
  const su = rollSum(up, len);
  const sd = rollSum(dn, len);
  return su.map((u, i) => {
    const d = sd[i]!;
    return Number.isNaN(u) || Number.isNaN(d) || u + d === 0 ? NaN : (100 * u) / (u + d);
  });
}

/**
 * Chande's Forecast Oscillator: how far the close is from the value the
 * previous bar's linear regression forecast for it, as a percent of the close.
 */
export function forecastOscillator(src: number[], len = 14): number[] {
  const tsf = linreg(src, len, -1);
  return src.map((v, i) => {
    const f = i > 0 ? tsf[i - 1]! : NaN;
    return Number.isNaN(v) || Number.isNaN(f) || v === 0 ? NaN : finiteOrNaN((100 * (v - f)) / v);
  });
}

/** Psychological Line: the percent of the last `len` bars that closed up. */
export function psychologicalLine(src: number[], len = 12): number[] {
  const up = src.map((v, i) => (i === 0 || Number.isNaN(v) || Number.isNaN(src[i - 1]!) ? NaN : v > src[i - 1]! ? 1 : 0));
  return rollSum(up, len).map((s) => (Number.isNaN(s) ? NaN : (100 * s) / len));
}

/** Chande's QStick: the moving average of candle bodies, close − open. */
export function qstick(open: number[], close: number[], len = 10): number[] {
  return sma(close.map((c, i) => c - open[i]!), len);
}

/** Sum of absolute one-bar changes over `len` bars (the "path length"). */
function pathLength(src: number[], len: number): number[] {
  const absCh = src.map((v, i) => (i === 0 ? NaN : Math.abs(v - src[i - 1]!)));
  return rollSum(absCh, len);
}

/**
 * Kaufman's Efficiency Ratio: net change over `len` bars divided by the path
 * length — 1 for a straight line, near 0 for noise. A flat window is na.
 */
export function efficiencyRatio(src: number[], len = 10): number[] {
  const path = pathLength(src, len);
  return src.map((v, i) => {
    const p = path[i]!;
    if (i < len || Number.isNaN(p) || p === 0) return NaN;
    return Math.abs(v - src[i - len]!) / p;
  });
}

/**
 * White's Vertical Horizontal Filter: the range of the source over `len`
 * bars divided by its path length. High = trending, low = congested.
 */
export function verticalHorizontalFilter(src: number[], len = 28): number[] {
  const hh = highest(src, len);
  const ll = lowest(src, len);
  const path = pathLength(src, len);
  return src.map((_, i) => {
    const p = path[i]!;
    if (Number.isNaN(p) || p === 0 || Number.isNaN(hh[i]!)) return NaN;
    return (hh[i]! - ll[i]!) / p;
  });
}

/**
 * Ehlers' Center of Gravity: −Σ(k+1)·price[k] / Σprice[k] over `len` bars,
 * newest k = 0. Turns at swing points with very little lag.
 */
export function centerOfGravity(src: number[], len = 10): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  outer: for (let i = len - 1; i < n; i++) {
    let num = 0;
    let den = 0;
    for (let k = 0; k < len; k++) {
      const v = src[i - k]!;
      if (Number.isNaN(v)) continue outer;
      num += (k + 1) * v;
      den += v;
    }
    if (den !== 0) out[i] = finiteOrNaN(-num / den);
  }
  return out;
}

/**
 * Constance Brown's Derivative Oscillator: Wilder's RSI double-smoothed by two
 * EMAs, minus an SMA of itself — a MACD-style histogram of a smoothed RSI.
 */
export function derivativeOscillator(
  src: number[], rsiLen = 14, firstLen = 5, secondLen = 3, signalLen = 9
): number[] {
  const smoothed = ema(ema(rsi(src, rsiLen), firstLen), secondLen);
  const signal = sma(smoothed, signalLen);
  return smoothed.map((v, i) => v - signal[i]!);
}

/**
 * Spiroglou's MACD-V: the MACD line in units of ATR (×100), so a reading
 * means the same thing across instruments and volatility regimes. All three
 * outputs are reported from the first bar the signal exists, as TA-Lib does.
 */
export function macdV(
  high: number[], low: number[], close: number[], fast = 12, slow = 26, signalLen = 9
): { macdv: number[]; signal: number[]; hist: number[] } {
  const f = ema(close, fast);
  const s = ema(close, slow);
  // TA-Lib's ATR: true range from bar 1, so the first ATR is at bar `slow`.
  // (Pine's `ta.atr` also counts bar 0's high − low; the two converge.) The
  // EMAs are SMA-seeded as Pine's and `core.ema` are.
  const a = rma(trueRange(high, low, close), slow);
  const line = f.map((v, i) => {
    const r = a[i]!;
    return Number.isNaN(r) || r === 0 ? NaN : finiteOrNaN((100 * (v - s[i]!)) / r);
  });
  const signal = ema(line, signalLen);
  const from = firstValue(signal);
  return {
    macdv: maskBefore(line, from),
    signal,
    hist: maskBefore(line.map((v, i) => v - signal[i]!), from),
  };
}

/**
 * Leibfarth's Premier Stochastic: a stochastic centred and scaled to ±5,
 * double-smoothed by an EMA, then squashed to ±1 by (eˣ − 1)/(eˣ + 1).
 */
export function premierStochastic(
  high: number[], low: number[], close: number[], len = 8, smoothing = 5
): number[] {
  const { raw, flat } = stochasticWithFlat(high, low, close, len);
  // A window with no range is na on the chart; the smoothing steps on the
  // neutral %K 50 there, as TA-Lib's PSO does, so the line resumes on its value.
  const k = raw.map((v, i) => 0.1 * ((flat[i] ? 50 : v) - 50));
  const ss = ema(ema(k, smoothing), smoothing);
  return ss.map((x, i) => (Number.isNaN(x) || flat[i] ? NaN : (Math.exp(x) - 1) / (Math.exp(x) + 1)));
}

// ── batch 3: volatility, volume, statistics, Ehlers filters ─────────────────

/**
 * Chaikin Volatility: the percent change, over `rocLen` bars, of an EMA of
 * the bar range — widening ranges read positive.
 */
export function chaikinVolatility(high: number[], low: number[], len = 10, rocLen = 10): number[] {
  const e = ema(high.map((h, i) => h - low[i]!), len);
  return e.map((v, i) => {
    const p = i >= rocLen ? e[i - rocLen]! : NaN;
    return Number.isNaN(v) || Number.isNaN(p) || p === 0 ? NaN : finiteOrNaN(100 * (v / p - 1));
  });
}

/**
 * Rogers–Satchell volatility, annualised and in percent:
 * 100·√(annual · mean(ln(h/c)·ln(h/o) + ln(l/c)·ln(l/o))). Unlike close-to-close
 * volatility it uses the whole bar and is not biased by drift.
 */
export function rogersSatchell(
  open: number[], high: number[], low: number[], close: number[], len = 10, annualFactor = 365
): number[] {
  const term = close.map((c, i) => {
    const o = open[i]!;
    const h = high[i]!;
    const l = low[i]!;
    if (!(o > 0 && h > 0 && l > 0 && c > 0)) return NaN;
    return Math.log(h / c) * Math.log(h / o) + Math.log(l / c) * Math.log(l / o);
  });
  return sma(term, len).map((m) => (Number.isNaN(m) || m < 0 ? NaN : 100 * Math.sqrt(m * annualFactor)));
}

/** Bill Williams' Market Facilitation Index: price range per unit of volume. */
export function marketFacilitationIndex(high: number[], low: number[], volume: number[]): number[] {
  return high.map((h, i) => {
    const v = volume[i]!;
    return Number.isNaN(v) || v === 0 ? NaN : finiteOrNaN((h - low[i]!) / v);
  });
}

/**
 * Larry Williams' Accumulation/Distribution: a running sum of the close's
 * distance from the true low on up closes and from the true high on down
 * closes. Bar 0 is 0 (TA-Lib); a bar with a missing price adds nothing.
 */
export function williamsAccumDist(high: number[], low: number[], close: number[]): number[] {
  const n = close.length;
  const out = new Array<number>(n).fill(NaN);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const c = close[i]!;
    if (Number.isNaN(c)) continue;
    const pc = i > 0 ? close[i - 1]! : NaN;
    if (!Number.isNaN(pc) && !Number.isNaN(high[i]!) && !Number.isNaN(low[i]!)) {
      if (c > pc) acc += c - Math.min(low[i]!, pc);
      else if (c < pc) acc += c - Math.max(high[i]!, pc);
    }
    out[i] = acc;
  }
  return out;
}

/** Apply `f` to every full window of `len` finite values (oldest first). */
function rollingWindow(src: number[], len: number, f: (w: number[]) => number): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const w = new Array<number>(len);
  outer: for (let i = len - 1; i < n; i++) {
    for (let k = 0; k < len; k++) {
      const v = src[i - len + 1 + k]!;
      if (!Number.isFinite(v)) continue outer;
      w[k] = v;
    }
    out[i] = finiteOrNaN(f(w));
  }
  return out;
}

/** Central moments m2, m3, m4 of a window (two-pass). */
function moments(w: number[]): { m2: number; m3: number; m4: number } {
  const n = w.length;
  let mean = 0;
  for (const v of w) mean += v;
  mean /= n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const v of w) {
    const d = v - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  return { m2: m2 / n, m3: m3 / n, m4: m4 / n };
}

/**
 * Rolling sample skewness, the adjusted Fisher–Pearson coefficient that
 * Excel's SKEW and pandas compute: g1·√(n(n−1))/(n−2). Needs n ≥ 3; na on a
 * window with no variance.
 */
export function rollingSkew(src: number[], len = 30): number[] {
  if (len < 3) return src.map(() => NaN);
  return rollingWindow(src, len, (w) => {
    const { m2, m3 } = moments(w);
    if (m2 <= 0) return NaN;
    const g1 = m3 / Math.pow(m2, 1.5);
    return (g1 * Math.sqrt(len * (len - 1))) / (len - 2);
  });
}

/**
 * Rolling sample excess kurtosis, bias-corrected as Excel's KURT and pandas:
 * ((n+1)·g2 + 6)·(n−1)/((n−2)(n−3)), g2 = m4/m2² − 3. Needs n ≥ 4.
 */
export function rollingKurtosis(src: number[], len = 30): number[] {
  if (len < 4) return src.map(() => NaN);
  return rollingWindow(src, len, (w) => {
    const { m2, m4 } = moments(w);
    if (m2 <= 0) return NaN;
    const g2 = m4 / (m2 * m2) - 3;
    return (((len + 1) * g2 + 6) * (len - 1)) / ((len - 2) * (len - 3));
  });
}

/** Mean absolute deviation from the window's mean. */
export function meanDeviation(src: number[], len = 20): number[] {
  return rollingWindow(src, len, (w) => {
    let mean = 0;
    for (const v of w) mean += v;
    mean /= w.length;
    let s = 0;
    for (const v of w) s += Math.abs(v - mean);
    return s / w.length;
  });
}

/**
 * Nearest-rank percentile of the window, as Pine's
 * `ta.percentile_nearest_rank`: the ⌈p/100 · n⌉-th smallest value (the
 * smallest at p = 0).
 */
export function percentileNearestRank(src: number[], len = 100, percentile = 50): number[] {
  const rank = Math.min(len, Math.max(1, Math.ceil((percentile / 100) * len)));
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  if (len < 1) return out;
  // The window's finite values kept sorted: each bar inserts one value and
  // removes one by binary search, O(len) per bar for the shift rather than a
  // full sort (REVIEW-TA-07 F3: 1.5 s at length 1000 over 10k bars before).
  const sorted = new Float64Array(len);
  let size = 0;
  let nonFinite = 0;
  const lowerBound = (v: number): number => {
    let lo = 0;
    let hi = size;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid]! < v) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  for (let i = 0; i < n; i++) {
    if (i >= len) {
      const old = src[i - len]!;
      if (Number.isFinite(old)) {
        const at = lowerBound(old);
        sorted.copyWithin(at, at + 1, size);
        size--;
      } else nonFinite--;
    }
    const v = src[i]!;
    if (Number.isFinite(v)) {
      const at = lowerBound(v);
      sorted.copyWithin(at + 1, at, size);
      sorted[at] = v;
      size++;
    } else nonFinite++;
    if (i >= len - 1 && nonFinite === 0) out[i] = sorted[rank - 1]!;
  }
  return out;
}

/** One-bar simple returns; na on bar 0 and where the previous price is 0. */
function simpleReturn(src: number[]): number[] {
  return src.map((v, i) => {
    const p = i > 0 ? src[i - 1]! : NaN;
    return Number.isNaN(p) || p === 0 ? NaN : v / p - 1;
  });
}

/**
 * Rolling Sharpe ratio of one-bar simple returns: mean / sample standard
 * deviation over `len` returns, × √annualFactor, risk-free rate 0.
 */
export function rollingSharpe(src: number[], len = 20, annualFactor = 365): number[] {
  const k = Math.sqrt(Math.max(0, annualFactor));
  return rollingWindow(simpleReturn(src), len, (w) => {
    if (w.length < 2) return NaN;
    let mean = 0;
    for (const v of w) mean += v;
    mean /= w.length;
    let ss = 0;
    for (const v of w) ss += (v - mean) * (v - mean);
    const sd = Math.sqrt(ss / (w.length - 1));
    return sd === 0 ? NaN : (mean / sd) * k;
  });
}

/**
 * Rolling Sortino ratio: mean return over the downside deviation, the root
 * mean square of min(return, 0) over all `len` returns, × √annualFactor;
 * target return 0. A window with no losing bar has no downside and is na.
 */
export function rollingSortino(src: number[], len = 20, annualFactor = 365): number[] {
  const k = Math.sqrt(Math.max(0, annualFactor));
  return rollingWindow(simpleReturn(src), len, (w) => {
    let mean = 0;
    let dd = 0;
    for (const v of w) {
      mean += v;
      if (v < 0) dd += v * v;
    }
    mean /= w.length;
    dd = Math.sqrt(dd / w.length);
    return dd === 0 ? NaN : (mean / dd) * k;
  });
}

/**
 * Ehlers' "Swiss Army Knife" two-pole filter (TASC, January 2006):
 * out = c0·(b0·x + b1·x[1] + b2·x[2]) + a1·out[1] + a2·out[2], with the
 * coefficients of the chosen response. Angles are Ehlers' degrees.
 *
 * TA-Lib's seeding: the recursion runs from the first price, reading the
 * price before it as that first price and the outputs before it as the first
 * price (low-pass, unit gain) or 0 (band-pass), so a value exists from bar 0.
 * A missing price emits na and leaves the state where it was.
 */
export function swissArmyKnife(src: number[], c0: number, b0: number, b1: number, b2: number,
  a1: number, a2: number, seed: "price" | "zero"): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const start = firstFinite(src);
  if (start >= n) return out;
  const x0 = src[start]!;
  let x1 = x0;
  let x2 = x0;
  let f1 = seed === "price" ? x0 : 0;
  let f2 = f1;
  for (let i = start; i < n; i++) {
    const x = src[i]!;
    if (!Number.isFinite(x)) continue;
    const f = c0 * (b0 * x + b1 * x1 + b2 * x2) + a1 * f1 + a2 * f2;
    x2 = x1;
    x1 = x;
    f2 = f1;
    f1 = f;
    out[i] = finiteOrNaN(f);
  }
  return out;
}

const DEG = Math.PI / 180;

/** Ehlers' two-pole Gaussian low-pass. */
export function gaussianFilter(src: number[], len = 20): number[] {
  const beta = 2.415 * (1 - Math.cos((360 / len) * DEG));
  const alpha = -beta + Math.sqrt(beta * beta + 2 * beta);
  return swissArmyKnife(src, alpha * alpha, 1, 0, 0, 2 * (1 - alpha), -(1 - alpha) * (1 - alpha), "price");
}

/** Ehlers' two-pole Butterworth low-pass. */
export function butterworthFilter(src: number[], len = 20): number[] {
  const beta = 2.415 * (1 - Math.cos((360 / len) * DEG));
  const alpha = -beta + Math.sqrt(beta * beta + 2 * beta);
  return swissArmyKnife(src, (alpha * alpha) / 4, 1, 2, 1, 2 * (1 - alpha), -(1 - alpha) * (1 - alpha), "price");
}

/** Ehlers' band-pass, centred on a `len`-bar cycle with fractional `bandwidth`. */
export function bandPassFilter(src: number[], len = 20, bandwidth = 0.1): number[] {
  const beta = Math.cos((360 / len) * DEG);
  const gamma = 1 / Math.cos(((720 * bandwidth) / len) * DEG);
  const alpha = gamma - Math.sqrt(gamma * gamma - 1);
  return swissArmyKnife(src, (1 - alpha) / 2, 1, 0, -1, beta * (1 + alpha), -alpha, "zero");
}

// ── batch 4: pandas-ta-classic references ───────────────────────────────────

/**
 * Ehlers' Laguerre RSI: an RSI of the four stages of a Laguerre filter, so
 * one `gamma` (0–1) trades smoothness for lag instead of a length. Port of
 * pandas-ta-classic `lrsi` (MIT): stages seeded at the first price, reported
 * from the next bar, 0 when the stages coincide.
 */
export function laguerreRsi(src: number[], gamma = 0.5): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const start = firstFinite(src);
  if (start >= n) return out;
  let l0 = src[start]!;
  let l1 = l0;
  let l2 = l0;
  let l3 = l0;
  for (let i = start + 1; i < n; i++) {
    const x = src[i]!;
    if (!Number.isFinite(x)) continue;
    const p0 = l0;
    const p1 = l1;
    const p2 = l2;
    l0 = (1 - gamma) * x + gamma * p0;
    l1 = -gamma * l0 + p0 + gamma * p1;
    l2 = -gamma * l1 + p1 + gamma * p2;
    l3 = -gamma * l2 + p2 + gamma * l3;
    const cu = Math.max(l0 - l1, 0) + Math.max(l1 - l2, 0) + Math.max(l2 - l3, 0);
    const cd = Math.max(l1 - l0, 0) + Math.max(l2 - l1, 0) + Math.max(l3 - l2, 0);
    out[i] = finiteOrNaN(cu + cd === 0 ? 0 : (100 * cu) / (cu + cd));
  }
  return out;
}

/**
 * BRAR, the "popularity" (AR) and "willingness" (BR) sentiment pair:
 * AR = 100·Σ(high − open)/Σ(open − low); BR = 100·Σmax(high − close[1], 0)
 * / Σmax(close[1] − low, 0), over `len` bars. A zero denominator is na.
 */
export function brar(
  open: number[], high: number[], low: number[], close: number[], len = 26
): { ar: number[]; br: number[] } {
  const ho = rollSum(high.map((h, i) => h - open[i]!), len);
  const ol = rollSum(open.map((o, i) => o - low[i]!), len);
  const hc = rollSum(high.map((h, i) => (i === 0 ? NaN : Math.max(h - close[i - 1]!, 0))), len);
  const cl = rollSum(low.map((l, i) => (i === 0 ? NaN : Math.max(close[i - 1]! - l, 0))), len);
  const ratio = (a: number[], b: number[]) =>
    a.map((x, i) => (Number.isNaN(x) || Number.isNaN(b[i]!) || b[i] === 0 ? NaN : finiteOrNaN((100 * x) / b[i]!)));
  return { ar: ratio(ho, ol), br: ratio(hc, cl) };
}

/**
 * Ehlers' Even Better Sinewave: a high-pass of price, smoothed by a Super
 * Smoother, normalised by its own power to −1..1 — near ±1 in a trend,
 * swinging in a cycle. Port of pandas-ta-classic `ebsw` (MIT), which follows
 * the prorealcode listing: the recursion starts at bar 11 and values are
 * reported from bar `length`.
 */
export function evenBetterSinewave(src: number[], length = 40, bars = 10): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const first = firstFinite(src);
  const angle = (2 * Math.PI) / length;
  const alpha1 = (1 - Math.sin(angle)) / Math.cos(angle);
  const ang = (Math.SQRT2 * Math.PI) / bars;
  const a1 = Math.exp(-ang);
  const c2 = 2 * a1 * Math.cos(ang);
  const c3 = -a1 * a1;
  const c1 = 1 - c2 - c3;
  let lastHP = 0;
  let fh0 = 0;
  let fh1 = 0;
  for (let i = first + 11; i < n; i++) {
    const x = src[i]!;
    const px = src[i - 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(px)) continue;
    const hp = 0.5 * (1 + alpha1) * (x - px) + alpha1 * lastHP;
    const filt = (c1 * (hp + lastHP)) / 2 + c2 * fh1 + c3 * fh0;
    let wave = (filt + fh1 + fh0) / 3;
    const pwr = (filt * filt + fh1 * fh1 + fh0 * fh0) / 3;
    wave = pwr > 0 ? wave / Math.sqrt(pwr) : 0;
    fh0 = fh1;
    fh1 = filt;
    lastHP = hp;
    if (i - first >= length) out[i] = finiteOrNaN(wave);
  }
  return out;
}

/** Internal Bar Strength: where the close sits in the bar's range, 0–1. */
export function internalBarStrength(high: number[], low: number[], close: number[]): number[] {
  return close.map((c, i) => {
    const r = high[i]! - low[i]!;
    return Number.isNaN(r) || r === 0 ? NaN : finiteOrNaN((c - low[i]!) / r);
  });
}

/**
 * Krausz's Gann HiLo Activator: a stop-like line that is the SMA of lows
 * while price has broken above the SMA of highs, and the SMA of highs after
 * it breaks below the SMA of lows (each compared with the previous bar's
 * average). `direction` is 1 on the low (long) side, −1 on the high side.
 */
export function gannHiLo(
  high: number[], low: number[], close: number[], highLen = 13, lowLen = 21
): { hilo: number[]; direction: number[] } {
  const n = close.length;
  const hma = sma(high, highLen);
  const lma = sma(low, lowLen);
  const hilo = new Array<number>(n).fill(NaN);
  const direction = new Array<number>(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    const c = close[i]!;
    if (c > hma[i - 1]!) {
      hilo[i] = lma[i]!;
      direction[i] = 1;
    } else if (c < lma[i - 1]!) {
      hilo[i] = hma[i]!;
      direction[i] = -1;
    } else {
      hilo[i] = hilo[i - 1]!;
      direction[i] = direction[i - 1]!;
    }
  }
  return { hilo, direction };
}

/**
 * Mark Johnson's Pretty Good Oscillator: the distance of the close from its
 * SMA in units of an EMA-smoothed ATR (Wilder's, true range from bar 1).
 * Readings beyond ±3 are the classic breakout thresholds.
 */
export function prettyGoodOscillator(high: number[], low: number[], close: number[], len = 14): number[] {
  const avg = sma(close, len);
  const smoothedAtr = ema(rma(trueRange(high, low, close), len), len);
  return close.map((c, i) => {
    const a = smoothedAtr[i]!;
    if (Number.isNaN(a) || Number.isNaN(avg[i]!)) return NaN;
    return a === 0 ? 0 : finiteOrNaN((c - avg[i]!) / a);
  });
}
