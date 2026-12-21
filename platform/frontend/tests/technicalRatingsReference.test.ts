/**
 * Technical Ratings — END-TO-END independent cross-check (R24).
 *
 * A second, deliberately naive implementation of the whole 26-input method,
 * written from TECHNICALS_CONTRACT.md and the primary public rule page
 * (https://www.tradingview.com/support/solutions/43000614331-technical-ratings/)
 * ONLY. Nothing here imports maths from lib/ — every series is a plain loop.
 * Both implementations are run on IDENTICAL real OHLCV (tests/fixtures) at
 * EVERY bar index (warm-up included), and every constituent's vote (including
 * "missing"), every value, both group results and the summary must agree.
 *
 * Conventions the contract does not fix, adopted here to match ratings.ts's
 * documented behaviour (so that a mismatch means a rule defect, not a seed):
 *  - EMA and Wilder RMA are seeded with the SMA of the first `len` defined
 *    inputs (Pine's ta.ema / ta.rma convention).
 *  - ADX(14,14): true range on bar 0 is high − low (ta.atr's tr(true)), so the
 *    TR smoothing seeds one bar earlier than the ±DM smoothings. Pine's built-in
 *    DMI script uses ta.tr (na on bar 0); the difference decays as (13/14)^n
 *    and is a warm-up seed choice, not a rule. DX = |+DI − −DI|/(+DI + −DI)·100,
 *    ADX = RMA(DX, 14).
 *  - CCI source is hlc3 (the rules name none); mean-deviation 0 ⇒ undefined.
 *  - Stochastic / %R / StochRSI raw value is undefined when the window's high
 *    equals its low (no invented 50).
 *  - RSI is 100 when the average loss is 0.
 *  - VWMA = Σ(close·volume) ÷ Σvolume over the window, as Pine's ta.vwma: a
 *    zero-volume bar (no trades) weighs nothing; the window is undefined only
 *    when its volume sums to 0 or a volume is invalid (negative / not finite).
 *  - Ichimoku: spans compared at bar i are those computed at bar i − 25 (drawn
 *    at i on the chart; displacement 26 − 1); no future values.
 *  - Trend for StochRSI / BBP: close vs EMA(50) at the evaluated bar; equal =
 *    neither (contract default, "TS public-method").
 *  - AO "above 0 for two consecutive bars and turns upward": ao[1] > 0,
 *    ao[0] > 0, ao[0] > ao[1] and ao[1] < ao[2] (the previous bar fell).
 *  - Displayed values: MA value; Ichimoku base line; RSI; Stoch %K; CCI; ADX;
 *    AO; Momentum; MACD line; StochRSI K; %R; Bull+Bear power; UO.
 *
 * Tolerance: |a − b| ≤ 1e-9 · max(1, |a|, |b|) for values (relative 1e-9 with
 * an absolute floor of 1e-9). Votes, counts and categories must be EXACT.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateGroup, aggregateSummary, ratingSeries, technicalRatings, type OhlcvBar,
} from "../lib/technicals/ratings";
import btc4h from "./fixtures/binance-btcusdt-4h.json";
import near1h from "./fixtures/nearusdt-1h.json";

type V = -1 | 0 | 1 | null;
type Cat = "Strong Sell" | "Sell" | "Neutral" | "Buy" | "Strong Buy";
interface Bar { openTime: number; open: number; high: number; low: number; close: number; volume: number }

const NaN_ = Number.NaN;
/** Value tolerance: relative 1e-9 with an absolute floor of 1e-9. */
const TOL = 1e-9;
const fin = (...x: number[]): boolean => x.every((v) => Number.isFinite(v));
const nanArr = (n: number): number[] => new Array<number>(n).fill(NaN_);

// ── naive series (plain loops) ─────────────────────────────────────────────

/** SMA over the last `len` values; undefined if any is undefined. */
function rSma(src: number[], len: number): number[] {
  const out = nanArr(src.length);
  for (let i = len - 1; i < src.length; i++) {
    let s = 0; let okk = true;
    for (let k = i - len + 1; k <= i; k++) { if (!Number.isFinite(src[k]!)) { okk = false; break; } s += src[k]!; }
    if (okk) out[i] = s / len;
  }
  return out;
}

