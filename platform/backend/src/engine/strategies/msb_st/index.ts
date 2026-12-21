/**
 * MSB + higher-timeframe Supertrend (`msb_st`), long only, spot.
 *
 * Entry: the chart's market structure breaks bullish (EmreKb's "Market
 *   Structure Break & Order Block", ported as `marketStructure` in ta/core.ts;
 *   the same function the chart and the msb alert use) while the Supertrend on
 *   `st_tf` (4h by default) is green. The order is placed at the signal bar's
 *   close and fills at the next bar's open.
 *
 * Stop: the `sl_ema_len` EMA (50) of the chart, less `sl_buffer_pct`.
 *   `sl_mode = "stop"`  — a stop order that follows the EMA every bar.
 *   `sl_mode = "close"` — exit at market once a chart bar CLOSES below it.
 *   `sl_mode = "ema_atr"` — a stop order at EMA − `sl_atr_mult` × ATR, following
 *                         the EMA every bar (a wider version of "stop").
 *   `sl_mode = "msb_line"` — a FIXED stop at the broken structure level (the
 *                         MSB line) − `sl_atr_mult` × ATR, set on the signal bar.
 *   `sl_mode = "pct"`     — a fixed stop `sl_pct`% below the entry.
 *   A signal whose close is already at or below that level is skipped: there
 *   is no stop below price to place.
 *
 * TP1: `tp1_size`% (50) of the original quantity at +`tp1_pct`% (2.5) from
 *   the fill price.
 * TP2: the rest runs until a chart bar closes below the `trail_ema_len` EMA
 *   (21). With `trail_after_tp1` (default) the 21 EMA only applies once TP1 has
 *   been taken; before that, only the 50 EMA stop can end the trade.
 *
 * With `entry_above_ema`, the signal bar must also close above the 50 EMA.
 *
 * Only one position at a time; a new break while in a trade is ignored.
 */
import { memoSignals } from "../../signalMemo";
import type { Interval } from "../../../types/market";
import { INTERVAL_MS } from "../../../types/market";
import type { StrategyParams } from "../../../types/strategy";
import type { EquityPoint } from "../../../types/backtest";
import { Broker, BrokerOptions } from "../../broker";
import { buildMergeIndex, FeedStore, mergeValues, pineTfToInterval, type Bars } from "../../mtf";
import { MSB_ST_DEFAULTS, resolveParams, requiredFeeds, type MsbStParams } from "./params";
import { atr, ema, marketStructure, supertrend } from "../../../ta/core";

export { MSB_ST_DEFAULTS, MSB_ST_PRESETS, resolveParams, requiredFeeds } from "./params";
export type { MsbStParams, FeedNeed } from "./params";

export interface MsbStSignals {
  /** True on the bar the market flips from bearish to bullish. */
  msbUp: boolean[];
  /** Higher-timeframe Supertrend side seen by each chart bar (+1/-1/NaN). */
  stTrend: number[];
  slEma: number[];
  /** The EMA lengths these arrays were built with, so a reuse can check them. */
  slEmaLen: number;
  trailEmaLen: number;
  /** The broken level (the MSB line) on the bar of a bullish break, else NaN. */
  msbLevel: number[];
  atr: number[];
  trailEma: number[];
}

export function computeSignals(feeds: FeedStore, symbol: string, chartTf: Interval, p: MsbStParams): MsbStSignals {
  const chart = feeds.get(symbol, chartTf);
  const ms = marketStructure(chart.open, chart.high, chart.low, chart.close, p.zigzag_len, p.fib_factor);
  const n = chart.length;
  const msbUp = new Array<boolean>(n).fill(false);
  const msbLevel = new Array<number>(n).fill(NaN);
  if (p.entry_mode === "early") {
    // While the market is bearish, the flip needs a new high above
    // lastHigh + |lastHigh − lastLow| × fib; a CLOSE above that is the cross.
    let firedFor = NaN;
    for (let i = 1; i < n; i++) {
      if (ms.market[i - 1] !== -1) { firedFor = NaN; continue; }
      const h = ms.lastHigh[i]!, l = ms.lastLow[i]!;
      if (!Number.isFinite(h) || !Number.isFinite(l) || h === firedFor) continue;
      if (chart.close[i]! > h + Math.abs(h - l) * p.fib_factor) {
        msbUp[i] = true;
        msbLevel[i] = h;
        firedFor = h;
      }
    }
  } else {
    for (let i = 1; i < n; i++) msbUp[i] = ms.market[i] === 1 && ms.market[i - 1] === -1;
    for (const b of ms.breaks) if (b.direction === 1) msbLevel[b.index] = b.price;
  }

  const htf = pineTfToInterval(String(p.st_tf), chartTf);
  const stBars = feeds.get(symbol, htf);
  const st = supertrend(stBars.high, stBars.low, stBars.close, p.st_period, p.st_mult, p.st_change_atr);
  // lookahead_off: a chart bar only sees a 4h bar that has already closed.
  const stTrend = htf === chartTf ? st.trend
    : p.st_live ? liveHtfTrend(chart, stBars, st)
    : mergeValues(buildMergeIndex(chart, stBars), st.trend);

  return {
    msbUp,
    stTrend,
    slEma: ema(chart.close, p.sl_ema_len),
    slEmaLen: p.sl_ema_len,
    trailEmaLen: p.trail_ema_len,
    msbLevel,
    atr: atr(chart.high, chart.low, chart.close, p.sl_atr_len),
    trailEma: ema(chart.close, p.trail_ema_len),
  };
}

