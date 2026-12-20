"use client";
/**
 * R22-02: the best bid and ask for the instrument on one chart pane, from the
 * authorised feed `lib/chartQuote`'s `quoteRoute` names — or an honest reason
 * why there is none. Subscribed only while `enabled` (a readout, price lines
 * or Buy/Sell prices asking); every socket is the shared registry's, so the
 * Binance ticket, the watchlist and a second pane on the same market cost no
 * second connection, and releasing it here never closes theirs.
 *
 * The relayed (OANDA) quote is not subscribed here: it arrives on the candle
 * stream the pane already holds, and is handed in as `relay`.
 */
import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import {
  providerQuoteLabel, quoteRoute, validQuote, type ChartQuote,
} from "./chartQuote";
import { subscribeCanonicalMarket } from "./canonicalMarketStream";
import { describeRelayStatus, isRelayDescriptor, type RelayQuote, type RelayStatus } from "./marketStream";
import { useBookQuoteState } from "./useBookQuote";

export interface ChartQuoteState {
  quote: ChartQuote | null;
  /** Why there is no quote right now; null while a quote is held. */
  reason: string | null;
}

const OFF: ChartQuoteState = { quote: null, reason: null };

export function useChartQuote(symbol: string, options: {
  enabled: boolean;
  /** The pane's relayed stream: its newest quote event and its status. */
  relay?: { quote: RelayQuote | null; status: RelayStatus | null };
}): ChartQuoteState {
  const route = useMemo(() => quoteRoute(symbol), [symbol]);
  const enabled = options.enabled && !!symbol;
  const binance = useBookQuoteState(enabled && route.kind === "binance" ? route.ticker : "");
  const ticker = useCanonicalTickerQuote(enabled && route.kind === "ticker" ? symbol : "");

  const relayQuote = options.relay?.quote ?? null;
  const relayStatus = options.relay?.status ?? null;
  const binanceStatus = binance.stream.status;
  const binanceRefused = binance.stream.refused.length > 0;
  // One object per change of the inputs, never per render: the price lines and readout key on it.
  return useMemo((): ChartQuoteState => {
    if (!enabled) return OFF;
    if (route.kind === "none") return { quote: null, reason: route.reason };
    if (route.kind === "binance") {
      if (binance.quote) {
        return { quote: { bid: binance.quote.bid, ask: binance.quote.ask, at: binance.quote.at, source: "Binance" }, reason: null };
      }
      const status = binanceStatus;
      return { quote: null, reason: binanceRefused
        ? "Binance's quote stream is not reachable from this network."
        : status === "reconnecting" || status === "stale" ? "Binance's quote stream is not live right now."
          : "Waiting for Binance's first quote…" };
    }
    if (route.kind === "relay") {
      const status = relayStatus;
      if (!status) return { quote: null, reason: "Waiting for the live stream…" };
      if (status.state !== "live") return { quote: null, reason: describeRelayStatus(status).label };
      const raw = relayQuote;
      const pair = raw ? validQuote(raw.bid, raw.ask) : null;
      if (!raw || !pair) return { quote: null, reason: "Waiting for OANDA's first bid and ask…" };
      // Provider time, never later than now: an old quote replayed on connect is still old.
      return { quote: { ...pair, at: Math.min(raw.observedAt, Date.now()), source: "OANDA" }, reason: null };
    }
    return ticker;
  }, [enabled, route, binance.quote, binanceStatus, binanceRefused, relayQuote, relayStatus, ticker]);
}

const WAITING: ChartQuoteState = { quote: null, reason: "Waiting for the venue's first quote…" };

/**
 * A crypto venue's public ticker stream, when its frames carry both sides.
 *
 * Held WITH the instrument it belongs to and returned only for that one
 * (review LOW-1): on a symbol change the very first render already shows no
 * quote, rather than the last market's prices until an effect resets them.
 * A frame without both sides never wipes a valid quote (review LOW-2): the
 * last full quote stays, aged by `QUOTE_STALE_MS` like any other, and "carries
 * no bid and ask" is said only while no full quote has been seen.
 */
function useCanonicalTickerQuote(instrument: string): ChartQuoteState {
  const [held, setHeld] = useState<{ instrument: string; state: ChartQuoteState } | null>(null);
  useEffect(() => {
    // Another market's quote is never kept for a later return to it.
    setHeld((current) => (current?.instrument === instrument ? current : null));
    if (!instrument || typeof window === "undefined") return;
    const set = (next: ChartQuoteState | ((current: ChartQuoteState) => ChartQuoteState)) =>
      setHeld((current) => {
        const mine = current?.instrument === instrument ? current.state : WAITING;
        return { instrument, state: typeof next === "function" ? next(mine) : next };
      });
    let stopped = false;
    let release: (() => void) | null = null;
    const controller = new AbortController();
    void api.marketStream(instrument, "ticker", "1m", controller.signal).then((config) => {
      if (stopped) return;
      if (isRelayDescriptor(config)) { set({ quote: null, reason: "This market's quote is not streamed here." }); return; }
      const source = providerQuoteLabel(config.providerId);
      release = subscribeCanonicalMarket(config, "ticker", "1m", {
        onState: (stream) => {
          if (stream.status === "reconnecting" || stream.status === "stale") {
            set({ quote: null, reason: `${source}'s stream is not live right now.` });
          }
        },
        onEvent: (event) => {
          if (event.kind !== "ticker" || stopped) return;
          const pair = validQuote(event.bid, event.ask);
          if (pair) {
            set({ quote: { ...pair, at: Math.min(event.observedAt, Date.now()), source }, reason: null });
            return;
          }
          // Both sides present but unusable (crossed, zero): the venue's book has moved, so no quote.
          if (event.bid !== undefined && event.ask !== undefined) {
            set({ quote: null, reason: `${source} sent a bid/ask that is not a valid quote (crossed or empty).` });
            return;
          }
          set((current) => current.quote ? current
            : { quote: null, reason: `${source}'s stream for this market carries no bid and ask.` });
        },
      });
    }).catch(() => {
      if (stopped || controller.signal.aborted) return;
      set({ quote: null, reason: "This venue offers no quote stream for this market here." });
    });
    return () => { stopped = true; controller.abort(); release?.(); };
  }, [instrument]);
  if (!instrument) return OFF;
  return held?.instrument === instrument ? held.state : WAITING;
}
