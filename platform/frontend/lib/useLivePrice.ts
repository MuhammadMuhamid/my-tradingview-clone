"use client";
/**
 * The live price of one dataset, from the feed the chart already draws from.
 *
 * ── Why this is not another store ──────────────────────────────────────────
 *
 * `lib/marketFeed` is the tab's one kline authority: one socket per
 * `SYMBOL|interval`, however many consumers attach to it. This attaches one
 * more listener to the SAME subscription the pane is already using, so the
 * workspace's Last price and the pane's candles are fed by the identical
 * frames and cannot disagree. Nothing new is opened, nothing is polled, and
 * there is no second market-price cache to go stale on its own.
 *
 * ── Cross-dataset safety ───────────────────────────────────────────────────
 *
 * The price is cleared the instant the requested symbol or interval changes,
 * before any frame for the new one has arrived. A price is only ever recorded
 * from a frame whose own symbol and interval match what this hook was asked
 * for, so the last instrument's price can neither survive the switch nor be
 * written by a straggling frame from the feed being detached.
 *
 * A feed that drops or goes silent clears the price too: a quote is only as
 * current as the socket that delivered it, which is the rule
 * `lib/useBookQuote` already holds itself to.
 */
import { useEffect, useState } from "react";
import { marketFeed, type FeedState, type KlineTick } from "./marketFeed";
import { datasetKey } from "./liveDataset";
import { isCanonicalInstrumentId } from "./instrument";
import { isCalendarResolution, type Resolution } from "./resolution";

export interface LivePriceState {
  /** Newest live close for this dataset, or null before a valid frame. */
  price: number | null;
  /**
   * Close time of the BAR that frame belongs to — not the moment the frame
   * arrived. Named for what it is, because a consumer that read it as an
   * arrival time would measure a minute of staleness on every fresh 1m tick.
   */
  barCloseTime: number | null;
  /** Open time of the bar that frame belongs to. */
  openTime: number | null;
}

const EMPTY: LivePriceState = { price: null, barCloseTime: null, openTime: null };

export function useLivePrice(
  symbol: string, interval: Resolution, options: { enabled?: boolean } = {}
): LivePriceState {
  const enabled = options.enabled !== false;
  const [state, setState] = useState<LivePriceState>(EMPTY);

  useEffect(() => {
    // Switching instrument invalidates the previous price immediately. Showing
    // the last symbol's price under this symbol's name is the whole defect.
    setState(EMPTY);
    // Canonical instruments have their own provider stream contract in
    // `useCandleHistory`; passing their full ids to the legacy Binance feed
    // would misroute them to a fabricated Binance kline URL.
    if (!enabled || !symbol || isCanonicalInstrumentId(symbol) || typeof window === "undefined") return;
    // A calendar chart (`1W`, `1M`…) has no kline stream of its own; its live
    // PRICE is the daily stream's last trade, which is the same price.
    const feedInterval = isCalendarResolution(interval) ? "1d" : interval;
    const wanted = datasetKey({ symbol, interval: feedInterval });
    return marketFeed.subscribe(symbol, feedInterval, {
      onTick: (tick: KlineTick) => {
        // A frame is only news about the dataset it names.
        if (datasetKey(tick) !== wanted) return;
        if (!Number.isFinite(tick.close) || tick.close <= 0) return;
        // R26 E-14: an unchanged frame is not news; returning the held state
        // lets React skip the render of the whole chart page.
        setState((held) => held.price === tick.close && held.barCloseTime === tick.closeTime
          && held.openTime === tick.openTime
          ? held : { price: tick.close, barCloseTime: tick.closeTime, openTime: tick.openTime });
      },
      onStatus: (_status, feed: FeedState) => {
        // Reconnecting or silent: what we hold is no longer the market.
        if (feed.status === "reconnecting" || feed.status === "stale") setState(EMPTY);
      },
    });
  }, [symbol, interval, enabled]);

  return state;
}
