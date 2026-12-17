/**
 * OWNER17 AL-01: closed bars for an alert on a non-Binance market, and what
 * the runner last found when it looked.
 *
 * The bars come from `readSpotFeed`, the canonical backtest's reader over the
 * same candle service the chart draws from: closed bars only (no forming bar,
 * no lookahead), exact provider and interval, folded buckets refused when a
 * venue left them short, and for markets that close the session rules —
 * U.S. stocks and ETFs on raw prices in the regular session (the alert
 * contract `assertEquityPricePurpose` states), OANDA on its trading week.
 *
 * Whether a bar is fresh enough to act on is decided here too, so the rule
 * that keeps a stale bar from firing has one home and one test.
 */
import type { ProviderRegistry } from "../market/registry";
import { assertEquityPricePurpose } from "../market/usEquities";
import { readSpotFeed, resolveSpotMarket, type ResolvedSpotMarket } from "../engine/marketSource";
import { INTERVAL_MS, type Candle, type Interval } from "../types/market";
import { ALERT_HISTORY_BARS } from "../types/maAlerts";

export interface AlertFeedRead {
  /** Closed bars, oldest first, at most `bars` of them. */
  bars: Candle[];
  market: ResolvedSpotMarket;
  /** How long after a bar closes the provider serves it here (Alpaca IEX: 15 minutes). */
  embargoMs: number;
}

export type ReadAlertFeed = (registry: ProviderRegistry, canonicalId: string, interval: Interval,
  options: { endMs: number; nowMs: number; bars?: number }) => Promise<AlertFeedRead>;

/** Closed bars of `interval` that had closed by `min(endMs, nowMs)`, through the shared market layer. */
export const readAlertFeed: ReadAlertFeed = async (registry, canonicalId, interval, options) => {
  const market = await resolveSpotMarket(registry, canonicalId);
  const ms = INTERVAL_MS[interval];
  const count = Math.max(1, Math.min(options.bars ?? ALERT_HISTORY_BARS, ALERT_HISTORY_BARS));
  const end = Math.min(options.endMs, options.nowMs);
  let candles: Candle[];
  if (market.kind === "crypto") {
    ({ candles } = await readSpotFeed(registry, market, {
      interval, fromMs: end - (count + 1) * ms, startMs: end - 2 * ms, endMs: end, nowMs: options.nowMs,
    }));
  } else {
    if (market.kind === "equity") assertEquityPricePurpose("raw", "alert", "regular");
    ({ candles } = await readSpotFeed(registry, market, {
      interval, fromMs: end, startMs: end, endMs: end, nowMs: options.nowMs, warmupBars: count,
      equityAdjustment: "raw",
    }));
  }
  const embargoMs = (market.instrument.equity?.marketData.historicalEmbargoSeconds ?? 0) * 1000;
  return { bars: candles.slice(-count), market, embargoMs };
};

/** Between two reads of one feed while waiting for its next bar. */
export function pollEveryMs(interval: Interval): number {
  return Math.min(Math.max(Math.floor(INTERVAL_MS[interval] / 6), 10_000), 120_000);
}

/** After a bar's period ends, before the venue is asked for it (a just-closed candle can still be revised). */
export const SETTLE_MS = 5_000;
const LAG_SLACK_MS = 60_000;

/**
 * The longest a closed bar may have been closed and still be acted on: the
 * provider's own publication delay, two polls, and a minute. A bar older than
 * this is not evaluated at all — an alert fires on the bar that has just
 * closed, never on one found late.
 */
export function maxBarLagMs(interval: Interval, embargoMs: number): number {
  return embargoMs + 2 * pollEveryMs(interval) + LAG_SLACK_MS;
}

export type BarVerdict = "fresh" | "stale" | "seen" | "none";

/** What the newest closed bar of a read is to the runner. */
export function newestBarVerdict(bars: readonly Candle[], lastEvaluatedOpen: number | null, nowMs: number,
  interval: Interval, embargoMs: number): BarVerdict {
  const newest = bars.at(-1);
  if (!newest) return "none";
  if (lastEvaluatedOpen !== null && newest.openTime <= lastEvaluatedOpen) return "seen";
  return nowMs - (newest.closeTime + 1) > maxBarLagMs(interval, embargoMs) ? "stale" : "fresh";
}

// ── What the runner last found, per feed ───────────────────────────────────

export interface AlertFeedStatus {
  /**
   * `evaluating`: the last bar that closed was read and evaluated.
   * `paused`: no bar recent enough to act on (closed market, no trades, or a
   * late feed); nothing fires until one arrives.
   * `unavailable`: the market could not be read; nothing is evaluated.
   */
  state: "evaluating" | "paused" | "unavailable";
  /** One sentence for the reader. Never a provider's own error text. */
  message: string;
  /** The provider's or engine's own words, for a tooltip; may be null. */
  detail: string | null;
  checkedAt: string;
  /** Open time of the newest closed bar seen, ISO. */
  lastBarTime: string | null;
}

const statuses = new Map<string, AlertFeedStatus>();
const statusKey = (symbol: string, timeframe: string): string => `${symbol.toUpperCase()}|${timeframe}`;

export function setAlertFeedStatus(symbol: string, timeframe: string, status: AlertFeedStatus): void {
  statuses.set(statusKey(symbol, timeframe), status);
}

export function clearAlertFeedStatus(symbol: string, timeframe: string): void {
  statuses.delete(statusKey(symbol, timeframe));
}

/** What the runner last found for this feed, or null if it has not looked (or the runner is off). */
export function alertFeedStatus(symbol: string, timeframe: string): AlertFeedStatus | null {
  return statuses.get(statusKey(symbol, timeframe)) ?? null;
}

/** Test hook. */
export function forgetAlertFeedStatuses(): void { statuses.clear(); }

/** "14:05 UTC" or "Fri 20:00 UTC" — when a bar closed, in a sentence. */
export function utcWhen(ms: number, nowMs: number): string {
  const d = new Date(ms);
  const hm = d.toISOString().slice(11, 16);
  if (nowMs - ms < 20 * 3_600_000) return `${hm} UTC`;
  return `${d.toUTCString().slice(0, 3)} ${d.toISOString().slice(0, 10)} ${hm} UTC`;
}
