/**
 * R22-02: the chart's quote (best bid and ask) and its Buy/Sell routing, as
 * pure rules — no sockets here (`lib/useChartQuote` holds those).
 *
 * ── Where a quote may come from ─────────────────────────────────────────────
 *
 * Only from a feed this installation is already authorised to read, for the
 * EXACT instrument on the chart:
 *
 *   Binance Spot (legacy or canonical) → Binance's public `@bookTicker`
 *       (`lib/useBookQuote`), the same stream the Binance ticket reads;
 *   OANDA FX and metals → the server relay's own `quote` events, carried on
 *       the candle stream the pane already holds (`lib/useCandleHistory`);
 *   other crypto venues → that venue's public ticker stream
 *       (`subscribeCanonicalMarket(kind: "ticker")`, shared with the
 *       watchlist), when its frames carry both a bid and an ask.
 *
 * Never from a candle, a last trade or the crosshair: a spread made from a
 * last price is a number the market never said. U.S. stocks/ETFs stream IEX
 * TRADES only here (no quote subscription), so they have no quote, and the
 * chart says so rather than borrowing one from elsewhere.
 */
import {
  canonicalDisplayParts, isCanonicalInstrumentId, legacyBinanceSpotTicker,
} from "./instrument";
import { sameSymbol } from "./manualTicket";

export interface ChartQuote {
  bid: number;
  ask: number;
  /** Epoch ms the quote is as of: the provider's own time when it sends one, else when it arrived. */
  at: number;
  /** Who quoted it, in words ("Binance", "Coinbase Exchange", "OANDA"). */
  source: string;
}

/** Older than this, a quote is shown with its age and is never called live. */
export const QUOTE_STALE_MS = 30_000;

export type QuoteRoute =
  | { kind: "binance"; ticker: string }
  | { kind: "relay" }
  | { kind: "ticker" }
  | { kind: "none"; reason: string };

/** Which authorised feed (if any) quotes this instrument. */
/**
 * R24: a BARE ticker is a legacy Binance pair only when it is shaped like one —
 * a base followed by a quote asset Binance lists. A bare display ticker such as
 * `AAPL` that reached a quote consumer opened `wss://stream.binance.com/ws/
 * aapl@bookTicker` (refused 451) for a stock; it now has no quote route.
 */
const BINANCE_QUOTE_ASSETS = /^[A-Z0-9]{2,}(USDT|USDC|FDUSD|BUSD|TUSD|DAI|BTC|ETH|BNB|EUR|GBP|TRY|BRL|JPY|AUD)$/;
export function looksLikeBinancePair(ticker: string): boolean {
  return BINANCE_QUOTE_ASSETS.test(String(ticker).trim().toUpperCase());
}

export function quoteRoute(symbol: string): QuoteRoute {
  const binance = legacyBinanceSpotTicker(symbol);
  if (binance && (isCanonicalInstrumentId(symbol) || looksLikeBinancePair(binance))) return { kind: "binance", ticker: binance };
  const parts = canonicalDisplayParts(symbol);
  if (!parts) return { kind: "none", reason: "This market has no quote feed." };
  if (parts.type === "stock" || parts.type === "etf") {
    return { kind: "none", reason: "U.S. stocks and ETFs stream IEX trades only here; no bid/ask feed is connected." };
  }
  if (parts.type === "index" || parts.type === "continuous_future") {
    return { kind: "none", reason: "A reference series is not quoted." };
  }
  if (parts.venue === "OANDA" && (parts.type === "fx_pair" || parts.type === "commodity")) return { kind: "relay" };
  if (parts.type === "spot" || parts.type === "perpetual" || parts.type === "future") {
    // A traditional exchange future (CME…) has no streamed quote in this build.
    if (["CME", "NYMEX", "COMEX", "CBOT"].includes(parts.venue)) {
      return { kind: "none", reason: "No quote feed is connected for this exchange." };
    }
    return { kind: "ticker" };
  }
  return { kind: "none", reason: "No quote feed is connected for this market." };
}

/** Whether the chart may offer a bid/ask readout or lines for this instrument at all. */
export function quoteSupported(symbol: string): boolean {
  return quoteRoute(symbol).kind !== "none";
}

