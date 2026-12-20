/**
 * Technical Ratings — the versioned public 26-input method (R23 C1).
 *
 * ── What this is, and what it is not ───────────────────────────────────────
 *
 * An independent implementation of the publicly documented Technical Ratings
 * rules (campaign TECHNICALS_CONTRACT.md, checked 2026-12-20 against
 * https://www.tradingview.com/support/solutions/43000614331-technical-ratings/).
 * 15 moving-average inputs and 11 oscillator inputs each cast one vote in
 * {−1, 0, +1}; M = ΣMA/15, O = ΣOsc/11, T = (M + O)/2. No extra votes, no
 * custom weights, no blending with any other score — in particular it is NOT
 * the Screener's strategy checklist score, which answers a different question.
 * Ratings describe technical conditions only: not a probability, not a
 * recommendation to transact, not Shariah clearance.
 *
 * ── Ambiguities, decided once and disclosed (see METHOD) ───────────────────
 *
 *  ADX sell     the primary indicator article: −DI > +DI, ADX > 20 and ADX
 *               FALLING from the previous bar (the Screener help says rising;
 *               the primary article wins, per the contract).
 *  AO           "crosses over 0, or is above 0 for two consecutive bars and
 *               turns upward": the turn is read as a direction change — the
 *               previous bar fell (ao[1] < ao[2]) and this one rises
 *               (ao > ao[1]). Mirror for sell.
 *  Trend        Stochastic RSI and Bull Bear Power need "uptrend/downtrend",
 *               which the public help does not define. A bounded search found
 *               no verified version-matched definition, so the contract's
 *               transparent default is used: close vs EMA(50) on the evaluated
 *               bar (above = up, below = down, equal = neither). EMA(50) is
 *               already a member, so this adds no vote. Exact third-party
 *               parity is NOT claimed.
 *  Ichimoku     chart-time-aligned: the leading spans compared at a bar are the
 *               ones DRAWN at that bar (computed displacement − 1 = 25 bars
 *               earlier, the same offset the chart's Ichimoku study plots), so
 *               nothing from the future is used.
 *  UO           the documented, unusual direction: > 70 buy, < 30 sell.
 *  CCI source   typical price (hlc3), CCI's standard input; the rules name none.
 *  Missing      a constituent whose inputs are not yet defined (warm-up) or are
 *               invalid has NO vote — it is not neutral. Its group is then
 *               incomplete: counts and valid values are still shown, but the
 *               group score and the summary are withheld, never reweighted.
 *
 * Pure: candles in, numbers out. Imports only the canonical maths in
 * `lib/ta/core` (the same code the server's alerts use), so this module can be
 * reused by any view — chart panel, study, analysis workspace — without a
 * second implementation.
 */
import {
  adx as adxSeries, awesomeOscillator, bullBearPower, cci as cciSeries, ema, hma, ichimoku,
  macd as macdSeries, momentum, rsi as rsiSeries, sma, stochastic, stochasticRsi,
  ultimateOscillator, williamsR,
} from "../ta/core";

export const METHOD = {
  id: "ts-public-technical-ratings",
  version: "1.0.0",
  label: "TS public-method",
  checked: "2026-12-20",
  primarySource: "https://www.tradingview.com/support/solutions/43000614331-technical-ratings/",
  secondarySource: "https://www.tradingview.com/support/solutions/43000475547-what-do-the-ratings-in-the-screener-mean/",
  trendRule: "Uptrend when close > EMA(50) on the evaluated bar, downtrend when close < EMA(50)",
  aoRule: "AO 'turns upward' read as a direction change: the previous bar fell and this one rises (mirror for sell)",
  cciSource: "CCI on the typical price (high + low + close) / 3",
  disclaimer: "Describes technical conditions only — not a probability, a recommendation to buy or sell, or Shariah clearance.",
} as const;

