/* ────────────────────────────────────────────────────────────────────────────
 * TA-05 STRUCTURE BATCH: pure calculations.
 *
 * Zig Zag, Williams Fractals, Auto Fib Extension, Auto Trendlines, Auto
 * Pitchfork, RSI Divergence and DM pivot levels. Arrays in, arrays or points
 * out, NaN for na. The only import is `../core`, so this file can be mirrored
 * byte for byte into `backend/src/ta/batches/`.
 *
 * Nothing here re-implements a swing detector. The three zig-zag studies read
 * `zigZagLegs` (the one Auto Fib and its alerts use), the trendlines read
 * `swingPoints`, and the divergence reads `pivotlow`/`pivothigh`/`valuewhen`/
 * `barssince`. Because of that, a zig-zag on the chart is the zig-zag the fib
 * is measured on.
 *
 * ── Confirmation ───────────────────────────────────────────────────────────
 *
 * A zig-zag pivot at bar p is found at bar p + w, where w = max(2, floor(depth/2)),
 * because `zigZagLegs` needs w newer bars to say that p was the extreme. A
 * swing point is confirmed `right` bars after its pivot bar. Event series
 * (fractals, divergences) hold their value at the CONFIRMATION bar, so a bar's
 * value never depends on any later bar.
 * ──────────────────────────────────────────────────────────────────────────── */
import {
  barssince, pivothigh, pivotlow, rsi, shift, swingPoints, valuewhen, zigZagLegs,
  type Period, type PivotLevel, type ZigZagLeg, type ZigZagPoint,
} from "../core";

// ── Zig Zag ─────────────────────────────────────────────────────────────────

/** Bars after its pivot bar at which `zigZagLegs` finds a point. */
export const zigZagWindow = (depth: number): number => Math.max(2, Math.floor(depth / 2));

export interface ZigZagPivot {
  index: number;
  price: number;
  isHigh: boolean;
  /** The bar at which this point was found: index + zigZagWindow(depth). */
  confirmIndex: number;
  /** Percent change from the previous point; NaN for the first point. */
  changePct: number;
}

/**
 * The alternating zig-zag points, oldest first.
 *
 * `zigZagLegs` keeps a first leg that runs from the first pivot to the most
 * extreme pivot in the same direction. That leg is not a swing. The swings are
 * legs[1..], and their points are legs[1].start followed by each leg's end.
 * The LAST point can still move to a more extreme bar until an opposite pivot
 * moves far enough to start a new leg. Every earlier point is fixed.
 */
export function zigZagPivotsFromLegs(legs: readonly ZigZagLeg[], depth: number): ZigZagPivot[] {
  if (legs.length < 2) return [];
  const w = zigZagWindow(depth);
  const first = legs[1]!.start;
  const out: ZigZagPivot[] = [{
    index: first.index, price: first.price, isHigh: legs[0]!.isHigh,
    confirmIndex: first.index + w, changePct: NaN,
  }];
  for (let k = 1; k < legs.length; k++) {
    const end = legs[k]!.end;
    const prev = out[out.length - 1]!;
    out.push({
      index: end.index, price: end.price, isHigh: legs[k]!.isHigh,
      confirmIndex: end.index + w,
      changePct: prev.price !== 0 ? (100 * (end.price - prev.price)) / Math.abs(prev.price) : NaN,
    });
  }
  return out;
}

export function zigZagPivots(
  high: number[], low: number[], close: number[], deviation: number, depth: number,
): ZigZagPivot[] {
  return zigZagPivotsFromLegs(zigZagLegs(high, low, close, deviation, depth), depth);
}

/** The newest three zig-zag points (A, B, C), or null when fewer than three exist. */
export function lastThreeZigZagPoints(
  high: number[], low: number[], close: number[], deviation: number, depth: number,
): { a: ZigZagPivot; b: ZigZagPivot; c: ZigZagPivot } | null {
  const points = zigZagPivots(high, low, close, deviation, depth);
  if (points.length < 3) return null;
  return {
    a: points[points.length - 3]!, b: points[points.length - 2]!, c: points[points.length - 1]!,
  };
}