/** A two-sided quote, or null: both sides positive and finite, never crossed. */
export function validQuote(bid: unknown, ask: unknown): { bid: number; ask: number } | null {
  const b = Number(bid), a = Number(ask);
  if (bid === undefined || ask === undefined || bid === null || ask === null) return null;
  if (!Number.isFinite(b) || !Number.isFinite(a) || !(b > 0) || !(a > 0) || a < b) return null;
  return { bid: b, ask: a };
}

/** Whole seconds since the quote's as-of time; a clock ahead of ours counts as now. */
export function quoteAgeSeconds(quote: ChartQuote, now: number): number {
  return Math.max(0, Math.round((now - quote.at) / 1000));
}

export function quoteIsStale(quote: ChartQuote, now: number): boolean {
  return now - quote.at > QUOTE_STALE_MS;
}

const PROVIDER_LABELS: Record<string, string> = {
  "coinbase-spot": "Coinbase Exchange", "kraken-spot": "Kraken", "kraken-derivatives": "Kraken Futures",
  "bybit-spot": "Bybit", "bybit-derivatives": "Bybit", "okx-spot": "OKX", "okx-derivatives": "OKX",
  "kucoin-spot": "KuCoin", "kucoin-derivatives": "KuCoin", "gateio-spot": "Gate.io", "gateio-derivatives": "Gate.io",
  "binance-spot": "Binance", "binance-derivatives": "Binance", "hyperliquid-spot": "Hyperliquid",
  "hyperliquid-perps": "Hyperliquid", "binanceus-spot": "Binance.US",
};

export function providerQuoteLabel(providerId: string): string {
  return PROVIDER_LABELS[providerId] ?? providerId;
}

// ── Buy / Sell: which EXISTING ticket a side opens, and in which mode ───────

export type TradeSide = "BUY" | "SELL";

/** A side chosen on the chart, for the ticket of `symbol`. `seq` makes every click news, even the same side twice. */
export interface TicketSideRequest { side: TradeSide; symbol: string; seq: number }

/**
 * The request a ticket for `ticketSymbol` may apply: only one made for that
 * same instrument. A ticket held on a staged order for another market keeps
 * its own side (and already says why it is not on the chart's market).
 */
/**
 * Whether a side request can never apply and must be DROPPED (review
 * MEDIUM-1): the ticket is held on a staged order for another market. It is
 * not kept for later — clearing that order must not flip a side nobody chose
 * at that moment.
 */
export function sideRequestBlocked(request: TicketSideRequest,
  target: { symbol: string; pinned: boolean } | null): boolean {
  return target !== null && target.pinned && !sameSymbol(request.symbol, target.symbol);
}

export function sideForTicket(request: TicketSideRequest | null | undefined, ticketSymbol: string): TicketSideRequest | null {
  return request && sameSymbol(request.symbol, ticketSymbol) ? request : null;
}

/** Types the Platform paper engine prices (backend `engine/manualPaper.ts`; `WorkstationOrderTicket`). */
const PAPER_TYPES = new Set(["spot", "stock", "etf", "fx_pair", "commodity"]);

export type TicketRoute =
  /** Binance Spot: the Execution Bot's manual ticket (paper/testnet accounts, or the Bot's dry run). */
  | { kind: "bot" }
  /** Every other spot / stock / ETF / FX / metal: Trading Scene's simulated PAPER ticket. */
  | { kind: "paper" }
  /** Derivatives, indices, continuous series: the ticket shows the market, places nothing. */
  | { kind: "view"; reason: string };

/** Mirrors `ChartSidePanel`'s own routing, so a side never opens a ticket that differs from the panel's. */
export function ticketRoute(symbol: string): TicketRoute {
  if (!isCanonicalInstrumentId(symbol)) return { kind: "bot" };
  const parts = canonicalDisplayParts(symbol)!;
  if (parts.venue === "BINANCE" && parts.type === "spot") return { kind: "bot" };
  if (PAPER_TYPES.has(parts.type)) return { kind: "paper" };
  return { kind: "view", reason: parts.type === "index" ? "Reference indices are not orderable instruments."
    : parts.type === "continuous_future" ? "Continuous futures are research series; choose a specific contract."
      : "Derivatives are view only from the chart: no paper or live order can be placed here." };
}
