/**
 * ta.* coverage added by PINE-01: functions and built-in variables that used to
 * raise "unknown function" / "not supported".
 *
 * Two kinds of reference, both independent of the implementation under test:
 *
 *  1. Pine-on-Pine. TradingView's reference manual gives most of these a
 *     "the same on pine" definition. Each is transcribed below as an ordinary
 *     user function, run by the interpreter's general machinery (variables,
 *     `[n]` history, `var`, loops), and compared bar-for-bar with the builtin.
 *  2. Hand-computed vectors on tiny bar sets, for the functions the manual
 *     defines in prose (ta.max/min, ta.mode, ta.rising/falling, ta.range…).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { PineInterpreter } from "../src/pine/interpreter";

function makeBars(n: number): Bars {
  const time: number[] = [], open: number[] = [], high: number[] = [], low: number[] = [],
    close: number[] = [], volume: number[] = [], closeTime: number[] = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const o = px;
    px *= 1 + Math.sin(i / 7) * 0.012 + Math.cos(i / 13) * 0.007;
    time.push(1_700_000_000_000 + i * 3_600_000);
    closeTime.push(1_700_000_000_000 + (i + 1) * 3_600_000 - 1);
    open.push(o);
    close.push(px);
    high.push(Math.max(o, px) * (1.002 + 0.0015 * Math.sin(i * 1.7)));
    low.push(Math.min(o, px) * (0.998 - 0.0015 * Math.cos(i * 1.3)));
    volume.push(1000 + 400 * Math.sin(i / 3) + (i % 5) * 37);
  }
  return { symbol: "TESTUSDT", interval: "1h", time, open, high, low, close, volume, closeTime, length: n };
}

function barsFrom(rows: { o?: number; h: number; l: number; c: number; v?: number }[]): Bars {
  const n = rows.length;
  const time = rows.map((_, i) => 1_700_000_000_000 + i * 60_000);
  return {
    symbol: "TESTUSDT", interval: "1m", time, closeTime: time.map((t) => t + 59_999),
    open: rows.map((r) => r.o ?? r.c), high: rows.map((r) => r.h), low: rows.map((r) => r.l),
    close: rows.map((r) => r.c), volume: rows.map((r) => r.v ?? 100), length: n,
  };
}

const BARS = makeBars(400);

function plots(source: string, bars: Bars = BARS): Record<string, (number | null)[]> {
  const out = new PineInterpreter(source).run({ bars, startIdx: 0, endIdx: bars.length - 1 });
  return Object.fromEntries(out.plots.map((p) => [p.title, p.data]));
}

/** Every `got_X` plot must equal its `ref_X` plot on every bar (na included). */
function assertPairs(source: string, minDefined = 50, eps = 1e-9, bars: Bars = BARS): void {
  const p = plots(source, bars);
  const names = Object.keys(p).filter((k) => k.startsWith("got_"));
  assert.ok(names.length > 0, "no got_ plots");
  for (const g of names) {
    const name = g.slice(4);
    const got = p[g]!, ref = p[`ref_${name}`];
    assert.ok(ref, `missing ref_${name}`);
    let defined = 0;
    for (let i = 0; i < got.length; i++) {
      const a = got[i], b = ref[i];
      if (b === null || b === undefined) {
        assert.equal(a, null, `${name}: bar ${i} expected na, got ${a}`);
        continue;
      }
      assert.notEqual(a, null, `${name}: bar ${i} unexpected na (ref ${b})`);
      assert.ok(Math.abs((a as number) - b) <= eps * Math.max(1, Math.abs(b)), `${name}: bar ${i} got ${a}, ref ${b}`);
      defined++;
    }
    assert.ok(defined >= minDefined, `${name}: only ${defined} defined bars`);
  }
}

