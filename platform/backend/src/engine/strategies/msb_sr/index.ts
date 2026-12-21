/**
 * MSB + VWAP/EMA confirmation with daily Fibonacci pivot targets (`msb_sr`),
 * long only, spot, 15m chart.
 *
 * Entry
 *   1. A bullish market structure break on the chart (EmreKb MSB-OB ZigZag,
 *      `zigzag_len` 5 or 10): the bar the indicator flips (`confirmed`), or the
 *      first close above the level that flip needs (`early`).
 *   2. Within `arm_bars` bars of it (the break bar included), the first bar that
 *      CLOSES above both the session VWAP (UTC day, hlc3) and the 50 EMA.
 *   3. With `entry_type = "sr"` the break must also come within `sr_window_bars`
 *      (chart BARS — RESBT-03: on a market that closes, closed time is not bars)
 *      after price tested a validated support on 15m, 1h or 4h: a Flux-style
 *      pivot support, not broken by a close, that had already held
 *      `sr_min_prior_tests` earlier tests. A test is a bar whose low reaches the
 *      level and whose close holds above it. Higher-timeframe tests count from
 *      the close of that higher-timeframe bar, so nothing is read early.
 *   The order fills at the next bar's open.
 *
 * Targets, decided at the signal by the 200 EMA
 *   Below it: TP1 `tp1_pct_below`% (2) for `tp1_size_below`% (80) of the
 *   position, TP2 `tp2_pct_below`% (3) for the rest. Above it: 3% / 75% and 5%.
 *   `tp_mode`: "pct" uses those percentages; "pivot" uses the closest and the
 *   second-closest daily Fibonacci pivot above entry (falling back to the
 *   percentage when there is none); "nearest" takes whichever is closer.
 *   Pivots closer than `pivot_min_gap_pct` above entry are skipped.
 *
 * Stop before TP1 (`sl_mode`), fixed at the signal
 *   vwap / ema50 / lower (lower of the two) / pivot (closest daily pivot below)
 *   / swing (the last ZigZag low): that level less `sl_buffer_pct`%.
 *   msb_atr: the broken MSB level − `sl_atr_mult` × ATR. atr: entry − `sl_atr_dist` × ATR.
 *   support (entry_type "support" only): the tested support less `sl_buffer_pct`%.
 *   support_atr: the tested support − `sl_atr_mult` × ATR.
 * After TP1 the stop moves to the entry price (`be_after_tp1`).
 *
 * `entry_type = "support"` skips the MSB: it buys at the close of the chart bar
 * on which a validated support test completes (for a 1h or 4h support, the 15m
 * bar that closes with that candle), optionally only if that bar is green or
 * closes above VWAP (`support_confirm`).
 */
import { memoSignals } from "../../signalMemo";
import type { Interval } from "../../../types/market";
import { INTERVAL_MS } from "../../../types/market";
import type { EquityPoint } from "../../../types/backtest";
import { Broker, BrokerOptions } from "../../broker";
import { FeedStore, type Bars } from "../../mtf";
import {
  atr, buildZones, ema, marketStructure, pivotLevels, vwap, zonesAsOfSeries, DEFAULT_SR_OPTIONS,
} from "../../../ta/core";
import { MSB_SR_STRATEGY_PARAMS, requiredFeeds, resolveParams, type MsbSrParams } from "./params";

export { MSB_SR_DEFAULTS, resolveParams, requiredFeeds, ENTRY_TYPES, TP_MODES, SL_MODES } from "./params";
export type { MsbSrParams } from "./params";

const DAY_MS = 86_400_000;

export interface MsbSrSignals {
  /** True on the bar of a bullish MSB (confirmed or early, per `entry_mode`). */
  msbUp: boolean[];
  /** The broken level on that bar. */
  msbLevel: number[];
  /** The last ZigZag swing low as of each bar. */
  swingLow: number[];
  vwap: number[];
  emaFast: number[];
  emaRegime: number[];
  atr: number[];
  /** Today's daily Fibonacci pivot levels (from yesterday's UTC day), ascending. */
  pivots: (number[] | null)[];
  /** Price of the latest validated support tested within the window, else NaN. */
  srTest: number[];
  /** Price of a validated support whose test completed on this very bar, else NaN. */
  srNow: number[];
}