export type Vote = -1 | 0 | 1;
export type RatingCategory = "Strong Sell" | "Sell" | "Neutral" | "Buy" | "Strong Buy";
export type RatingGroup = "ma" | "osc";

export interface OhlcvBar {
  open: number; high: number; low: number; close: number; volume: number;
}

// ── vote rules: one small total function per documented rule ───────────────
//
// Every rule returns null when any input it needs is not a finite number. A
// null is "missing", which the aggregate counts separately from neutral.

const ok = (...v: number[]): boolean => v.every((x) => Number.isFinite(x));

/** Any MA: buy when the MA is below price, sell when above, neutral when equal. */
export function maVote(ma: number, close: number): Vote | null {
  if (!ok(ma, close)) return null;
  return ma < close ? 1 : ma > close ? -1 : 0;
}

/** Ichimoku: spanA > spanB, base > spanA, conversion > base, price > conversion (mirror for sell). */
export function ichimokuVote(
  spanA: number, spanB: number, base: number, conversion: number, close: number,
): Vote | null {
  if (!ok(spanA, spanB, base, conversion, close)) return null;
  if (spanA > spanB && base > spanA && conversion > base && close > conversion) return 1;
  if (spanA < spanB && base < spanA && conversion < base && close < conversion) return -1;
  return 0;
}

/** RSI: < 30 and rising → buy; > 70 and falling → sell. */
export function rsiVote(rsi: number, prev: number): Vote | null {
  if (!ok(rsi, prev)) return null;
  if (rsi < 30 && rsi > prev) return 1;
  if (rsi > 70 && rsi < prev) return -1;
  return 0;
}

/**
 * %K versus %D: equal within floating-point noise is EQUAL (neither crossing).
 *
 * D is the short average of K; when K is unchanged across D's window the two
 * are mathematically identical, but a running-sum average leaves them a few
 * ulps apart and a strict `>` then casts a vote the rule does not give
 * (R24 independent reference: 10 fixture bars). 1e-9 relative is far below
 * any displayed precision.
 */
function kdOrder(k: number, d: number): -1 | 0 | 1 {
  if (Math.abs(k - d) <= 1e-9 * Math.max(1, Math.abs(k), Math.abs(d))) return 0;
  return k > d ? 1 : -1;
}

/** Stochastic: %K and %D < 20 with %K > %D → buy; both > 80 with %K < %D → sell. */
export function stochVote(k: number, d: number): Vote | null {
  if (!ok(k, d)) return null;
  if (k < 20 && d < 20 && kdOrder(k, d) === 1) return 1;
  if (k > 80 && d > 80 && kdOrder(k, d) === -1) return -1;
  return 0;
}

/** CCI: < −100 and rising → buy; > 100 and falling → sell. */
export function cciVote(cci: number, prev: number): Vote | null {
  if (!ok(cci, prev)) return null;
  if (cci < -100 && cci > prev) return 1;
  if (cci > 100 && cci < prev) return -1;
  return 0;
}

/** ADX: +DI > −DI, ADX > 20, ADX rising → buy; +DI < −DI, ADX > 20, ADX falling → sell. */
export function adxVote(plusDi: number, minusDi: number, adx: number, adxPrev: number): Vote | null {
  if (!ok(plusDi, minusDi, adx, adxPrev)) return null;
  if (plusDi > minusDi && adx > 20 && adx > adxPrev) return 1;
  if (plusDi < minusDi && adx > 20 && adx < adxPrev) return -1;
  return 0;
}

/**
 * Awesome Oscillator, `ao0` the evaluated bar, `ao1` and `ao2` the two before.
 * Buy: crosses over 0, or above 0 on both bars and turning upward.
 */
export function aoVote(ao0: number, ao1: number, ao2: number): Vote | null {
  if (!ok(ao0, ao1, ao2)) return null;
  const crossUp = ao0 > 0 && ao1 <= 0;
  const crossDown = ao0 < 0 && ao1 >= 0;
  const turnUp = ao0 > 0 && ao1 > 0 && ao0 > ao1 && ao1 < ao2;
  const turnDown = ao0 < 0 && ao1 < 0 && ao0 < ao1 && ao1 > ao2;
  if (crossUp || turnUp) return 1;
  if (crossDown || turnDown) return -1;
  return 0;
}

