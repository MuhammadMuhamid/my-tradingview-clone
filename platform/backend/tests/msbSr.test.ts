import { test } from "node:test";
import assert from "node:assert/strict";
import { FeedStore, type Bars } from "../src/engine/mtf";
import {
  computeSignals, dailyFibPivots, msbSrModule, planTrade, resolveParams, supportTests, type MsbSrSignals,
  withinChartBars,
} from "../src/engine/strategies/msb_sr";
import { pivotLevels } from "../src/ta/core";
import { INTERVAL_MS, type Interval } from "../src/types/market";

function bars(symbol: string, interval: Interval, t0: number, closes: number[], wick = 0.002): Bars {
  const ms = INTERVAL_MS[interval];
  const open = closes.map((c, i) => (i === 0 ? c : closes[i - 1]!));
  return {
    symbol, interval, length: closes.length,
    time: closes.map((_, i) => t0 + i * ms), open,
    high: closes.map((c, i) => Math.max(c, open[i]!) * (1 + wick)),
    low: closes.map((c, i) => Math.min(c, open[i]!) * (1 - wick)),
    close: closes, volume: closes.map(() => 1),
    closeTime: closes.map((_, i) => t0 + (i + 1) * ms - 1),
  };
}

/** Chop, a decline, a base, then a rally that breaks structure and runs. */
function scenario(): { feeds: FeedStore; start: number; end: number } {
  const t0 = Date.UTC(2026, 0, 1);
  const closes: number[] = [];
  let px = 100;
  for (let i = 0; i < 700; i++) { px *= 1 + 0.0006 * Math.sin(i / 9); closes.push(px); }
  for (let i = 0; i < 60; i++) { px *= 0.997; closes.push(px); }
  for (let i = 0; i < 15; i++) { px *= 1.001; closes.push(px); }
  for (let i = 0; i < 25; i++) { px *= 0.998; closes.push(px); }
  for (let i = 0; i < 40; i++) { px *= 1.003; closes.push(px); }
  for (let i = 0; i < 25; i++) { px *= 0.9995; closes.push(px); }
  for (let i = 0; i < 150; i++) { px *= 1.003; closes.push(px); }
  for (let i = 0; i < 60; i++) { px *= 0.996; closes.push(px); }
  const feeds = new FeedStore();
  feeds.set(bars("TESTUSDT", "15m", t0, closes));
  return { feeds, start: t0 + 600 * INTERVAL_MS["15m"], end: t0 + (closes.length - 1) * INTERVAL_MS["15m"] };
}

const brokerOpts = { initialCapital: 10_000, commissionPct: 0.1, slippageTicks: 0, tickSize: 1e-8, qtyCash: 1000, qtyPctEquity: 0 };
const noSr = { sr_use_1h: false, sr_use_4h: false };

test("msb_sr enters only on a close above VWAP and the 50 EMA after a bullish MSB", () => {
  const { feeds, start, end } = scenario();
  const chart = feeds.get("TESTUSDT", "15m");
  for (const zz of [5, 10]) {
    const p = resolveParams({ ...noSr, zigzag_len: zz });
    const sig = computeSignals(feeds, "TESTUSDT", "15m", p);
    const run = msbSrModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end }, sig);
    assert.ok(run.broker.closed.length > 0, `zz${zz}: expected a trade`);
    for (const l of run.broker.closed) {
      const s = l.entryBar - 1;
      assert.ok(chart.close[s]! > sig.vwap[s]! && chart.close[s]! > sig.emaFast[s]!, `zz${zz}: signal bar closes above VWAP and EMA`);
      const breaks = sig.msbUp.slice(Math.max(0, s - p.arm_bars + 1), s + 1);
      assert.ok(breaks.includes(true), `zz${zz}: a break within the arm window`);
    }
  }
});

