/**
 * RESBT-01: the market choice on the Backtest and Optimize forms, as pure
 * functions (the component is `components/research/MarketPicker.tsx`).
 *
 * The forms offered only the Binance pairs in the symbols table, so from a
 * server Binance refuses (HTTP 451) every choice failed. A run may now be on
 * any crypto spot market the chart can show; the backend reads it through the
 * canonical candle service and refuses anything else before a read.
 *
 * RESBT-02: U.S. stocks/ETFs (Alpaca) and OANDA FX run too; `marketNote`
 * says in a line what is different about them.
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
  if (!parts) return null;
  // RESBT-03: a commodity runs only on OANDA, whose metals carry their trading hours.
  if (parts.type === "commodity" && parts.venue !== "OANDA") {
    return `Backtests run on ${BACKTEST_MARKETS}; ${marketLabel(symbol)} is a commodity, and only OANDA metals `
      + "come with the trading hours a backtest needs here.";
  }
  if (RUNNABLE.has(parts.type)) return null;
  return `Backtests run on ${BACKTEST_MARKETS}; ${marketLabel(symbol)} is ${CLASS_WORDS[parts.type] ?? "not one of them"}.`;
}

const BACKTEST_MARKETS = "crypto spot markets, U.S. stocks and ETFs, and OANDA FX and metals";
const RUNNABLE = new Set(["spot", "stock", "etf", "fx_pair", "commodity"]);

/**
 * What is different about running on this market, in one line, or null for
 * crypto. No margin or leverage is simulated on any market.
 */
export function marketNote(symbol: string): string | null {
  const parts = canonicalDisplayParts(symbol);
  if (parts?.type === "stock" || parts?.type === "etf") {
    return "Regular hours only, split-adjusted Alpaca (IEX) prices, no commission. Cash account: no margin, no shorting.";
  }
  if (parts?.type === "fx_pair") {
    const quote = symbol.split(":")[5] ?? "the quote currency";
    return `OANDA mid prices; each buy pays the ask and each sell the bid. Amounts are in ${quote}. `
      + "No margin, leverage or overnight financing is simulated.";
  }
  if (parts?.type === "commodity" && parts.venue === "OANDA") {
    return `OANDA mid prices on OANDA's metals hours (Sun 18:00 – Fri 17:00 New York, closed 17:00–18:00 daily); `
      + `each buy pays the ask and each sell the bid, in whole units. Amounts are in ${parts.quote}. `
      + "No margin, leverage or overnight financing is simulated.";
  }
  return null;
}

/**
 * Review L2: the currency a run's capital and order size are in, when it is
 * not a dollar (USD, USDT, USDC): OANDA USD/JPY → "JPY". Null otherwise, and
 * for a Binance ticker.
 */
export function amountCurrency(symbol: string): string | null {
  const quote = canonicalDisplayParts(symbol)?.quote ?? null;
  return quote && !["USD", "USDT", "USDC"].includes(quote) ? quote : null;
}

/** The venue's default taker fee, when the backend has one on file. */
export function venueFee(symbol: string, markets: Pick<ResearchMarkets, "fees"> | null): VenueFeeDefault | null {
  return markets?.fees[marketVenue(symbol)] ?? null;
}

/**
 * The commission a run will be charged, and whose figure it is — the sentence
 * under the commission field (review F4).
 *
 * The forms send a commission only when the reader typed one. Otherwise the
 * server applies the venue's default when the run is queued, so a Coinbase
 * run is never charged Binance's fee because the market list had not
 * answered yet (or never did).
 */
export function chargedFee(symbol: string, edited: boolean, commissionPct: number,
  markets: Pick<ResearchMarkets, "fees"> | null): { pct: number | null; note: string } {
  const venue = canonicalDisplayParts(symbol) ? displayVenue(symbol) ?? marketVenue(symbol) : "Binance";
  const fee = venueFee(symbol, markets);
  if (edited) {
    return { pct: commissionPct, note: `Charged: ${commissionPct}% per fill, your figure.`
      + (fee ? ` ${venue}'s default is ${fee.takerPct}% (${fee.basis}).` : "") };
  }
  if (fee) return { pct: fee.takerPct, note: `Charged: ${fee.takerPct}% per fill, ${venue}'s default (${fee.basis}).` };
  if (markets) return { pct: null, note: `No default fee is on file for ${venue}. Enter the commission ${venue} charges you.` };
  return { pct: null, note: `Charged: ${venue}'s default fee, set by the server when the run is queued.` };
}