// ── Williams Fractals ───────────────────────────────────────────────────────

/**
 * TradingView's built-in "Williams Fractals", with `Periods` = n (default 2).
 *
 * An up fractal at bar p needs the n bars after p to have strictly lower highs.
 * Before p it needs n strictly lower highs, but up to four bars right before
 * p may EQUAL p's high, which is how the script allows flat tops. A down
 * fractal is the mirror image on lows. Missing history or NaN makes a
 * comparison false, as Pine's na does.
 *
 * The value (p's high or low) is stored at the CONFIRMATION bar p + n. The
 * study then draws it at p with a plot offset of -n. So a value at bar t
 * depends only on bars up to t, and a mark appears n bars after its bar.
 */
export function williamsFractals(
  high: readonly number[], low: readonly number[], periods: number,
): { up: number[]; down: number[] } {
  const n = high.length;
  const k = Math.max(1, Math.floor(periods));
  const up = new Array<number>(n).fill(NaN);
  const down = new Array<number>(n).fill(NaN);
  const isFractal = (src: readonly number[], p: number, isUp: boolean): boolean => {
    const v = src[p]!;
    const lower = (j: number): boolean => j >= 0 && (isUp ? src[j]! < v : src[j]! > v);
    const level = (j: number): boolean => j >= 0 && (isUp ? src[j]! <= v : src[j]! >= v);
    for (let j = 1; j <= k; j++) if (!lower(p + j)) return false;
    for (let flat = 0; flat <= 4; flat++) {
      let ok = true;
      for (let j = 1; j <= flat && ok; j++) ok = level(p - j);
      for (let j = 1; j <= k && ok; j++) ok = lower(p - flat - j);
      if (ok) return true;
    }
    return false;
  };
  for (let t = k; t < n; t++) {
    const p = t - k;
    if (isFractal(high, p, true)) up[t] = high[p]!;
    if (isFractal(low, p, false)) down[t] = low[p]!;
  }
  return { up, down };
}

// ── Auto Fib Extension ──────────────────────────────────────────────────────

/** A trend-based extension: A→B projected from C. */
export interface FibExtension { a: ZigZagPivot; b: ZigZagPivot; c: ZigZagPivot }

/**
 * Trend-based Fibonacci extension from the newest three zig-zag points. A to
 * B is the measured move and C is the pullback it is projected from. Level m
 * sits at C + (B − A) · m. A leg up from 100 to 200 that pulls back to 150
 * puts 1 at 250 and 1.618 at 311.8.
 */
export function autoFibExtension(
  high: number[], low: number[], close: number[], deviation: number, depth: number,
): FibExtension | null {
  return lastThreeZigZagPoints(high, low, close, deviation, depth);
}

export const fibExtensionPrice = (ext: FibExtension, level: number): number =>
  ext.c.price + (ext.b.price - ext.a.price) * level;

/**
 * The levels offered, in order. The defaults (on/off) follow TradingView's
 * Trend-Based Fib Extension tool.
 */
export const FIB_EXTENSION_LEVELS: readonly { value: number; on: boolean }[] = [
  { value: 0, on: true }, { value: 0.236, on: true }, { value: 0.382, on: true },
  { value: 0.5, on: true }, { value: 0.618, on: true }, { value: 0.786, on: true },
  { value: 1, on: true }, { value: 1.272, on: false }, { value: 1.414, on: false },
  { value: 1.618, on: true }, { value: 2, on: false }, { value: 2.618, on: true },
  { value: 3.618, on: false }, { value: 4.236, on: false },
];

// ── Auto Trendlines ─────────────────────────────────────────────────────────

export interface TrendLine {
  kind: "up" | "down";
  /** First and second pivot bar and price. */
  x1: number; y1: number; x2: number; y2: number;
  /** The bar at which the second pivot was confirmed: x2 + right. */
  confirmIndex: number;
}

