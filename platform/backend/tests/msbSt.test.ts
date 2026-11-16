import { test } from "node:test";
import assert from "node:assert/strict";
import { FeedStore, type Bars } from "../src/engine/mtf";
import { computeSignals, msbStModule, resolveParams } from "../src/engine/strategies/msb_st";
import * as Broker_ from "../src/engine/broker";
import { INTERVAL_MS, type Interval } from "../src/types/market";

/** Bars from a close path; each bar's range is ±0.2% around open/close. */
function bars(symbol: string, interval: Interval, t0: number, closes: number[]): Bars {
  const ms = INTERVAL_MS[interval];
  const open = closes.map((c, i) => (i === 0 ? c : closes[i - 1]!));
  return {
    symbol, interval, length: closes.length,
    time: closes.map((_, i) => t0 + i * ms),
    open,
    high: closes.map((c, i) => Math.max(c, open[i]!) * 1.002),
    low: closes.map((c, i) => Math.min(c, open[i]!) * 0.998),
    close: closes,
    volume: closes.map(() => 1),
    closeTime: closes.map((_, i) => t0 + (i + 1) * ms - 1),
  };
}

/** A down leg, then a rally that breaks structure, then a long climb and a roll-over. */
function scenario(): { feeds: FeedStore; start: number; end: number } {
  const t0 = Date.UTC(2026, 0, 1);
  const closes: number[] = [];
  let px = 100;
  for (let i = 0; i < 400; i++) { px *= 1 + 0.0004 * Math.sin(i / 7); closes.push(px); }   // warmup chop
  for (let i = 0; i < 60; i++) { px *= 0.997; closes.push(px); }                          // decline
  for (let i = 0; i < 15; i++) { px *= 1.001; closes.push(px); }                          // bounce
  for (let i = 0; i < 25; i++) { px *= 0.998; closes.push(px); }                          // lower low
  for (let i = 0; i < 40; i++) { px *= 1.003; closes.push(px); }                          // first leg up
  for (let i = 0; i < 25; i++) { px *= 0.9995; closes.push(px); }                         // shallow pause
  for (let i = 0; i < 120; i++) { px *= 1.003; closes.push(px); }                         // breaks the high: MSB up, TP1
  for (let i = 0; i < 60; i++) { px *= 0.996; closes.push(px); }                          // roll over
  const chart = bars("TESTUSDT", "15m", t0, closes);
  // 4h feed whose Supertrend is green throughout: a steady climb from well before.
  const h4t0 = t0 - 600 * INTERVAL_MS["4h"];
  const h4 = bars("TESTUSDT", "4h", h4t0, Array.from({ length: 660 }, (_, i) => 50 + i * 0.1));
  const feeds = new FeedStore();
  feeds.set(chart);
  feeds.set(h4);
  return { feeds, start: chart.time[300]!, end: chart.time[chart.length - 1]! };
}

const brokerOpts = { initialCapital: 10_000, commissionPct: 0.1, slippageTicks: 0, tickSize: 1e-8, qtyCash: 1000, qtyPctEquity: 0 };

test("msb_st enters on a bullish break, takes half at +2.5% and trails the rest on the 21 EMA", () => {
  const { feeds, start, end } = scenario();
  for (const zz of [10, 20]) {
    const p = resolveParams({ zigzag_len: zz });
    const run = msbStModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end });
    const legs = run.broker.closed;
    assert.ok(legs.length >= 1, `zz${zz}: expected at least one trade`);
    const tp1 = legs.find((l) => l.exitReason === "TP1");
    assert.ok(tp1, `zz${zz}: TP1 should fill in the rally`);
    const sameEntry = legs.filter((l) => l.entryTime === tp1.entryTime);
    const total = sameEntry.reduce((s, l) => s + l.qty, 0);
    assert.ok(Math.abs(tp1.qty / total - 0.5) < 1e-9, `zz${zz}: TP1 sells half the position`);
    // The engine fills a touched target at that bar's close (as the live Bot
    // does), so the TRIGGER is +2.5% from the fill; the fill price may differ.
    const trigger = tp1.intendedTriggerPrice ?? tp1.exitPrice!;
    assert.ok(Math.abs(trigger / tp1.entryPrice - 1.025) < 1e-6, `zz${zz}: TP1 triggers at +2.5%`);
    const rest = sameEntry.find((l) => l !== tp1)!;
    assert.match(String(rest.exitReason), /21 EMA|SL/);
    assert.equal(run.broker.positionQty, 0);
  }
});

test("msb_st takes no trade while the 4h Supertrend is red", () => {
  const { feeds, start, end } = scenario();
  // Replace the 4h feed with a steady decline: Supertrend red throughout.
  const h4 = feeds.get("TESTUSDT", "4h");
  const red: Bars = { ...h4, close: h4.close.map((_, i) => 200 - i * 0.1) };
  red.open = red.close.map((c, i) => (i === 0 ? c : red.close[i - 1]!));
  red.high = red.close.map((c, i) => Math.max(c, red.open[i]!) * 1.002);
  red.low = red.close.map((c, i) => Math.min(c, red.open[i]!) * 0.998);
  feeds.set(red);
  const run = msbStModule.runBars(feeds, "TESTUSDT", "15m", resolveParams({}), brokerOpts, { startMs: start, endMs: end });
  assert.equal(run.broker.closed.length, 0);
});