/** Momentum: value above the previous value → buy; below → sell. */
export function momentumVote(mom: number, prev: number): Vote | null {
  if (!ok(mom, prev)) return null;
  return mom > prev ? 1 : mom < prev ? -1 : 0;
}

/** MACD: line above signal → buy; below → sell. */
export function macdVote(line: number, signal: number): Vote | null {
  if (!ok(line, signal)) return null;
  return line > signal ? 1 : line < signal ? -1 : 0;
}

/** Trend for StochRSI / Bull Bear Power: +1 up, −1 down, 0 neither, null unknown. */
export function trendOf(close: number, ema50: number): Vote | null {
  if (!ok(close, ema50)) return null;
  return close > ema50 ? 1 : close < ema50 ? -1 : 0;
}

/** Stochastic RSI: downtrend, K < 20, D < 20, K > D → buy; uptrend, K > 80, D > 80, K < D → sell. */
export function stochRsiVote(k: number, d: number, trend: Vote | null): Vote | null {
  if (!ok(k, d) || trend === null) return null;
  if (trend === -1 && k < 20 && d < 20 && kdOrder(k, d) === 1) return 1;
  if (trend === 1 && k > 80 && d > 80 && kdOrder(k, d) === -1) return -1;
  return 0;
}

/** Williams %R: < −80 and rising → buy; > −20 and falling → sell. */
export function willrVote(wr: number, prev: number): Vote | null {
  if (!ok(wr, prev)) return null;
  if (wr < -80 && wr > prev) return 1;
  if (wr > -20 && wr < prev) return -1;
  return 0;
}

/** Bull Bear Power: uptrend, bear < 0, bear rising → buy; downtrend, bull > 0, bull falling → sell. */
export function bbpVote(
  trend: Vote | null, bull: number, bullPrev: number, bear: number, bearPrev: number,
): Vote | null {
  if (trend === null || !ok(bull, bullPrev, bear, bearPrev)) return null;
  if (trend === 1 && bear < 0 && bear > bearPrev) return 1;
  if (trend === -1 && bull > 0 && bull < bullPrev) return -1;
  return 0;
}

/** Ultimate Oscillator, the documented direction: > 70 buy, < 30 sell. */
export function uoVote(uo: number): Vote | null {
  if (!ok(uo)) return null;
  return uo > 70 ? 1 : uo < 30 ? -1 : 0;
}

// ── categories, exact ───────────────────────────────────────────────────────

/**
 * The category of `num / den`, compared exactly in integers so a score sitting
 * on a boundary (T = 0.1 when three MAs buy and every oscillator is neutral)
 * lands on the documented side rather than on a floating-point accident.
 * Strong Sell < −0.5 ≤ Sell < −0.1 ≤ Neutral ≤ 0.1 < Buy ≤ 0.5 < Strong Buy.
 */
export function categoryOfFraction(num: number, den: number): RatingCategory {
  if (2 * num < -den) return "Strong Sell";
  if (10 * num < -den) return "Sell";
  if (10 * num <= den) return "Neutral";
  if (2 * num <= den) return "Buy";
  return "Strong Buy";
}

/** The category of a score already in [−1, 1] (display helper; exact for k/15, k/11 and their mean). */
export function categoryOf(score: number): RatingCategory {
  return categoryOfFraction(Math.round(score * 330), 330);
}

// ── constituents ────────────────────────────────────────────────────────────

export interface ConstituentDef {
  id: string;
  group: RatingGroup;
  /** As shown in the table, with its parameters. */
  name: string;
  /** The rule in words, for the accessible definition. */
  rule: string;
}

const MA_LENGTHS = [10, 20, 30, 50, 100, 200] as const;