/** Exponential smoothing with factor `a`, seeded by the SMA of the first `len` consecutive defined values. */
function rRecursive(src: number[], len: number, a: number): number[] {
  const out = nanArr(src.length);
  let run = 0; let seed = -1;
  for (let i = 0; i < src.length; i++) {
    run = Number.isFinite(src[i]!) ? run + 1 : 0;
    if (run === len) { seed = i; break; }
  }
  if (seed < 0) return out;
  let s = 0;
  for (let k = seed - len + 1; k <= seed; k++) s += src[k]!;
  let prev = s / len;
  out[seed] = prev;
  for (let i = seed + 1; i < src.length; i++) {
    if (!Number.isFinite(src[i]!)) continue;
    prev = a * src[i]! + (1 - a) * prev;
    out[i] = prev;
  }
  return out;
}
const rEma = (src: number[], len: number): number[] => rRecursive(src, len, 2 / (len + 1));
const rRma = (src: number[], len: number): number[] => rRecursive(src, len, 1 / len);

function rWma(src: number[], len: number): number[] {
  const out = nanArr(src.length);
  const norm = (len * (len + 1)) / 2;
  for (let i = len - 1; i < src.length; i++) {
    let s = 0; let okk = true;
    for (let k = 0; k < len; k++) {
      const v = src[i - k]!;
      if (!Number.isFinite(v)) { okk = false; break; }
      s += v * (len - k);
    }
    if (okk) out[i] = s / norm;
  }
  return out;
}

/** HMA(9) = WMA(2·WMA(4) − WMA(9), floor(√9) = 3). */
function rHma9(close: number[]): number[] {
  const a = rWma(close, 4); const b = rWma(close, 9);
  return rWma(close.map((_, i) => 2 * a[i]! - b[i]!), 3);
}

function rVwma(close: number[], vol: number[], len: number): number[] {
  const out = nanArr(close.length);
  for (let i = len - 1; i < close.length; i++) {
    let pv = 0; let sv = 0; let okk = true;
    for (let k = i - len + 1; k <= i; k++) {
      if (!(Number.isFinite(vol[k]!) && vol[k]! >= 0)) { okk = false; break; }
      pv += close[k]! * vol[k]!; sv += vol[k]!;
    }
    if (okk && sv > 0) out[i] = pv / sv;
  }
  return out;
}

const hh = (h: number[], i: number, len: number): number => {
  if (i - len + 1 < 0) return NaN_;
  let m = -Infinity; for (let k = i - len + 1; k <= i; k++) { if (!Number.isFinite(h[k]!)) return NaN_; m = Math.max(m, h[k]!); }
  return m;
};
const ll = (l: number[], i: number, len: number): number => {
  if (i - len + 1 < 0) return NaN_;
  let m = Infinity; for (let k = i - len + 1; k <= i; k++) { if (!Number.isFinite(l[k]!)) return NaN_; m = Math.min(m, l[k]!); }
  return m;
};
const mid = (h: number[], l: number[], i: number, len: number): number => (hh(h, i, len) + ll(l, i, len)) / 2;

function rRsi(close: number[], len: number): number[] {
  const up = nanArr(close.length); const dn = nanArr(close.length);
  for (let i = 1; i < close.length; i++) {
    const c = close[i]! - close[i - 1]!;
    up[i] = c > 0 ? c : 0; dn[i] = c < 0 ? -c : 0;
  }
  const u = rRma(up, len); const d = rRma(dn, len);
  return u.map((x, i) => (!fin(x, d[i]!) ? NaN_ : d[i] === 0 ? 100 : 100 - 100 / (1 + x / d[i]!)));
}

/** Raw stochastic of `c` in the [low, high] window; undefined on a zero range. */
function rStochRaw(h: number[], l: number[], c: number[], len: number): number[] {
  return c.map((v, i) => {
    const H = hh(h, i, len); const L = ll(l, i, len);
    if (!fin(v, H, L) || H === L) return NaN_;
    return ((v - L) / (H - L)) * 100;
  });
}

