/* ────────────────────────────────────────────────────────────────────────────
 * TA-06 BATCH: pure calculations for the TradingView built-ins that were still
 * missing after TA-01/02/04/05.
 *
 * Arrays in, arrays out, NaN for na. The only import is `../core`, so this
 * file can be mirrored byte for byte into `backend/src/ta/batches/` if an
 * alert ever needs one of these. Nothing reads them on the server today.
 *
 * Every function is written from the published definition (TradingView's
 * built-in script where it is public, otherwise the author's paper) and is
 * checked against an independent Python implementation in
 * `tests/fixtures/ta06/ref_ta06.py` (`tests/ta06ReferenceVectors.test.ts`).
 *
 * ── na conventions ─────────────────────────────────────────────────────────
 *
 * Where a Pine script would produce a value on the FIRST bar only because
 * `na > 0` is false (Net Volume's `0`, Klinger's `-volume`), the value here is
 * NaN: there is no prior close to compare with, so there is nothing to report.
 * The difference is one bar (Net Volume) or decays geometrically through an
 * EMA (Klinger). Cumulative indexes (NVI, PVI) start at their base value on
 * bar 0, as OBV does. Each case is stated on its function.
 * ──────────────────────────────────────────────────────────────────────────── */
import {
  atr, bollinger, cci, change, correlation, cross, ema, genericMa, highest, lowest, stdev,
  type GenericMaType,
} from "../core";

const isNum = (v: number): boolean => !Number.isNaN(v);
const finiteOrNaN = (v: number): number => (Number.isFinite(v) ? v : NaN);

// ── volume ──────────────────────────────────────────────────────────────────

/**
 * Net Volume: the bar's volume, signed by the direction of the close.
 * +volume on an up close, −volume on a down close, 0 when unchanged; NaN on
 * bar 0 (no prior close; TradingView prints 0 there).
 */
export function netVolume(close: number[], volume: number[]): number[] {
  const ch = change(close);
  return ch.map((d, i) => {
    const v = volume[i]!;
    if (Number.isNaN(d) || Number.isNaN(v)) return NaN;
    return d > 0 ? v : d < 0 ? -v : 0;
  });
}

/**
 * Negative / Positive Volume Index, as TradingView's built-in scripts define
 * them: a running sum of the one-bar percent change of the close, taken only
 * on bars whose volume fell (NVI) or rose (PVI) against the previous bar.
 * Starts at 1000 on bar 0 ("This indicator uses 1000" — TradingView Help
 * Center, NVI and PVI). A bar with a missing close or volume emits NaN and
 * leaves the running sum where it was.
 */
/** TradingView's built-in NVI/PVI initial value. */
export const VOLUME_INDEX_BASE = 1000;

export function volumeIndex(close: number[], volume: number[], kind: "negative" | "positive"): number[] {
  const n = close.length;
  const out = new Array<number>(n).fill(NaN);
  let acc = VOLUME_INDEX_BASE;
  let started = false;
  for (let i = 0; i < n; i++) {
    const c = close[i]!;
    const v = volume[i]!;
    if (Number.isNaN(c) || Number.isNaN(v)) continue;
    if (started && i > 0) {
      const pc = close[i - 1]!;
      const pv = volume[i - 1]!;
      if (isNum(pc) && isNum(pv) && pc !== 0) {
        const take = kind === "negative" ? v < pv : v > pv;
        if (take) acc += (100 * (c - pc)) / pc;
      }
    }
    started = true;
    out[i] = acc;
  }
  return out;
}

/**
 * Klinger Oscillator in TradingView's built-in form: volume signed by the
 * change of the typical price (`>= 0` counts as up), then EMA(fast) − EMA(slow)
 * of that, and an EMA signal. Bar 0 has no change and is NaN.
 */
export function klingerOscillator(
  high: number[], low: number[], close: number[], volume: number[],
  fast = 34, slow = 55, signalLen = 13
): { kvo: number[]; signal: number[] } {
  const tp = high.map((h, i) => (h + low[i]! + close[i]!) / 3);
  const ch = change(tp);
  const sv = ch.map((d, i) => (Number.isNaN(d) || Number.isNaN(volume[i]!) ? NaN : d >= 0 ? volume[i]! : -volume[i]!));
  const f = ema(sv, fast);
  const s = ema(sv, slow);
  const kvo = f.map((v, i) => v - s[i]!);
  return { kvo, signal: ema(kvo, signalLen) };
}

