/* ────────────────────────────────────────────────────────────────────────────
 * TA-09 BATCH: candlestick pattern recognition, checked bar-for-bar against
 * TA-Lib's CDL* functions (`tests/fixtures/ta09/`, `tests/ta09ReferenceVectors.test.ts`).
 *
 * Arrays in, arrays out; imports nothing, so it can be mirrored to the backend
 * (screening, alerts) like TA-07/08.
 *
 * ── Where the rules come from (licences and attribution) ───────────────────
 *
 * The pattern definitions are the classical ones (Steve Nison, Japanese
 * Candlestick Charting Techniques, 1991; Gregory Morris, Candlestick Charting
 * Explained), in the measurable form TA-Lib gives them: "long", "short",
 * "doji", "very short shadow", "near" and "equal" are judged against the
 * average of the preceding bars (TA-Lib's candle settings, below). Written
 * here from those definitions; TA-Lib 0.8.4 (BSD-3-Clause) is the ORACLE, run
 * as a separate program by `tests/fixtures/ta09/gen_ta09.py`. No TA-Lib code
 * is in this repository.
 *
 * ── Output ─────────────────────────────────────────────────────────────────
 *
 * TA-Lib's convention: +100 bullish, −100 bearish, 0 none; ±80 for the
 * weaker form of Engulfing and Harami (an edge equal rather than beyond).
 * Every value before the pattern's lookback is 0, as TA-Lib's.
 * ──────────────────────────────────────────────────────────────────────────── */

export interface Ohlc {
  open: readonly number[];
  high: readonly number[];
  low: readonly number[];
  close: readonly number[];
}

// ── TA-Lib's candle settings (defaults) ─────────────────────────────────────

const BODY = 0;
const HIGHLOW = 1;
const SHADOWS = 2;

interface Setting { range: 0 | 1 | 2; period: number; factor: number }

/**
 * What "long", "short", "near" mean: `factor` × the average over `period`
 * bars before the candle of its body, its range, or its shadows (halved).
 * A period of 0 means the candle's own body.
 */
const SET = {
  bodyLong: { range: BODY, period: 10, factor: 1 },
  bodyShort: { range: BODY, period: 10, factor: 1 },
  bodyDoji: { range: HIGHLOW, period: 10, factor: 0.1 },
  shadowLong: { range: BODY, period: 0, factor: 1 },
  shadowVeryShort: { range: HIGHLOW, period: 10, factor: 0.1 },
  near: { range: HIGHLOW, period: 5, factor: 0.2 },
  far: { range: HIGHLOW, period: 5, factor: 0.6 },
  equal: { range: HIGHLOW, period: 5, factor: 0.05 },
} satisfies Record<string, Setting>;

class Candles {
  readonly n: number;
  constructor(readonly o: readonly number[], readonly h: readonly number[],
    readonly l: readonly number[], readonly c: readonly number[]) {
    this.n = c.length;
  }
  body(i: number): number { return Math.abs(this.c[i]! - this.o[i]!); }
  upper(i: number): number { return this.h[i]! - Math.max(this.c[i]!, this.o[i]!); }
  lower(i: number): number { return Math.min(this.c[i]!, this.o[i]!) - this.l[i]!; }
  top(i: number): number { return Math.max(this.c[i]!, this.o[i]!); }
  bottom(i: number): number { return Math.min(this.c[i]!, this.o[i]!); }
  /** 1 white (close ≥ open), −1 black. */
  color(i: number): 1 | -1 { return this.c[i]! >= this.o[i]! ? 1 : -1; }
  range(s: Setting, i: number): number {
    return s.range === BODY ? this.body(i)
      : s.range === HIGHLOW ? this.h[i]! - this.l[i]!
        : this.upper(i) + this.lower(i);
  }
  /** Bodies separated by a gap: candle `a` entirely above candle `b`'s body. */
  bodyGapUp(a: number, b: number): boolean { return this.bottom(a) > this.top(b); }
  bodyGapDown(a: number, b: number): boolean { return this.top(a) < this.bottom(b); }
  /** Whole candles separated by a gap. */
  gapUp(a: number, b: number): boolean { return this.l[a]! > this.h[b]!; }
  gapDown(a: number, b: number): boolean { return this.h[a]! < this.l[b]!; }

