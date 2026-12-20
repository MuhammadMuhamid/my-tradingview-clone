"use client";
/**
 * R22-02: the chart status line's quote and its Buy / Sell actions.
 *
 * `BidAskReadout` — `Bid 62,817.10 · 0.01 · Ask 62,817.11`, from the feed
 * `lib/useChartQuote` names (never from candles); source and as-of time in its
 * tooltip; `No live quote` with the reason when there is none; and a quote
 * older than `QUOTE_STALE_MS` is shown WITH its age and never as live.
 *
 * `ChartTradeButtons` — `Sell` and `Buy`. Each one opens the EXISTING order
 * ticket for this pane's exact instrument with that side selected: the
 * Execution Bot's manual ticket for Binance Spot, Trading Scene's PAPER ticket
 * for other spot / stock / ETF / FX / metal markets. Nothing is submitted, no
 * environment changes; every check the ticket makes still runs when the order
 * is placed there. A view-only market (derivative, index, continuous series)
 * shows both sides disabled with the reason.
 */
import { useEffect, useState } from "react";
import {
  quoteAgeSeconds, quoteIsStale, ticketRoute, type ChartQuote, type TradeSide,
} from "@/lib/chartQuote";
import { spreadOf } from "@/lib/manualSizing";
import { displayTicker } from "@/lib/instrument";
import type { RelayQuote, RelayStatus } from "@/lib/marketStream";

/** What a chart pane is told about its market beyond its candles (absent on non-workstation charts). */
export interface ChartMarketContext {
  /** The pane's relayed stream (OANDA FX/metals): newest quote event and status. */
  relayQuote: RelayQuote | null;
  relayStatus: RelayStatus | null;
  /** Opens the existing ticket with `side` selected. Absent when this account cannot trade or a replay is running. */
  onTradeSide?: (symbol: string, side: TradeSide) => void;
  /** The Execution Bot's mode in words ("Dry run", "Testnet"), when it has been read. */
  botMode?: string | null;
}

/** Re-render once a second while `active`, so an age (and staleness) is never frozen. */
function useSecondTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

const clock = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function ageWords(seconds: number): string {
  if (seconds === 0) return "just now";
  return seconds < 120 ? `${seconds}s ago` : `${Math.round(seconds / 60)} min ago`;
}

function quoteTitle(quote: ChartQuote, now: number, stale: boolean): string {
  const age = quoteAgeSeconds(quote, now);
  return `Best bid and ask from ${quote.source}, as of ${clock(quote.at)} (${ageWords(age)})`
    + `${stale ? " — not current" : ""}. A quote, not a trade.`;
}

export function BidAskReadout({ quote, reason = null, format, now: fixedNow }: {
  quote: ChartQuote | null;
  /** Why there is no quote (tooltip). */
  reason?: string | null;
  format: (price: number) => string;
  now?: number;
}) {
  const ticking = useSecondTick(quote !== null && fixedNow === undefined);
  const now = fixedNow ?? ticking;
  if (!quote) {
    return (
      <span data-bid-ask="none" className="hidden sm:inline text-ink-faint"
        title={reason ?? "No quote stream is live for this market right now."}>
        No live quote
      </span>
    );
  }
  const stale = quoteIsStale(quote, now);
  const spread = spreadOf(quote);
  return (
    <span data-bid-ask={stale ? "stale" : "live"} className={`hidden sm:inline ${stale ? "opacity-70" : ""}`}
      title={quoteTitle(quote, now, stale)}>
      <span className="text-ink">Bid</span> <span className="text-down">{format(quote.bid)}</span>
      {spread && <span className="text-ink-faint"> · {format(spread.absolute)} · </span>}
      {!spread && " "}
      <span className="text-ink">Ask</span> <span className="text-up">{format(quote.ask)}</span>
      {stale && <span data-quote-age className="text-warn"> · {ageWords(quoteAgeSeconds(quote, now))}</span>}
    </span>
  );
}

const SIDE_LABEL: Record<TradeSide, string> = { BUY: "Buy", SELL: "Sell" };

export function ChartTradeButtons({ symbol, onSide, botMode = null, quote, reason = null, showQuote, format, now: fixedNow }: {
  symbol: string;
  onSide: (symbol: string, side: TradeSide) => void;
  botMode?: string | null;
  quote: ChartQuote | null;
  reason?: string | null;
  /** The Status line's `Bid and ask` is on: the prices ride on the two sides. */
  showQuote: boolean;
  format: (price: number) => string;
  now?: number;
}) {
  const ticking = useSecondTick(showQuote && quote !== null && fixedNow === undefined);
  const now = fixedNow ?? ticking;
  const route = ticketRoute(symbol);
  const view = route.kind === "view";
  const ticker = displayTicker(symbol);
  const live = showQuote && quote !== null && !quoteIsStale(quote, now) ? quote : null;
  const spread = live ? spreadOf(live) : null;
  const mode = route.kind === "paper" ? "Paper" : route.kind === "view" ? "View only" : botMode ?? "Bot";
  const modeTitle = route.kind === "paper"
    ? "Trading Scene PAPER ticket: simulated, never sent to an exchange, broker or the Execution Bot."
    : route.kind === "view" ? route.reason
      : `Execution Bot manual ticket (paper/testnet accounts only${botMode ? `; the Bot is in ${botMode.toLowerCase()}` : ""}).`;
  const side = (s: TradeSide) => {
    const price = live ? (s === "BUY" ? live.ask : live.bid) : null;
    return (
      <button type="button" data-trade-side={s} disabled={view}
        onClick={() => onSide(symbol, s)}
        title={view ? `${route.reason} Nothing can be ordered here.`
          : `Open the order ticket for ${ticker} with ${SIDE_LABEL[s]} selected. Nothing is sent until you place the order there.`}
        aria-label={`${SIDE_LABEL[s]} ${ticker}${view ? " (view only)" : ""}`}
        className={`pointer-events-auto flex h-5 items-center gap-1 rounded-sm border bg-surface/75 px-1.5 text-[11px] font-semibold leading-none
          tabular transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${s === "BUY"
            ? "border-up/50 text-up enabled:hover:bg-up/15" : "border-down/50 text-down enabled:hover:bg-down/15"}`}>
        <span>{SIDE_LABEL[s]}</span>
        {price !== null && <span data-trade-price className="font-normal">{format(price)}</span>}
      </button>
    );
  };
  return (
    <div data-chart-trade role="group" aria-label={`Order ticket for ${ticker}`}
      className="flex max-w-full items-center gap-1 whitespace-nowrap">
      {side("SELL")}
      {spread && live && (
        <span data-trade-spread className="text-[11px] tabular text-ink-faint" title={quoteTitle(live, now, false)}>
          {format(spread.absolute)}</span>
      )}
      {side("BUY")}
      <span data-trade-mode title={modeTitle}
        className="pointer-events-auto text-[10px] font-medium uppercase tracking-wide text-ink-faint">{mode}</span>
      {showQuote && !live && <BidAskReadout quote={quote} reason={reason} format={format} now={now} />}
    </div>
  );
}