/** Percentage Volume Oscillator: the PPO of volume, with signal and histogram. */
export function percentageVolumeOscillator(
  volume: number[], fast = 12, slow = 26, signalLen = 9
): { pvo: number[]; signal: number[]; hist: number[] } {
  const f = ema(volume, fast);
  const s = ema(volume, slow);
  const pvo = f.map((v, i) => {
    const d = s[i]!;
    return Number.isNaN(v) || Number.isNaN(d) || d === 0 ? NaN : finiteOrNaN((100 * (v - d)) / d);
  });
  const signal = ema(pvo, signalLen);
  return { pvo, signal, hist: pvo.map((v, i) => v - signal[i]!) };
}

// ── trend and volatility oscillators ────────────────────────────────────────

/**
 * Trend Strength Index: the Pearson correlation of the source with the bar
 * index over `len` bars, −1..1. NaN where the source does not move (no
 * correlation exists), as `correlation` documents.
 */
export function trendStrengthIndex(src: number[], len = 14): number[] {
  const idx = src.map((_, i) => i);
  return correlation(src, idx, len);
}

/**
 * Relative Volatility Index (Dorsey, 1993, as TradingView's built-in): the
 * RSI construction applied to the standard deviation of the source. The
 * deviation is credited to the up side on a rising close and to the down side
 * otherwise; each side is an EMA, and RVI = 100·up/(up+down).
 *
 * Both sides are na until the deviation exists, so the first value is at bar
 * (stdevLen − 1) + (emaLen − 1). Pine would let a `0` through on falling bars
 * before that; those partial seeds are not reported here.
 */
export function relativeVolatilityIndex(src: number[], stdevLen = 10, emaLen = 14): number[] {
  const sd = stdev(src, stdevLen);
  const ch = change(src);
  const upIn = sd.map((s, i) => (Number.isNaN(s) || Number.isNaN(ch[i]!) ? NaN : ch[i]! <= 0 ? 0 : s));
  const dnIn = sd.map((s, i) => (Number.isNaN(s) || Number.isNaN(ch[i]!) ? NaN : ch[i]! > 0 ? 0 : s));
  const up = ema(upIn, emaLen);
  const dn = ema(dnIn, emaLen);
  return up.map((u, i) => {
    const d = dn[i]!;
    if (Number.isNaN(u) || Number.isNaN(d) || u + d === 0) return NaN;
    return finiteOrNaN((100 * u) / (u + d));
  });
}

/**
 * DecisionPoint Price Momentum Oscillator (Carl Swenlin), as TradingView's
 * built-in computes it: the one-bar percent change, smoothed by a custom
 * exponential filter (alpha = 2/length, seeded at 0), times ten, smoothed
 * again; the signal is an ordinary EMA.
 *
 * The zero seed is part of the definition, so values exist from bar 0 and
 * converge with the filter; the study's warm-up covers that convergence.
 */
export function priceMomentumOscillator(
  src: number[], firstLen = 35, secondLen = 20, signalLen = 10
): { pmo: number[]; signal: number[] } {
  const n = src.length;
  const csf = (x: number[], len: number): number[] => {
    const sm = 2 / len;
    const out = new Array<number>(n).fill(NaN);
    let prev = 0;
    for (let i = 0; i < n; i++) {
      const v = x[i]!;
      if (Number.isNaN(v)) continue;
      prev = (v - prev) * sm + prev;
      out[i] = prev;
    }
    return out;
  };
  const roc1 = src.map((v, i) => {
    const p = i > 0 && isNum(src[i - 1]!) ? src[i - 1]! : v;
    return Number.isNaN(v) || p === 0 ? NaN : (v / p) * 100 - 100;
  });
  const first = csf(roc1, firstLen).map((v) => v * 10);
  const pmo = csf(first, secondLen);
  return { pmo, signal: ema(pmo, signalLen) };
}