/** Session start = first bar of each UTC day. */
function utcSessionStarts(time: number[]): boolean[] {
  return time.map((t, i) => i === 0 || Math.floor(t / DAY_MS) !== Math.floor(time[i - 1]! / DAY_MS));
}

/** Per bar, the Fibonacci pivots built from the previous complete UTC day of these bars. */
export function dailyFibPivots(b: Bars): (number[] | null)[] {
  const out: (number[] | null)[] = new Array(b.length).fill(null);
  let curDay = NaN, h = -Infinity, l = Infinity, c = NaN, o = NaN;
  let today: number[] | null = null;
  for (let i = 0; i < b.length; i++) {
    const day = Math.floor(b.time[i]! / DAY_MS);
    if (day !== curDay) {
      // The day that just ended becomes the source of today's levels, but
      // only if it was the calendar day immediately before.
      today = Number.isFinite(c) && day === curDay + 1
        ? pivotLevels({ open: o, high: h, low: l, close: c }, "Fibonacci").map((x) => x.price).sort((a, z) => a - z)
        : null;
      curDay = day; h = -Infinity; l = Infinity; o = b.open[i]!;
    }
    h = Math.max(h, b.high[i]!);
    l = Math.min(l, b.low[i]!);
    c = b.close[i]!;
    out[i] = today;
  }
  return out;
}

/**
 * Times (bar CLOSE) at which a validated support was tested on one timeframe,
 * with the level. Counting is done as of each bar, so a support's later
 * retests never make an earlier test look validated.
 */
export function supportTests(b: Bars, p: MsbSrParams): { at: number; price: number }[] {
  const opts = { ...DEFAULT_SR_OPTIONS, pivotLength: p.sr_pivot_len };
  const zones = buildZones({ high: b.high, low: b.low, close: b.close }, opts);
  const live = zonesAsOfSeries(zones, b.length, opts);
  const tests = new Map<object, number>();
  const out: { at: number; price: number }[] = [];
  for (let j = 0; j < b.length; j++) {
    for (const z of live[j] ?? []) {
      if (z.kind !== "support" || j <= z.confirmedIndex) continue;
      if (b.low[j]! <= z.price && b.close[j]! >= z.price) {
        const prior = tests.get(z) ?? 0;
        if (prior >= p.sr_min_prior_tests) out.push({ at: b.closeTime[j]!, price: z.price });
        tests.set(z, prior + 1);
      }
    }
  }
  return out;
}

/**
 * RESBT-03: whether a support test at `at` is within `windowBars` chart bars
 * of bar `i`, counted in BARS, not calendar time: on a market that closes,
 * a weekend or night between them is not bars. `j` is the first chart bar
 * whose close is at or after `at`. The elapsed time is (i − j) whole bars
 * plus `at`'s offset inside bar j, so on a 24/7 series (one bar every
 * `barMs`) this is exactly `closeTime[i] − at ≤ windowBars × barMs`, the
 * calendar rule it replaces.
 */
export function withinChartBars(closeTime: ArrayLike<number>, i: number, j: number, at: number,
  windowBars: number, barMs: number): boolean {
  return (i - j) * barMs + (closeTime[j]! - at) <= windowBars * barMs;
}

