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
  QUOTE_STALE_MS, quoteAgeSeconds, quoteIsStale, ticketRoute, type ChartQuote, type TradeSide,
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
      {/* accent-is-meaning: the ask is the BUY side's price, in the buy action's colour */}
      <span className="text-ink">Ask</span> <span className="text-accent">{format(quote.ask)}</span>
      {stale && <span data-quote-age className="text-warn"> · {ageWords(quoteAgeSeconds(quote, now))}</span>}
    </span>
  );
}

const SIDE_LABEL: Record<TradeSide, string> = { BUY: "Buy", SELL: "Sell" };

/**
 * The trading mode in words, said ONCE (R24 C): on the ticket a side opens and
 * in each side's own description — no longer as a PAPER badge beside every
 * quote. The group carries it as `data-trade-mode` for tests and tooling.
 */
function tradeMode(route: ReturnType<typeof ticketRoute>, botMode: string | null): { mode: string; title: string } {
  const mode = route.kind === "paper" ? "Paper" : route.kind === "view" ? "View only" : botMode ?? "Bot";
  const title = route.kind === "paper"
    ? "Trading Scene PAPER ticket: simulated, never sent to an exchange, broker or the Execution Bot."
    : route.kind === "view" ? route.reason
      : `Execution Bot manual ticket (paper/testnet accounts only${botMode ? `; the Bot is in ${botMode.toLowerCase()}` : ""}).`;
  return { mode, title };
}

/**
 * The middle of the quote row when there is no CURRENT two-sided quote: a
 * compact status — `Stale 61s` or `No quote` — whose reason and as-of time
 * are on hover and on keyboard focus (the shared tooltip's `data-help`).
 * Prices are never shown here as if current; a stale quote's last bid/ask is
 * in the explanation, with its age.
 */
function QuoteStatus({ quote, reason, now, format }: {
  quote: ChartQuote | null; reason: string | null; now: number; format: (price: number) => string;
}) {
  if (!quote) {
    return (
      <span tabIndex={0} data-bid-ask="none" data-quote-status="none"
        data-tooltip="No current quote" data-help={reason ?? "No quote stream is live for this market right now."}
        title={reason ?? "No quote stream is live for this market right now."}
        className="pointer-events-auto rounded-sm px-1 text-[11px] leading-4 text-ink-faint focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent">
        No quote
      </span>
    );
  }
  const age = quoteAgeSeconds(quote, now);
  const help = `Last bid ${format(quote.bid)} / ask ${format(quote.ask)} from ${quote.source}, as of ${clock(quote.at)} `
    + `(${ageWords(age)}). Older than ${QUOTE_STALE_MS / 1000}s, so it is not shown as a current price.`;
  return (
    <span tabIndex={0} data-bid-ask="stale" data-quote-status="stale" data-tooltip="Quote not current" data-help={help}
      title={help}
      className="pointer-events-auto rounded-sm px-1 text-[11px] leading-4 text-warn focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent">
      Stale <span data-quote-age className="tabular">{age < 120 ? `${age}s` : `${Math.round(age / 60)}m`}</span>
    </span>
  );
}

/**
 * R24 C: the chart's quote ROW — its own line directly under the symbol and
 * OHLC line, above the indicator legends. Red Sell at the bid on the left,
 * the spread between, blue Buy at the ask on the right; each side its price
 * over its action. The row's height never depends on the quote: with no
 * current quote the sides keep their size (a dash for the price) and the
 * middle says why, so a stale feed or a symbol switch never moves what is
 * under it. A side opens the existing ticket; nothing is submitted here.
 * Without an order route (`onSide` absent) the same row is a read-only quote.
 */