export const CONSTITUENTS: readonly ConstituentDef[] = [
  ...MA_LENGTHS.flatMap((len) => [
    { id: `ema${len}`, group: "ma" as const, name: `Exponential Moving Average (${len})`,
      rule: "Buy when the average is below price, sell when above." },
    { id: `sma${len}`, group: "ma" as const, name: `Simple Moving Average (${len})`,
      rule: "Buy when the average is below price, sell when above." },
  ]),
  { id: "ichimoku", group: "ma", name: "Ichimoku Base Line (9, 26, 52, 26)",
    rule: "Buy when Leading Span A > Span B, Base > Span A, Conversion > Base and price > Conversion (spans as drawn at this bar); mirror for sell." },
  { id: "vwma20", group: "ma", name: "Volume Weighted Moving Average (20)",
    rule: "Buy when the average is below price, sell when above." },
  { id: "hma9", group: "ma", name: "Hull Moving Average (9)",
    rule: "Buy when the average is below price, sell when above." },
  { id: "rsi", group: "osc", name: "Relative Strength Index (14)",
    rule: "Buy below 30 and rising; sell above 70 and falling." },
  { id: "stoch", group: "osc", name: "Stochastic %K (14, 3, 3)",
    rule: "Buy when %K and %D are below 20 and %K > %D; sell when both are above 80 and %K < %D." },
  { id: "cci", group: "osc", name: "Commodity Channel Index (20)",
    rule: "Buy below −100 and rising; sell above 100 and falling." },
  { id: "adx", group: "osc", name: "Average Directional Index (14)",
    rule: "Buy when +DI > −DI, ADX > 20 and ADX rising; sell when +DI < −DI, ADX > 20 and ADX falling." },
  { id: "ao", group: "osc", name: "Awesome Oscillator",
    rule: "Buy on a cross above 0, or above 0 for two bars and turning up; mirror for sell." },
  { id: "mom", group: "osc", name: "Momentum (10)",
    rule: "Buy when above its previous value; sell when below." },
  { id: "macd", group: "osc", name: "MACD Level (12, 26)",
    rule: "Buy when MACD (12, 26) is above its 9-bar signal; sell when below." },
  { id: "stochrsi", group: "osc", name: "Stochastic RSI Fast (3, 3, 14, 14)",
    rule: "Buy in a downtrend with K and D below 20 and K > D; sell in an uptrend with both above 80 and K < D (trend: close vs EMA 50)." },
  { id: "willr", group: "osc", name: "Williams Percent Range (14)",
    rule: "Buy below −80 and rising; sell above −20 and falling." },
  { id: "bbp", group: "osc", name: "Bull Bear Power (13)",
    rule: "Buy in an uptrend with Bear Power below 0 and rising; sell in a downtrend with Bull Power above 0 and falling (trend: close vs EMA 50)." },
  { id: "uo", group: "osc", name: "Ultimate Oscillator (7, 14, 28)",
    rule: "Buy above 70; sell below 30." },
];

export const MA_COUNT = 15;
export const OSC_COUNT = 11;

/** Bars needed before every constituent can have a value (SMA 200; Ichimoku 52 + 25 aligned). */
export const MIN_BARS = 200;

// ── series, computed once per candle window ────────────────────────────────

export interface RatingSeries {
  close: number[];
  ma: Record<string, number[]>;
  ichimoku: { spanA: number[]; spanB: number[]; base: number[]; conversion: number[] };
  rsi: number[];
  stochK: number[]; stochD: number[];
  cci: number[];
  plusDi: number[]; minusDi: number[]; adx: number[];
  ao: number[];
  mom: number[];
  macd: number[]; macdSignal: number[];
  stochRsiK: number[]; stochRsiD: number[];
  willr: number[];
  bull: number[]; bear: number[]; bbp: number[];
  uo: number[];
  ema50: number[];
}

