/**
 * Streaming state for the *recursive* TA functions.
 *
 * The interpreter keeps the full history of every expression node, so window
 * functions (sma, wma, highest, linreg, …) are evaluated by slicing that
 * history and calling the array implementations in `engine/ta.ts` directly —
 * no second implementation to drift.
 *
 * Recursive functions can't be windowed: their value depends on all prior
 * bars. Those get the small state machines below, which reproduce
 * `engine/ta.ts:recursiveMa` bar for bar on na-free input (seed with the SMA of
 * the first `length` values, then recurse). On na input they follow the Pine
 * reference instead; see RecursiveMa.
 */

/**
 * ema/rma core. Seeds with the SMA of the first `len` non-na values, then
 * recurses.
 *
 * na handling follows the Pine reference remark for ta.ema / ta.rma: "na
 * values in the source series are ignored; the function calculates on the
 * length quantity of non-na values". So an na never resets anything: during
 * warm-up it is skipped (the seed is the first `len` NON-na values, not `len`
 * consecutive ones — this used to restart the count), and after seeding it
 * emits na while the state carries to the next defined value. The reference's
 * "same on pine" listings instead re-seed after na (`na(sum[1]) ? …`); that
 * contradicts the remark for the built-in, and the remark is what is
 * implemented. Unverified against a TradingView run on gappy data.
 *
 * engine/ta.ts recursiveMa (native studies) still restarts its warm-up on na;
 * OHLC sources never contain na, so the two agree on every native input.
 */
export class RecursiveMa {
  private len: number;
  private alpha: number;
  private seedSum = 0;
  private seedCount = 0;
  private seeded = false;
  private prev = NaN;

  constructor(len: number, alpha: number) {
    this.len = len;
    this.alpha = alpha;
  }

  next(v: number): number {
    if (Number.isNaN(v)) return NaN; // ignored: state carries, output na
    if (!this.seeded) {
      this.seedSum += v;
      this.seedCount += 1;
      if (this.seedCount < this.len) return NaN;
      this.seeded = true;
      this.prev = this.seedSum / this.len;
      return this.prev;
    }
    this.prev = this.alpha * v + (1 - this.alpha) * this.prev;
    return this.prev;
  }
}

export const emaState = (len: number): RecursiveMa =>
  new RecursiveMa(len, 2 / (len + 1));
export const rmaState = (len: number): RecursiveMa => new RecursiveMa(len, 1 / len);

/** ta.ema with Pine's len==1 passthrough. */
export class Ema {
  private inner: RecursiveMa | null;
  constructor(len: number) {
    this.inner = len === 1 ? null : emaState(len);
  }
  next(v: number): number {
    return this.inner ? this.inner.next(v) : v;
  }
}

/** ta.atr — rma of true range, with high-low on the very first bar. */
export class Atr {
  private rma: RecursiveMa;
  private prevClose = NaN;
  private first = true;
  constructor(len: number) {
    this.rma = rmaState(len);
  }
  next(high: number, low: number, close: number): number {
    let tr: number;
    if (this.first) {
      tr = high - low;
      this.first = false;
    } else {
      const pc = this.prevClose;
      tr = Math.max(high - low, Math.abs(high - pc), Math.abs(low - pc));
    }
    this.prevClose = close;
    return this.rma.next(tr);
  }
}

/** ta.tr(handleNa) — NaN on the first bar unless handleNa is true. */
export class TrueRange {
  private prevClose = NaN;
  private first = true;
  constructor(private handleNa = false) {}
  next(high: number, low: number, close: number): number {
    let tr: number;
    if (this.first) {
      tr = this.handleNa ? high - low : NaN;
      this.first = false;
    } else {
      const pc = this.prevClose;
      tr = Math.max(high - low, Math.abs(high - pc), Math.abs(low - pc));
    }
    this.prevClose = close;
    return tr;
  }
}

/** ta.rsi — rma of gains / rma of losses. */
export class Rsi {
  private up: RecursiveMa;
  private dn: RecursiveMa;
  private prev = NaN;
  private first = true;
  constructor(len: number) {
    this.up = rmaState(len);
    this.dn = rmaState(len);
  }
  next(v: number): number {
    if (this.first) {
      this.first = false;
      this.prev = v;
      // Pine's first bar has no change; feed NaN so the seed window matches.
      this.up.next(NaN);
      this.dn.next(NaN);
      return NaN;
    }
    const ch = v - this.prev;
    this.prev = v;
    const u = this.up.next(Math.max(ch, 0));
    const d = this.dn.next(Math.max(-ch, 0));
    if (Number.isNaN(u) || Number.isNaN(d)) return NaN;
    if (d === 0) return 100;
    return 100 - 100 / (1 + u / d);
  }
}

/** ta.cum — running sum, treating na as 0 (Pine's behaviour). */
export class Cum {
  private acc = 0;
  next(v: number): number {
    if (!Number.isNaN(v)) this.acc += v;
    return this.acc;
  }
}