  /**
   * The setting's yardstick at output bar i for the candle `k` bars back,
   * for every i ≥ `from`: a running total of the `period` ranges before that
   * candle, updated as TA-Lib updates it (so ties resolve as they do there).
   */
  avg(s: Setting, k: number, from: number): number[] {
    const out = new Array<number>(this.n).fill(NaN);
    const div = s.range === SHADOWS ? 2 : 1;
    if (s.period === 0) {
      for (let i = from; i < this.n; i++) out[i] = (s.factor * this.range(s, i - k)) / div;
      return out;
    }
    let total = 0;
    for (let j = from - k - s.period; j < from - k; j++) total += this.range(s, j);
    for (let i = from; i < this.n; i++) {
      out[i] = (s.factor * (total / s.period)) / div;
      total += this.range(s, i - k) - this.range(s, i - k - s.period);
      // A missing price poisons a running total; start the next window afresh.
      if (!Number.isFinite(total)) {
        total = 0;
        for (let j = i + 1 - k - s.period; j < i + 1 - k; j++) total += this.range(s, j);
      }
    }
    return out;
  }
}

type Rule = (x: Candles, i: number) => number;

/** Run `rule` from bar `lookback` on; 0 before it and on any bar with a missing price. */
function scan(bars: Ohlc, lookback: number, make: (x: Candles) => Rule): number[] {
  const x = new Candles(bars.open, bars.high, bars.low, bars.close);
  const out = new Array<number>(x.n).fill(0);
  if (x.n <= lookback) return out;
  const rule = make(x);
  const need = Math.min(lookback, 4);
  outer: for (let i = lookback; i < x.n; i++) {
    for (let k = 0; k <= need; k++) {
      if (![x.o[i - k]!, x.h[i - k]!, x.l[i - k]!, x.c[i - k]!].every(Number.isFinite)) continue outer;
    }
    out[i] = rule(x, i);
  }
  return out;
}

// ── one candle ──────────────────────────────────────────────────────────────

/** Doji: a body no bigger than a tenth of the average range. */
export const cdlDoji = (b: Ohlc) => scan(b, 10, (x) => {
  const doji = x.avg(SET.bodyDoji, 0, 10);
  return (_, i) => (x.body(i) <= doji[i]! ? 100 : 0);
});

/** Dragonfly Doji: a doji with no upper shadow and a lower one. */
export const cdlDragonflyDoji = (b: Ohlc) => scan(b, 10, (x) => {
  const doji = x.avg(SET.bodyDoji, 0, 10);
  const vs = x.avg(SET.shadowVeryShort, 0, 10);
  return (_, i) => (x.body(i) <= doji[i]! && x.upper(i) < vs[i]! && x.lower(i) > vs[i]! ? 100 : 0);
});

/** Gravestone Doji: a doji with no lower shadow and an upper one. */
export const cdlGravestoneDoji = (b: Ohlc) => scan(b, 10, (x) => {
  const doji = x.avg(SET.bodyDoji, 0, 10);
  const vs = x.avg(SET.shadowVeryShort, 0, 10);
  return (_, i) => (x.body(i) <= doji[i]! && x.lower(i) < vs[i]! && x.upper(i) > vs[i]! ? 100 : 0);
});

/** Long-Legged Doji: a doji with a shadow longer than its body. */
export const cdlLongLeggedDoji = (b: Ohlc) => scan(b, 10, (x) => {
  const doji = x.avg(SET.bodyDoji, 0, 10);
  const long = x.avg(SET.shadowLong, 0, 10);
  return (_, i) => (x.body(i) <= doji[i]! && (x.lower(i) > long[i]! || x.upper(i) > long[i]!) ? 100 : 0);
});

/** Spinning Top: a small body with both shadows longer than it; signed by colour. */
export const cdlSpinningTop = (b: Ohlc) => scan(b, 10, (x) => {
  const short = x.avg(SET.bodyShort, 0, 10);
  return (_, i) => (x.body(i) < short[i]! && x.upper(i) > x.body(i) && x.lower(i) > x.body(i) ? 100 * x.color(i) : 0);
});

/** Marubozu: a long body with almost no shadows; signed by colour. */
export const cdlMarubozu = (b: Ohlc) => scan(b, 10, (x) => {
  const long = x.avg(SET.bodyLong, 0, 10);
  const vs = x.avg(SET.shadowVeryShort, 0, 10);
  return (_, i) => (x.body(i) > long[i]! && x.upper(i) < vs[i]! && x.lower(i) < vs[i]! ? 100 * x.color(i) : 0);
});

