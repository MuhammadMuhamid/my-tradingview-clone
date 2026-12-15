/**
 * RESBT-01: the market choice on the Backtest and Optimize forms, as pure
 * functions (the component is `components/research/MarketPicker.tsx`).
 *
 * The forms offered only the Binance pairs in the symbols table, so from a
 * server Binance refuses (HTTP 451) every choice failed. A run may now be on
 * any crypto spot market the chart can show; the backend reads it through the
 * canonical candle service and refuses anything else before a read.
 */
import type { ResearchMarkets, VenueFeeDefault } from "./api";
import { canonicalDisplayParts, displayTicker, displayVenue } from "./instrument";

const CLASS_WORDS: Record<string, string> = {
  perpetual: "a perpetual futures contract", future: "a dated futures contract",
  continuous_future: "a continuous futures series", stock: "a stock", etf: "an ETF",
  fx_pair: "an FX pair", commodity: "a commodity", index: "an index",
};

/** The venue a run's market is on: the canonical id's, or Binance for a bare ticker. */
export function marketVenue(symbol: string): string {
  return canonicalDisplayParts(symbol)?.venue ?? "BINANCE";
}

/** The ticker and venue a form shows for a market: `BTCUSD · Coinbase`, `SOLUSDT · Binance`. */
export function marketLabel(symbol: string): string {
  const venue = canonicalDisplayParts(symbol) ? displayVenue(symbol) : "Binance";
  return venue ? `${displayTicker(symbol)} · ${venue}` : displayTicker(symbol);
}

/**
 * Why a market cannot be backtested, said before submitting, or null.
 * The backend refuses the same (`engine/marketSource.ts`); this only saves a
 * round trip and keeps the button honest.
 */
export function marketRefusal(symbol: string): string | null {
  const parts = canonicalDisplayParts(symbol);
  if (!parts || parts.type === "spot") return null;
  return `Backtests run on crypto spot markets; ${marketLabel(symbol)} is ${CLASS_WORDS[parts.type] ?? "not one"}.`;
}

/** The venue's default taker fee, when the backend has one on file. */
export function venueFee(symbol: string, markets: Pick<ResearchMarkets, "fees"> | null): VenueFeeDefault | null {
  return markets?.fees[marketVenue(symbol)] ?? null;
}

/**
 * The sentence under the commission field. Says which venue's fee the figure
 * is, so a Coinbase run is never charged Binance's fee without saying so.
 */
export function feeNote(symbol: string, commissionPct: number, markets: Pick<ResearchMarkets, "fees"> | null): string {
  const venue = canonicalDisplayParts(symbol) ? displayVenue(symbol) ?? marketVenue(symbol) : "Binance";
  const fee = venueFee(symbol, markets);
  if (!fee) {
    return markets ? `No default fee is on file for ${venue}. Enter the commission ${venue} charges you.` : "";
  }
  if (commissionPct === fee.takerPct) return `${venue} default: ${fee.basis}.`;
  return `Your figure. ${venue}'s default is ${fee.takerPct}% (${fee.basis}).`;
}