/** ta.barssince — bars elapsed since the condition was last true. */
export class BarsSince {
  private count = NaN;
  next(cond: boolean): number {
    if (cond) this.count = 0;
    else if (!Number.isNaN(this.count)) this.count += 1;
    return this.count;
  }
}

/** ta.valuewhen(cond, src, occurrence) — remembers the last N hits. */
export class ValueWhen {
  private hits: number[] = [];
  constructor(private occurrence: number) {}
  next(cond: boolean, src: number): number {
    if (cond) {
      this.hits.unshift(src);
      if (this.hits.length > this.occurrence + 1) this.hits.pop();
    }
    const v = this.hits[this.occurrence];
    return v === undefined ? NaN : v;
  }
}

/*
 * ── Pine reference ports ────────────────────────────────────────────────────
 *
 * The classes below follow the "the same on pine" code in TradingView's Pine
 * v5/v6 reference entry for each function, line for line, rather than the
 * native studies in ../ta/core.ts. Where both exist they differ on purpose:
 * the native studies are tuned for chart display (warm-up, gap handling, v4
 * study conventions); a Pine script must get Pine's numbers. Each class notes
 * where it departs from its native counterpart.
 */

/** Math.max/min with Pine's na propagation (JS already propagates NaN). */
const naMax = (a: number, b: number): number => Math.max(a, b);
const naMin = (a: number, b: number): number => Math.min(a, b);
const nz0 = (v: number): number => (Number.isNaN(v) ? 0 : v);

/**
 * ta.supertrend(factor, atrPeriod) → [supertrend, direction].
 *
 * Pine reference port. direction is −1 in an UPtrend (line = lower band) and
 * +1 in a downtrend — the opposite sign convention of core.ts `supertrend`,
 * which ports the older v4 community study and uses +1 for up. While the ATR
 * is warming up the line is na and direction is 1, as in the reference.
 */
export class Supertrend {
  private atr: Atr;
  private prevLower = NaN;
  private prevUpper = NaN;
  private prevClose = NaN;
  private prevAtr = NaN;
  private prevSt = NaN;
  constructor(private factor: number, atrPeriod: number) {
    this.atr = new Atr(atrPeriod);
  }
  next(high: number, low: number, close: number): [number, number] {
    const atr = this.atr.next(high, low, close);
    const src = (high + low) / 2;
    let upper = src + this.factor * atr;
    let lower = src - this.factor * atr;
    const prevLower = nz0(this.prevLower);
    const prevUpper = nz0(this.prevUpper);
    lower = lower > prevLower || this.prevClose < prevLower ? lower : prevLower;
    upper = upper < prevUpper || this.prevClose > prevUpper ? upper : prevUpper;
    let dir: number;
    if (Number.isNaN(this.prevAtr)) dir = 1;
    else if (this.prevSt === prevUpper) dir = close > upper ? -1 : 1;
    else dir = close < lower ? 1 : -1;
    const st = dir === -1 ? lower : upper;
    this.prevLower = lower;
    this.prevUpper = upper;
    this.prevClose = close;
    this.prevAtr = atr;
    this.prevSt = st;
    // The reference's nz() makes the band read 0 on bar 0, before any ATR
    // exists. That 0 only feeds the state above; the line itself is na until
    // the ATR is defined, rather than plotting a spike to zero.
    return [Number.isNaN(atr) ? NaN : st, dir];
  }
}

/**
 * ta.dmi(diLength, adxSmoothing) → [+DI, −DI, ADX].
 *
 * Pine reference port. Departs from core.ts `adx` in three ways that move
 * numbers: Pine smooths `ta.tr` (na on the first bar, so every RMA seeds one
 * bar later), holds the last DI through an undefined bar (`fixnan`), and
 * divides by 1 instead of 0 when +DI + −DI is 0.
 */
export class Dmi {
  private tr = new TrueRange(false);
  private trur: RecursiveMa;
  private plusRma: RecursiveMa;
  private minusRma: RecursiveMa;
  private adxRma: RecursiveMa;
  private prevHigh = NaN;
  private prevLow = NaN;
  private lastPlus = NaN;
  private lastMinus = NaN;
  constructor(diLength: number, adxSmoothing: number) {
    this.trur = rmaState(diLength);
    this.plusRma = rmaState(diLength);
    this.minusRma = rmaState(diLength);
    this.adxRma = rmaState(adxSmoothing);
  }
  next(high: number, low: number, close: number): [number, number, number] {
    const up = high - this.prevHigh;
    const down = -(low - this.prevLow);
    this.prevHigh = high;
    this.prevLow = low;
    const plusDM = Number.isNaN(up) ? NaN : up > down && up > 0 ? up : 0;
    const minusDM = Number.isNaN(down) ? NaN : down > up && down > 0 ? down : 0;
    const trur = this.trur.next(this.tr.next(high, low, close));
    const p = (100 * this.plusRma.next(plusDM)) / trur;
    const m = (100 * this.minusRma.next(minusDM)) / trur;
    // fixnan(): carry the last defined value.
    if (Number.isFinite(p)) this.lastPlus = p;
    if (Number.isFinite(m)) this.lastMinus = m;
    const plus = this.lastPlus;
    const minus = this.lastMinus;
    const sum = plus + minus;
    const adx = 100 * this.adxRma.next(Math.abs(plus - minus) / (sum === 0 ? 1 : sum));
    return [plus, minus, adx];
  }
}