export function computeSignals(feeds: FeedStore, symbol: string, chartTf: Interval, p: MsbSrParams): MsbSrSignals {
  const chart = feeds.get(symbol, chartTf);
  const n = chart.length;
  const ms = marketStructure(chart.open, chart.high, chart.low, chart.close, p.zigzag_len, p.fib_factor);

  const msbUp = new Array<boolean>(n).fill(false);
  const msbLevel = new Array<number>(n).fill(NaN);
  if (p.entry_mode === "early") {
    let firedFor = NaN;
    for (let i = 1; i < n; i++) {
      if (ms.market[i - 1] !== -1) { firedFor = NaN; continue; }
      const h = ms.lastHigh[i]!, l = ms.lastLow[i]!;
      if (!Number.isFinite(h) || !Number.isFinite(l) || h === firedFor) continue;
      if (chart.close[i]! > h + Math.abs(h - l) * p.fib_factor) { msbUp[i] = true; msbLevel[i] = h; firedFor = h; }
    }
  } else {
    for (let i = 1; i < n; i++) msbUp[i] = ms.market[i] === 1 && ms.market[i - 1] === -1;
    for (const b of ms.breaks) if (b.direction === 1) msbLevel[b.index] = b.price;
  }

  const hlc3 = chart.close.map((c, i) => (chart.high[i]! + chart.low[i]! + c) / 3);

  // Validated-support tests from every enabled timeframe, mapped to chart bars.
  const srTest = new Array<number>(n).fill(NaN);
  const srNow = new Array<number>(n).fill(NaN);
  if (p.entry_type === "sr" || p.entry_type === "support") {
    const events: { at: number; price: number }[] = [];
    const tfs: Interval[] = [];
    if (p.sr_use_15m) tfs.push(chartTf);
    if (p.sr_use_1h && feeds.has(symbol, "1h")) tfs.push("1h");
    if (p.sr_use_4h && feeds.has(symbol, "4h")) tfs.push("4h");
    for (const tf of new Set(tfs)) events.push(...supportTests(feeds.get(symbol, tf), p));
    events.sort((a, b) => a.at - b.at);
    const barMs = INTERVAL_MS[chartTf];
    let k = -1;
    let j = 0;
    for (let i = 0; i < n; i++) {
      const now = chart.closeTime[i]!;
      while (k + 1 < events.length && events[k + 1]!.at <= now) k++;
      if (k < 0) continue;
      while (chart.closeTime[j]! < events[k]!.at) j++;
      if (withinChartBars(chart.closeTime, i, j, events[k]!.at, p.sr_window_bars, barMs)) srTest[i] = events[k]!.price;
    }
    // Tests that completed within this bar: the highest such support is the
    // one price is sitting on.
    let e = 0;
    for (let i = 0; i < n; i++) {
      const lo = i > 0 ? chart.closeTime[i - 1]! : -Infinity, hi = chart.closeTime[i]!;
      while (e < events.length && events[e]!.at <= lo) e++;
      for (let q = e; q < events.length && events[q]!.at <= hi; q++) {
        if (!(srNow[i]! >= events[q]!.price)) srNow[i] = events[q]!.price;
      }
    }
  }

  return {
    msbUp,
    msbLevel,
    swingLow: ms.lastLow,
    vwap: vwap(hlc3, chart.volume, utcSessionStarts(chart.time)),
    emaFast: ema(chart.close, p.ema_fast),
    emaRegime: ema(chart.close, p.ema_regime),
    atr: atr(chart.high, chart.low, chart.close, p.sl_atr_len),
    pivots: dailyFibPivots(chart),
    srTest,
    srNow,
  };
}

