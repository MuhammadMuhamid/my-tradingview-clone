/**
 * R23 B1: the studies added for the Archive-4 inventory, each against its
 * public definition, plus the inventory itself as a discoverability contract —
 * every observed name that maps to an existing study must find THAT study
 * first when typed into the Indicators search.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { searchStudies, studyById } from "../lib/native/catalog";
import { newNativeStudy, runNativeStudy } from "../lib/native/compute";
import {
  SPECIAL_K_TERMS, adrBarsStudy, advanceDeclineBars, autoAnchorIndex, findGaps, gapsStudy,
  pringSpecialKStudy, rollingVolume24h, specialK, technicalRatingsStudy, visibleAveragePriceStudy,
  volume24hStudy, vwapAutoAnchoredStudy,
} from "../lib/native/batches/r23Studies";
import { ratingHistory } from "../lib/technicals/ratings";
import { periodSlices } from "../lib/native/profile";
import { computeVolumeProfile } from "../lib/volumeProfile";
import { profileSettingsFrom } from "../lib/native/profile";
import { defaultParams } from "../lib/native/registry";
import type { Candle } from "../lib/types";

const H = 3_600_000;
function bars(n: number, seed = 3, step = H): Candle[] {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  let p = 50;
  return Array.from({ length: n }, (_, i) => {
    const open = p;
    const close = Math.max(1, open + Math.sin(i / 30) * 0.4 + (rnd() - 0.5) * 1.5);
    p = close;
    return {
      symbol: "TEST", interval: "1h", openTime: i * step, closeTime: (i + 1) * step - 1,
      open, close, high: Math.max(open, close) + rnd(), low: Math.min(open, close) - rnd(),
      volume: 10 + Math.round(rnd() * 90),
    } as Candle;
  });
}
const bar = (i: number, o: number, h: number, l: number, c: number, v = 1): Candle =>
  ({ symbol: "T", interval: "1h", openTime: i * H, closeTime: (i + 1) * H - 1, open: o, high: h, low: l, close: c, volume: v } as Candle);

export const ARCHIVE4_EQUIVALENTS: [string, string][] = [
["Accumulation/distribution","ad"],["Arnaud Legoux moving average","alma"],["Aroon","aroon"],["Aroon oscillator","aroon"],
["Auto fib extension","auto_fib_ext"],["Auto fib retracement","auto_fib"],["Auto pitchfork","auto_pitchfork"],["Auto trendlines","auto_trendlines"],
["Average daily range","adr"],["Average directional index","adx"],["Average true range","atr"],["Awesome oscillator","ao"],["Balance of power","bop"],
["BBTrend","bbtrend"],["Bollinger Bands","bb"],["Bollinger Bands %b","bbpercent"],["Bollinger BandWidth","bbwidth"],["Bull bear power","bull_bear_power"],
["Chaikin money flow","cmf"],["Chaikin oscillator","chaikin_osc"],["Chande Kroll stop","chande_kroll"],["Chande momentum oscillator","cmo"],
["Chandelier exit","chandelier"],["Chop zone","chop_zone"],["Choppiness index","chop"],["Commodity channel index","cci"],["Connors RSI","connors_rsi"],
["Coppock curve","coppock"],["Detrended price oscillator","dpo"],["Directional movement index","adx"],["Donchian channels","donchian"],
["Double exponential moving average","ma"],["Ease of movement","eom"],["Elder's force index","efi"],["Envelope","envelopes"],
["Exponential moving average","ma"],["Fisher transform","fisher"],["Historical volatility","hv"],["Hull moving average","ma"],["Ichimoku cloud","ichimoku"],
["Kaufman's adaptive moving average","kama"],["Keltner channels","keltner"],["Klinger oscillator","klinger"],["Know sure thing","kst"],
["Least squares moving average","linregcurve"],["Linear regression channel","linregchannel"],["Mass index","mass_index"],["McGinley dynamic","mcginley"],
["Median","median"],["Momentum","momentum"],["Money flow index","mfi"],["Moving average convergence divergence","macd"],["Moving average crossover","ma_cross"],
["Moving average ribbon","ma_ribbon"],["Multi-time period charts","prevperiod"],["Negative volume index","nvi"],["Net volume","net_volume"],["On-balance volume","obv"],
["Parabolic SAR","psar"],["Percentage volume oscillator","pvo"],["Pivot points high low","swings"],["Pivot points standard","pivots"],["Positive volume index","pvi"],
["Price momentum oscillator","pmo"],["Price oscillator","ppo"],["Price-volume trend","pvt"],["Rank correlation index","rci"],["Rate of change","roc"],["RCI ribbon","rci_ribbon"],
["Relative strength index","rsi"],["Relative vigor index","rvgi"],["Relative volatility index","relative_volatility"],["Relative volume at time","rvol_at_time"],
["RSI divergence indicator","rsi_divergence"],["Simple moving average","ma"],["SMI ergodic indicator","smi_ergodic"],["SMI ergodic oscillator","smi_ergodic_osc"],
["Smoothed moving average","ma"],["Stochastic","stoch"],["Stochastic momentum index","smi"],["Stochastic RSI","stochrsi"],["Supertrend","supertrend"],
["Technical ratings","technical_ratings"],["Time-weighted average price","twap"],["Trading sessions","trading_sessions"],["Trend strength index","trend_strength"],
["Triple exponential moving average","ma"],["TRIX","trix"],["True strength index","tsi"],["Ulcer index","ulcer"],["Ultimate oscillator","uo"],
["Visible average price","visible_average_price"],["Volatility stop","volatility_stop"],["Volume","volume"],["Volume-weighted average price","vwap"],
["Volume-weighted moving average","ma"],["Vortex indicator","vortex"],["VWAP auto-anchored","vwap_auto_anchored"],["Weighted moving average","ma"],["Williams alligator","alligator"],
["Williams fractal","williams_fractals"],["Williams percent range","willr"],["Woodies CCI","woodies_cci"],["Zigzag","zigzag"],
["24-hour volume","volume_24h"],["Advance-decline ratio (bars)","adr_bars"],["Gaps","gaps"],["Pring's special K","pring_special_k"],
];

test("inventory: every observed equivalent is the FIRST search result for its observed name", () => {
  for (const [name, id] of ARCHIVE4_EQUIVALENTS) {
    assert.ok(studyById(id), `${id} exists`);
    assert.equal(searchStudies(name)[0]?.id, id, `"${name}" should find ${id} first`);
  }
});

test("Pring's Special K: the 12 published terms, hand-summed", () => {
  assert.equal(SPECIAL_K_TERMS.length, 12);
  const c = bars(900).map((b) => b.close);
  const k = specialK(c);
  const i = 880;
  let want = 0;
  for (const [r, s, w] of SPECIAL_K_TERMS) {
    let acc = 0;
    for (let j = i - s + 1; j <= i; j++) acc += ((c[j]! - c[j - r]!) / c[j - r]!) * 100;
    want += w * (acc / s);
  }
  assert.ok(Math.abs(k[i]! - want) < 1e-9);
  assert.ok(Number.isNaN(k[700]!), "undefined before 530 + 195 − 1 bars");
  assert.ok(Number.isFinite(k[724]!));
  const short = runNativeStudy(pringSpecialKStudy, newNativeStudy(pringSpecialKStudy, "k"), bars(300), "1h", 2);
  assert.match(String(short.unavailable), /725 bars/);
});

test("Advance/Decline Ratio (Bars): green over red, dojis neither, no reds → no value", () => {
  const open = [1, 1, 1, 1, 1, 1];
  const close = [2, 0, 1, 2, 0, 2]; // up, down, doji, up, down, up
  const r = advanceDeclineBars(open, close, 3);
  assert.ok(Number.isNaN(r[1]!), "warm-up");
  assert.equal(r[2], 1); // up, down, doji
  assert.equal(r[3], 1); // down, doji, up
  assert.equal(r[4], 1); // doji, up, down
  assert.equal(r[5], 2); // up, down, up
  const allUp = advanceDeclineBars([1, 1, 1], [2, 2, 2], 3);
  assert.ok(Number.isNaN(allUp[2]!), "three greens, no reds: undefined, not infinity");
});

test("Gaps: width filter, fill on entry, partial fill, trail limit", () => {
  // 14 bars of range 1, then a gap up of 0.5 (≥ 30% of 1), then a bar that enters it.
  const flat = Array.from({ length: 15 }, (_, i) => bar(i, 10, 10.5, 9.5, 10));
  const series = [...flat, bar(15, 11.2, 11.5, 11.0, 11.3), bar(16, 11.3, 11.4, 11.1, 11.2), bar(17, 11, 11.1, 10.8, 10.9)];
  const gaps = findGaps(series, 30, false, 300);
  assert.equal(gaps.length, 1);
  assert.deepEqual([gaps[0]!.up, gaps[0]!.bottom, gaps[0]!.top, gaps[0]!.start, gaps[0]!.end], [true, 10.5, 11.0, 15, 17]);
  assert.equal(findGaps(series, 60, false, 300).length, 0, "0.5 is under 60% of the average range");
  const partial = findGaps(series, 30, true, 300)[0]!;
  assert.equal(partial.top, 10.8, "uncovered lower part remains");
  assert.equal(partial.end, -1);
  assert.equal(findGaps(series, 30, false, 1)[0]!.end, 17, "trail limit closes it at the latest");
  const out = runNativeStudy(gapsStudy, newNativeStudy(gapsStudy, "g"), series, "1h", 2);
  assert.equal(out.drawings?.boxes.length, 1);
});

test("24-hour Volume: exact rolling day of intraday bars; refused on daily bars and without volume", () => {
  const b = Array.from({ length: 30 }, (_, i) => bar(i, 1, 1, 1, 1, i + 1));
  const v = rollingVolume24h(b, H);
  assert.ok(Number.isNaN(v[22]!));
  assert.equal(v[23], (24 * 25) / 2);
  assert.equal(v[29], Array.from({ length: 24 }, (_, k) => k + 7).reduce((a, x) => a + x, 0));
  const daily = volume24hStudy.compute({ candles: b, params: {}, interval: "1d" });
  assert.match(daily.unavailable!, /intraday/);
  const none = volume24hStudy.compute({ candles: b.map((x) => ({ ...x, volume: 0 })), params: {}, interval: "1h" });
  assert.match(none.unavailable!, /no traded volume/);
});

test("Visible Average Price: mean over the visible bars only", () => {
  const b = Array.from({ length: 10 }, (_, i) => bar(i, i, i, i, i));
  const out = visibleAveragePriceStudy.compute({
    candles: b, params: { source: "close" }, interval: "1h", visibleRange: { fromMs: 3 * H, toMs: 6 * H },
  });
  assert.ok(Number.isNaN(out.plots.avg![2]!));
  assert.equal(out.plots.avg![3], 4.5);
  assert.equal(out.plots.avg![6], 4.5);
  assert.ok(Number.isNaN(out.plots.avg![7]!));
});

test("VWAP Auto Anchored: anchor by mode among the latest N bars", () => {
  const b = [bar(0, 1, 9, 1, 1, 5), bar(1, 1, 3, 0.5, 1, 50), bar(2, 1, 4, 2, 1, 1), bar(3, 1, 5, 1.5, 1, 2)];
  assert.equal(autoAnchorIndex(b, "highestHigh", 3), 3, "bar 0's 9 is outside the window");
  assert.equal(autoAnchorIndex(b, "highestHigh", 4), 0);
  assert.equal(autoAnchorIndex(b, "lowestLow", 4), 1);
  assert.equal(autoAnchorIndex(b, "highestVolume", 4), 1);
  const out = vwapAutoAnchoredStudy.compute({ candles: b, params: { anchor: "lowestLow", length: 4, source: "close" }, interval: "1h" });
  assert.ok(Number.isNaN(out.plots.vwap![0]!));
  assert.equal(out.plots.vwap![3], 1);
});

test("Technical Ratings study plots the module's own per-bar rating", () => {
  const b = bars(600);
  const out = technicalRatingsStudy.compute({ candles: b, params: { basedOn: "all" }, interval: "1h" });
  assert.deepEqual(out.plots.rating, ratingHistory(b).all);
  assert.equal(out.unavailable, undefined);
  const osc = technicalRatingsStudy.compute({ candles: b, params: { basedOn: "osc" }, interval: "1h" });
  assert.deepEqual(osc.plots.rating, ratingHistory(b).osc);
  const short = technicalRatingsStudy.compute({ candles: bars(120), params: { basedOn: "all" }, interval: "1h" });
  assert.match(short.unavailable!, /200 bars/);
});

test("bounded new studies: a bar's value does not depend on later bars", () => {
  const b = bars(400);
  for (const def of [adrBarsStudy]) {
    const full = def.compute({ candles: b, params: { length: 9 }, interval: "1h" }).plots;
    const pre = def.compute({ candles: b.slice(0, 300), params: { length: 9 }, interval: "1h" }).plots;
    for (const k of Object.keys(pre)) assert.deepEqual(pre[k], full[k]!.slice(0, 300));
  }
  const v = rollingVolume24h(b, H);
  assert.deepEqual(rollingVolume24h(b.slice(0, 200), H), v.slice(0, 200));
});

test("Periodic Volume Profile: one profile per UTC day, each its own POC/VA, sized to its period", () => {
  const def = studyById("periodic_vp")!;
  const b = bars(24 * 5 + 7); // five whole UTC days and part of a sixth
  const params = { ...defaultParams(def), maxProfiles: 3 };
  const out = def.compute({ candles: b, params, interval: "1h" });
  assert.equal(out.profiles!.length, 3, "newest three periods only");
  assert.ok(out.profiles!.every((p) => p.fitToRange === true));
  const days = periodSlices(b, "1d");
  assert.equal(days.length, 6);
  assert.deepEqual(days.map((d) => d.length), [24, 24, 24, 24, 24, 7]);
  const last = computeVolumeProfile(days[5]!, profileSettingsFrom(params), "1h", "chart");
  assert.equal(out.profiles![2]!.profile.poc, last.poc);
  assert.equal(out.plots.poc![b.length - 1], last.poc);
  assert.ok(Number.isNaN(out.plots.poc![0]!), "periods beyond the newest three carry no levels");
  const weeks = periodSlices(b, "1w");
  assert.ok(weeks.every((w) => w.length > 0));
  const none = def.compute({ candles: b.map((x) => ({ ...x, volume: 0 })), params, interval: "1h" });
  assert.match(none.unavailable!, /no traded volume/);
});

test("Auto Anchored Volume Profile starts at the anchor bar", () => {
  const def = studyById("auto_anchored_vp")!;
  const b = bars(300);
  const params = { ...defaultParams(def), anchor: "lowestLow", length: 120 };
  const out = def.compute({ candles: b, params, interval: "1h" });
  const lows = b.slice(-120).map((x) => x.low);
  const anchor = b.length - 120 + lows.indexOf(Math.min(...lows));
  assert.equal(out.profiles![0]!.profile.from, b[anchor]!.openTime);
  assert.equal(out.profiles![0]!.profile.bars, b.length - anchor);
});

test("a profile on a tick-count instrument says it measures tick volume", () => {
  const def = studyById("vrvp")!;
  const fx = bars(200).map((x) => ({ ...x, symbol: "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash" }));
  const out = runNativeStudy(def, newNativeStudy(def, "vp"), fx, "1h", 5);
  const deco = out.decorations.find((d) => d.kind === "profile") as { basisNotice: string } | undefined;
  assert.ok(deco);
  assert.match(deco.basisNotice, /tick volume/);
  const spot = runNativeStudy(def, newNativeStudy(def, "vp"), bars(200), "1h", 5);
  const plain = spot.decorations.find((d) => d.kind === "profile") as { basisNotice: string };
  assert.doesNotMatch(plain.basisNotice, /tick volume/);
});