export function ChartTradeButtons({ symbol, onSide, botMode = null, quote, reason = null, showQuote, format, now: fixedNow }: {
  symbol: string;
  onSide?: (symbol: string, side: TradeSide) => void;
  botMode?: string | null;
  quote: ChartQuote | null;
  reason?: string | null;
  /** This market has a quote feed and the status line shows bid/ask: the sides carry current prices. */
  showQuote: boolean;
  format: (price: number) => string;
  now?: number;
}) {
  const ticking = useSecondTick(showQuote && quote !== null && fixedNow === undefined);
  const now = fixedNow ?? ticking;
  const route = ticketRoute(symbol);
  const view = route.kind === "view" || !onSide;
  const ticker = displayTicker(symbol);
  const live = showQuote && quote !== null && !quoteIsStale(quote, now) ? quote : null;
  const spread = live ? spreadOf(live) : null;
  const { mode, title: modeTitle } = tradeMode(route, botMode);
  const side = (s: TradeSide) => {
    const price = live ? (s === "BUY" ? live.ask : live.bid) : null;
    /* R24b (owner round 2): the reference's boxes are OUTLINED, not filled —
       a 1px border in the action colour, a transparent inside, and the price
       itself in that colour; a faint wash only under the pointer. */
    /* R25: the outline over a 75% plot-coloured backing, so a candle running
       under the row never cuts through the price (the boxes still read as
       outlines, not filled buttons); the action tint only under the pointer. */
    const tone = s === "BUY"
      ? "border-buy bg-plot/75 enabled:hover:bg-buy/15"
      : "border-sell bg-plot/75 enabled:hover:bg-sell/15";
    const ink = s === "BUY" ? "text-buy" : "text-sell";
    const what = route.kind === "view" ? `${route.reason} Nothing can be ordered here.`
      : !onSide ? `${s === "BUY" ? "Ask" : "Bid"}${price !== null ? ` ${format(price)}` : ""}. Orders cannot be opened from this chart right now.`
        : `Open the ${mode === "Paper" ? "PAPER" : mode} order ticket for ${ticker} with ${SIDE_LABEL[s]} selected${price !== null
          ? ` (${s === "BUY" ? "ask" : "bid"} ${format(price)})` : ""}. Nothing is sent until you place the order there.`;
    return (
      <button type="button" data-trade-side={s} disabled={view}
        onClick={() => onSide?.(symbol, s)}
        title={what}
        aria-label={`${SIDE_LABEL[s]} ${ticker}${price !== null ? ` at ${format(price)}` : ""}${route.kind === "view" ? " (view only)" : ""}`}
        /* R25 (3B): a compact two-line control — price over action — at ONE
           size for every instrument. 32px tall (40 on a phone, a touch target),
           R25 owner C1: the `--ts-quote-*` tokens (32px, 8px sides, min 64px) — the box follows its PRICE's width (a 9-character BTC
           price give boxes of the same proportion (a long price grows the box,
           never clips), the price in tabular figures so it does not jitter as
           digits change. */
        className={`pointer-events-auto flex h-[var(--ts-quote-box-height)] min-w-[var(--ts-quote-box-min-width)] flex-col items-center justify-center gap-px rounded-md border px-[var(--ts-quote-box-pad-x)]
          leading-none tabular transition-colors max-sm:h-10 max-sm:min-w-[84px] disabled:cursor-not-allowed ${route.kind === "view" ? "disabled:opacity-45" : "disabled:cursor-default"} ${tone}
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}>
        <span data-trade-price={price !== null ? "" : undefined}
          className={`text-[length:var(--ts-quote-price-size)] font-semibold leading-[14px] [font-variant-numeric:tabular-nums] ${price !== null ? ink : "text-ink-faint"}`}>
          {price !== null ? format(price) : "—"}</span>
        <span className={`text-[length:var(--ts-quote-action-size)] font-medium uppercase leading-[12px] tracking-[0.06em] ${ink}`}>{SIDE_LABEL[s]}</span>
      </button>
    );
  };
  return (
    <div data-chart-trade role="group" aria-label={`Quote and order ticket for ${ticker}`}
      data-trade-mode={mode} data-trade-mode-title={modeTitle}
      className="flex max-w-full items-center whitespace-nowrap">
      {side("SELL")}
      {/* The spread (or the quote's state) centred in a 56px gap — wide enough for a sub-cent
          spread ("0.00002", DOGE) — so the boxes never move for an ordinary quote. */}
      <span className="flex min-w-[44px] justify-center px-1">
        {spread && live ? (
          <span data-trade-spread tabIndex={0} data-tooltip="Spread" data-help={quoteTitle(live, now, false)}
            className="pointer-events-auto rounded-sm px-0.5 text-center text-[11px] leading-4 tabular text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            title={`Spread ${format(spread.absolute)}. ${quoteTitle(live, now, false)}`}>
            {format(spread.absolute)}</span>
        ) : showQuote ? (
          <QuoteStatus quote={quote} reason={reason} now={now} format={format} />
        ) : null}
      </span>
      {side("BUY")}
    </div>
  );
}
