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
import { api, ApiError } from "./api";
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

/** How often a quiet ticker stream is checked against the venue's book snapshot (R23 A3). */
const SNAPSHOT_MS = 5_000;
/**
 * R24: the snapshot is read once the HELD quote is this old, whatever the
 * stream did meanwhile. A thin pair's ticker channel speaks only on a trade,
 * and a (re)subscribe replays the last trade's frame, so "a frame arrived
 * lately" never meant "the quote is current" (the owner saw Coinbase SOL/USDT
 * bid/ask 61–76 s old). Held quotes therefore stay under ~15 s on a quiet
 * book, well inside `QUOTE_STALE_MS`.
 */
const SNAPSHOT_AFTER_MS = 10_000;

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
    let poll: number | null = null;
    /** The newest quote time held, from either source — an older answer never replaces a newer one. */
    let lastQuoteAt = 0;
    const controller = new AbortController();
    /**
     * The venue's ticker SNAPSHOT through this app's server, labelled with
     * the provider that answered. R23 A3 runs it beside a quiet stream; R24b
     * also runs it for a venue whose quote STREAM is not offered here
     * (Binance.US: the server refuses the stream, but its REST ticker carries
     * the venue's own best bid and ask). Its bid/ask carry their own
     * observation time; a snapshot without both sides, or crossed, changes
     * nothing — nothing is ever derived from a last price.
     */
    const snapshot = async (label: (providerId: string) => string): Promise<boolean> => {
      if (stopped || Date.now() - lastQuoteAt < SNAPSHOT_AFTER_MS) return false;
      if (typeof document !== "undefined" && document.hidden) return false;
      try {
        const body = await api.marketTickers([instrument], controller.signal);
        for (const provider of body.providers) {
          const row = provider.observations.find((item) => item.canonicalInstrumentId === instrument);
          const pair = row ? validQuote(row.values.bid, row.values.ask) : null;
          if (!row || !pair || stopped) continue;
          const at = Math.min(row.quoteObservedAt ?? row.observedAt, Date.now());
          if (at <= lastQuoteAt) return true;
          lastQuoteAt = at;
          set({ quote: { ...pair, at, source: label(provider.providerId) }, reason: null });
          return true;
        }
      } catch { /* the stream's own state still speaks; nothing invented */ }
      return false;
    };
    const startPolling = (label: (providerId: string) => string, onEmpty?: () => void): void => {
      const tick = (): void => { void snapshot(label).then((ok) => { if (!ok && !stopped) onEmpty?.(); }); };
      tick();
      poll = window.setInterval(tick, SNAPSHOT_MS);
    };
    void api.marketStream(instrument, "ticker", "1m", controller.signal).then((config) => {
      if (stopped) return;
      if (isRelayDescriptor(config)) { set({ quote: null, reason: "This market's quote is not streamed here." }); return; }
      const source = providerQuoteLabel(config.providerId);
      /*
       * R23 A3: a venue's ticker CHANNEL speaks only when a trade prints, so a
       * thin pair (Coinbase SOL/USDT) could sit on "Waiting for the first
       * quote" for minutes while its book was live. An absent trade is not an
       * absent book: once the quote held is `SNAPSHOT_AFTER_MS` old, read the
       * venue's own ticker snapshot (at most one bounded request per 5 s per
       * pane, only while the quote is shown and the tab visible).
       */
      startPolling(() => `${source} (book snapshot)`);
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
            const at = Math.min(event.observedAt, Date.now());
            if (at < lastQuoteAt) return;   // a newer snapshot already stands
            lastQuoteAt = at;
            set({ quote: { ...pair, at, source }, reason: null });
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
    }).catch((error: unknown) => {
      if (stopped || controller.signal.aborted) return;
      /*
       * R24b: no stream for this venue. Say the SERVER's reason (it names the
       * venue and why — "Binance.US live stream is not connected in this
       * build; quotes refresh by REST") rather than a generic line, and still
       * read the venue's REST book snapshot: when it carries a valid bid and
       * ask, that is the quote, labelled as a snapshot; when it does not, the
       * reason stands.
       */
      const said = error instanceof ApiError && error.detail.trim() ? error.detail.trim() : null;
      const reason = said
        ? `No quote stream for this market: ${said}`
        : "This venue offers no quote stream for this market here.";
      set({ quote: null, reason });
      startPolling((providerId) => `${providerQuoteLabel(providerId)} (REST snapshot)`,
        () => set((current) => current.quote ? current : { quote: null, reason }));
    });
    return () => { stopped = true; controller.abort(); release?.(); if (poll !== null) window.clearInterval(poll); };
  }, [instrument]);
  if (!instrument) return OFF;
  return held?.instrument === instrument ? held.state : WAITING;
}