/**
 * ta.sar(start, inc, max) — Pine reference port.
 *
 * Seeds on bar_index 1 from the close-to-close direction (core.ts
 * `parabolicSar` seeds from the high-to-high direction and orders its
 * reversal/clamp steps differently, so the two disagree on early bars and on
 * every bar after a reversal). Reads the chart's own bar arrays by index,
 * exactly as the reference reads `high[1]`, `low[2]`, `bar_index`.
 */
export class Sar {
  private result = NaN;
  private maxMin = NaN;
  private acceleration = NaN;
  private isBelow = false;
  constructor(private start: number, private inc: number, private max: number) {}
  next(b: { high: number[]; low: number[]; close: number[] }, i: number): number {
    const high = b.high[i]!, low = b.low[i]!;
    const at = (arr: number[], k: number): number => (i - k >= 0 ? arr[i - k]! : NaN);
    let isFirstTrendBar = false;
    if (i === 1) {
      if (b.close[1]! > b.close[0]!) {
        this.isBelow = true;
        this.maxMin = high;
        this.result = b.low[0]!;
      } else {
        this.isBelow = false;
        this.maxMin = low;
        this.result = b.high[0]!;
      }
      isFirstTrendBar = true;
      this.acceleration = this.start;
    }
    this.result = this.result + this.acceleration * (this.maxMin - this.result);
    if (this.isBelow) {
      if (this.result > low) {
        isFirstTrendBar = true;
        this.isBelow = false;
        this.result = naMax(high, this.maxMin);
        this.maxMin = low;
        this.acceleration = this.start;
      }
    } else if (this.result < high) {
      isFirstTrendBar = true;
      this.isBelow = true;
      this.result = naMin(low, this.maxMin);
      this.maxMin = high;
      this.acceleration = this.start;
    }
    if (!isFirstTrendBar) {
      if (this.isBelow) {
        if (high > this.maxMin) {
          this.maxMin = high;
          this.acceleration = Math.min(this.acceleration + this.inc, this.max);
        }
      } else if (low < this.maxMin) {
        this.maxMin = low;
        this.acceleration = Math.min(this.acceleration + this.inc, this.max);
      }
    }
    if (this.isBelow) {
      this.result = naMin(this.result, at(b.low, 1));
      if (i > 1) this.result = naMin(this.result, at(b.low, 2));
    } else {
      this.result = naMax(this.result, at(b.high, 1));
      if (i > 1) this.result = naMax(this.result, at(b.high, 2));
    }
    return this.result;
  }
}

/**
 * ta.tsi(source, short_length, long_length) — Pine reference:
 * ema(ema(change, long), short) / ema(ema(|change|, long), short).
 * A ratio in [−1, 1]; core.ts `tsi` returns the same line × 100.
 */
export class Tsi {
  private n1: Ema; private n2: Ema; private d1: Ema; private d2: Ema;
  private prev = NaN;
  constructor(shortLength: number, longLength: number) {
    this.n1 = new Ema(longLength); this.n2 = new Ema(shortLength);
    this.d1 = new Ema(longLength); this.d2 = new Ema(shortLength);
  }
  next(v: number): number {
    const pc = v - this.prev;
    this.prev = v;
    const num = this.n2.next(this.n1.next(pc));
    const den = this.d2.next(this.d1.next(Math.abs(pc)));
    const r = num / den;
    return Number.isFinite(r) ? r : NaN;
  }
}

/**
 * ta.kc(series, length, mult, useTrueRange = true) → [basis, upper, lower].
 * Pine reference: basis = ema(src); span = useTrueRange ? ta.tr : high − low;
 * band = ema(span) × mult. `ta.tr` is na on bar 0, so with true range the band
 * EMA seeds one bar later than the basis — as in Pine.
 */
export class Keltner {
  private basis: Ema; private range: Ema;
  private tr = new TrueRange(false);
  constructor(length: number, private mult: number, private useTrueRange: boolean) {
    this.basis = new Ema(length); this.range = new Ema(length);
  }
  next(src: number, high: number, low: number, close: number): [number, number, number] {
    const basis = this.basis.next(src);
    const tr = this.tr.next(high, low, close);
    const span = this.useTrueRange ? tr : high - low;
    const band = this.range.next(span) * this.mult;
    return [basis, basis + band, basis - band];
  }
}

/** ta.max / ta.min — all-time extreme of the source since the first bar; na is skipped. */
export class AllTimeExtreme {
  private best = NaN;
  constructor(private wantMax: boolean) {}
  next(v: number): number {
    if (!Number.isNaN(v) && (Number.isNaN(this.best) || (this.wantMax ? v > this.best : v < this.best))) {
      this.best = v;
    }
    return this.best;
  }
}