/** Belt-hold: a long candle opening on its extreme (white at its low, black at its high). */
export const cdlBeltHold = (b: Ohlc) => scan(b, 10, (x) => {
  const long = x.avg(SET.bodyLong, 0, 10);
  const vs = x.avg(SET.shadowVeryShort, 0, 10);
  return (_, i) => (x.body(i) > long[i]!
    && ((x.color(i) === 1 && x.lower(i) < vs[i]!) || (x.color(i) === -1 && x.upper(i) < vs[i]!))
    ? 100 * x.color(i) : 0);
});

/**
 * Small body, one long shadow (longer than the body), almost no other shadow:
 * the shared shape of the Hammer family. Which member it is depends on where
 * the body sits against the previous candle.
 */
function hammerShape(longShadowBelow: boolean, lookback: number, place: (x: Candles, i: number, near: number[]) => boolean, value: number) {
  return (b: Ohlc) => scan(b, lookback, (x) => {
    const short = x.avg(SET.bodyShort, 0, lookback);
    const long = x.avg(SET.shadowLong, 0, lookback);
    const vs = x.avg(SET.shadowVeryShort, 0, lookback);
    const near = x.avg(SET.near, 1, lookback);
    return (_, i) => {
      const longSide = longShadowBelow ? x.lower(i) : x.upper(i);
      const shortSide = longShadowBelow ? x.upper(i) : x.lower(i);
      return x.body(i) < short[i]! && longSide > long[i]! && shortSide < vs[i]! && place(x, i, near) ? value : 0;
    };
  });
}

/** Hammer: long lower shadow, body at or near the previous candle's low. */
export const cdlHammer = hammerShape(true, 11, (x, i, near) => x.bottom(i) <= x.l[i - 1]! + near[i]!, 100);
/** Hanging Man: the hammer shape at or near the previous candle's high. */
export const cdlHangingMan = hammerShape(true, 11, (x, i, near) => x.bottom(i) >= x.h[i - 1]! - near[i]!, -100);
/** Inverted Hammer: long upper shadow, body gapping below the previous body. */
export const cdlInvertedHammer = hammerShape(false, 11, (x, i) => x.bodyGapDown(i, i - 1), 100);
/** Shooting Star: long upper shadow, body gapping above the previous body. */
export const cdlShootingStar = hammerShape(false, 11, (x, i) => x.bodyGapUp(i, i - 1), -100);

// ── two candles ─────────────────────────────────────────────────────────────

/**
 * Engulfing: the body engulfs the previous, opposite-coloured body. ±100, or
 * ±80 when one edge is level with the previous body's.
 */
export const cdlEngulfing = (b: Ohlc) => scan(b, 2, () => (x, i) => {
  const o = x.o[i]!; const c = x.c[i]!; const o1 = x.o[i - 1]!; const c1 = x.c[i - 1]!;
  const bull = x.color(i) === 1 && x.color(i - 1) === -1 && ((c >= o1 && o < c1) || (c > o1 && o <= c1));
  const bear = x.color(i) === -1 && x.color(i - 1) === 1 && ((o >= c1 && c < o1) || (o > c1 && c <= o1));
  if (!bull && !bear) return 0;
  return x.color(i) * (o !== c1 && c !== o1 ? 100 : 80);
});

/** Harami (and Harami Cross with a doji): a small body inside a long one; against its colour. */
function harami(cross: boolean) {
  return (b: Ohlc) => scan(b, 11, (x) => {
    const long = x.avg(SET.bodyLong, 1, 11);
    const small = x.avg(cross ? SET.bodyDoji : SET.bodyShort, 0, 11);
    return (_, i) => {
      if (!(x.body(i - 1) > long[i]! && x.body(i) <= small[i]!)) return 0;
      if (x.top(i) < x.top(i - 1) && x.bottom(i) > x.bottom(i - 1)) return -x.color(i - 1) * 100;
      if (x.top(i) <= x.top(i - 1) && x.bottom(i) >= x.bottom(i - 1)) return -x.color(i - 1) * 80;
      return 0;
    };
  });
}
export const cdlHarami = harami(false);
export const cdlHaramiCross = harami(true);