/**
 * Rank Correlation Index: Spearman's rank correlation between the source and
 * time over `len` bars, ×100 — as TradingView defines it, the CORRELATION
 * COEFFICIENT of the price ranks with the bar order (Pearson on ranks). Tied
 * values share the average of their ranks; with ties the 1 − 6Σd²/(n(n²−1))
 * shortcut is not that correlation, so it is not used. The newest bar has time
 * rank 1 and the highest value price rank 1, so a steady rise reads +100. A
 * window whose values are all equal has no rank variance and is na. Needs
 * len ≥ 2.
 */
export function rankCorrelationIndex(src: number[], len = 10): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  if (len < 2) return out;
  const win = new Array<number>(len);
  const ranks = new Array<number>(len);
  const meanRank = (len + 1) / 2;
  outer: for (let i = len - 1; i < n; i++) {
    for (let k = 0; k < len; k++) {
      const v = src[i - k]!;
      if (Number.isNaN(v)) continue outer;
      win[k] = v; // k = 0 is the newest bar
    }
    for (let k = 0; k < len; k++) {
      const p = win[k]!;
      let greater = 0;
      let equal = 0;
      for (let j = 0; j < len; j++) {
        if (win[j]! > p) greater++;
        else if (win[j]! === p) equal++;
      }
      ranks[k] = greater + (equal + 1) / 2;
    }
    // Both rank sequences have mean (len+1)/2; time ranks are k+1 with no ties.
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let k = 0; k < len; k++) {
      const dx = k + 1 - meanRank;
      const dy = ranks[k]! - meanRank;
      sxy += dx * dy;
      sxx += dx * dx;
      syy += dy * dy;
    }
    if (syy === 0) continue;
    out[i] = (sxy / Math.sqrt(sxx * syy)) * 100;
  }
  return out;
}

/**
 * SMI Ergodic (Blau), as TradingView's "SMI Ergodic Indicator/Oscillator":
 * the True Strength Index WITHOUT the ×100 (−1..1), with Pine's argument
 * order `ta.tsi(close, short, long)`: the change is smoothed by the LONG EMA
 * first, then the short one. Oscillator = indicator − signal.
 */
export function smiErgodic(
  src: number[], longLen = 20, shortLen = 5, signalLen = 5
): { erg: number[]; signal: number[]; osc: number[] } {
  const ch = change(src);
  const abs = ch.map((v) => (Number.isNaN(v) ? NaN : Math.abs(v)));
  const num = ema(ema(ch, longLen), shortLen);
  const den = ema(ema(abs, longLen), shortLen);
  const erg = num.map((v, i) => {
    const d = den[i]!;
    return Number.isNaN(v) || Number.isNaN(d) || d === 0 ? NaN : finiteOrNaN(v / d);
  });
  const signal = ema(erg, signalLen);
  return { erg, signal, osc: erg.map((v, i) => v - signal[i]!) };
}

/**
 * Woodies CCI as TradingView's built-in draws it: CCI(14) and a "turbo"
 * CCI(6) of the source, and a histogram of CCI(14) whose colour says whether
 * the previous five bars were all above zero (`1`), all below (`-1`), or
 * neither — then TradingView colours by the current bar's side, inverted
 * (`cci < 0` → the "up" colour), which `side` reproduces as published.
 */
export function woodiesCci(
  src: number[], turboLen = 6, len = 14
): { cci: number[]; turbo: number[]; side: number[] } {
  const c = cci(src, len);
  const turbo = cci(src, turboLen);
  const side = c.map((v, i) => {
    if (Number.isNaN(v)) return NaN;
    let allUp = i >= 5;
    let allDown = i >= 5;
    for (let k = 1; k <= 5 && i - k >= 0; k++) {
      const p = c[i - k]!;
      if (!(p > 0)) allUp = false;
      if (!(p < 0)) allDown = false;
    }
    if (allUp) return 1;
    if (allDown) return -1;
    return v < 0 ? 1 : -1;
  });
  return { cci: c, turbo, side };
}

