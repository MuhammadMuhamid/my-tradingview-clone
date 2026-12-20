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

/** A crypto venue's public ticker stream, when its frames carry both sides. */
function useCanonicalTickerQuote(instrument: string): ChartQuoteState {
  const [state, setState] = useState<ChartQuoteState>(OFF);
  useEffect(() => {
    // A new instrument invalidates the previous quote at once: never this
    // market's name over the last market's prices.
    setState(OFF);
    if (!instrument || typeof window === "undefined") return;
    setState({ quote: null, reason: "Waiting for the venue's first quote…" });
    let stopped = false;
    let release: (() => void) | null = null;
    const controller = new AbortController();
    void api.marketStream(instrument, "ticker", "1m", controller.signal).then((config) => {
      if (stopped) return;
      if (isRelayDescriptor(config)) { setState({ quote: null, reason: "This market's quote is not streamed here." }); return; }
      const source = providerQuoteLabel(config.providerId);
      release = subscribeCanonicalMarket(config, "ticker", "1m", {
        onState: (stream) => {
          if (stream.status === "reconnecting" || stream.status === "stale") {
            setState({ quote: null, reason: `${source}'s stream is not live right now.` });
          }
        },
        onEvent: (event) => {
          if (event.kind !== "ticker") return;
          const pair = validQuote(event.bid, event.ask);
          const received = Date.now();
          setState(pair
            ? { quote: { ...pair, at: Math.min(event.observedAt, received), source }, reason: null }
            : { quote: null, reason: `${source}'s stream for this market carries no bid and ask.` });
        },
      });
    }).catch(() => {
      if (stopped || controller.signal.aborted) return;
      setState({ quote: null, reason: "This venue offers no quote stream for this market here." });
    });
    return () => { stopped = true; controller.abort(); release?.(); };
  }, [instrument]);
  return state;
}