test("ta.supertrend matches the Pine reference definition", () => {
  // Pine v5/v6 reference, ta.supertrend, "the same on pine".
  assertPairs(`//@version=5
indicator("st")
pine_supertrend(factor, atrPeriod) =>
    src = hl2
    atr = ta.atr(atrPeriod)
    upperBand = src + factor * atr
    lowerBand = src - factor * atr
    prevLowerBand = nz(lowerBand[1])
    prevUpperBand = nz(upperBand[1])
    lowerBand := lowerBand > prevLowerBand or close[1] < prevLowerBand ? lowerBand : prevLowerBand
    upperBand := upperBand < prevUpperBand or close[1] > prevUpperBand ? upperBand : prevUpperBand
    int _direction = na
    float superTrend = na
    prevSuperTrend = superTrend[1]
    if na(atr[1])
        _direction := 1
    else if prevSuperTrend == prevUpperBand
        _direction := close > upperBand ? -1 : 1
    else
        _direction := close < lowerBand ? 1 : -1
    superTrend := _direction == -1 ? lowerBand : upperBand
    [superTrend, _direction]
[rs, rd] = pine_supertrend(3, 10)
[gs, gd] = ta.supertrend(3, 10)
plot(gs, "got_line")
plot(bar_index == 0 ? na : rs, "ref_line")
plot(gd, "got_dir")
plot(rd, "ref_dir")
`);
  // Warm-up: the line is na until ATR(10) exists (bar 9); the reference's
  // nz() would read 0 on bar 0, which this engine deliberately does not plot.
  const p = plots(`//@version=5
indicator("st")
[s, d] = ta.supertrend(3, 10)
plot(s, "s")
plot(d, "d")
`);
  assert.deepEqual(p.s!.slice(0, 9), new Array(9).fill(null));
  assert.notEqual(p.s![9], null);
  assert.deepEqual(p.d!.slice(0, 10), new Array(10).fill(1));
  // Both directions occur on this data, and -1 means price is above the line.
  const dirs = new Set(p.d);
  assert.ok(dirs.has(1) && dirs.has(-1));
  const closes = BARS.close;
  for (let i = 10; i < closes.length; i++) {
    if (p.d![i] === -1) assert.ok(closes[i]! >= (p.s![i] as number), `bar ${i}: uptrend line above close`);
  }
});

test("ta.dmi matches the Pine reference definition", () => {
  // Pine reference, ta.dmi, "the same on pine". ta.tr is na on bar 0.
  assertPairs(`//@version=5
indicator("dmi")
pine_dmi(len, lensig) =>
    up = ta.change(high)
    down = -ta.change(low)
    plusDM = na(up) ? na : (up > down and up > 0 ? up : 0)
    minusDM = na(down) ? na : (down > up and down > 0 ? down : 0)
    trur = ta.rma(ta.tr, len)
    plus = fixnan(100 * ta.rma(plusDM, len) / trur)
    minus = fixnan(100 * ta.rma(minusDM, len) / trur)
    sum = plus + minus
    adx = 100 * ta.rma(math.abs(plus - minus) / (sum == 0 ? 1 : sum), lensig)
    [plus, minus, adx]
[rp, rm, ra] = pine_dmi(14, 9)
[gp, gm, ga] = ta.dmi(14, 9)
plot(gp, "got_plus")
plot(rp, "ref_plus")
plot(gm, "got_minus")
plot(rm, "ref_minus")
plot(ga, "got_adx")
plot(ra, "ref_adx")
`);
});

test("ta.sar matches the Pine reference definition", () => {
  // Pine reference, ta.sar, "the same on pine".
  assertPairs(`//@version=5
indicator("sar")
pine_sar(start, inc, max) =>
    var float result = na
    var float maxMin = na
    var float acceleration = na
    var bool isBelow = false
    bool isFirstTrendBar = false
    if bar_index == 1
        if close > close[1]
            isBelow := true
            maxMin := high
            result := low[1]
        else
            isBelow := false
            maxMin := low
            result := high[1]
        isFirstTrendBar := true
        acceleration := start
    result := result + acceleration * (maxMin - result)
    if isBelow
        if result > low
            isFirstTrendBar := true
            isBelow := false
            result := math.max(high, maxMin)
            maxMin := low
            acceleration := start
    else
        if result < high
            isFirstTrendBar := true
            isBelow := true
            result := math.min(low, maxMin)
            maxMin := high
            acceleration := start
    if not isFirstTrendBar
        if isBelow
            if high > maxMin
                maxMin := high
                acceleration := math.min(acceleration + inc, max)
        else
            if low < maxMin
                maxMin := low
                acceleration := math.min(acceleration + inc, max)
    if isBelow
        result := math.min(result, low[1])
        if bar_index > 1
            result := math.min(result, low[2])
    else
        result := math.max(result, high[1])
        if bar_index > 1
            result := math.max(result, high[2])
    result
plot(ta.sar(0.02, 0.02, 0.2), "got_sar")
plot(pine_sar(0.02, 0.02, 0.2), "ref_sar")
`, 300);
});

