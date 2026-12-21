/**
 * R23 C1: Technical Ratings per TECHNICALS_CONTRACT.md (public 26-input
 * method) and the standard pivot table. Each documented rule is tested at its
 * buy / sell / neutral boundaries, its direction requirement and its missing
 * (warm-up) case; the aggregate at its exact category boundaries; the whole at
 * "no lookahead"; and several constituents against an independent naive
 * reference written here, on a deterministic fixture.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONSTITUENTS, MA_COUNT, METHOD, OSC_COUNT, adxVote, aggregateGroup, aggregateSummary, aoVote,
  bbpVote, categoryOf, categoryOfFraction, cciVote, ichimokuVote, lastCompletedIndex, macdVote,
  maVote, momentumVote, ratingHistory, ratingSeries, rsiVote, stochRsiVote, stochVote,
  technicalRatings, trendOf, uoVote, willrVote, type OhlcvBar, type Vote,
} from "../lib/technicals/ratings";
import {
  autoPivotPeriod, demarkLevels, previousCompletedPeriod, standardPivotTable,
} from "../lib/technicals/pivots";

// ── fixture: deterministic OHLCV (LCG), no network ─────────────────────────

function fixture(n: number, seed = 7): (OhlcvBar & { openTime: number; closeTime: number })[] {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out: (OhlcvBar & { openTime: number; closeTime: number })[] = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    const open = price;
    const drift = Math.sin(i / 40) * 0.6 + (rnd() - 0.5) * 2;
    const close = Math.max(1, open + drift);
    const high = Math.max(open, close) + rnd() * 1.2;
    const low = Math.min(open, close) - rnd() * 1.2;
    out.push({
      openTime: i * 3_600_000, closeTime: (i + 1) * 3_600_000 - 1,
      open, high, low, close, volume: 100 + Math.round(rnd() * 900),
    });
    price = close;
  }
  return out;
}

// ── the membership is exactly the documented 15 + 11 ───────────────────────

test("membership: 15 MA inputs and 11 oscillators, no extra votes", () => {
  assert.equal(CONSTITUENTS.filter((c) => c.group === "ma").length, 15);
  assert.equal(CONSTITUENTS.filter((c) => c.group === "osc").length, 11);
  assert.equal(MA_COUNT, 15);
  assert.equal(OSC_COUNT, 11);
  const ids = CONSTITUENTS.map((c) => c.id);
  for (const len of [10, 20, 30, 50, 100, 200]) {
    assert.ok(ids.includes(`sma${len}`) && ids.includes(`ema${len}`));
  }
  for (const id of ["ichimoku", "vwma20", "hma9", "rsi", "stoch", "cci", "adx", "ao", "mom", "macd",
    "stochrsi", "willr", "bbp", "uo"]) assert.ok(ids.includes(id), id);
  assert.equal(new Set(ids).size, 26);
  assert.match(METHOD.label, /TS public-method/);
});

// ── per-constituent rules ──────────────────────────────────────────────────

test("MA: below price buys, above sells, equal neutral, NaN missing", () => {
  assert.equal(maVote(9, 10), 1);
  assert.equal(maVote(11, 10), -1);
  assert.equal(maVote(10, 10), 0);
  assert.equal(maVote(NaN, 10), null);
});

test("Ichimoku: all four alignments required; partial is neutral", () => {
  // spanA > spanB, base > spanA, conv > base, close > conv
  assert.equal(ichimokuVote(10, 9, 11, 12, 13), 1);
  assert.equal(ichimokuVote(10, 11, 9, 8, 7), -1);
  assert.equal(ichimokuVote(10, 9, 11, 12, 12), 0, "price equal to conversion is not above it");
  assert.equal(ichimokuVote(10, 9, 9.5, 12, 13), 0, "base below span A");
  assert.equal(ichimokuVote(10, NaN, 11, 12, 13), null);
});

test("RSI: level AND direction", () => {
  assert.equal(rsiVote(29, 28), 1);
  assert.equal(rsiVote(29, 30), 0, "below 30 but falling");
  assert.equal(rsiVote(30, 29), 0, "exactly 30 is not below 30");
  assert.equal(rsiVote(71, 72), -1);
  assert.equal(rsiVote(71, 70), 0, "above 70 but rising");
  assert.equal(rsiVote(70, 71), 0, "exactly 70 is not above 70");
  assert.equal(rsiVote(50, 40), 0);
  assert.equal(rsiVote(25, NaN), null, "warm-up: no previous value");
});

test("Stochastic: both lines past the level and the cross order", () => {
  assert.equal(stochVote(15, 10), 1);
  assert.equal(stochVote(10, 15), 0, "K under D");
  assert.equal(stochVote(20, 10), 0, "K exactly 20");
  assert.equal(stochVote(85, 90), -1);
  assert.equal(stochVote(90, 85), 0);
  assert.equal(stochVote(85, 80), 0, "D exactly 80");
  assert.equal(stochVote(NaN, 10), null);
});

test("CCI: −100/100 with direction", () => {
  assert.equal(cciVote(-150, -160), 1);
  assert.equal(cciVote(-150, -140), 0);
  assert.equal(cciVote(-100, -120), 0, "exactly −100");
  assert.equal(cciVote(150, 160), -1);
  assert.equal(cciVote(150, 140), 0);
  assert.equal(cciVote(100, 120), 0, "exactly 100");
  assert.equal(cciVote(0, NaN), null);
});

test("ADX: primary-article rule — sell needs ADX FALLING (Screener wording differs)", () => {
  assert.equal(adxVote(30, 20, 25, 24), 1);
  assert.equal(adxVote(30, 20, 25, 26), 0, "+DI leads but ADX falling");
  assert.equal(adxVote(30, 20, 20, 19), 0, "ADX exactly 20");
  assert.equal(adxVote(20, 30, 25, 26), -1, "−DI leads, ADX > 20, falling → sell (primary article)");
  assert.equal(adxVote(20, 30, 25, 24), 0, "−DI leads with ADX RISING is neutral here; the Screener help's variant would sell");
  assert.equal(adxVote(30, 30, 25, 24), 0, "DI equal");
  assert.equal(adxVote(30, 20, 25, NaN), null);
});

test("AO: zero cross, or two bars on one side turning", () => {
  assert.equal(aoVote(0.5, -0.1, -0.3), 1, "cross over 0");
  assert.equal(aoVote(0.5, 0, -0.3), 1, "from exactly 0 counts as crossing");
  assert.equal(aoVote(-0.5, 0.1, 0.3), -1, "cross under 0");
  assert.equal(aoVote(2, 1, 1.5), 1, "above 0 two bars, fell then rises (turn up)");
  assert.equal(aoVote(2, 1, 0.5), 0, "above 0 and rising, but no turn");
  assert.equal(aoVote(-2, -1, -1.5), -1, "below 0 two bars, rose then falls (turn down)");
  assert.equal(aoVote(1, 2, 3), 0, "above 0 and falling");
  assert.equal(aoVote(1, 2, NaN), null);
});

test("Momentum: versus its previous value", () => {
  assert.equal(momentumVote(2, 1), 1);
  assert.equal(momentumVote(-1, 1), -1);
  assert.equal(momentumVote(1, 1), 0);
  assert.equal(momentumVote(1, NaN), null);
});

test("MACD: line versus signal", () => {
  assert.equal(macdVote(-4.08, -5), 1, "a negative MACD above its signal is a buy (evidence 29)");
  assert.equal(macdVote(1, 2), -1);
  assert.equal(macdVote(1, 1), 0);
  assert.equal(macdVote(NaN, 1), null);
});

test("trend for StochRSI / BBP is close vs EMA(50); equality is neither", () => {
  assert.equal(trendOf(11, 10), 1);
  assert.equal(trendOf(9, 10), -1);
  assert.equal(trendOf(10, 10), 0);
  assert.equal(trendOf(10, NaN), null);
});

test("Stochastic RSI: needs the opposite trend, levels and K/D order", () => {
  assert.equal(stochRsiVote(15, 10, -1), 1);
  assert.equal(stochRsiVote(15, 10, 1), 0, "oversold in an uptrend is not a buy");
  assert.equal(stochRsiVote(15, 10, 0), 0);
  assert.equal(stochRsiVote(85, 90, 1), -1);
  assert.equal(stochRsiVote(85, 90, -1), 0);
  assert.equal(stochRsiVote(20, 10, -1), 0, "K exactly 20");
  assert.equal(stochRsiVote(97.54, 90, 1), 0, "evidence 29: 97.54 with K > D is neutral");
  assert.equal(stochRsiVote(15, 10, null), null, "trend unknown during warm-up");
});

test("Williams %R: −80/−20 with direction", () => {
  assert.equal(willrVote(-90, -95), 1);
  assert.equal(willrVote(-90, -85), 0);
  assert.equal(willrVote(-80, -85), 0, "exactly −80");
  assert.equal(willrVote(-10, -5), -1);
  assert.equal(willrVote(-10, -15), 0);
  assert.equal(willrVote(-20, -10), 0, "exactly −20");
  assert.equal(willrVote(-50, NaN), null);
});

test("Bull Bear Power: trend plus the right half's sign and direction", () => {
  // trend, bull, bullPrev, bear, bearPrev
  assert.equal(bbpVote(1, 2, 3, -1, -2), 1, "uptrend, bear < 0 and rising");
  assert.equal(bbpVote(1, 2, 3, -1, -0.5), 0, "bear falling");
  assert.equal(bbpVote(1, 2, 3, 0, -1), 0, "bear exactly 0");
  assert.equal(bbpVote(-1, 1, 2, -1, -2), -1, "downtrend, bull > 0 and falling");
  assert.equal(bbpVote(-1, 1, 0.5, -1, -2), 0, "bull rising");
  assert.equal(bbpVote(0, 1, 2, -1, -2), 0, "no trend");
  assert.equal(bbpVote(null, 1, 2, -1, -2), null);
});

test("Ultimate Oscillator: the documented (unusual) direction", () => {
  assert.equal(uoVote(71), 1);
  assert.equal(uoVote(70), 0);
  assert.equal(uoVote(29), -1);
  assert.equal(uoVote(30), 0);
  assert.equal(uoVote(48.05), 0);
  assert.equal(uoVote(NaN), null);
});

// ── aggregation and categories ──────────────────────────────────────────────

test("categories at the exact documented boundaries", () => {
  assert.equal(categoryOfFraction(-6, 10), "Strong Sell");
  assert.equal(categoryOfFraction(-5, 10), "Sell", "−0.5 is Sell");
  assert.equal(categoryOfFraction(-2, 10), "Sell");
  assert.equal(categoryOfFraction(-1, 10), "Neutral", "−0.1 is Neutral");
  assert.equal(categoryOfFraction(0, 10), "Neutral");
  assert.equal(categoryOfFraction(1, 10), "Neutral", "+0.1 is Neutral");
  assert.equal(categoryOfFraction(2, 10), "Buy");
  assert.equal(categoryOfFraction(5, 10), "Buy", "+0.5 is Buy");
  assert.equal(categoryOfFraction(6, 10), "Strong Buy");
  assert.equal(categoryOf(0.1), "Neutral");
  assert.equal(categoryOf(-0.5), "Sell");
});

const votes = (buy: number, sell: number, neutral: number, missing = 0): (Vote | null)[] => [
  ...Array<Vote>(buy).fill(1), ...Array<Vote>(sell).fill(-1), ...Array<Vote>(neutral).fill(0),
  ...Array<null>(missing).fill(null),
];

test("group = mean vote; group weights are 1/15 and 1/11, T = (M + O)/2", () => {
  const ma = aggregateGroup(votes(15, 0, 0), 15);
  const osc = aggregateGroup(votes(0, 11, 0), 11);
  assert.equal(ma.score, 1);
  assert.equal(osc.score, -1);
  const all = aggregateSummary(ma, osc);
  assert.equal(all.score, 0, "M = +1, O = −1 → T = 0");
  assert.equal(all.category, "Neutral");
  // Evidence 29: oscillators 1 sell / 8 neutral / 2 buy; MAs 11 / 1 / 3.
  const o = aggregateGroup(votes(2, 1, 8), 11);
  const m = aggregateGroup(votes(3, 11, 1), 15);
  assert.equal(o.category, "Neutral"); // 1/11 ≈ 0.09
  assert.equal(m.category, "Strong Sell"); // −8/15 ≈ −0.53
  const s = aggregateSummary(m, o);
  assert.equal(s.category, "Sell"); // (−0.533 + 0.091)/2 ≈ −0.22
  assert.deepEqual([s.sell, s.neutral, s.buy], [12, 9, 5]);
  // T exactly +0.1 (three MA buys, everything else neutral) is Neutral, not Buy.
  const t = aggregateSummary(aggregateGroup(votes(3, 0, 12), 15), aggregateGroup(votes(0, 0, 11), 11));
  assert.equal(t.category, "Neutral");
  // One more MA buy crosses it.
  const t2 = aggregateSummary(aggregateGroup(votes(4, 0, 11), 15), aggregateGroup(votes(0, 0, 11), 11));
  assert.equal(t2.category, "Buy");
});

test("missing is not neutral: incomplete group withholds its score and the summary", () => {
  const ma = aggregateGroup(votes(10, 0, 4, 1), 15);
  assert.equal(ma.missing, 1);
  assert.equal(ma.complete, false);
  assert.equal(ma.score, null);
  assert.equal(ma.category, null);
  const osc = aggregateGroup(votes(0, 0, 11), 11);
  const s = aggregateSummary(ma, osc);
  assert.equal(s.complete, false);
  assert.equal(s.score, null);
  assert.equal(s.missing, 1);
  assert.equal(aggregateGroup(votes(5, 0, 0), 15).missing, 10, "absent constituents count as missing");
});

// ── whole method on bars ────────────────────────────────────────────────────

test("warm-up: too few bars leaves SMA 200 and friends missing and the rating withheld", () => {
  const r = technicalRatings(fixture(120));
  assert.equal(r.ma.complete, false);
  assert.equal(r.summary.score, null);
  const sma200 = r.constituents.find((c) => c.id === "sma200")!;
  assert.equal(sma200.vote, null);
  assert.equal(sma200.value, null);
  assert.equal(r.osc.complete, true, "oscillators are all defined by 120 bars");
  assert.equal(r.osc.missing, 0);
});

test("a full window rates all 26 and the summary is the documented mean", () => {
  const r = technicalRatings(fixture(800));
  assert.equal(r.ma.complete && r.osc.complete, true);
  const m = r.constituents.filter((c) => c.group === "ma").reduce((a, c) => a + c.vote!, 0) / 15;
  const o = r.constituents.filter((c) => c.group === "osc").reduce((a, c) => a + c.vote!, 0) / 11;
  assert.ok(Math.abs(r.summary.score! - (m + o) / 2) < 1e-12);
  assert.equal(r.ma.buy + r.ma.sell + r.ma.neutral, 15);
  assert.equal(r.osc.buy + r.osc.sell + r.osc.neutral, 11);
});

test("zero volume is not a price: VWMA is missing and the MA group is withheld", () => {
  const bars = fixture(400).map((b) => ({ ...b, volume: 0 }));
  const r = technicalRatings(bars);
  assert.equal(r.constituents.find((c) => c.id === "vwma20")!.vote, null);
  assert.equal(r.ma.complete, false);
  assert.equal(r.summary.category, null);
});

test("R24: zero-volume bars weigh nothing in VWMA (Pine ta.vwma); only an empty or invalid window is missing", () => {
  // A thin listing: every other bar traded nothing. The public method still has a VWMA.
  const bars = fixture(400).map((b, i) => ({ ...b, volume: i % 2 ? 0 : b.volume }));
  const r = technicalRatings(bars);
  const vw = r.constituents.find((c) => c.id === "vwma20")!;
  const last = bars.slice(-20);
  const expected = last.reduce((s, b) => s + b.close * b.volume, 0) / last.reduce((s, b) => s + b.volume, 0);
  assert.ok(vw.value !== null && Math.abs(vw.value - expected) < 1e-9 * expected, "VWMA over the traded bars");
  assert.notEqual(vw.vote, null);
  // A negative (invalid) volume in the window is missing, not a weight.
  const bad = bars.map((b, i) => (i === bars.length - 3 ? { ...b, volume: -1 } : b));
  assert.equal(technicalRatings(bad).constituents.find((c) => c.id === "vwma20")!.vote, null);
});

test("no lookahead: a bar's ratings do not change when later bars are added or altered", () => {
  const bars = fixture(700);
  const k = 520;
  const alone = technicalRatings(bars.slice(0, k + 1));
  const altered = bars.map((b, i) => (i > k ? { ...b, close: b.close * 3, high: b.high * 3 } : b));
  const within = technicalRatings(altered, { index: k });
  assert.deepEqual(
    within.constituents.map((c) => [c.id, c.value, c.vote]),
    alone.constituents.map((c) => [c.id, c.value, c.vote]));
  const hist = ratingHistory(altered);
  assert.equal(hist.all[k], alone.summary.score);
});

test("Ichimoku uses the spans drawn at the bar (computed 25 bars earlier)", () => {
  const bars = fixture(300);
  const s = ratingSeries(bars);
  const i = 250;
  const mid = (len: number, at: number) => {
    let h = -Infinity, l = Infinity;
    for (let j = at - len + 1; j <= at; j++) { h = Math.max(h, bars[j]!.high); l = Math.min(l, bars[j]!.low); }
    return (h + l) / 2;
  };
  const src = i - 25;
  assert.ok(Math.abs(s.ichimoku.spanA[i]! - (mid(9, src) + mid(26, src)) / 2) < 1e-9);
  assert.ok(Math.abs(s.ichimoku.spanB[i]! - mid(52, src)) < 1e-9);
  assert.ok(Math.abs(s.ichimoku.base[i]! - mid(26, i)) < 1e-9);
});

test("independent naive reference: SMA, EMA, Wilder RSI, momentum, %R, stochastic %K", () => {
  const bars = fixture(600, 11);
  const close = bars.map((b) => b.close);
  const i = 580;
  const s = ratingSeries(bars);
  // SMA 30
  const sma30 = close.slice(i - 29, i + 1).reduce((a, b) => a + b, 0) / 30;
  assert.ok(Math.abs(s.ma.sma30![i]! - sma30) < 1e-9);
  // EMA 20, seeded with the SMA of the first 20 closes
  let e = close.slice(0, 20).reduce((a, b) => a + b, 0) / 20;
  for (let j = 20; j <= i; j++) e = (2 / 21) * close[j]! + (1 - 2 / 21) * e;
  assert.ok(Math.abs(s.ma.ema20![i]! - e) < 1e-9);
  // RSI 14, Wilder
  let up = 0, dn = 0;
  for (let j = 1; j <= 14; j++) { const d = close[j]! - close[j - 1]!; up += Math.max(d, 0); dn += Math.max(-d, 0); }
  up /= 14; dn /= 14;
  for (let j = 15; j <= i; j++) {
    const d = close[j]! - close[j - 1]!;
    up = (up * 13 + Math.max(d, 0)) / 14; dn = (dn * 13 + Math.max(-d, 0)) / 14;
  }
  assert.ok(Math.abs(s.rsi[i]! - (100 - 100 / (1 + up / dn))) < 1e-9);
  // CCI 20 on the typical price, 0.015 mean deviation
  const tp = bars.map((b) => (b.high + b.low + b.close) / 3);
  const win = tp.slice(i - 19, i + 1);
  const mean = win.reduce((a, b) => a + b, 0) / 20;
  const md = win.reduce((a, b) => a + Math.abs(b - mean), 0) / 20;
  assert.ok(Math.abs(s.cci[i]! - (tp[i]! - mean) / (0.015 * md)) < 1e-9);
  // Momentum 10
  assert.ok(Math.abs(s.mom[i]! - (close[i]! - close[i - 10]!)) < 1e-12);
  // Williams %R 14
  let hh = -Infinity, ll = Infinity;
  for (let j = i - 13; j <= i; j++) { hh = Math.max(hh, bars[j]!.high); ll = Math.min(ll, bars[j]!.low); }
  assert.ok(Math.abs(s.willr[i]! - (-100 * (hh - close[i]!) / (hh - ll))) < 1e-9);
  // Stochastic %K (14, 3): SMA 3 of the raw %K
  const raw = (at: number) => {
    let h = -Infinity, l = Infinity;
    for (let j = at - 13; j <= at; j++) { h = Math.max(h, bars[j]!.high); l = Math.min(l, bars[j]!.low); }
    return (100 * (close[at]! - l)) / (h - l);
  };
  assert.ok(Math.abs(s.stochK[i]! - (raw(i) + raw(i - 1) + raw(i - 2)) / 3) < 1e-9);
});

test("hand-verified reference: a steadily rising market", () => {
  // UO and momentum are directly checkable: 70.0001 buys, previous-value compare.
  assert.equal(uoVote(70.0001), 1);
  // A rising market: every MA under price → MA group Strong Buy.
  const rising = Array.from({ length: 400 }, (_, i) => {
    const c = 100 + i;
    return { openTime: i, closeTime: i, open: c - 0.5, high: c + 0.25, low: c - 0.75, close: c, volume: 10 };
  });
  const r = technicalRatings(rising);
  assert.equal(r.ma.buy, 14, "14 lines below price");
  // Ichimoku: conv (9) > base (26) > span A (as drawn) > span B, close > conv → buy.
  assert.equal(r.constituents.find((c) => c.id === "ichimoku")!.vote, 1);
  assert.equal(r.ma.category, "Strong Buy");
  // Momentum is constant (+10 every bar) → neutral; MACD flat at its signal → neutral.
  assert.equal(r.constituents.find((c) => c.id === "mom")!.vote, 0);
});

test("confirmed bar: the last bar whose close time has passed", () => {
  const bars = [{ closeTime: 99 }, { closeTime: 199 }, { closeTime: 299 }];
  assert.equal(lastCompletedIndex(bars, 250), 1);
  assert.equal(lastCompletedIndex(bars, 300), 2);
  assert.equal(lastCompletedIndex(bars, 50), -1);
});

// ── pivots ──────────────────────────────────────────────────────────────────

test("pivot table: exact hand computation of every documented formula", () => {
  // Previous period O 12, H 15, L 9, C 10 (closed below its open); current open 10.5.
  const cols = Object.fromEntries(
    standardPivotTable({ open: 12, high: 15, low: 9, close: 10 }, 10.5).map((c) => [c.method, c.levels]));
  const close = (a: Record<string, number>, b: Record<string, number>) => {
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
    for (const k of Object.keys(b)) assert.ok(Math.abs(a[k]! - b[k]!) < 1e-9, `${k}: ${a[k]} vs ${b[k]}`);
  };
  const P = 34 / 3;
  close(cols.Classic as Record<string, number>,
    { P, R1: 2 * P - 9, S1: 2 * P - 15, R2: P + 6, S2: P - 6, R3: P + 12, S3: P - 12 });
  close(cols.Fibonacci as Record<string, number>,
    { P, R1: P + 0.382 * 6, S1: P - 0.382 * 6, R2: P + 0.618 * 6, S2: P - 0.618 * 6, R3: P + 6, S3: P - 6 });
  close(cols.Camarilla as Record<string, number>,
    { P, R1: 10.55, S1: 9.45, R2: 11.1, S2: 8.9, R3: 11.65, S3: 8.35 });
  close(cols.Woodie as Record<string, number>,
    { P: 11.25, R1: 13.5, S1: 7.5, R2: 17.25, S2: 5.25, R3: 19.5, S3: 1.5 });
  close(cols.DeMark as Record<string, number>, { P: 10.75, R1: 12.5, S1: 6.5 });
});

test("pivot table reproduces evidence 30 from its reconstructed inputs (2-dp source, ±0.02)", () => {
  // H, L, C and the current open are back-solved from the screenshot's own
  // Classic/Woodie values, so they carry its 2-decimal rounding.
  const prev = { open: 90, high: 98.15, low: 64.88, close: 72.56 };
  const cols = Object.fromEntries(standardPivotTable(prev, 72.565).map((c) => [c.method, c]));
  const shown: Record<string, (number | null)[]> = {
    Classic: [145.07, 111.80, 92.18, 78.53, 58.91, 45.26, 11.99],
    Fibonacci: [111.80, 99.09, 91.24, 78.53, 65.82, 57.97, 45.26],
    Camarilla: [81.72, 78.67, 75.62, 78.53, 69.52, 66.47, 63.42],
    Woodie: [122.47, 110.31, 89.20, 77.04, 55.93, 43.77, 22.66],
    DeMark: [null, null, 85.35, 75.11, 52.08, null, null],
  };
  for (const [method, values] of Object.entries(shown)) {
    ["R3", "R2", "R1", "P", "S1", "S2", "S3"].forEach((row, i) => {
      const got = (cols[method]!.levels as Record<string, number>)[row];
      const want = values[i];
      if (want === null) assert.equal(got, undefined, `${method} ${row} is undefined`);
      else assert.ok(Math.abs(got! - want!) <= 0.02, `${method} ${row}: ${got} vs ${want}`);
    });
  }
});

test("DeMark X follows the previous period's open/close relation", () => {
  const h = 10, l = 4, c = 7;
  assert.equal(demarkLevels({ open: 7, high: h, low: l, close: c }).P, (h + l + 2 * c) / 4);
  assert.equal(demarkLevels({ open: 5, high: h, low: l, close: c }).P, (2 * h + l + c) / 4);
  assert.equal(demarkLevels({ open: 9, high: h, low: l, close: c }).P, (h + 2 * l + c) / 4);
  assert.deepEqual(demarkLevels({ open: NaN, high: h, low: l, close: c }), {});
});

test("Woodie is unavailable until the current period has opened", () => {
  const woodie = standardPivotTable({ open: 1, high: 2, low: 0, close: 1 }, null).find((c) => c.method === "Woodie")!;
  assert.deepEqual(woodie.levels, {});
  assert.match(woodie.unavailable!, /current period/);
});

test("Auto pivot period and the previous COMPLETED period", () => {
  assert.equal(autoPivotPeriod(15 * 60_000), "1d");
  assert.equal(autoPivotPeriod(30 * 60_000), "1W");
  assert.equal(autoPivotPeriod(4 * 3_600_000), "1W");
  assert.equal(autoPivotPeriod(86_400_000), "1M");
  // R26-D1: weekly and monthly charts take yearly pivots (the built-in's autoAnchor).
  assert.equal(autoPivotPeriod(7 * 86_400_000), "12M");
  assert.equal(autoPivotPeriod(31 * 86_400_000), "12M");
  const bar = (t: number, o: number) => ({ openTime: t, closeTime: t + 99, open: o, high: o + 1, low: o - 1, close: o });
  const forming = previousCompletedPeriod([bar(0, 10), bar(100, 11), bar(200, 12)], 250);
  assert.equal(forming!.prev.openTime, 100);
  assert.equal(forming!.currentOpen, 12);
  const closed = previousCompletedPeriod([bar(0, 10), bar(100, 11)], 500);
  assert.equal(closed!.prev.openTime, 100);
  assert.equal(closed!.currentOpen, null);
  assert.equal(previousCompletedPeriod([bar(0, 10)], 50), null);
});
