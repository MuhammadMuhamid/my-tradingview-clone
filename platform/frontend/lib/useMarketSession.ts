/**
 * CH-03b / review F2: is this market open right now, for ANY interval.
 *
 * The relay's status says "market closed" only on the intervals it streams
 * (1m…4h, 1d). A 2m, 45m, 3h or 1W chart of a closed U.S. stock had no relay
 * status, so its countdown kept running. The server answers the same session
 * calendar the relay uses (Alpaca's exchange calendar, OANDA's FX / metals
 * week) at `GET /api/market/v1/session/:canonicalId`, without a stream.
 */
"use client";

import { useEffect, useState } from "react";
import { api } from "./api";
import { isSessionMarketId } from "./instrument";
import type { RelayLiveState } from "./marketStream";
import { startVisiblePolling } from "./visiblePolling";

export interface MarketSessionState { open: boolean | null; reason?: string }

/** How often an open chart re-asks; a session changes at most a few times a day. */
export const MARKET_SESSION_POLL_MS = 60_000;

const cache = new Map<string, { at: number; value: Promise<MarketSessionState | null> }>();

/** Tests: forget every answer. */
export function resetMarketSessionCache(): void { cache.clear(); }

function sessionOf(symbol: string, now: number): Promise<MarketSessionState | null> {
  const held = cache.get(symbol);
  // Panes of one symbol share an answer younger than half a poll.
  if (held && now - held.at < MARKET_SESSION_POLL_MS / 2) return held.value;
  const value = api.marketSession(symbol)
    .then((body): MarketSessionState => ({ open: body.open, ...(body.reason ? { reason: body.reason } : {}) }))
    // Unknown, never a guess: the countdown stays as it was.
    .catch(() => null);
  cache.set(symbol, { at: now, value });
  return value;
}

/** The session state of a market with trading hours; null for a 24/7 market or while unknown. */
export function useMarketSession(symbol: string, enabled = true): MarketSessionState | null {
  const [state, setState] = useState<MarketSessionState | null>(null);
  const applies = enabled && isSessionMarketId(symbol);
  useEffect(() => {
    setState(null);
    if (!applies) return;
    let live = true;
    const read = () => { void sessionOf(symbol, Date.now()).then((next) => { if (live) setState(next); }); };
    read();
    const stop = startVisiblePolling(read, MARKET_SESSION_POLL_MS);
    return () => { live = false; stop(); };
  }, [symbol, applies]);
  return applies ? state : null;
}

/**
 * Whether the chart's countdown gives way to "Market closed". The relay's own
 * state wins where the interval has one (it sees the feed itself); otherwise
 * the session calendar decides. Unknown is not closed.
 */
export function chartMarketClosed(relay: RelayLiveState | null | undefined,
  session: MarketSessionState | null): boolean {
  if (relay === "market_closed") return true;
  if (relay === "live") return false;
  return session?.open === false;
}