/** Targets and stop for an entry at `px` on bar `i`. Null when no valid stop exists. */
export function planTrade(sig: MsbSrSignals, i: number, px: number, msbLevel: number, swingLow: number, p: MsbSrParams, support = NaN):
  { tp1: number; tp2: number; tp1Size: number; stop: number; above200: boolean } | null {
  const above200 = px > sig.emaRegime[i]!;
  const tp1Pct = above200 ? p.tp1_pct_above : p.tp1_pct_below;
  const tp2Pct = above200 ? p.tp2_pct_above : p.tp2_pct_below;
  const tp1Size = above200 ? p.tp1_size_above : p.tp1_size_below;
  const pct1 = px * (1 + tp1Pct / 100);
  const pct2 = px * (1 + tp2Pct / 100);
  const levels = sig.pivots[i] ?? [];
  const above = levels.filter((v) => v > px * (1 + p.pivot_min_gap_pct / 100));
  const below = levels.filter((v) => v < px).reverse();

  let tp1 = pct1, tp2 = pct2;
  if (p.tp_mode === "pivot") {
    tp1 = above[0] ?? pct1;
    tp2 = above[1] ?? Math.max(pct2, tp1);
  } else if (p.tp_mode === "nearest") {
    tp1 = Math.min(pct1, above[0] ?? Infinity);
    const nextPivot = above.find((v) => v > tp1);
    tp2 = Math.min(pct2, nextPivot ?? Infinity);
  }
  if (!(tp2 > tp1)) tp2 = tp1 * (1 + 0.005);

  const buf = 1 - p.sl_buffer_pct / 100;
  const a = sig.atr[i]!;
  let stop = NaN;
  switch (p.sl_mode) {
    case "vwap": stop = sig.vwap[i]! * buf; break;
    case "ema50": stop = sig.emaFast[i]! * buf; break;
    case "lower": stop = Math.min(sig.vwap[i]!, sig.emaFast[i]!) * buf; break;
    case "pivot": stop = below[0] !== undefined ? below[0] * buf : NaN; break;
    case "swing": stop = swingLow * buf; break;
    case "msb_atr": stop = msbLevel - p.sl_atr_mult * a; break;
    case "atr": stop = px - p.sl_atr_dist * a; break;
    case "support": stop = support * buf; break;
    case "support_atr": stop = support - p.sl_atr_mult * a; break;
  }
  if (!(Number.isFinite(stop) && stop > 0 && stop < px)) return null;
  return { tp1, tp2, tp1Size, stop, above200 };
}

export interface RunResult {
  broker: Broker;
  equityCurve: EquityPoint[];
  barsProcessed: number;
  /** Entries that were planned below / above the 200 EMA. */
  regimeCounts: { below: number; above: number };
}

const EXIT_REASONS = { tp: { TP1: "TP1", TP2: "TP2" } as Record<string, string>, sl: "SL" };