function rCci(h: number[], l: number[], c: number[], len: number): number[] {
  const tp = c.map((v, i) => (h[i]! + l[i]! + v) / 3);
  const out = nanArr(c.length);
  for (let i = len - 1; i < c.length; i++) {
    let s = 0; for (let k = i - len + 1; k <= i; k++) s += tp[k]!;
    const m = s / len;
    let dev = 0; for (let k = i - len + 1; k <= i; k++) dev += Math.abs(tp[k]! - m);
    dev /= len;
    if (dev !== 0) out[i] = (tp[i]! - m) / (0.015 * dev);
  }
  return out;
}

function rAdx(h: number[], l: number[], c: number[], diLen: number, adxLen: number) {
  const n = c.length;
  const tr = nanArr(n); const pdm = nanArr(n); const mdm = nanArr(n);
  // `ta.tr` is na on bar 0 (no previous close): the Pine `ta.dmi` example (R26-D1).
  for (let i = 1; i < n; i++) {
    tr[i] = Math.max(h[i]! - l[i]!, Math.abs(h[i]! - c[i - 1]!), Math.abs(l[i]! - c[i - 1]!));
    const up = h[i]! - h[i - 1]!; const down = l[i - 1]! - l[i]!;
    pdm[i] = up > down && up > 0 ? up : 0;
    mdm[i] = down > up && down > 0 ? down : 0;
  }
  const str = rRma(tr, diLen); const sp = rRma(pdm, diLen); const sm = rRma(mdm, diLen);
  const fixnan = (xs: number[]) => { let last = NaN_; return xs.map((x) => (Number.isFinite(x) ? (last = x) : last)); };
  const plusDi = fixnan(sp.map((v, i) => (fin(v, str[i]!) && str[i] !== 0 ? (100 * v) / str[i]! : NaN_)));
  const minusDi = fixnan(sm.map((v, i) => (fin(v, str[i]!) && str[i] !== 0 ? (100 * v) / str[i]! : NaN_)));
  const dx = plusDi.map((p, i) => {
    const m = minusDi[i]!;
    return fin(p, m) ? (100 * Math.abs(p - m)) / (p + m === 0 ? 1 : p + m) : NaN_;
  });
  return { plusDi, minusDi, adx: rRma(dx, adxLen) };
}

function rUo(h: number[], l: number[], c: number[]): number[] {
  const n = c.length; const out = nanArr(n);
  const bp = nanArr(n); const tr = nanArr(n);
  for (let i = 1; i < n; i++) {
    const lo = Math.min(l[i]!, c[i - 1]!); const hi = Math.max(h[i]!, c[i - 1]!);
    bp[i] = c[i]! - lo; tr[i] = hi - lo;
  }
  const avg = (i: number, len: number): number => {
    if (i - len + 1 < 1) return NaN_;
    let a = 0; let b = 0; for (let k = i - len + 1; k <= i; k++) { a += bp[k]!; b += tr[k]!; }
    return b === 0 ? NaN_ : a / b;
  };
  for (let i = 0; i < n; i++) {
    const a7 = avg(i, 7); const a14 = avg(i, 14); const a28 = avg(i, 28);
    if (fin(a7, a14, a28)) out[i] = (100 * (4 * a7 + 2 * a14 + a28)) / 7;
  }
  return out;
}

// ── reference rating at bar i ──────────────────────────────────────────────

const IDS_MA = ["ema10", "sma10", "ema20", "sma20", "ema30", "sma30", "ema50", "sma50", "ema100",
  "sma100", "ema200", "sma200", "ichimoku", "vwma20", "hma9"];
const IDS_OSC = ["rsi", "stoch", "cci", "adx", "ao", "mom", "macd", "stochrsi", "willr", "bbp", "uo"];

function refCategory(num330: number): Cat {
  // T·330 = 11·ΣMA + 15·ΣOsc; boundaries ±0.1 ↔ ±33, ±0.5 ↔ ±165 (exact integers).
  if (num330 < -165) return "Strong Sell";
  if (num330 < -33) return "Sell";
  if (num330 <= 33) return "Neutral";
  if (num330 <= 165) return "Buy";
  return "Strong Buy";
}
/** Category of a group mean sum/den, by the same documented boundaries, in exact integers. */
function refGroupCategory(sum: number, den: number): Cat {
  return refCategory((sum * 330) / den); // 330 divisible by 15 and 11 ⇒ an integer
}