/** Piercing Line: a long white opening below a long black's low, closing above its midpoint. */
export const cdlPiercing = (b: Ohlc) => scan(b, 11, (x) => {
  const long1 = x.avg(SET.bodyLong, 1, 11);
  const long0 = x.avg(SET.bodyLong, 0, 11);
  return (_, i) => (x.color(i - 1) === -1 && x.body(i - 1) > long1[i]!
    && x.color(i) === 1 && x.body(i) > long0[i]!
    && x.o[i]! < x.l[i - 1]! && x.c[i]! < x.o[i - 1]! && x.c[i]! > x.c[i - 1]! + x.body(i - 1) * 0.5 ? 100 : 0);
});

/** Dark Cloud Cover: a black opening above a long white's high, closing `penetration` into its body. */
export const cdlDarkCloudCover = (b: Ohlc, penetration = 0.5) => scan(b, 11, (x) => {
  const long1 = x.avg(SET.bodyLong, 1, 11);
  return (_, i) => (x.color(i - 1) === 1 && x.body(i - 1) > long1[i]!
    && x.color(i) === -1 && x.o[i]! > x.h[i - 1]!
    && x.c[i]! > x.o[i - 1]! && x.c[i]! < x.c[i - 1]! - x.body(i - 1) * penetration ? -100 : 0);
});

/** Doji Star: a doji whose body gaps away from a long body, in its direction; reverses its colour. */
export const cdlDojiStar = (b: Ohlc) => scan(b, 11, (x) => {
  const long1 = x.avg(SET.bodyLong, 1, 11);
  const doji = x.avg(SET.bodyDoji, 0, 11);
  return (_, i) => (x.body(i - 1) > long1[i]! && x.body(i) <= doji[i]!
    && ((x.color(i - 1) === 1 && x.bodyGapUp(i, i - 1)) || (x.color(i - 1) === -1 && x.bodyGapDown(i, i - 1)))
    ? -x.color(i - 1) * 100 : 0);
});

/** Kicking: two opposite marubozu with a gap between them; signed by the second. */
export const cdlKicking = (b: Ohlc) => scan(b, 11, (x) => {
  const long1 = x.avg(SET.bodyLong, 1, 11);
  const long0 = x.avg(SET.bodyLong, 0, 11);
  const vs1 = x.avg(SET.shadowVeryShort, 1, 11);
  const vs0 = x.avg(SET.shadowVeryShort, 0, 11);
  return (_, i) => (x.color(i - 1) === -x.color(i)
    && x.body(i - 1) > long1[i]! && x.upper(i - 1) < vs1[i]! && x.lower(i - 1) < vs1[i]!
    && x.body(i) > long0[i]! && x.upper(i) < vs0[i]! && x.lower(i) < vs0[i]!
    && ((x.color(i - 1) === -1 && x.gapUp(i, i - 1)) || (x.color(i - 1) === 1 && x.gapDown(i, i - 1)))
    ? x.color(i) * 100 : 0);
});

/** On-Neck: after a long black, a white opening below its low and closing at that low. */
export const cdlOnNeck = (b: Ohlc) => scan(b, 11, (x) => {
  const long1 = x.avg(SET.bodyLong, 1, 11);
  const eq = x.avg(SET.equal, 1, 11);
  return (_, i) => (x.color(i - 1) === -1 && x.body(i - 1) > long1[i]!
    && x.color(i) === 1 && x.o[i]! < x.l[i - 1]!
    && x.c[i]! <= x.l[i - 1]! + eq[i]! && x.c[i]! >= x.l[i - 1]! - eq[i]! ? -100 : 0);
});

// ── three or more candles ───────────────────────────────────────────────────

/**
 * Morning / Evening Star, plain or with a doji as the star: a long body, a
 * star whose body gaps away from it, and an opposite candle closing
 * `penetration` back into the first body.
 */
function star(morning: boolean, doji: boolean) {
  return (b: Ohlc, penetration = 0.3) => scan(b, 12, (x) => {
    const long2 = x.avg(SET.bodyLong, 2, 12);
    const small1 = x.avg(doji ? SET.bodyDoji : SET.bodyShort, 1, 12);
    const short0 = x.avg(SET.bodyShort, 0, 12);
    const first = morning ? -1 : 1;
    return (_, i) => {
      if (!(x.body(i - 2) > long2[i]! && x.color(i - 2) === first && x.body(i - 1) <= small1[i]!
        && (morning ? x.bodyGapDown(i - 1, i - 2) : x.bodyGapUp(i - 1, i - 2))
        && x.body(i) > short0[i]! && x.color(i) === -first)) return 0;
      const pen = x.body(i - 2) * penetration;
      return morning ? (x.c[i]! > x.c[i - 2]! + pen ? 100 : 0) : (x.c[i]! < x.c[i - 2]! - pen ? -100 : 0);
    };
  });
}
export const cdlMorningStar = star(true, false);
export const cdlEveningStar = star(false, false);
export const cdlMorningDojiStar = star(true, true);
export const cdlEveningDojiStar = star(false, true);