export function runBars(
  feeds: FeedStore,
  symbol: string,
  chartTf: Interval,
  p: MsbSrParams,
  brokerOpts: BrokerOptions,
  range: { startMs: number; endMs: number },
  signals?: MsbSrSignals,
): RunResult {
  const chart = feeds.get(symbol, chartTf);
  const sig = signals ?? memoSignals("msb_sr", feeds, symbol, chartTf, p, computeSignals);
  const broker = new Broker(brokerOpts);

  let armedUntil = -1, armLevel = NaN, armSwing = NaN, armed = false, signalBar = -1, signalSupport = NaN;
  let plan: ReturnType<typeof planTrade> = null;
  let refPrice = NaN, entryQty = NaN, tp1Done = false, prevEndPos = 0, seenClosed = 0;
  const regimeCounts = { below: 0, above: 0 };

  const equityCurve: EquityPoint[] = [];
  let equityPeak = brokerOpts.initialCapital;
  const startIdx = chart.time.findIndex((t) => t >= range.startMs);
  if (startIdx < 0) throw new Error("no chart bars in the requested range");
  let barsProcessed = 0;
  const plannedQty = (px: number): number => {
    const pct = brokerOpts.qtyPctEquity ?? 0;
    return px > 0 ? (pct > 0 ? broker.equityAt(px) * (pct / 100) : brokerOpts.qtyCash) / px : 0;
  };

  for (let i = startIdx; i < chart.length; i++) {
    if (chart.time[i]! > range.endMs) break;
    barsProcessed++;
    const close = chart.close[i]!;

    broker.processOpen(chart, i);
    broker.processIntrabar(chart, i, EXIT_REASONS);
    const pos = broker.positionQty;

    if (pos > 0 && prevEndPos <= 0 && plan) {
      // Filled at this bar's open: plan again from the real fill price with the
      // signal bar's levels. If the fill gapped through the stop, keep the old plan.
      const fill = broker.avgPrice;
      plan = planTrade(sig, signalBar, fill, armLevel, armSwing, p, signalSupport) ?? plan;
      refPrice = fill;
      entryQty = pos;
      tp1Done = false;
    }
    for (; seenClosed < broker.closed.length; seenClosed++) {
      if (broker.closed[seenClosed]!.exitReason === "TP1") tp1Done = true;
    }

    let longSignal = false;
    const enter = (pl: NonNullable<ReturnType<typeof planTrade>>, why: string): void => {
      plan = pl;
      refPrice = close;
      signalBar = i;
      entryQty = NaN;
      tp1Done = false;
      if (pl.above200) regimeCounts.above++; else regimeCounts.below++;
      broker.queueEntry(why);
      longSignal = true;
    };

    // "support": buy the validated test itself.
    if (p.entry_type === "support" && pos === 0 && Number.isFinite(sig.srNow[i]!)) {
      const ok = p.support_confirm === "none" ? true
        : p.support_confirm === "bullish" ? close > chart.open[i]!
        : close > sig.vwap[i]!;
      if (ok) {
        const pl = planTrade(sig, i, close, NaN, sig.swingLow[i]!, p, sig.srNow[i]!);
        if (pl) { signalSupport = sig.srNow[i]!; enter(pl, "support"); }
      }
    }

    // Arm on a break (with a recent validated support test in "sr" mode).
    if (p.entry_type !== "support" && sig.msbUp[i]! && (p.entry_type === "msb" || Number.isFinite(sig.srTest[i]!))) {
      armedUntil = i + p.arm_bars - 1;
      armLevel = sig.msbLevel[i]!;
      armSwing = sig.swingLow[i]!;
      armed = true;
    }
    if (pos === 0 && !longSignal && armed && i <= armedUntil && close > sig.vwap[i]! && close > sig.emaFast[i]!) {
      const pl = planTrade(sig, i, close, armLevel, armSwing, p);
      armed = false;   // one entry per break, taken or skipped
      if (pl) { signalSupport = NaN; enter(pl, "MSB"); }
    }
    if (i > armedUntil) armed = false;

    if ((pos > 0 || longSignal) && plan) {
      const stop = tp1Done && p.be_after_tp1 ? Math.max(plan.stop, refPrice) : plan.stop;
      const base = Number.isFinite(entryQty) ? entryQty : plannedQty(close);
      if (!tp1Done && base > 0) {
        broker.setExitLeg("TP1", plan.tp1Size >= 100 ? null : base * (plan.tp1Size / 100), plan.tp1, stop, i);
      }
      if (plan.tp1Size < 100) broker.setExitLeg("TP2", null, plan.tp2, stop, i);
    }

    if (broker.positionQty === 0 && !longSignal) {
      plan = null; refPrice = NaN; entryQty = NaN; tp1Done = false;
    }
    prevEndPos = broker.positionQty;
    broker.processClose(chart, i);

    const equity = broker.equityAt(close);
    const lowEquity = broker.equityAt(chart.low[i]!);
    if (equity > equityPeak) equityPeak = equity;
    equityCurve.push({
      t: chart.time[i]!,
      equity,
      drawdownPct: equityPeak > 0 ? ((equityPeak - Math.min(equity, lowEquity)) / equityPeak) * 100 : 0,
      low: lowEquity,
    });
  }

  let cum = 0;
  for (const trade of broker.closed) { cum += trade.pnl ?? 0; trade.cumProfit = cum; }
  return { broker, equityCurve, barsProcessed, regimeCounts };
}

export const msbSrModule = {
  key: "msb_sr",
  name: "MSB + VWAP + pivots",
  defaultParams: MSB_SR_STRATEGY_PARAMS,
  resolveParams,
  requiredFeeds,
  warmupMs: (need: { interval: Interval; warmupBars: number }): number =>
    need.warmupBars * INTERVAL_MS[need.interval],
  runBars,
};