/**
 * Supertrend side as of each chart bar's close, using the higher-timeframe
 * candle that is still forming. The side flips when that candle's close —
 * the chart close so far — crosses the previous candle's band, so only the
 * last CLOSED candle's bands are needed. Once the candle has closed this
 * equals the closed-bar value.
 */
function liveHtfTrend(
  chart: Bars,
  htf: Bars,
  st: { trend: number[]; up: number[]; dn: number[] },
): number[] {
  const out = new Array<number>(chart.length).fill(NaN);
  let j = 0;
  for (let i = 0; i < chart.length; i++) {
    const t = chart.time[i]!;
    while (j + 1 < htf.length && htf.time[j + 1]! <= t) j++;
    if (htf.time[j]! > t || t > htf.closeTime[j]!) continue;   // no HTF candle covers this bar
    if (chart.closeTime[i]! >= htf.closeTime[j]!) { out[i] = st.trend[j]!; continue; }
    if (j === 0) continue;
    const up1 = st.up[j - 1]!, dn1 = st.dn[j - 1]!, prevTrend = st.trend[j - 1]!;
    if (![up1, dn1, prevTrend].every(Number.isFinite)) continue;
    const close = chart.close[i]!;
    out[i] = prevTrend === -1 && close > dn1 ? 1 : prevTrend === 1 && close < up1 ? -1 : prevTrend;
  }
  return out;
}

export interface RunResult {
  broker: Broker;
  equityCurve: EquityPoint[];
  barsProcessed: number;
}

const EXIT_REASONS = { tp: { TP1: "TP1", RUN: "TP" } as Record<string, string>, sl: "SL" };