test("ta.tsi, ta.kc, ta.cmo, ta.alma, ta.swma, ta.cog match their Pine reference definitions", () => {
  assertPairs(`//@version=5
indicator("refs")
// ta.tsi: double_smooth(pc, long, short) / double_smooth(abs(pc), long, short)
double_smooth(src, long, short) =>
    ta.ema(ta.ema(src, long), short)
pine_tsi(src, short, long) =>
    pc = ta.change(src)
    double_smooth(pc, long, short) / double_smooth(math.abs(pc), long, short)
// ta.kc: ema basis, ema of true range (or high-low) times mult
f_kc(src, length, mult, useTrueRange) =>
    float basis = ta.ema(src, length)
    float span = (useTrueRange) ? ta.tr : (high - low)
    float rangeEma = ta.ema(span, length)
    [basis, basis + rangeEma * mult, basis - rangeEma * mult]
// ta.cmo
f_cmo(src, length) =>
    float mom = ta.change(src)
    float sm1 = math.sum((mom >= 0) ? mom : 0.0, length)
    float sm2 = math.sum((mom >= 0) ? 0.0 : -mom, length)
    100 * (sm1 - sm2) / (sm1 + sm2)
// ta.alma
pine_alma(src, windowsize, offset, sigma) =>
    m = offset * (windowsize - 1)
    s = windowsize / sigma
    norm = 0.0
    sum = 0.0
    for i = 0 to windowsize - 1
        weight = math.exp(-1 * math.pow(i - m, 2) / (2 * math.pow(s, 2)))
        norm := norm + weight
        sum := sum + src[windowsize - i - 1] * weight
    sum / norm
// ta.swma
pine_swma(x) =>
    x[3] * 1 / 6 + x[2] * 2 / 6 + x[1] * 2 / 6 + x[0] * 1 / 6
// ta.cog
pine_cog(source, length) =>
    sum = math.sum(source, length)
    num = 0.0
    for i = 0 to length - 1
        price = source[i]
        num := num + price * (i + 1)
    -num / sum
plot(ta.tsi(close, 13, 25), "got_tsi")
plot(pine_tsi(close, 13, 25), "ref_tsi")
[kb, ku, kl] = ta.kc(close, 20, 1.5)
[rb, ru, rl] = f_kc(close, 20, 1.5, true)
plot(kb, "got_kcb")
plot(rb, "ref_kcb")
plot(ku, "got_kcu")
plot(ru, "ref_kcu")
plot(kl, "got_kcl")
plot(rl, "ref_kcl")
[hb, hu, hl] = ta.kc(close, 10, 2, false)
[sb, su, sl] = f_kc(close, 10, 2, false)
plot(hu, "got_kchlu")
plot(su, "ref_kchlu")
plot(ta.cmo(close, 9), "got_cmo")
plot(f_cmo(close, 9), "ref_cmo")
plot(ta.alma(close, 9, 0.85, 6), "got_alma")
plot(pine_alma(close, 9, 0.85, 6), "ref_alma")
plot(ta.swma(close), "got_swma")
plot(pine_swma(close), "ref_swma")
plot(ta.cog(close, 10), "got_cog")
plot(pine_cog(close, 10), "ref_cog")
`);
});

test("window functions keep Pine's na handling when the source has gaps", () => {
  // A source that is na every 17th bar: every window touching it is na in
  // both the builtin and the reference (math.sum and arithmetic propagate na).
  assertPairs(`//@version=5
indicator("gaps")
f_cmo(src, length) =>
    float mom = ta.change(src)
    float sm1 = math.sum((mom >= 0) ? mom : 0.0, length)
    float sm2 = math.sum((mom >= 0) ? 0.0 : -mom, length)
    100 * (sm1 - sm2) / (sm1 + sm2)
pine_swma(x) =>
    x[3] * 1 / 6 + x[2] * 2 / 6 + x[1] * 2 / 6 + x[0] * 1 / 6
src = bar_index % 17 == 0 ? na : close
plot(ta.cmo(src, 5), "got_cmo")
plot(f_cmo(src, 5), "ref_cmo")
plot(ta.swma(src), "got_swma")
plot(pine_swma(src), "ref_swma")
`);
});