/**
 * Abandoned Baby: a long body, a doji gapping (whole candle) away from it, and
 * an opposite candle gapping back and closing `penetration` into the first.
 */
export const cdlAbandonedBaby = (b: Ohlc, penetration = 0.3) => scan(b, 12, (x) => {
  const long2 = x.avg(SET.bodyLong, 2, 12);
  const doji1 = x.avg(SET.bodyDoji, 1, 12);
  const short0 = x.avg(SET.bodyShort, 0, 12);
  return (_, i) => {
    if (!(x.body(i - 2) > long2[i]! && x.body(i - 1) <= doji1[i]! && x.body(i) > short0[i]!)) return 0;
    const pen = x.body(i - 2) * penetration;
    const top = x.color(i - 2) === 1 && x.color(i) === -1 && x.c[i]! < x.c[i - 2]! - pen
      && x.gapUp(i - 1, i - 2) && x.gapDown(i, i - 1);
    const bottom = x.color(i - 2) === -1 && x.color(i) === 1 && x.c[i]! > x.c[i - 2]! + pen
      && x.gapDown(i - 1, i - 2) && x.gapUp(i, i - 1);
    return top || bottom ? x.color(i) * 100 : 0;
  };
});

/** Tri-Star: three dojis, the middle one gapping away from both. */
export const cdlTriStar = (b: Ohlc) => scan(b, 12, (x) => {
  const doji = x.avg(SET.bodyDoji, 2, 12);
  return (_, i) => {
    const d = doji[i]!;
    if (!(x.body(i - 2) <= d && x.body(i - 1) <= d && x.body(i) <= d)) return 0;
    let out = 0;
    if (x.bodyGapUp(i - 1, i - 2) && x.top(i) < x.top(i - 1)) out = -100;
    if (x.bodyGapDown(i - 1, i - 2) && x.bottom(i) > x.bottom(i - 1)) out = 100;
    return out;
  };
});

/**
 * Three White Soldiers: three rising white candles, each opening within or
 * near the previous body, closing near its high, and not shrinking much.
 */
export const cdlThreeWhiteSoldiers = (b: Ohlc) => scan(b, 12, (x) => {
  const vs = [0, 1, 2].map((k) => x.avg(SET.shadowVeryShort, k, 12));
  const near = [0, 1, 2].map((k) => x.avg(SET.near, k, 12));
  const far = [0, 1, 2].map((k) => x.avg(SET.far, k, 12));
  const short0 = x.avg(SET.bodyShort, 0, 12);
  return (_, i) => {
    for (let k = 0; k <= 2; k++) if (!(x.color(i - k) === 1 && x.upper(i - k) < vs[k]![i]!)) return 0;
    return x.c[i]! > x.c[i - 1]! && x.c[i - 1]! > x.c[i - 2]!
      && x.o[i - 1]! > x.o[i - 2]! && x.o[i - 1]! <= x.c[i - 2]! + near[2]![i]!
      && x.o[i]! > x.o[i - 1]! && x.o[i]! <= x.c[i - 1]! + near[1]![i]!
      && x.body(i - 1) > x.body(i - 2) - far[2]![i]!
      && x.body(i) > x.body(i - 1) - far[1]![i]!
      && x.body(i) > short0[i]! ? 100 : 0;
  };
});

/**
 * Three Black Crows: after a white candle, three falling black candles, each
 * opening within the previous body and closing near its low.
 */
export const cdlThreeBlackCrows = (b: Ohlc) => scan(b, 13, (x) => {
  const vs = [0, 1, 2].map((k) => x.avg(SET.shadowVeryShort, k, 13));
  return (_, i) => {
    if (x.color(i - 3) !== 1) return 0;
    for (let k = 0; k <= 2; k++) if (!(x.color(i - k) === -1 && x.lower(i - k) < vs[k]![i]!)) return 0;
    return x.o[i - 1]! < x.o[i - 2]! && x.o[i - 1]! > x.c[i - 2]!
      && x.o[i]! < x.o[i - 1]! && x.o[i]! > x.c[i - 1]!
      && x.h[i - 3]! > x.c[i - 2]!
      && x.c[i - 2]! > x.c[i - 1]! && x.c[i - 1]! > x.c[i]! ? -100 : 0;
  };
});