/**
 * Trendlines from confirmed swing points.
 *
 * Swing points are `swingPoints(high, low, left, right)`: a pivot high needs
 * `left` older and `right` newer bars with strictly lower highs. A swing low is
 * the mirror image.
 *  - An UP line (rising support) joins two CONSECUTIVE swing lows where the
 *    second is higher than the first.
 *  - A DOWN line (falling resistance) joins two consecutive swing highs where
 *    the second is lower than the first.
 * A line becomes known when its second pivot is confirmed, `right` bars after
 * that pivot. A line is not removed when price breaks it. Lines are returned
 * in confirmation order, oldest first.
 */
export function autoTrendlines(
  high: number[], low: number[], left: number, right: number,
): { up: TrendLine[]; down: TrendLine[] } {
  const points = swingPoints(high, low, left, right);
  const up: TrendLine[] = [];
  const down: TrendLine[] = [];
  let lastLow: (typeof points)[number] | null = null;
  let lastHigh: (typeof points)[number] | null = null;
  for (const p of points) {
    if (p.kind === "low") {
      if (lastLow && p.price > lastLow.price) {
        up.push({ kind: "up", x1: lastLow.pivotIndex, y1: lastLow.price, x2: p.pivotIndex, y2: p.price, confirmIndex: p.confirmIndex });
      }
      lastLow = p;
    } else {
      if (lastHigh && p.price < lastHigh.price) {
        down.push({ kind: "down", x1: lastHigh.pivotIndex, y1: lastHigh.price, x2: p.pivotIndex, y2: p.price, confirmIndex: p.confirmIndex });
      }
      lastHigh = p;
    }
  }
  return { up, down };
}

/** A line's price at bar `i`, extended along its own slope. */
export const trendLineAt = (line: TrendLine, i: number): number =>
  line.y1 + ((line.y2 - line.y1) * (i - line.x1)) / (line.x2 - line.x1);

// ── Auto Pitchfork ──────────────────────────────────────────────────────────

/**
 * An Andrews pitchfork on the newest three zig-zag points P1, P2, P3.
 *
 * The median line starts at P1 and passes through the midpoint of P2 and P3.
 * The two tines are parallel to it, through P2 and P3. `upper` is the tine
 * through whichever of P2 and P3 is the high.
 */
export interface Pitchfork { p1: ZigZagPoint; p2: ZigZagPoint; p3: ZigZagPoint; slope: number; p2IsHigh: boolean }

export function andrewsPitchfork(p1: ZigZagPoint, p2: ZigZagPoint, p3: ZigZagPoint, p2IsHigh: boolean): Pitchfork {
  const midIndex = (p2.index + p3.index) / 2;
  const midPrice = (p2.price + p3.price) / 2;
  return { p1, p2, p3, slope: (midPrice - p1.price) / (midIndex - p1.index), p2IsHigh };
}

export function autoPitchfork(
  high: number[], low: number[], close: number[], deviation: number, depth: number,
): Pitchfork | null {
  const last = lastThreeZigZagPoints(high, low, close, deviation, depth);
  if (!last) return null;
  return andrewsPitchfork(last.a, last.b, last.c, last.b.isHigh);
}

/** Median, upper and lower tine prices at bar `i`. */
export function pitchforkAt(f: Pitchfork, i: number): { median: number; upper: number; lower: number } {
  const through = (p: ZigZagPoint): number => p.price + f.slope * (i - p.index);
  const t2 = through(f.p2);
  const t3 = through(f.p3);
  return { median: through(f.p1), upper: f.p2IsHigh ? t2 : t3, lower: f.p2IsHigh ? t3 : t2 };
}

// ── RSI Divergence ──────────────────────────────────────────────────────────

export interface RsiDivergence {
  rsi: number[];
  bull: number[];
  hiddenBull: number[];
  bear: number[];
  hiddenBear: number[];
}