test("ta.correlation is the Pearson coefficient over the window", () => {
  // Reference: cov(a,b) / (stdev(a)·stdev(b)), population moments.
  assertPairs(`//@version=5
indicator("corr")
pine_corr(a, b, n) =>
    ma = ta.sma(a, n)
    mb = ta.sma(b, n)
    cov = ta.sma(a * b, n) - ma * mb
    cov / math.sqrt((ta.sma(a * a, n) - ma * ma) * (ta.sma(b * b, n) - mb * mb))
plot(ta.correlation(close, volume, 20), "got_corr")
plot(pine_corr(close, volume, 20), "ref_corr")
`, 50, 1e-7);
  // Exact cases: a series with itself is 1, with its negation −1.
  const p = plots(`//@version=5
indicator("corr2")
plot(ta.correlation(close, close * 2 + 1, 5), "pos")
plot(ta.correlation(close, -close, 5), "neg")
`);
  assert.deepEqual(p.pos!.slice(0, 4), [null, null, null, null]);
  for (let i = 4; i < 400; i++) {
    assert.ok(Math.abs((p.pos![i] as number) - 1) < 1e-9);
    assert.ok(Math.abs((p.neg![i] as number) + 1) < 1e-9);
  }
});

test("ta.wpr, ta.range, ta.max, ta.min, ta.rising, ta.falling, ta.mode — hand-computed", () => {
  const bars = barsFrom([
    { h: 11, l: 9, c: 10 },
    { h: 13, l: 10, c: 12 },
    { h: 12, l: 8, c: 9 },
    { h: 15, l: 9, c: 14 },
    { h: 16, l: 13, c: 15 },
    { h: 15, l: 12, c: 13 },
  ]);
  const p = plots(`//@version=5
indicator("hand")
plot(ta.wpr(3), "wpr")
plot(ta.range(close, 3), "range")
plot(ta.max(close), "max")
plot(ta.min(close), "min")
plot(ta.rising(close, 2) ? 1 : 0, "rising")
plot(ta.falling(close, 1) ? 1 : 0, "falling")
plot(ta.mode(math.round(close / 5), 4), "mode")
`, bars);
  // %R = 100 × (close − HH) / (HH − LL) over 3 bars of high/low.
  // bar2: HH 13, LL 8 → 100×(9−13)/5 = −80; bar3: HH 15, LL 8 → −14.2857…;
  // bar4: HH 16, LL 8 → −12.5; bar5: HH 16, LL 9 → −300/7.
  assert.deepEqual(p.wpr!.slice(0, 2), [null, null]);
  assert.ok(Math.abs((p.wpr![2] as number) + 80) < 1e-12);
  assert.ok(Math.abs((p.wpr![3] as number) + 100 / 7) < 1e-12);
  assert.ok(Math.abs((p.wpr![4] as number) + 12.5) < 1e-12);
  assert.ok(Math.abs((p.wpr![5] as number) + 300 / 7) < 1e-12);
  // range of close over 3: [10,12,9]→3, [12,9,14]→5, [9,14,15]→6, [14,15,13]→2
  assert.deepEqual(p.range, [null, null, 3, 5, 6, 2]);
  // all-time extremes since bar 0
  assert.deepEqual(p.max, [10, 12, 12, 14, 15, 15]);
  assert.deepEqual(p.min, [10, 10, 9, 9, 9, 9]);
  // rising(close, 2): close > close[1] and close > close[2]
  //   bar2 9: no; bar3 14 > 9, 12: yes; bar4 15 > 14, 9: yes; bar5 13: no
  assert.deepEqual(p.rising, [0, 0, 0, 1, 1, 0]);
  // falling(close, 1): close < close[1]
  assert.deepEqual(p.falling, [0, 0, 1, 0, 0, 1]);
  // round(close/5): 2,2,2,3,3,3 → windows of 4: [2,2,2,3]→2, [2,2,3,3]→2 (tie → smaller), [2,3,3,3]→3
  assert.deepEqual(p.mode, [null, null, null, 2, 2, 3]);
});

test("ta.mode: all-distinct window returns the smallest value", () => {
  const bars = barsFrom([{ h: 5, l: 1, c: 4 }, { h: 5, l: 1, c: 2 }, { h: 5, l: 1, c: 3 }]);
  const p = plots(`//@version=5
indicator("mode")
plot(ta.mode(close, 3), "m")
`, bars);
  assert.deepEqual(p.m, [null, null, 2]);
});