function buildReference(bars: Bar[]) {
  const h = bars.map((b) => b.high); const l = bars.map((b) => b.low);
  const c = bars.map((b) => b.close); const v = bars.map((b) => b.volume);
  const ma: Record<string, number[]> = {};
  for (const len of [10, 20, 30, 50, 100, 200]) { ma[`sma${len}`] = rSma(c, len); ma[`ema${len}`] = rEma(c, len); }
  ma.hma9 = rHma9(c);
  ma.vwma20 = rVwma(c, v, 20);
  const rsi = rRsi(c, 14);
  const stK = rSma(rStochRaw(h, l, c, 14), 3); const stD = rSma(stK, 3);
  const cci = rCci(h, l, c, 20);
  const dmi = rAdx(h, l, c, 14, 14);
  const med = h.map((x, i) => (x + l[i]!) / 2);
  const s5 = rSma(med, 5); const s34 = rSma(med, 34);
  const ao = s5.map((x, i) => x - s34[i]!);
  const mom = c.map((x, i) => (i >= 10 ? x - c[i - 10]! : NaN_));
  const e12 = rEma(c, 12); const e26 = rEma(c, 26);
  const macd = e12.map((x, i) => x - e26[i]!);
  const sig = rEma(macd, 9);
  const srK = rSma(rStochRaw(rsi, rsi, rsi, 14), 3); const srD = rSma(srK, 3);
  const wr = c.map((x, i) => {
    const H = hh(h, i, 14); const L = ll(l, i, 14);
    return fin(x, H, L) && H !== L ? (-100 * (H - x)) / (H - L) : NaN_;
  });
  const e13 = rEma(c, 13);
  const bull = h.map((x, i) => x - e13[i]!); const bear = l.map((x, i) => x - e13[i]!);
  const uo = rUo(h, l, c);
  const ema50 = ma.ema50!;
  const g = (s: number[], i: number): number => (i >= 0 && i < s.length ? s[i]! : NaN_);

  return (i: number) => {
    const close = c[i]!;
    // `tie`: a decisive pairwise comparison whose operands agree to within the
    // value tolerance — i.e. mathematically equal up to float noise, so the
    // exact-arithmetic vote is the "equal" outcome and float drift must not decide.
    const near = (a: number, b: number): boolean => fin(a, b) && Math.abs(a - b) <= TOL * Math.max(1, Math.abs(a), Math.abs(b));
    const out: Record<string, { value: number; vote: V; tie: boolean }> = {};
    const maV = (x: number): V => (!fin(x, close) ? null : x < close ? 1 : x > close ? -1 : 0);
    for (const id of IDS_MA) if (ma[id]) out[id] = { value: g(ma[id]!, i), vote: maV(g(ma[id]!, i)), tie: near(g(ma[id]!, i), close) };
    // Ichimoku composite, chart-time aligned.
    {
      const j = i - 25;
      const conv = i >= 0 ? mid(h, l, i, 9) : NaN_;
      const base = i >= 0 ? mid(h, l, i, 26) : NaN_;
      const spanA = j >= 0 ? (mid(h, l, j, 9) + mid(h, l, j, 26)) / 2 : NaN_;
      const spanB = j >= 0 ? mid(h, l, j, 52) : NaN_;
      let vote: V = null;
      if (fin(conv, base, spanA, spanB, close)) {
        if (spanA > spanB && base > spanA && conv > base && close > conv) vote = 1;
        else if (spanA < spanB && base < spanA && conv < base && close < conv) vote = -1;
        else vote = 0;
      }
      out.ichimoku = { value: base, vote, tie: near(spanA, spanB) || near(base, spanA) || near(conv, base) || near(close, conv) };
    }
    const lvlDir = (x: number, p: number, lo: number, hi: number): V =>
      !fin(x, p) ? null : x < lo && x > p ? 1 : x > hi && x < p ? -1 : 0;
    out.rsi = { value: g(rsi, i), vote: lvlDir(g(rsi, i), g(rsi, i - 1), 30, 70), tie: near(g(rsi, i), g(rsi, i - 1)) };
    {
      const k = g(stK, i); const d = g(stD, i);
      out.stoch = { value: k, vote: !fin(k, d) ? null : k < 20 && d < 20 && k > d ? 1 : k > 80 && d > 80 && k < d ? -1 : 0, tie: near(k, d) };
    }
    out.cci = { value: g(cci, i), vote: lvlDir(g(cci, i), g(cci, i - 1), -100, 100), tie: near(g(cci, i), g(cci, i - 1)) };
    {
      const p = g(dmi.plusDi, i); const m = g(dmi.minusDi, i); const a = g(dmi.adx, i); const ap = g(dmi.adx, i - 1);
      let vote: V = null;
      if (fin(p, m, a, ap)) {
        // PRIMARY article: sell needs ADX FALLING.
        vote = p > m && a > 20 && a > ap ? 1 : p < m && a > 20 && a < ap ? -1 : 0;
      }
      out.adx = { value: a, vote, tie: near(p, m) || near(a, ap) };
    }
    {
      const a0 = g(ao, i); const a1 = g(ao, i - 1); const a2 = g(ao, i - 2);
      let vote: V = null;
      if (fin(a0, a1, a2)) {
        const buy = (a0 > 0 && a1 <= 0) || (a0 > 0 && a1 > 0 && a0 > a1 && a1 < a2);
        const sell = (a0 < 0 && a1 >= 0) || (a0 < 0 && a1 < 0 && a0 < a1 && a1 > a2);
        vote = buy ? 1 : sell ? -1 : 0;
      }
      out.ao = { value: a0, vote, tie: near(a0, a1) || near(a1, a2) };
    }
    {
      const x = g(mom, i); const p = g(mom, i - 1);
      out.mom = { value: x, vote: !fin(x, p) ? null : x > p ? 1 : x < p ? -1 : 0, tie: near(x, p) };
    }
    {
      const x = g(macd, i); const s = g(sig, i);
      out.macd = { value: x, vote: !fin(x, s) ? null : x > s ? 1 : x < s ? -1 : 0, tie: near(x, s) };
    }
    const e50 = g(ema50, i);
    const trend: V = !fin(close, e50) ? null : close > e50 ? 1 : close < e50 ? -1 : 0;
    {
      const k = g(srK, i); const d = g(srD, i);
      let vote: V = null;
      if (fin(k, d) && trend !== null) {
        vote = trend === -1 && k < 20 && d < 20 && k > d ? 1 : trend === 1 && k > 80 && d > 80 && k < d ? -1 : 0;
      }
      out.stochrsi = { value: k, vote, tie: near(k, d) || near(close, e50) };
    }
    out.willr = { value: g(wr, i), vote: lvlDir(g(wr, i), g(wr, i - 1), -80, -20), tie: near(g(wr, i), g(wr, i - 1)) };
    {
      const bu = g(bull, i); const bup = g(bull, i - 1); const be = g(bear, i); const bep = g(bear, i - 1);
      let vote: V = null;
      if (fin(bu, bup, be, bep) && trend !== null) {
        vote = trend === 1 && be < 0 && be > bep ? 1 : trend === -1 && bu > 0 && bu < bup ? -1 : 0;
      }
      out.bbp = { value: bu + be, vote, tie: near(be, bep) || near(bu, bup) || near(close, e50) };
    }
    {
      const x = g(uo, i);
      // Documented unusual direction: > 70 buy, < 30 sell.
      out.uo = { value: x, vote: !fin(x) ? null : x > 70 ? 1 : x < 30 ? -1 : 0, tie: false };
    }

    const grp = (ids: string[]) => {
      let buy = 0, sell = 0, neutral = 0, missing = 0;
      for (const id of ids) {
        const vv = out[id]!.vote;
        if (vv === null) missing++; else if (vv === 1) buy++; else if (vv === -1) sell++; else neutral++;
      }
      const complete = missing === 0;
      return { buy, sell, neutral, missing, complete, sum: buy - sell,
        score: complete ? (buy - sell) / ids.length : null,
        category: complete ? refGroupCategory(buy - sell, ids.length) : null };
    };
    const M = grp(IDS_MA); const O = grp(IDS_OSC);
    const complete = M.complete && O.complete;
    const summary = {
      complete,
      score: complete ? (M.score! + O.score!) / 2 : null,
      category: complete ? refCategory(11 * M.sum + 15 * O.sum) : null,
    };
    return { constituents: out, ma: M, osc: O, summary };
  };
}