/** Three Inside Up/Down: a harami, confirmed by a close beyond the first body's open. */
export const cdlThreeInside = (b: Ohlc) => scan(b, 12, (x) => {
  const long2 = x.avg(SET.bodyLong, 2, 12);
  const short1 = x.avg(SET.bodyShort, 1, 12);
  return (_, i) => (x.body(i - 2) > long2[i]! && x.body(i - 1) <= short1[i]!
    && x.top(i - 1) < x.top(i - 2) && x.bottom(i - 1) > x.bottom(i - 2)
    && ((x.color(i - 2) === 1 && x.color(i) === -1 && x.c[i]! < x.o[i - 2]!)
      || (x.color(i - 2) === -1 && x.color(i) === 1 && x.c[i]! > x.o[i - 2]!))
    ? -x.color(i - 2) * 100 : 0);
});

/** Three Outside Up/Down: an engulfing, confirmed by a further close in its direction. */
export const cdlThreeOutside = (b: Ohlc) => scan(b, 3, () => (x, i) => (
  (x.color(i - 1) === 1 && x.color(i - 2) === -1 && x.c[i - 1]! > x.o[i - 2]! && x.o[i - 1]! < x.c[i - 2]! && x.c[i]! > x.c[i - 1]!)
  || (x.color(i - 1) === -1 && x.color(i - 2) === 1 && x.o[i - 1]! > x.c[i - 2]! && x.c[i - 1]! < x.o[i - 2]! && x.c[i]! < x.c[i - 1]!)
    ? x.color(i - 1) * 100 : 0));

/**
 * Rising / Falling Three Methods: a long candle, three small opposite-trend
 * candles held within its range, then a long candle in the first one's
 * direction closing beyond it.
 */
export const cdlRiseFallThreeMethods = (b: Ohlc) => scan(b, 14, (x) => {
  const long4 = x.avg(SET.bodyLong, 4, 14);
  const long0 = x.avg(SET.bodyLong, 0, 14);
  const short = [1, 2, 3].map((k) => x.avg(SET.bodyShort, k, 14));
  return (_, i) => {
    const d = x.color(i - 4);
    if (!(x.body(i - 4) > long4[i]! && x.body(i) > long0[i]!)) return 0;
    for (let k = 1; k <= 3; k++) {
      if (!(x.body(i - k) < short[k - 1]![i]!)) return 0;
      if (!(x.bottom(i - k) < x.h[i - 4]! && x.top(i - k) > x.l[i - 4]!)) return 0;
    }
    return d === -x.color(i - 3) && x.color(i - 3) === x.color(i - 2) && x.color(i - 2) === x.color(i - 1)
      && x.color(i - 1) === -x.color(i)
      && x.c[i - 2]! * d < x.c[i - 3]! * d && x.c[i - 1]! * d < x.c[i - 2]! * d
      && x.o[i]! * d > x.c[i - 1]! * d && x.c[i]! * d > x.c[i - 4]! * d ? 100 * d : 0;
  };
});

/**
 * Upside / Downside Tasuki Gap: a gap in the trend's direction, then an
 * opposite candle of about the same size that closes into the gap but not
 * through it.
 */
export const cdlTasukiGap = (b: Ohlc) => scan(b, 7, (x) => {
  const near = x.avg(SET.near, 1, 7);
  return (_, i) => {
    const same = Math.abs(x.body(i - 1) - x.body(i)) < near[i]!;
    const up = x.bodyGapUp(i - 1, i - 2) && x.color(i - 1) === 1 && x.color(i) === -1
      && x.o[i]! < x.c[i - 1]! && x.o[i]! > x.o[i - 1]! && x.c[i]! < x.o[i - 1]! && x.c[i]! > x.top(i - 2) && same;
    const down = x.bodyGapDown(i - 1, i - 2) && x.color(i - 1) === -1 && x.color(i) === 1
      && x.o[i]! < x.o[i - 1]! && x.o[i]! > x.c[i - 1]! && x.c[i]! > x.o[i - 1]! && x.c[i]! < x.bottom(i - 2) && same;
    return up || down ? x.color(i - 1) * 100 : 0;
  };
});