test("ta.* volume variables match their Pine reference definitions", () => {
  // Pine reference "the same on pine" for each variable.
  assertPairs(`//@version=5
indicator("vars")
ref_obv = ta.cum(math.sign(ta.change(close)) * volume)
ref_accdist = ta.cum(close == high and close == low or high == low ? 0 : ((2 * close - low - high) / (high - low)) * volume)
ref_pvt = ta.cum((ta.change(close) / close[1]) * volume)
ref_iii = (2 * close - high - low) / ((high - low) * volume)
ref_wvad = (close - open) / (high - low) * volume
pine_nvi() =>
    float ta_nvi = 1.0
    float prevNvi = (nz(ta_nvi[1], 0.0) == 0.0) ? 1.0 : ta_nvi[1]
    if nz(close, 0.0) == 0.0 or nz(close[1], 0.0) == 0.0
        ta_nvi := prevNvi
    else
        ta_nvi := (volume < nz(volume[1], 0.0)) ? prevNvi + ((close - close[1]) / close[1]) * prevNvi : prevNvi
    ta_nvi
pine_pvi() =>
    float ta_pvi = 1.0
    float prevPvi = (nz(ta_pvi[1], 0.0) == 0.0) ? 1.0 : ta_pvi[1]
    if nz(close, 0.0) == 0.0 or nz(close[1], 0.0) == 0.0
        ta_pvi := prevPvi
    else
        ta_pvi := (volume > nz(volume[1], 0.0)) ? prevPvi + ((close - close[1]) / close[1]) * prevPvi : prevPvi
    ta_pvi
pine_wad() =>
    trueHigh = math.max(high, close[1])
    trueLow = math.min(low, close[1])
    mom = ta.change(close)
    gain = (mom > 0) ? close - trueLow : (mom < 0) ? close - trueHigh : 0
    ta.cum(gain)
plot(ta.obv, "got_obv")
plot(ref_obv, "ref_obv")
plot(ta.accdist, "got_accdist")
plot(ref_accdist, "ref_accdist")
plot(ta.pvt, "got_pvt")
plot(ref_pvt, "ref_pvt")
plot(ta.iii, "got_iii")
plot(ref_iii, "ref_iii")
plot(ta.wvad, "got_wvad")
plot(ref_wvad, "ref_wvad")
plot(ta.nvi, "got_nvi")
plot(pine_nvi(), "ref_nvi")
plot(ta.pvi, "got_pvi")
plot(pine_pvi(), "ref_pvi")
plot(ta.wad, "got_wad")
plot(pine_wad(), "ref_wad")
plot(ta.vwap, "got_vwap")
plot(ta.vwap(hlc3), "ref_vwap")
plot(ta.obv[3], "got_obvhist")
plot(ref_obv[3], "ref_obvhist")
`, 50, 1e-9);
});

test("ta.obv / ta.accdist / ta.nvi — hand-computed", () => {
  const bars = barsFrom([
    { h: 11, l: 9, c: 10, v: 100 },
    { h: 12, l: 10, c: 11, v: 200 },   // up: obv +200
    { h: 12, l: 10, c: 11, v: 50 },    // flat: +0
    { h: 11, l: 9, c: 9.9, v: 40 },    // down: −40; volume fell → nvi moves by −10%
    { h: 10, l: 10, c: 10, v: 70 },    // no range: accdist +0; volume rose → nvi flat
  ]);
  const p = plots(`//@version=5
indicator("hand vars")
plot(ta.obv, "obv")
plot(ta.accdist, "ad")
plot(ta.nvi, "nvi")
plot(ta.tr, "tr")
`, bars);
  assert.deepEqual(p.obv, [0, 200, 200, 160, 230]);
  // accdist: bar0 (2·10−9−11)/2·100 = 0; bar1 (22−10−12)/2 = 0; bar2 0;
  // bar3 (19.8−9−11)/2·40 = −0.1·40 = −4; bar4 high==low → 0.
  assert.ok(Math.abs((p.ad![3] as number) + 4) < 1e-12);
  assert.deepEqual([p.ad![0], p.ad![1], p.ad![2]], [0, 0, 0]);
  assert.ok(Math.abs((p.ad![4] as number) + 4) < 1e-12);
  // nvi: 1, 1 (vol rose), 1 (vol fell, no price change), 1 + (−1.1/11)·1 = 0.9, 0.9
  assert.deepEqual(p.nvi!.slice(0, 3), [1, 1, 1]);
  assert.ok(Math.abs((p.nvi![3] as number) - 0.9) < 1e-12);
  assert.ok(Math.abs((p.nvi![4] as number) - 0.9) < 1e-12);
  // ta.tr (variable) = tr(false): na on bar 0, then max(h−l, |h−c1|, |l−c1|).
  assert.deepEqual(p.tr, [null, 2, 2, 2, 0.09999999999999964]);
});