// ── fixtures ───────────────────────────────────────────────────────────────

const FIXTURES: Record<string, { rows?: number[][]; bars?: number[][] }> = {
  "binance-btcusdt-4h.json": btc4h as { rows: number[][] },
  "nearusdt-1h.json": near1h as { bars: number[][] },
};
function load(file: string): Bar[] {
  const j = FIXTURES[file]!;
  const rows = (j.rows ?? j.bars)!;
  return rows.map((r) => ({ openTime: r[0]!, open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]! }));
}

const close = (a: number | null, b: number): boolean => {
  if (a === null) return !Number.isFinite(b);
  if (!Number.isFinite(b)) return false;
  return Math.abs(a - b) <= TOL * Math.max(1, Math.abs(a), Math.abs(b));
};

/**
 * Real implementation defect found by this cross-check (lib/ not edited here):
 * Stochastic RSI's K and D are mathematically EQUAL at these bars (K was the
 * same value on the three bars D averages, so D = K exactly), hence the rule's
 * "K < D" is false and the vote must be 0. lib/ta/core `sma` is an O(n) rolling
 * add/subtract sum whose drift leaves D a few ulps above K, so ratings.ts casts
 * a SELL (−1). Pinned here so any change (fix or new case) is noticed.
 */
/*
 * R24: the StochRSI float-tie defect this reference found (10 fixture bars
 * where K is constant across D's window, so exactly D = K, yet running-sum
 * drift left D a few ulps off and a vote was cast) is fixed in
 * `lib/technicals/ratings.ts` (`kdOrder`). No bar may disagree now.
 */