/** Displacement the chart's Ichimoku draws its leading spans at (26 − 1). */
const ICHIMOKU_SPAN_OFFSET = 25;

function shiftForward(src: number[], k: number): number[] {
  return src.map((_, i) => (i - k >= 0 ? src[i - k]! : Number.NaN));
}

/** Plain-window VWMA: no running sums, so an all-zero window is exactly 0, never drift. */
function windowVwma(close: readonly number[], volume: readonly number[], len: number): number[] {
  const out = new Array<number>(close.length).fill(Number.NaN);
  for (let i = len - 1; i < close.length; i++) {
    let pv = 0, sv = 0, valid = true;
    for (let k = i - len + 1; k <= i; k++) {
      const v = volume[k]!, c = close[k]!;
      if (!Number.isFinite(v) || !Number.isFinite(c)) { valid = false; break; }
      pv += c * v; sv += v;
    }
    if (valid && sv > 0) out[i] = pv / sv;
  }
  return out;
}

export function ratingSeries(bars: readonly OhlcvBar[]): RatingSeries {
  const high = bars.map((b) => b.high);
  const low = bars.map((b) => b.low);
  const close = bars.map((b) => b.close);
  /*
   * VWMA(20) = Σ(close·volume) ÷ Σvolume over the window, as Pine's
   * `ta.vwma`. A zero-volume bar (no trades) carries no weight; an INVALID
   * volume (negative or not a number) makes the window undefined, and so does
   * a window with no volume at all — then VWMA is missing, never a price.
   * R24: this used to treat ANY zero-volume bar as missing, which withheld the
   * whole rating on thinly traded listings (Coinbase SOL/USDT 15m) where the
   * public method has a value.
   */
  const volume = bars.map((b) => (Number.isFinite(b.volume) && b.volume >= 0 ? b.volume : Number.NaN));
  const ma: Record<string, number[]> = {};
  for (const len of MA_LENGTHS) {
    ma[`ema${len}`] = ema(close, len);
    ma[`sma${len}`] = sma(close, len);
  }
  ma.vwma20 = windowVwma(close, volume, 20);
  ma.hma9 = hma(close, 9);
  const ich = ichimoku(high, low, close, 9, 26, 52);
  const st = stochastic(high, low, close, 14, 3, 3);
  const dmi = adxSeries(high, low, close, 14, 14);
  const m = macdSeries(close, 12, 26, 9);
  const srsi = stochasticRsi(close, 14, 14, 3, 3);
  const power = bullBearPower(high, low, close, 13);
  return {
    close,
    ma,
    ichimoku: {
      spanA: shiftForward(ich.spanA, ICHIMOKU_SPAN_OFFSET),
      spanB: shiftForward(ich.spanB, ICHIMOKU_SPAN_OFFSET),
      base: ich.base,
      conversion: ich.conversion,
    },
    rsi: rsiSeries(close, 14),
    stochK: st.k, stochD: st.d,
    // CCI on the typical price (hlc3), its standard definition and the chart
    // CCI study's default; the public rules name no source.
    cci: cciSeries(high.map((h, i) => (h + low[i]! + close[i]!) / 3), 20),
    plusDi: dmi.plusDi, minusDi: dmi.minusDi, adx: dmi.adx,
    ao: awesomeOscillator(high, low, 5, 34),
    mom: momentum(close, 10),
    macd: m.macd, macdSignal: m.signal,
    stochRsiK: srsi.k, stochRsiD: srsi.d,
    willr: williamsR(high, low, close, 14),
    bull: power.bull, bear: power.bear, bbp: power.power,
    uo: ultimateOscillator(high, low, close, 7, 14, 28),
    ema50: ma.ema50!,
  };
}

const at = (s: readonly number[], i: number): number => (i >= 0 && i < s.length ? s[i]! : Number.NaN);

