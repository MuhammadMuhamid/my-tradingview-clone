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
import { INTERVAL_MS, type Interval } from "../types/market";
import {
  BacktestMarketError, classifyBacktestMarket, oldestReachableMs, resolveSpotMarket, spotFeedPlan, venueDefaultFee,
  type ResolvedSpotMarket,
} from "../engine/marketSource";

/**
 * Why a canonical run's feeds cannot be read as asked, or null: a setting
 * names a second market (never substituted with the same venue's pair, never
 * read from Binance), or a timeframe the venue cannot build exactly.
 */
export function spotFeedsProblem(registry: ProviderRegistry, spot: ResolvedSpotMarket, timeframe: Interval,
  feeds: readonly { symbol: string | null; interval: Interval }[]): string | null {
  const other = feeds.find((feed) => feed.symbol !== null);
  if (other) {
    return `These settings also read ${other.symbol} on Binance (the BTC filter). `
      + `On ${spot.venueLabel} markets, turn the BTC filter off or run on a Binance pair.`;
  }
  try {
    for (const interval of new Set([timeframe, ...feeds.map((feed) => feed.interval)])) spotFeedPlan(registry, spot, interval);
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
    const problem = spotFeedsProblem(registry, spot, input.timeframe, input.feeds ?? []);
    if (problem) return { ok: false, code: 422, error: problem };
    // A provider with a recent-history window cannot simulate dates before it.
    const { provider, plan } = spotFeedPlan(registry, spot, input.timeframe);
    const oldest = oldestReachableMs(provider.candles.pagination.maximumBars, INTERVAL_MS[plan.source], input.nowMs ?? Date.now());
    if (oldest !== null && Math.ceil(oldest / plan.ms) * plan.ms > input.startMs) {
      return { ok: false, code: 422, error: `${spot.providerLabel} serves only its most recent `
        + `${provider.candles.pagination.maximumBars!.toLocaleString("en-US")} ${plan.source} bars `
        + `(from ${new Date(Math.ceil(oldest / plan.ms) * plan.ms).toISOString().slice(0, 10)}). `
        + "Choose a later start date or a longer timeframe." };
    }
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