const KNOWN_TIE_MISMATCHES: Record<string, string[]> = {
  "binance-btcusdt-4h.json": [],
  "nearusdt-1h.json": [],
};

for (const file of ["binance-btcusdt-4h.json", "nearusdt-1h.json"]) {
  test(`end-to-end reference agrees at EVERY bar (warm-up included): ${file}`, () => {
    const bars = load(file);
    const ref = buildReference(bars);
    const series = ratingSeries(bars as OhlcvBar[]);
    let checked = 0; let completeBars = 0;
    const voteHist: Record<string, [number, number, number, number]> = {};
    const tieBars: string[] = [];
    for (let i = 0; i < bars.length; i++) {
      const r = ref(i);
      const t = technicalRatings(bars, { index: i, series });
      assert.equal(t.constituents.length, 26);
      let tieMismatch = false;
      for (const c of t.constituents) {
        const e = r.constituents[c.id];
        assert.ok(e, `reference has ${c.id}`);
        if (c.vote !== e.vote && e.tie) {
          // Known float-tie defect (see test.todo below): recorded, not asserted.
          tieMismatch = true;
          tieBars.push(`${i}:${c.id}:${c.vote}≠${e.vote}`);
        } else {
          assert.equal(c.vote, e.vote, `${file} bar ${i} ${c.id}: vote ${c.vote} vs reference ${e.vote} (value ${c.value} vs ${e.value})`);
        }
        assert.ok(close(c.value, e.value), `${file} bar ${i} ${c.id}: value ${c.value} vs reference ${e.value}`);
        const hst = (voteHist[c.id] ??= [0, 0, 0, 0]);
        hst[c.vote === null ? 3 : c.vote + 1]!++;
      }
      checked++;
      if (r.summary.complete) completeBars++;
      if (tieMismatch) continue; // group/summary necessarily differ by that one vote
      for (const [g, eg] of [[t.ma, r.ma], [t.osc, r.osc]] as const) {
        assert.deepEqual([g.buy, g.sell, g.neutral, g.missing, g.complete, g.category],
          [eg.buy, eg.sell, eg.neutral, eg.missing, eg.complete, eg.category], `${file} bar ${i} group`);
        if (eg.score === null) assert.equal(g.score, null);
        else assert.ok(close(g.score, eg.score), `${file} bar ${i} group score`);
      }
      assert.equal(t.summary.complete, r.summary.complete, `${file} bar ${i} summary complete`);
      assert.equal(t.summary.category, r.summary.category, `${file} bar ${i} summary category`);
      if (r.summary.score === null) assert.equal(t.summary.score, null);
      else assert.ok(close(t.summary.score, r.summary.score), `${file} bar ${i} summary score`);
    }
    assert.equal(checked, bars.length);
    // Only the exact-tie cases documented in the todo below may differ.
    assert.deepEqual(tieBars, KNOWN_TIE_MISMATCHES[file], `${file}: float-tie mismatches`);
    // The fixture must actually exercise the method: most bars rated, and every
    // oscillator (and the MA family) casts both buy and sell votes somewhere.
    // Warm-up: SMA(200) is the last to arrive, at index 199.
    assert.equal(completeBars, bars.length - 199, `${file}: ${completeBars} complete bars`);
    for (const id of [...IDS_OSC, "sma50", "ema200", "ichimoku", "hma9", "vwma20"]) {
      const [s, , b] = voteHist[id]!;
      assert.ok(s > 0 && b > 0, `${file} ${id} exercised both sides: sell ${s} buy ${b}`);
    }
  });

  test(`no lookahead, end to end: truncated input matches the reference (${file})`, () => {
    const bars = load(file);
    const ref = buildReference(bars); // full array: the reference is trailing-only by construction
    for (let i = 0; i < bars.length; i += 37) {
      const t = technicalRatings(bars.slice(0, i + 1)); // default: last bar given
      const r = ref(i);
      for (const c of t.constituents) {
        if (r.constituents[c.id]!.tie && c.vote !== r.constituents[c.id]!.vote) continue; // see todo
        assert.equal(c.vote, r.constituents[c.id]!.vote, `${file} truncated@${i} ${c.id}`);
        assert.ok(close(c.value, r.constituents[c.id]!.value), `${file} truncated@${i} ${c.id} value`);
      }
      assert.equal(t.summary.category, r.summary.category, `${file} truncated@${i} summary`);
    }
  });
}