export function runBars(
  feeds: FeedStore,
  symbol: string,
  chartTf: Interval,
  p: MsbStParams,
  brokerOpts: BrokerOptions,
  range: { startMs: number; endMs: number },
  /** Precomputed signals for these feeds and entry inputs (research loops). */
  signals?: MsbStSignals,
): RunResult {
  const chart = feeds.get(symbol, chartTf);
  let sig = signals ?? memoSignals("msb_st", feeds, symbol, chartTf, p, computeSignals);
  // Reused signals carry exit EMAs for their own lengths; rebuild any that differ.
  if (sig.trailEmaLen !== p.trail_ema_len) sig = { ...sig, trailEma: ema(chart.close, p.trail_ema_len), trailEmaLen: p.trail_ema_len };
  if (sig.slEmaLen !== p.sl_ema_len) sig = { ...sig, slEma: ema(chart.close, p.sl_ema_len), slEmaLen: p.sl_ema_len };
  const broker = new Broker(brokerOpts);

  let fixedStop = NaN;     // msb_line / pct: set at entry, kept for the trade
  let refPrice = NaN;      // signal close until filled, then the fill price
  let entryQty = NaN;
  let tp1Done = false;
  let prevEndPos = 0;
  let seenClosed = 0;

  const plannedQty = (px: number): number => {
    const pct = brokerOpts.qtyPctEquity ?? 0;
    const cash = pct > 0 ? broker.equityAt(px) * (pct / 100) : brokerOpts.qtyCash;
    return px > 0 ? cash / px : 0;
  };

  const equityCurve: EquityPoint[] = [];
  let equityPeak = brokerOpts.initialCapital;
  const startIdx = chart.time.findIndex((t) => t >= range.startMs);
  if (startIdx < 0) throw new Error("no chart bars in the requested range");
  let barsProcessed = 0;

  for (let i = startIdx; i < chart.length; i++) {
    if (chart.time[i]! > range.endMs) break;
    barsProcessed++;
    const close = chart.close[i]!;
    const low = chart.low[i]!;

    broker.processOpen(chart, i);
    broker.processIntrabar(chart, i, EXIT_REASONS);
    const pos = broker.positionQty;

    if (pos > 0 && prevEndPos <= 0) {
      // Filled at this bar's open: targets are measured from the real fill.
      refPrice = broker.avgPrice;
      entryQty = pos;
      if (p.sl_mode === "pct") fixedStop = refPrice * (1 - p.sl_pct / 100);
      tp1Done = false;
    }
    // TP1 is done when the broker actually filled it, not when price merely
    // touched a level computed here.
    for (; seenClosed < broker.closed.length; seenClosed++) {
      if (broker.closed[seenClosed]!.exitReason === "TP1") tp1Done = true;
    }

    const atrNow = sig.atr[i]!;
    const slLevel =
      p.sl_mode === "pct"
        ? (pos > 0 ? fixedStop : close * (1 - p.sl_pct / 100))
      : p.sl_mode === "msb_line"
        ? (pos > 0 ? fixedStop : sig.msbLevel[i]! - p.sl_atr_mult * atrNow)
        : p.sl_mode === "ema_atr"
          ? sig.slEma[i]! - p.sl_atr_mult * atrNow
          : sig.slEma[i]! * (1 - p.sl_buffer_pct / 100);
    const slKnown = Number.isFinite(slLevel) && slLevel > 0;

    const longSignal =
      pos === 0 && sig.msbUp[i]! && sig.stTrend[i] === 1 && slKnown && close > slLevel &&
      (!p.entry_above_ema || close > sig.slEma[i]!) &&
      Number.isFinite(sig.trailEma[i]!);

    let closeNow = false;
    if (pos > 0) {
      const slClose = p.sl_mode === "close" && slKnown && close < slLevel;
      const trailActive = !p.trail_after_tp1 || tp1Done;
      const trailClose = trailActive && close < sig.trailEma[i]!;
      if (slClose || trailClose) {
        closeNow = true;
        broker.queueClose(slClose ? `SL ${p.sl_ema_len} EMA close` : `TP2 ${p.trail_ema_len} EMA`);
      }
    }

    if (longSignal) {
      fixedStop = slLevel;
      refPrice = close;
      entryQty = NaN;
      tp1Done = false;
      broker.queueEntry("MSB");
    }

    if ((pos > 0 || longSignal) && !closeNow) {
      const stop = p.sl_mode !== "close" && slKnown ? slLevel : 0;
      /*
       * On the signal bar the fill quantity is not known yet, so TP1 is sized
       * from what the broker will spend at this close; the fill bar replaces it
       * with the exact quantity. The leg must exist from the signal bar so it
       * is already working on the fill bar, as a bracket order would be.
       */
      const base = Number.isFinite(entryQty) ? entryQty : plannedQty(close);
      const tp1Target = refPrice * (1 + p.tp1_pct / 100);
      if (!tp1Done && base > 0) {
        // All out: sell whatever is held, so an estimated size cannot leave a remainder.
        broker.setExitLeg("TP1", p.tp1_size >= 100 ? null : base * (p.tp1_size / 100), tp1Target, stop, i);
      }
      broker.setExitLeg("RUN", null, Number.POSITIVE_INFINITY, stop, i);
    }

    if (broker.positionQty === 0 && !longSignal) {
      fixedStop = NaN;
      refPrice = NaN;
      entryQty = NaN;
      tp1Done = false;
    }
    prevEndPos = broker.positionQty;
    broker.processClose(chart, i);

    const equity = broker.equityAt(close);
    const lowEquity = broker.equityAt(low);
    if (equity > equityPeak) equityPeak = equity;
    equityCurve.push({
      t: chart.time[i]!,
      equity,
      drawdownPct: equityPeak > 0 ? ((equityPeak - Math.min(equity, lowEquity)) / equityPeak) * 100 : 0,
      low: lowEquity,
    });
  }

  let cum = 0;
  for (const trade of broker.closed) {
    cum += trade.pnl ?? 0;
    trade.cumProfit = cum;
  }
  return { broker, equityCurve, barsProcessed };
}

export const msbStModule = {
  key: "msb_st",
  name: "MSB + 4h Supertrend",
  defaultParams: MSB_ST_DEFAULTS as unknown as StrategyParams,
  resolveParams,
  requiredFeeds,
  warmupMs: (need: { interval: Interval; warmupBars: number }): number =>
    need.warmupBars * INTERVAL_MS[need.interval],
  runBars,
};
