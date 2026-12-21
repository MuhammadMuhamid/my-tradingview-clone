"use client";
/**
 * The daily-bar series the details block's 30-day average and Performance
 * tiles are computed from.
 *
 * ── Why a hook of its own ──────────────────────────────────────────────────
 *
 * `useWatchlistTickers` answers for the whole LIST at 24h resolution; this
 * answers for the SELECTED row at daily resolution. Folding the second into
 * the first would put a 400-bar read per instrument behind a hook that runs
 * for every row in the panel — eight reads to paint one block.
 *
 * One request per selected symbol, cached for the life of the page so moving
 * back and forth between two rows does not re-read either, refreshed every
 * five minutes (a daily bar does not move faster than that), and aborted when
 * the selection changes so a slow answer for the row the user has left cannot
 * land on the row they are looking at.
 */
import { useEffect, useState } from "react";
import { api } from "./api";
import { isAbortError } from "./requestGuard";
import type { StatBar } from "./instrumentStats";

/** How many daily bars to ask for: a 1Y period needs 366 of them. */
const DAILY_BARS = 400;
const REFRESH_MS = 5 * 60_000;

interface CacheEntry {
  bars: StatBar[];
  at: number;
}

/** Module-scoped, so two panels asking about one symbol make one request. */
const cache = new Map<string, CacheEntry>();

/** Test seam: the cache is a module singleton and outlives a test. */
export function resetInstrumentStatsCache(): void {
  cache.clear();
}

export interface InstrumentStatsState {
  bars: StatBar[] | null;
  /** Set when the series could not be read at all, for the `—`'s tooltip. */
  unavailable: string | null;
}

/*
 * R26 E-15: the state is KEYED by the symbol it was read for. It used to be a
 * bare `{ bars }`, and nothing reset it on a cache miss, so selecting BTC and
 * then ETH showed BTC's 1Y/YTD/30D figures under ETH until ETH's reply came —
 * and for good if that read failed, because the error path kept
 * `current.bars`. A state for another symbol is never returned now, and a
 * failed read with nothing cached for THIS symbol says so instead of keeping
 * any numbers.
 */
interface KeyedStatsState extends InstrumentStatsState {
  symbol: string | null;
}

const UNREADABLE = "Daily bars for this instrument could not be read.";

export function useInstrumentStats(symbol: string | null): InstrumentStatsState {
  const [state, setState] = useState<KeyedStatsState>(
    () => ({ symbol, bars: symbol ? cache.get(symbol)?.bars ?? null : null, unavailable: null }));

  useEffect(() => {
    if (!symbol) { setState({ symbol: null, bars: null, unavailable: null }); return undefined; }
    const controller = new AbortController();
    let stopped = false;

    const read = (force: boolean): void => {
      const hit = cache.get(symbol);
      if (hit && !force && Date.now() - hit.at < REFRESH_MS) {
        setState({ symbol, bars: hit.bars, unavailable: null });
        return;
      }
      // This symbol's own cached-but-stale series is shown while the refresh
      // is in flight (blanking it would flicker every five minutes); with no
      // cache for it the block is cleared, never left on the previous symbol.
      setState({ symbol, bars: hit?.bars ?? null, unavailable: null });
      void api.candles(symbol, "1d", DAILY_BARS, controller.signal).then((rows) => {
        if (stopped) return;
        const bars: StatBar[] = rows.map((bar) => ({
          openTime: bar.openTime, close: bar.close, volume: bar.volume,
        }));
        cache.set(symbol, { bars, at: Date.now() });
        setState({ symbol, bars, unavailable: null });
      }).catch((cause: unknown) => {
        if (stopped || isAbortError(cause) || controller.signal.aborted) return;
        /*
         * REV-UX-01 applies here too: the provider's own words are not the
         * copy. A failed background refresh keeps THIS symbol's earlier
         * series; a first read that fails shows the reason and no figures.
         */
        const own = cache.get(symbol)?.bars ?? null;
        setState({ symbol, bars: own, unavailable: own ? null : UNREADABLE });
      });
    };

    read(false);
    const timer = window.setInterval(() => read(true), REFRESH_MS);
    return () => { stopped = true; controller.abort(); window.clearInterval(timer); };
  }, [symbol]);

  // Between a selection change and the effect above, the state still belongs
  // to the previous symbol: never hand that out.
  if (state.symbol !== symbol) {
    return { bars: symbol ? cache.get(symbol)?.bars ?? null : null, unavailable: null };
  }
  return state;
}