test("aggregation: every (ΣMA, ΣOsc) pair matches the documented boundaries, incl. M=+1/O=−1 ⇒ T=0 Neutral", () => {
  const mk = (sum: number, total: number) => {
    // `sum` = buys − sells with the rest neutral, all present.
    const buy = Math.max(0, sum); const sell = Math.max(0, -sum);
    return [...Array(buy).fill(1), ...Array(sell).fill(-1), ...Array(total - buy - sell).fill(0)] as (-1 | 0 | 1)[];
  };
  for (let m = -15; m <= 15; m++) {
    for (let o = -11; o <= 11; o++) {
      const M = aggregateGroup(mk(m, 15), 15);
      const O = aggregateGroup(mk(o, 11), 11);
      assert.equal(M.category, refGroupCategory(m, 15), `M ${m}/15`);
      assert.equal(O.category, refGroupCategory(o, 11), `O ${o}/11`);
      const S = aggregateSummary(M, O);
      assert.equal(S.category, refCategory(11 * m + 15 * o), `T for ${m}/15, ${o}/11`);
      assert.ok(Math.abs(S.score! - (m / 15 + o / 11) / 2) < 1e-12);
    }
  }
  const S = aggregateSummary(aggregateGroup(mk(15, 15), 15), aggregateGroup(mk(-11, 11), 11));
  assert.equal(S.score, 0);
  assert.equal(S.category, "Neutral");
  // The opposite combination, too.
  const S2 = aggregateSummary(aggregateGroup(mk(-15, 15), 15), aggregateGroup(mk(11, 11), 11));
  assert.equal(S2.score, 0);
  assert.equal(S2.category, "Neutral");
});