/**
 * Three-Line Strike: three candles of one colour stepping in their direction,
 * each opening within or near the previous body, then one opposite candle
 * that opens beyond the third and closes beyond the first's open.
 */
export const cdlThreeLineStrike = (b: Ohlc) => scan(b, 8, (x) => {
  const near3 = x.avg(SET.near, 3, 8);
  const near2 = x.avg(SET.near, 2, 8);
  return (_, i) => {
    if (!(x.color(i - 3) === x.color(i - 2) && x.color(i - 2) === x.color(i - 1) && x.color(i) === -x.color(i - 1))) return 0;
    if (!(x.o[i - 2]! >= x.bottom(i - 3) - near3[i]! && x.o[i - 2]! <= x.top(i - 3) + near3[i]!
      && x.o[i - 1]! >= x.bottom(i - 2) - near2[i]! && x.o[i - 1]! <= x.top(i - 2) + near2[i]!)) return 0;
    const bull = x.color(i - 1) === 1 && x.c[i - 1]! > x.c[i - 2]! && x.c[i - 2]! > x.c[i - 3]!
      && x.o[i]! > x.c[i - 1]! && x.c[i]! < x.o[i - 3]!;
    const bear = x.color(i - 1) === -1 && x.c[i - 1]! < x.c[i - 2]! && x.c[i - 2]! < x.c[i - 3]!
      && x.o[i]! < x.c[i - 1]! && x.c[i]! > x.o[i - 3]!;
    return bull || bear ? x.color(i - 1) * 100 : 0;
  };
});

// ────────────────────────────────────────────────────────────────────────────
// Other TA-09 studies. Checked against TA-Lib 0.8.4 (CPR, CTI, NATR, ADXR,
// TSF) or plain pandas (RAVI), in `tests/fixtures/ta09/<study>.json`.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Frank Ochoa's Central Pivot Range from one period's high, low and close:
 * pivot (H+L+C)/3, bottom central (H+L)/2, top central 2·pivot − BC; `upper`
 * and `lower` are the larger and smaller of TC and BC (TA-Lib CPR).
 */
export function cprLevels(high: number, low: number, close: number): { upper: number; pivot: number; lower: number } {
  const pivot = (high + low + close) / 3;
  const bc = (high + low) / 2;
  const tc = pivot - bc + pivot;
  return { upper: Math.max(tc, bc), pivot, lower: Math.min(tc, bc) };
}

/**
 * Ehlers' Correlation Trend Indicator (TASC, May 2020): the Pearson
 * correlation of the last `len` values with a straight rising line. +1 a
 * perfectly straight rise, −1 a straight fall. na on a window with no range.
 */
export function correlationTrend(src: readonly number[], len = 20): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  if (len < 2) return out;
  const mx = (len - 1) / 2;
  let sxx = 0;
  for (let k = 0; k < len; k++) sxx += (k - mx) * (k - mx);
  outer: for (let i = len - 1; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < len; k++) {
      const v = src[i - len + 1 + k]!;
      if (!Number.isFinite(v)) continue outer;
      sum += v;
    }
    const my = sum / len;
    let sxy = 0;
    let syy = 0;
    for (let k = 0; k < len; k++) {
      const dy = src[i - len + 1 + k]! - my;
      sxy += (k - mx) * dy;
      syy += dy * dy;
    }
    if (!(syy > 0)) continue;
    out[i] = Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy)));
  }
  return out;
}

/** Wilder's ADX Rating: the mean of the ADX and the ADX `len − 1` bars earlier (TA-Lib ADXR). */
export function adxRating(adxSeries: readonly number[], len = 14): number[] {
  const lag = Math.max(0, len - 1);
  return adxSeries.map((a, i) => (i >= lag ? (a + adxSeries[i - lag]!) / 2 : NaN));
}

/**
 * Chande's Range Action Verification Index: how far the short simple average
 * is from the long one, in percent of the long. Above ~3 a trend, below a range.
 */
export function ravi(shortMa: readonly number[], longMa: readonly number[]): number[] {
  return shortMa.map((s, i) => {
    const l = longMa[i]!;
    return Number.isFinite(s) && Number.isFinite(l) && l !== 0 ? (100 * Math.abs(s - l)) / Math.abs(l) : NaN;
  });
}