/**
 * BBTrend (John Bollinger, 2012): how far a short and a long Bollinger Band
 * have separated, as a percent of the short middle band.
 * (|lowerS − lowerL| − |upperS − upperL|) / middleS × 100.
 */
export function bbTrend(src: number[], shortLen = 20, longLen = 50, mult = 2): number[] {
  const s = bollinger(src, shortLen, mult);
  const l = bollinger(src, longLen, mult);
  return s.middle.map((m, i) => {
    const v = (Math.abs(s.lower[i]! - l.lower[i]!) - Math.abs(s.upper[i]! - l.upper[i]!)) / m * 100;
    return Number.isNaN(m) || m === 0 ? NaN : finiteOrNaN(v);
  });
}

/**
 * Chop Zone, as TradingView's built-in: the angle, in whole degrees, of the
 * one-bar slope of EMA(close, 34), with the price change scaled by the
 * 30-bar range and expressed against the typical price. The study colours a
 * constant column by which of nine angle bands the reading falls in.
 */
export function chopZoneAngle(
  high: number[], low: number[], close: number[], emaLen = 34, periods = 30
): number[] {
  const n = close.length;
  const e = ema(close, emaLen);
  const hh = highest(high, periods);
  const ll = lowest(low, periods);
  const out = new Array<number>(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    const avg = (high[i]! + low[i]! + close[i]!) / 3;
    const span = (25 / (hh[i]! - ll[i]!)) * ll[i]!;
    const y2 = ((e[i - 1]! - e[i]!) / avg) * span;
    if (!Number.isFinite(y2)) continue;
    const c = Math.sqrt(1 + y2 * y2);
    const angle = Math.round((180 * Math.acos(1 / c)) / Math.PI);
    out[i] = y2 > 0 ? -angle : angle;
  }
  return out;
}

/** Chop Zone band index 0..8 for an angle, in TradingView's colour order. */
export function chopZoneBand(angle: number): number {
  if (Number.isNaN(angle)) return -1;
  if (angle >= 5) return 0;
  if (angle >= 3.57) return 1;
  if (angle >= 2.14) return 2;
  if (angle >= 0.71) return 3;
  if (angle <= -5) return 4;
  if (angle <= -3.57) return 5;
  if (angle <= -2.14) return 6;
  if (angle <= -0.71) return 7;
  return 8;
}

// ── overlays ────────────────────────────────────────────────────────────────

/**
 * MA Cross: two moving averages and, on the bar where they cross (either way),
 * the short average's value; NaN elsewhere.
 */
export function maCross(
  src: number[], volume: number[], shortLen = 9, longLen = 21, type: GenericMaType = "SMA"
): { short: number[]; long: number[]; cross: number[] } {
  const short = genericMa(type, src, shortLen, volume);
  const long = genericMa(type, src, longLen, volume);
  const hit = cross(short, long);
  return { short, long, cross: short.map((v, i) => (hit[i] ? v : NaN)) };
}

/**
 * Pine's `ta.percentile_nearest_rank(src, len, 50)`: the ⌈len/2⌉-th smallest
 * value of the window (for an even length, the lower middle value).
 */
export function rollingMedianNearestRank(src: number[], len: number): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  const rank = Math.max(1, Math.ceil(len / 2));
  outer: for (let i = len - 1; i < n; i++) {
    const w: number[] = [];
    for (let k = 0; k < len; k++) {
      const v = src[i - k]!;
      if (Number.isNaN(v)) continue outer;
      w.push(v);
    }
    w.sort((a, b) => a - b);
    out[i] = w[rank - 1]!;
  }
  return out;
}

/**
 * TradingView's "Median": the rolling median of the source, an EMA of it over
 * the same length, and ATR bands around the median.
 */
export function medianBands(
  src: number[], high: number[], low: number[], close: number[],
  len = 3, atrLen = 14, mult = 2
): { median: number[]; ema: number[]; upper: number[]; lower: number[] } {
  const median = rollingMedianNearestRank(src, len);
  const band = atr(high, low, close, atrLen).map((v) => v * mult);
  return {
    median,
    ema: ema(median, len),
    upper: median.map((m, i) => m + band[i]!),
    lower: median.map((m, i) => m - band[i]!),
  };
}