test("msb_st msb_line stop sits below the broken level and does not move", () => {
  const { feeds, start, end } = scenario();
  const p = resolveParams({ zigzag_len: 10, sl_mode: "msb_line", sl_atr_mult: 1 });
  const sig = computeSignals(feeds, "TESTUSDT", "15m", p);
  const i = sig.msbUp.findIndex((v, k) => v && sig.stTrend[k] === 1);
  assert.ok(i > 0 && Number.isFinite(sig.msbLevel[i]!), "a break with its level");
  const expected = sig.msbLevel[i]! - sig.atr[i]!;
  const stops = new Set<number>();
  const { Broker } = Broker_;
  const orig = Broker.prototype.setExitLeg;
  Broker.prototype.setExitLeg = function (id, qty, limit, stop, bar) {
    stops.add(stop);
    return orig.call(this, id, qty, limit, stop, bar);
  };
  try {
    msbStModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end });
  } finally {
    Broker.prototype.setExitLeg = orig;
  }
  assert.ok([...stops].some((s) => Math.abs(s - expected) < 1e-9), "stop placed at level − 1 ATR");
  assert.ok([...stops].every((s) => Math.abs(s - expected) < 1e-9), "the same stop for the whole trade");
});

test("msb_st entry_above_ema only enters when the signal bar closes above the 50 EMA", () => {
  const { feeds, start, end } = scenario();
  const chart = feeds.get("TESTUSDT", "15m");
  for (const sl_mode of ["msb_line", "ema_atr"]) {
    const p = resolveParams({ zigzag_len: 10, sl_mode, sl_atr_mult: 2, entry_above_ema: true });
    const sig = computeSignals(feeds, "TESTUSDT", "15m", p);
    const run = msbStModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end });
    for (const leg of run.broker.closed) {
      const signalBar = leg.entryBar - 1;
      assert.ok(chart.close[signalBar]! > sig.slEma[signalBar]!, `${sl_mode}: entered below the 50 EMA`);
    }
  }
});

test("msb_st early entry fires no later than the confirmed break, at the same level", () => {
  const { feeds } = scenario();
  for (const zz of [10, 20]) {
    const conf = computeSignals(feeds, "TESTUSDT", "15m", resolveParams({ zigzag_len: zz }));
    const early = computeSignals(feeds, "TESTUSDT", "15m", resolveParams({ zigzag_len: zz, entry_mode: "early" }));
    const c = conf.msbUp.indexOf(true);
    const e = early.msbUp.indexOf(true);
    assert.ok(c > 0 && e > 0, `zz${zz}: both modes fire`);
    assert.ok(e <= c, `zz${zz}: early (${e}) is not after confirmed (${c})`);
    assert.equal(early.msbLevel[e], conf.msbLevel[c], `zz${zz}: same broken level`);
  }
});

test("msb_st live 4h Supertrend agrees with the closed value once the 4h candle has closed", () => {
  const { feeds } = scenario();
  const chart = feeds.get("TESTUSDT", "15m");
  const h4 = feeds.get("TESTUSDT", "4h");
  const closed = computeSignals(feeds, "TESTUSDT", "15m", resolveParams({}));
  const live = computeSignals(feeds, "TESTUSDT", "15m", resolveParams({ st_live: true }));
  const h4Close = new Set(h4.closeTime);
  let checked = 0;
  for (let i = 0; i < chart.length; i++) {
    if (!h4Close.has(chart.closeTime[i]!)) continue;
    assert.equal(live.stTrend[i], closed.stTrend[i], `bar ${i}`);
    checked++;
  }
  assert.ok(checked > 10);
});

test("msb_st pct stop sits a fixed percentage below the fill", () => {
  const { feeds, start, end } = scenario();
  const p = resolveParams({ zigzag_len: 10, sl_mode: "pct", sl_pct: 3 });
  const stops: number[] = [];
  const { Broker } = Broker_;
  const orig = Broker.prototype.setExitLeg;
  let fill = NaN;
  Broker.prototype.setExitLeg = function (id, qty, limit, stop, bar) {
    if (this.positionQty > 0) { fill = this.avgPrice; stops.push(stop); }
    return orig.call(this, id, qty, limit, stop, bar);
  };
  try {
    msbStModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end });
  } finally {
    Broker.prototype.setExitLeg = orig;
  }
  assert.ok(stops.length > 0);
  for (const s of stops) assert.ok(Math.abs(s - fill * 0.97) < 1e-9);
});

test("msb_st reused signals give the same trades as fresh ones when the trail EMA differs", () => {
  const { feeds, start, end } = scenario();
  const shared = computeSignals(feeds, "TESTUSDT", "15m", resolveParams({ zigzag_len: 10 }));
  const p = resolveParams({ zigzag_len: 10, trail_ema_len: 50, sl_mode: "pct", sl_pct: 5, tp1_pct: 1 });
  const fresh = msbStModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end });
  const reused = msbStModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end }, shared);
  const legs = (r: typeof fresh) => r.broker.closed.map((l) => [l.entryTime, l.exitTime, l.exitPrice, l.exitReason]);
  assert.ok(fresh.broker.closed.length > 0);
  assert.deepEqual(legs(reused), legs(fresh));
});

test("msb_st rejects an unknown stop mode", () => {
  assert.throws(() => resolveParams({ sl_mode: "atr" }), /sl_mode/);
});