/**
 * Regular and hidden RSI divergence, as in the "Calculate Divergence" option
 * of TradingView's built-in RSI.
 *
 * Pivots are found on the RSI with `ta.pivotlow`/`ta.pivothigh` (left `L`,
 * right `R`). Price is read at the RSI pivot bar. Each new pivot is compared
 * with the previous one (`ta.valuewhen(found, x[R], 1)`), and the previous one
 * must be between `rangeLower` and `rangeUpper` bars back
 * (`ta.barssince(found[1])`).
 *   regular bullish: price lower low, RSI higher low
 *   hidden bullish:  price higher low, RSI lower low
 *   regular bearish: price higher high, RSI lower high
 *   hidden bearish:  price lower high, RSI higher high
 * Each signal is stored at the CONFIRMATION bar (pivot + R), and its value is
 * the RSI at the pivot bar. TradingView instead draws the signal back at the
 * pivot bar, with offset -R.
 */
export function rsiDivergence(
  src: number[], high: number[], low: number[], length: number,
  left: number, right: number, rangeLower: number, rangeUpper: number,
): RsiDivergence {
  const r = rsi(src, length);
  const n = r.length;
  const plFound = pivotlow(r, left, right).map((v) => !Number.isNaN(v));
  const phFound = pivothigh(r, left, right).map((v) => !Number.isNaN(v));
  const rsiR = shift(r, right);
  const lowR = shift(low, right);
  const highR = shift(high, right);
  const inRange = (found: boolean[]): boolean[] => {
    const prior = found.map((_, i) => i > 0 && found[i - 1]!);
    return barssince(prior).map((bars) => rangeLower <= bars && bars <= rangeUpper);
  };
  const lowRange = inRange(plFound);
  const highRange = inRange(phFound);
  const prevRsiLow = valuewhen(plFound, rsiR, 1);
  const prevLow = valuewhen(plFound, lowR, 1);
  const prevRsiHigh = valuewhen(phFound, rsiR, 1);
  const prevHigh = valuewhen(phFound, highR, 1);
  const out: RsiDivergence = {
    rsi: r,
    bull: new Array<number>(n).fill(NaN), hiddenBull: new Array<number>(n).fill(NaN),
    bear: new Array<number>(n).fill(NaN), hiddenBear: new Array<number>(n).fill(NaN),
  };
  for (let t = 0; t < n; t++) {
    if (plFound[t] && lowRange[t]) {
      if (lowR[t]! < prevLow[t]! && rsiR[t]! > prevRsiLow[t]!) out.bull[t] = rsiR[t]!;
      if (lowR[t]! > prevLow[t]! && rsiR[t]! < prevRsiLow[t]!) out.hiddenBull[t] = rsiR[t]!;
    }
    if (phFound[t] && highRange[t]) {
      if (highR[t]! > prevHigh[t]! && rsiR[t]! < prevRsiHigh[t]!) out.bear[t] = rsiR[t]!;
      if (highR[t]! < prevHigh[t]! && rsiR[t]! > prevRsiHigh[t]!) out.hiddenBear[t] = rsiR[t]!;
    }
  }
  return out;
}

// ── DM pivot levels ─────────────────────────────────────────────────────────

/**
 * Tom DeMark's pivot levels for one completed period. X = H + 2L + C when the
 * close is below the open, 2H + L + C when it is above, and H + L + 2C when
 * they are equal. Then P = X/4, R1 = X/2 − L and S1 = X/2 − H. DM defines no
 * second or third level.
 */
export function demarkPivotLevels(period: Period): PivotLevel[] {
  const { open: o, high: h, low: l, close: c } = period;
  if (![o, h, l, c].every((v) => Number.isFinite(v))) return [];
  const x = c < o ? h + 2 * l + c : c > o ? 2 * h + l + c : h + l + 2 * c;
  return [
    { name: "P", price: x / 4 },
    { name: "R1", price: x / 2 - l },
    { name: "S1", price: x / 2 - h },
  ];
}