test("msb_sr sizes TP1 by the 200 EMA regime and moves the stop to entry after it", () => {
  const { feeds, start, end } = scenario();
  const p = resolveParams({ ...noSr, zigzag_len: 5, sl_mode: "atr", sl_atr_dist: 3 });
  const run = msbSrModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts, { startMs: start, endMs: end });
  const tp1 = run.broker.closed.find((l) => l.exitReason === "TP1");
  assert.ok(tp1, "TP1 fills in the rally");
  const legs = run.broker.closed.filter((l) => l.entryTime === tp1.entryTime);
  const total = legs.reduce((s, l) => s + l.qty, 0);
  const share = tp1.qty / total;
  assert.ok(Math.abs(share - 0.8) < 1e-9 || Math.abs(share - 0.75) < 1e-9, `TP1 share ${share}`);
  const trigger = tp1.intendedTriggerPrice ?? tp1.exitPrice!;
  const gain = trigger / tp1.entryPrice - 1;
  assert.ok(Math.abs(gain - (share > 0.79 ? 0.02 : 0.03)) < 1e-6, `TP1 at ${gain}`);
  const rest = legs.find((l) => l !== tp1)!;
  if (rest.exitReason === "SL") {
    const at = rest.intendedTriggerPrice ?? rest.exitPrice!;
    assert.ok(Math.abs(at - tp1.entryPrice) < 1e-6, "after TP1 the stop is the entry price");
  }
});

test("msb_sr daily pivots come from the previous UTC day", () => {
  const t0 = Date.UTC(2026, 0, 1);
  const closes = Array.from({ length: 96 * 3 }, (_, i) => 100 + 5 * Math.sin(i / 20));
  const b = bars("TESTUSDT", "15m", t0, closes);
  const piv = dailyFibPivots(b);
  assert.equal(piv[10], null, "no levels on the first day");
  const d1 = { open: b.open[0]!, high: Math.max(...b.high.slice(0, 96)), low: Math.min(...b.low.slice(0, 96)), close: b.close[95]! };
  const want = pivotLevels(d1, "Fibonacci").map((x) => x.price).sort((a, z) => a - z);
  assert.deepEqual(piv[96 + 5], want);
  assert.deepEqual(piv[96 + 95], want, "the same levels all day");
});

test("msb_sr counts a support as validated only from its second test on", () => {
  const t0 = Date.UTC(2026, 0, 1);
  // Down to a low, away, back to it twice, each time closing above.
  const path = [110, 108, 106, 104, 102, 100, 102, 104, 106, 108, 110, 108, 106, 104, 102, 100.4, 103, 106, 108, 110, 108, 106, 104, 102, 100.4, 103, 106, 108];
  const b = bars("TESTUSDT", "1h", t0, path, 0.005);
  const p = resolveParams({ sr_pivot_len: 3, sr_min_prior_tests: 1 });
  const all = supportTests(b, resolveParams({ sr_pivot_len: 3, sr_min_prior_tests: 0 }));
  const validated = supportTests(b, p);
  assert.ok(all.length >= 2, "both returns test the level");
  assert.equal(validated.length, all.length - 1, "the first test does not count");
  assert.ok(validated[0]!.at > all[0]!.at);
});

test("msb_sr target and stop choices", () => {
  const sig: MsbSrSignals = {
    msbUp: [false], msbLevel: [99], swingLow: [97], vwap: [99.5], emaFast: [99], emaRegime: [101], atr: [1],
    pivots: [[95, 98, 100.2, 101, 101.8, 104, 106]], srTest: [NaN], srNow: [NaN],
  };
  const base = resolveParams({});
  const px = 100;
  const pct = planTrade(sig, 0, px, 99, 97, resolveParams({ tp_mode: "pct" }))!;
  assert.ok(Math.abs(pct.tp1 - 102) < 1e-9 && Math.abs(pct.tp2 - 103) < 1e-9 && pct.tp1Size === 80, "below the 200 EMA: 2% / 3% / 80%");
  const piv = planTrade(sig, 0, px, 99, 97, resolveParams({ tp_mode: "pivot" }))!;
  assert.equal(piv.tp1, 101, "closest pivot above, skipping the one within 0.5%");
  assert.equal(piv.tp2, 101.8);
  const near = planTrade(sig, 0, px, 99, 97, resolveParams({ tp_mode: "nearest" }))!;
  assert.equal(near.tp1, 101);
  assert.equal(near.tp2, 101.8);
  const above = planTrade({ ...sig, emaRegime: [90] }, 0, px, 99, 97, resolveParams({ tp_mode: "pct" }))!;
  assert.ok(Math.abs(above.tp1 - 103) < 1e-9 && Math.abs(above.tp2 - 105) < 1e-9 && above.tp1Size === 75, "above: 3% / 5% / 75%");
  const stop = (sl_mode: string) => planTrade(sig, 0, px, 99, 97, resolveParams({ sl_mode }))!.stop;
  assert.ok(Math.abs(stop("vwap") - 99.5 * 0.995) < 1e-9);
  assert.ok(Math.abs(stop("ema50") - 99 * 0.995) < 1e-9);
  assert.ok(Math.abs(stop("lower") - 99 * 0.995) < 1e-9);
  assert.ok(Math.abs(stop("pivot") - 98 * 0.995) < 1e-9);
  assert.ok(Math.abs(stop("swing") - 97 * 0.995) < 1e-9);
  assert.ok(Math.abs(stop("msb_atr") - 98) < 1e-9);
  assert.ok(Math.abs(stop("atr") - 98.5) < 1e-9);
  assert.equal(planTrade({ ...sig, vwap: [101] }, 0, px, 99, 97, base), null, "no trade when the stop is above price");
});