/** Each constituent's displayed value and vote at bar `i`. */
export function constituentsAt(
  s: RatingSeries, i: number,
): { id: string; value: number; vote: Vote | null }[] {
  const close = at(s.close, i);
  const trend = trendOf(close, at(s.ema50, i));
  const out: { id: string; value: number; vote: Vote | null }[] = [];
  for (const def of CONSTITUENTS) {
    if (def.group === "ma" && def.id !== "ichimoku") {
      const v = at(s.ma[def.id]!, i);
      out.push({ id: def.id, value: v, vote: maVote(v, close) });
      continue;
    }
    let value: number;
    let vote: Vote | null;
    switch (def.id) {
      case "ichimoku": {
        const k = s.ichimoku;
        value = at(k.base, i);
        vote = ichimokuVote(at(k.spanA, i), at(k.spanB, i), value, at(k.conversion, i), close);
        break;
      }
      case "rsi": value = at(s.rsi, i); vote = rsiVote(value, at(s.rsi, i - 1)); break;
      case "stoch": value = at(s.stochK, i); vote = stochVote(value, at(s.stochD, i)); break;
      case "cci": value = at(s.cci, i); vote = cciVote(value, at(s.cci, i - 1)); break;
      case "adx":
        value = at(s.adx, i);
        vote = adxVote(at(s.plusDi, i), at(s.minusDi, i), value, at(s.adx, i - 1));
        break;
      case "ao": value = at(s.ao, i); vote = aoVote(value, at(s.ao, i - 1), at(s.ao, i - 2)); break;
      case "mom": value = at(s.mom, i); vote = momentumVote(value, at(s.mom, i - 1)); break;
      case "macd": value = at(s.macd, i); vote = macdVote(value, at(s.macdSignal, i)); break;
      case "stochrsi":
        value = at(s.stochRsiK, i);
        vote = stochRsiVote(value, at(s.stochRsiD, i), trend);
        break;
      case "willr": value = at(s.willr, i); vote = willrVote(value, at(s.willr, i - 1)); break;
      case "bbp":
        value = at(s.bbp, i);
        vote = Number.isFinite(value)
          ? bbpVote(trend, at(s.bull, i), at(s.bull, i - 1), at(s.bear, i), at(s.bear, i - 1))
          : null;
        break;
      default: value = at(s.uo, i); vote = uoVote(value); break;
    }
    out.push({ id: def.id, value, vote });
  }
  return out;
}

// ── aggregation ─────────────────────────────────────────────────────────────

export interface GroupResult {
  buy: number; sell: number; neutral: number;
  /** Constituents with no vote yet (warm-up) or invalid input. Not neutral. */
  missing: number;
  total: number;
  complete: boolean;
  /** Mean vote, or null when the group is incomplete (never reweighted). */
  score: number | null;
  category: RatingCategory | null;
}

export function aggregateGroup(votes: readonly (Vote | null)[], total: number): GroupResult {
  let buy = 0, sell = 0, neutral = 0, missing = 0;
  for (const v of votes) {
    if (v === null) missing++;
    else if (v === 1) buy++;
    else if (v === -1) sell++;
    else neutral++;
  }
  missing += Math.max(0, total - votes.length);
  const complete = missing === 0;
  const sum = buy - sell;
  return {
    buy, sell, neutral, missing, total, complete,
    score: complete ? sum / total : null,
    category: complete ? categoryOfFraction(sum, total) : null,
  };
}

export interface SummaryResult {
  complete: boolean;
  /** (M + O) / 2, or null unless both groups are complete. */
  score: number | null;
  category: RatingCategory | null;
  /** Totals across both groups, for the summary's counts. */
  buy: number; sell: number; neutral: number; missing: number;
}

