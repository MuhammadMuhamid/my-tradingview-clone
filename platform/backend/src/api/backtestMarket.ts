/**
 * RESBT-01: the market half of a backtest or settings-search request.
 *
 * Shared by `POST /api/backtests` and `/api/optimizer/runs[/preview]` so the
 * two refuse the same things with the same sentences, before anything is
 * queued and — for a stock, FX pair, future or perpetual — before any read.
 *
 *   Binance Spot ticker, or a BINANCE spot canonical id → the ticker, which
 *     must be a registered pair (the existing store path); commission default
 *     `DEFAULT_COMMISSION_PCT`.
 *   Any other crypto spot canonical id → resolved through the registry
 *     catalog (no candle read), stored as the instrument's exact canonical id;
 *     commission default the venue's published taker fee
 *     (`VENUE_DEFAULT_TAKER_FEES`), or the request must state one.
 */
import * as symbols from "../repositories/symbols";
import type { ProviderRegistry } from "../market/registry";
import type { Interval } from "../types/market";
import {
  BacktestMarketError, classifyBacktestMarket, historyProblem, resolveSpotMarket, spotFeedPlan, venueDefaultFee,
  type ResolvedSpotMarket,
} from "../engine/marketSource";

/**
 * Why a canonical run's feeds cannot be read as asked, or null: a setting
 * names a second market (never substituted with the same venue's pair, never
 * read from Binance), a timeframe the venue cannot build exactly, or (review
 * F2) a feed — the chart's or any other a setting reads — whose history on a
 * recent-window venue does not reach back to the run's start. `marginFraction`
 * is the search's warm-up margin (`SEARCH_WARMUP_MARGIN_FRACTION`).
 */
export function spotFeedsProblem(registry: ProviderRegistry, spot: ResolvedSpotMarket, timeframe: Interval,
  feeds: readonly { symbol: string | null; interval: Interval }[],
  history?: { startMs: number; nowMs: number; marginFraction?: number }): string | null {
  const other = feeds.find((feed) => feed.symbol !== null);
  if (other) {
    return `These settings also read ${other.symbol} on Binance (the BTC filter). `
      + `On ${spot.venueLabel} markets, turn the BTC filter off or run on a Binance pair.`;
  }
  try {
    const intervals = [...new Set([timeframe, ...feeds.map((feed) => feed.interval)])];
    for (const interval of intervals) spotFeedPlan(registry, spot, interval);
    if (history) {
      return historyProblem(registry, spot, timeframe, intervals, history.startMs, history.nowMs, history.marginFraction ?? 0);
    }
  } catch (error) {
    if (error instanceof BacktestMarketError) return error.message;
    throw error;
  }
  return null;
}

export type MarketCheck =
  | { ok: true; symbol: string; venueId: string; spot: ResolvedSpotMarket | null; commissionPct: number }
  | { ok: false; code: number; error: string };

/**
 * `commissionPct` is the request's own figure, or undefined; `binanceDefault`
 * is `DEFAULT_COMMISSION_PCT`, passed in so this module states no number.
 */
export async function checkBacktestMarket(registry: ProviderRegistry, input: {
  symbol: unknown; timeframe: Interval; startMs: number; commissionPct: number | undefined; binanceDefault: number;
  /**
   * Every feed the run will read, when known: `symbol` null for the chart's
   * own market, a ticker for a second market a setting names (the BTC filter).
   */
  feeds?: readonly { symbol: string | null; interval: Interval }[]; nowMs?: number;
  /** A search's warm-up margin inside a recent-history window; 0 for a single run. */
  marginFraction?: number;
}): Promise<MarketCheck> {
  if (typeof input.symbol !== "string" || !input.symbol.trim()) return { ok: false, code: 400, error: "Choose a market." };
  const classified = classifyBacktestMarket(input.symbol);
  if (!classified.ok) return { ok: false, code: 422, error: classified.error };
  const market = classified.market;
  if (market.kind === "binance") {
    if (!(await symbols.getSymbol(market.ticker))) return { ok: false, code: 404, error: `unknown symbol: ${market.ticker}` };
    return { ok: true, symbol: market.ticker, venueId: "BINANCE", spot: null,
      commissionPct: input.commissionPct ?? input.binanceDefault };
  }
  let spot: ResolvedSpotMarket;
  try {
    spot = await resolveSpotMarket(registry, market.canonicalId);
    // Every feed's history, the chart's included: a recent-window venue cannot simulate dates before it.
    const problem = spotFeedsProblem(registry, spot, input.timeframe, input.feeds ?? [], Number.isFinite(input.startMs)
      ? { startMs: input.startMs, nowMs: input.nowMs ?? Date.now(), marginFraction: input.marginFraction } : undefined);
    if (problem) return { ok: false, code: 422, error: problem };
  } catch (error) {
    if (error instanceof BacktestMarketError) return { ok: false, code: error.statusCode, error: error.message };
    throw error;
  }
  const fee = venueDefaultFee(spot.venueId);
  if (input.commissionPct === undefined && !fee) {
    return { ok: false, code: 400, error: `No default fee is on file for ${spot.venueLabel}. `
      + `Enter the commission ${spot.venueLabel} charges you per fill.` };
  }
  return { ok: true, symbol: spot.canonicalId, venueId: spot.venueId, spot,
    commissionPct: input.commissionPct ?? fee!.takerPct };
}