test("ta.tr variable agrees with ta.tr(false) and ta.atr still uses tr(true)", () => {
  assertPairs(`//@version=5
indicator("tr")
plot(ta.tr, "got_tr")
plot(ta.tr(false), "ref_tr")
plot(ta.atr(5), "got_atr")
plot(ta.rma(ta.tr(true), 5), "ref_atr")
`);
});

test("a window function over a builtin-call source sees each bar once", () => {
  // Regression: evalSeriesArg pushed a call's value on top of the value
  // evalCall had already recorded, so every bar entered the window twice.
  // close > 0 here, so math.abs(close) ≡ close and the pairs must agree.
  assertPairs(`//@version=5
indicator("call sources")
c = close
ch = ta.change(close)
plot(ta.sma(math.abs(close), 5), "got_sma")
plot(ta.sma(c, 5), "ref_sma")
plot(ta.highest(ta.change(close), 7), "got_hi")
plot(ta.highest(ch, 7), "ref_hi")
plot(ta.range(math.max(close, 0), 4), "got_range")
plot(ta.range(c, 4), "ref_range")
`);
});

test("math.asin / math.acos / math.atan return radians, na outside the domain", () => {
  const bars = barsFrom([{ h: 1, l: 1, c: 1 }]);
  const p = plots(`//@version=5
indicator("trig")
plot(math.atan(1), "atan")
plot(math.asin(0.5), "asin")
plot(math.acos(0), "acos")
plot(math.asin(2), "asin2")
`, bars);
  assert.ok(Math.abs((p.atan![0] as number) - Math.PI / 4) < 1e-15);
  assert.ok(Math.abs((p.asin![0] as number) - Math.PI / 6) < 1e-15);
  assert.ok(Math.abs((p.acos![0] as number) - Math.PI / 2) < 1e-15);
  assert.equal(p.asin2![0], null);
});

test("ta.highest/lowest/highestbars/lowestbars(length) read high/low", () => {
  // Pine reference: the one-argument overloads use `high` and `low`.
  assertPairs(`//@version=5
indicator("one-arg")
plot(ta.highest(10), "got_hi")
plot(ta.highest(high, 10), "ref_hi")
plot(ta.lowest(10), "got_lo")
plot(ta.lowest(low, 10), "ref_lo")
plot(ta.highestbars(7), "got_hib")
plot(ta.highestbars(high, 7), "ref_hib")
plot(ta.lowestbars(length = 7), "got_lob")
plot(ta.lowestbars(low, 7), "ref_lob")
`);
});

test("ta.stdev / ta.variance honour biased=false (sample estimate)", () => {
  // Pine reference: biased=true (default) divides by n, false by n − 1.
  // Window [10, 12, 9]: mean 31/3; Σ(x−mean)² = 14/3 → population var 14/9,
  // sample var 7/3.
  const bars = barsFrom([{ h: 11, l: 9, c: 10 }, { h: 13, l: 10, c: 12 }, { h: 12, l: 8, c: 9 }]);
  const p = plots(`//@version=5
indicator("sd")
plot(ta.variance(close, 3), "vb")
plot(ta.variance(close, 3, false), "vs")
plot(ta.stdev(close, 3, biased = false), "ss")
plot(ta.stdev(close, 3), "sb")
`, bars);
  assert.ok(Math.abs((p.vb![2] as number) - 14 / 9) < 1e-12);
  assert.ok(Math.abs((p.vs![2] as number) - 7 / 3) < 1e-12);
  assert.ok(Math.abs((p.ss![2] as number) - Math.sqrt(7 / 3)) < 1e-12);
  assert.ok(Math.abs((p.sb![2] as number) - Math.sqrt(14 / 9)) < 1e-12);
});

test("a user-defined function call keeps its own history: f(x)[1] (review P2-4)", () => {
  const p = plots(`//@version=5
indicator("hist")
f(x) => math.abs(x) * 2
plot(f(close)[1], "prev")
plot(ta.sma(f(close), 2), "sma")`);
  const close = BARS.close;
  assert.equal(p.prev![0], null);
  for (let i = 1; i < 6; i++) assert.ok(Math.abs(p.prev![i]! - Math.abs(close[i - 1]!) * 2) < 1e-9, `bar ${i}`);
  assert.equal(p.sma![0], null);
  for (let i = 1; i < 6; i++) {
    const want = (Math.abs(close[i]!) * 2 + Math.abs(close[i - 1]!) * 2) / 2;
    assert.ok(Math.abs(p.sma![i]! - want) < 1e-9, `sma bar ${i}: no double push`);
  }
});