test("msb_sr support entry buys on the validated test candle with the stop below the support", () => {
  const t0 = Date.UTC(2026, 0, 1);
  const lead = Array.from({ length: 300 }, (_, i) => 112 + Math.sin(i / 5));
  const path = [...lead, 110, 108, 106, 104, 102, 100, 102, 104, 106, 108, 110, 108, 106, 104, 102, 100.4, 103, 106, 108, 110, 108, 106, 104, 102, 100.4, 103, 106, 108, 110, 112, 114, 116];
  const feeds = new FeedStore();
  feeds.set(bars("TESTUSDT", "15m", t0, path, 0.005));
  const p = resolveParams({ entry_type: "support", sr_use_1h: false, sr_use_4h: false, sr_pivot_len: 3, sl_mode: "support", tp_mode: "pct" });
  const sig = computeSignals(feeds, "TESTUSDT", "15m", p);
  const tests = sig.srNow.map((v, i) => (Number.isFinite(v) ? i : -1)).filter((i) => i >= 0);
  assert.ok(tests.length >= 1, "a validated test is seen");
  const run = msbSrModule.runBars(feeds, "TESTUSDT", "15m", p, brokerOpts,
    { startMs: t0, endMs: t0 + path.length * INTERVAL_MS["15m"] }, sig);
  assert.ok(run.broker.closed.length > 0, "a trade is taken");
  const first = run.broker.closed[0]!;
  assert.ok(tests.includes(first.entryBar - 1), "entered on the bar after the test candle");
  const support = sig.srNow[first.entryBar - 1]!;
  const plan = planTrade(sig, first.entryBar - 1, first.entryPrice, NaN, NaN, p, support)!;
  assert.ok(Math.abs(plan.stop - support * 0.995) < 1e-9, "stop 0.5% below the support");
  assert.throws(() => resolveParams({ sl_mode: "support" }), /needs entry_type/);
});

// ── RESBT-03: the S/R window in chart bars ──────────────────────────────────

test("RESBT-03: on a 24/7 series the S/R window in bars is exactly the old calendar rule", () => {
  const ms = 3_600_000;
  const closeTime = Array.from({ length: 60 }, (_, k) => k * ms + ms - 1);
  for (const window of [1, 5, 32]) {
    for (let i = 0; i < closeTime.length; i++) {
      for (let e = 0; e <= i; e++) {
        for (const offset of [0, 1, ms / 2, ms - 1]) {
          const at = closeTime[e]! - offset;
          const j = closeTime.findIndex((c) => c >= at);
          assert.equal(withinChartBars(closeTime, i, j, at, window, ms), closeTime[i]! - at <= window * ms,
            `i=${i} e=${e} offset=${offset} window=${window}`);
        }
      }
    }
  }
});

test("RESBT-03: on a stock's 1h bars a test three bars back across a weekend is inside a 5-bar window", () => {
  const ms = 3_600_000;
  // Friday 9 Jan 2026 14:30Z–20:30Z (7 bars), then Monday 12 Jan from 14:30Z.
  const fri = Date.parse("2026-01-09T14:30:00Z"); const mon = Date.parse("2026-01-12T14:30:00Z");
  const closeTime = [...Array.from({ length: 7 }, (_, k) => fri + k * ms + ms - 1), ...Array.from({ length: 7 }, (_, k) => mon + k * ms + ms - 1)];
  const at = closeTime[6]!; // a support test on Friday's last bar
  // Monday's third bar (index 9) is 3 bars later; in calendar time it is ~65 hours later.
  assert.equal(withinChartBars(closeTime, 9, 6, at, 5, ms), true);
  assert.ok(closeTime[9]! - at > 5 * ms, "the calendar rule would have dropped it");
  // Six bars later (index 12) is outside a 5-bar window.
  assert.equal(withinChartBars(closeTime, 12, 6, at, 5, ms), false);
  assert.equal(withinChartBars(closeTime, 11, 6, at, 5, ms), true);
});