export function aggregateSummary(ma: GroupResult, osc: GroupResult): SummaryResult {
  const complete = ma.complete && osc.complete;
  let score: number | null = null;
  let category: RatingCategory | null = null;
  if (complete) {
    const m = ma.buy - ma.sell;
    const o = osc.buy - osc.sell;
    // T = (m/15 + o/11)/2 = (11m + 15o) / 330, kept exact for the category.
    const num = osc.total * m + ma.total * o;
    const den = 2 * ma.total * osc.total;
    score = num / den;
    category = categoryOfFraction(num, den);
  }
  return {
    complete, score, category,
    buy: ma.buy + osc.buy, sell: ma.sell + osc.sell,
    neutral: ma.neutral + osc.neutral, missing: ma.missing + osc.missing,
  };
}

export interface ConstituentResult extends ConstituentDef {
  value: number | null;
  vote: Vote | null;
}

export interface TechnicalRatings {
  method: typeof METHOD;
  /** Bar index the ratings describe, in the bars given. −1 when there are none. */
  index: number;
  /** That bar's open time, epoch ms, or null. */
  asOf: number | null;
  /** True when that bar had closed; false for a forming-bar preview. */
  confirmed: boolean;
  bars: number;
  constituents: ConstituentResult[];
  ma: GroupResult;
  osc: GroupResult;
  summary: SummaryResult;
}

/**
 * The last bar that has CLOSED by `nowMs`: a bar is complete when its close
 * time has passed. A forming bar is never the default subject — its votes can
 * change until it closes.
 */
export function lastCompletedIndex(
  bars: readonly { closeTime: number }[], nowMs: number,
): number {
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i]!.closeTime < nowMs) return i;
  }
  return -1;
}

/** Ratings at bar `index` of `bars` (default: the last bar given). */
export function technicalRatings(
  bars: readonly (OhlcvBar & { openTime?: number })[],
  options: { index?: number; confirmed?: boolean; series?: RatingSeries } = {},
): TechnicalRatings {
  const index = options.index ?? bars.length - 1;
  const series = options.series ?? ratingSeries(bars);
  const rows = index >= 0 ? constituentsAt(series, index) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const constituents: ConstituentResult[] = CONSTITUENTS.map((def) => {
    const r = byId.get(def.id);
    const value = r && Number.isFinite(r.value) ? r.value : null;
    return { ...def, value, vote: r?.vote ?? null };
  });
  const ma = aggregateGroup(constituents.filter((c) => c.group === "ma").map((c) => c.vote), MA_COUNT);
  const osc = aggregateGroup(constituents.filter((c) => c.group === "osc").map((c) => c.vote), OSC_COUNT);
  return {
    method: METHOD,
    index,
    asOf: index >= 0 ? bars[index]?.openTime ?? null : null,
    confirmed: options.confirmed ?? true,
    bars: bars.length,
    constituents,
    ma,
    osc,
    summary: aggregateSummary(ma, osc),
  };
}

/**
 * Per-bar ratings for a study: M, O and T at every bar, NaN where a group is
 * incomplete. Each bar uses only itself and earlier bars.
 */
export function ratingHistory(bars: readonly OhlcvBar[]): { ma: number[]; osc: number[]; all: number[] } {
  const s = ratingSeries(bars);
  const n = bars.length;
  const outMa = new Array<number>(n).fill(Number.NaN);
  const outOsc = new Array<number>(n).fill(Number.NaN);
  const outAll = new Array<number>(n).fill(Number.NaN);
  const maIds = new Set(CONSTITUENTS.filter((c) => c.group === "ma").map((c) => c.id));
  for (let i = 0; i < n; i++) {
    const rows = constituentsAt(s, i);
    const ma = aggregateGroup(rows.filter((r) => maIds.has(r.id)).map((r) => r.vote), MA_COUNT);
    const osc = aggregateGroup(rows.filter((r) => !maIds.has(r.id)).map((r) => r.vote), OSC_COUNT);
    if (ma.score !== null) outMa[i] = ma.score;
    if (osc.score !== null) outOsc[i] = osc.score;
    const all = aggregateSummary(ma, osc);
    if (all.score !== null) outAll[i] = all.score;
  }
  return { ma: outMa, osc: outOsc, all: outAll };
}
