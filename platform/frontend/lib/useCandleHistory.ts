"use client";
/**
 * A pane's candles, loaded through the shared history cache.
 *
 * Every pane calls this. Panes on the same symbol, interval and depth share one
 * request and one array; panes on different windows are isolated by the cache
 * key. The stale-response guard is the same `LatestRequest` token comparison
 * the single-chart loader used, and for the same reason: a user who switches
 * away and back lands on identical parameters, so comparing parameters instead
 * of tokens would wrongly accept the first, slower response.
 *
 * The backfill repair also moved here from the page. The old split pane had a
 * copy of it that re-requested the *whole* window after backfilling instead of
 * only the missing head, and had no abort and no stale-response guard at all.
 * There is now one implementation, so a second pane cannot drift from it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { candleHistory, historyKey, type HistoryRequest } from "./candleHistory";
import {
  barsBehind, claimTailRepair, isTailStale, releaseTailRepair, spliceTail,
  TAIL_TOLERANCE_BARS, tailRepairRange,
} from "./historyFreshness";
import { marketFeed } from "./marketFeed";
import { datasetKey } from "./liveDataset";
import { CancellableRequest, isAbortError, LatestRequest } from "./requestGuard";
import type { Candle } from "./types";
import { isCalendarResolution, resolutionMs, type Resolution } from "./resolution";
import { describeFailure, type FailureCopy } from "./errorCopy";
import { canonicalDisplayParts, isCanonicalInstrumentId, isSessionMarketId, isTraditionalInstrumentId } from "./instrument";
import { subscribeCanonicalMarket } from "./canonicalMarketStream";
import type { RelayQuote, RelayStatus } from "./marketStream";

/**
 * Fetch a window, repairing thin history once and a stale tail once.
 *
 * Two different defects, deliberately checked in this order.
 *
 * DEPTH: too few bars for the requested window. Repaired by backfilling the
 * whole lookback, which is what a chart with no stored history needs.
 *
 * FRESHNESS: enough bars, but the newest of them is slots behind the interval
 * grid — a machine that slept, a backend that was down, a pair last backfilled
 * yesterday. Count says nothing about this, which is exactly why the chart
 * could show a complete-looking series that ended hours ago. Repaired by
 * fetching only the missing TAIL: see `lib/historyFreshness`.
 *
 * A depth repair already backfills through `now`, so a window that took that
 * path is normally fresh by the time freshness is asked about. When it is not
 * — an upstream that answered short — the tail repair is still bounded and
 * still claimed against the cooldown, so neither path can loop.
 *
 * Exported so the acceptance tests can drive the cache with a stub instead of
 * this, and so both repair rules have one home.
 */
export async function loadCandleWindow(
  request: HistoryRequest, signal: AbortSignal
): Promise<Candle[]> {
  const { symbol, interval, bars, adjustment } = request;
  let data = await api.candles(symbol, interval, bars, signal, adjustment);

  let backfilled = false;
  if (!isCanonicalInstrumentId(symbol) && data.length < Math.min(bars, 500) * 0.98) {
    backfilled = true;
    // Not enough history stored: backfill, then fetch only what is missing
    // rather than the whole window again.
    const lookbackMs = Math.ceil(bars * 1.1) * resolutionMs(interval);
    await api.backfill(
      symbol, interval,
      new Date(Date.now() - lookbackMs).toISOString(),
      new Date().toISOString()
    );
    const haveFrom = data.length > 0 ? data[0]!.openTime : Date.now();
    const missing = await api.candlesRange(
      symbol, interval, Date.now() - lookbackMs, haveFrom - 1, bars, signal, "chart", adjustment
    );
    data = missing.length > 0
      ? [...missing, ...data]
      : await api.candles(symbol, interval, bars, signal, adjustment);
  }

  /*
   * A symbol with nothing stored has just had its whole window backfilled and
   * still came back empty — the venue has no bars for it. Asking the tail
   * repair to fetch the same window again would double the cost of the worst
   * case the depth path already handled, and would find the same nothing.
   */
  if (backfilled && data.length === 0) return data;
  return repairStaleTail(request, data, signal);
}

/**
 * Bring a long-but-stale window up to the interval grid, once.
 *
 * Separate from the loader so the rule can be tested against a stubbed `api`
 * without a cache, a hook or a chart. Returns the window unchanged when it is
 * already current, when the cooldown has not elapsed, or when the repair
 * itself failed — the last of which is deliberate: a failed refresh leaves
 * honest stale data on screen and lets `useCandleHistory` say so, rather than
 * throwing away a real window or presenting the failure as a fresh load.
 */
export async function repairStaleTail(
  request: HistoryRequest, data: Candle[], signal: AbortSignal
): Promise<Candle[]> {
  const { symbol, interval, bars, adjustment } = request;
  // A stock/ETF night's (or an FX weekend's) empty UTC buckets are a market
  // closure, not a broken 24/7 stream. Server-side session completeness and the
  // relay's status remain the authority (DATA-06).
  if (isSessionMarketId(symbol)) return data;
  const now = Date.now();
  if (!isTailStale(data, interval, now)) return data;
  if (!claimTailRepair(historyKey(request), now)) return data;

  const last = data.length > 0 ? data[data.length - 1]!.openTime : null;
  const range = tailRepairRange(last, interval, now, bars);
  try {
    if (!isCanonicalInstrumentId(symbol)) {
      await api.backfill(
        symbol, interval,
        new Date(range.from).toISOString(), new Date(range.to).toISOString()
      );
    }
    const tail = await api.candlesRange(
      symbol, interval, range.from, range.to, bars, signal, "chart", adjustment
    );
    return spliceTail(data, tail, bars);
  } catch (cause) {
    // An abort is this pane superseding itself and must propagate; a genuine
    // upstream failure is not a reason to discard the window we do have.
    if (isAbortError(cause)) throw cause;
    return data;
  }
}

export interface CandleHistoryState {
  candles: Candle[];
  /**
   * What `candles` actually are.
   *
   * While a new window loads, `candles` still hold the PREVIOUS window (so the
   * chart does not blank between two symbols), and this says so. Everything
   * that writes a live bar into the series — the chart's tick path, the
   * merge below — checks against this identity rather than the requested
   * one, which is how a tick for the incoming symbol can never be drawn on
   * the outgoing symbol's bars. See `lib/liveDataset`.
   */
  dataset: HistoryRequest;
  loading: boolean;
  /**
   * What to TELL the user, in the user's own vocabulary.
   *
   * TVP7: this used to carry a provider's raw exception text straight to a
   * full-width red band across the top of the chart, so a perfectly working
   * chart could be captioned "Streaming unavailable; using REST refresh.
   * fixture server has no route for GET /api/market/v1/stream/instrument%3Av1
   * %3ABINANCE%3Aspot%3ABTC%3AUSDT%3AUSDT%3Aspot". Two things were wrong with
   * that and only one of them was the wording: a stream that has fallen back
   * to polling is a DEGRADED state, not a failure, and painting it the same
   * red as "this chart has no data" teaches a trader to ignore both.
   *
   * So the sentence here is the one a user can act on, `errorDetail` carries
   * the technical cause for the tooltip and for a bug report, and `errorLevel`
   * says which of the two this is. Nothing is hidden — it moved.
   */
  error: string | null;
  /** The provider's own words, for a tooltip and for diagnostics. */
  errorDetail: string | null;
  /** `error` means the chart cannot be trusted; `notice` means it is degraded. */
  errorLevel: "error" | "notice" | null;
  /**
   * The newest bar held is slots behind the interval grid and the repair could
   * not close the distance — the window is real but behind the market.
   *
   * Recomputed with the bars themselves, so a live tick that reaches the
   * current slot clears it without anything else having to notice.
   */
  stale: boolean;
  /**
   * The provider's live CANDLE stream for a canonical instrument is delivering
   * frames right now. False before the first frame, while stale or
   * reconnecting, and for a legacy Binance ticker (whose live price comes from
   * `lib/useLivePrice` instead).
   */
  streamLive: boolean;
  /**
   * The truthful state of a server-relayed stream (stocks/ETFs, FX): live,
   * reconnecting, market closed, delayed, unavailable or needs connection.
   * Null for browser-direct (crypto) streams. See `describeRelayStatus`.
   */
  liveStatus: RelayStatus | null;
  /**
   * R22-02: the relayed stream's newest quote event (OANDA bid/ask; Alpaca
   * IEX sends a last trade only), held only while `options.quote` asks for
   * it. Null for browser-direct streams and for another dataset.
   */
  relayQuote: RelayQuote | null;
  /** Merge a live bar (and the bar it closed) into this pane's series. */
  mergeLiveBars: (closed: Candle | null, current: Candle) => void;
  /** Force a reload of this window, bypassing the cache. */
  reload: () => void;
}

/** Milliseconds from `now` to the next UTC midnight (review L1: the adjustment anchor's boundary). */
export function msUntilNextUtcDay(now: number): number {
  const day = 86_400_000;
  return day - (((now % day) + day) % day);
}

/** A window's identity, with the adjustment only when it has one (so other markets' keys are unchanged). */
function windowOf(symbol: string, interval: Resolution, bars: number,
  adjustment: HistoryRequest["adjustment"]): HistoryRequest {
  return adjustment ? { symbol, interval, bars, adjustment } : { symbol, interval, bars };
}

/*
 * ── R26 E-14: one merge per tick ──────────────────────────────────────────
 *
 * The chart page reads the focused pane's window a second time (replay
 * picker, MA readout, the workspace's Last). It used to run its OWN live
 * subscription for that, so every canonical tick was merged twice (two
 * `mergeLiveBarsInto` passes over up to 10 000 bars, two `applyLiveBar`s) and
 * set state on the whole page from inside the stream callback. A live reader
 * (a pane) now PUBLISHES its held window and whether its stream is live, by
 * window; a `live: "follow"` reader adopts that exact object — same bars, same
 * stale flag, no second merge — and opens no stream or poll of its own.
 */
interface SharedWindow { owner: object; held: HeldWindow; streamLive: boolean }
const sharedWindows = new Map<string, SharedWindow>();
const sharedListeners = new Map<string, Set<() => void>>();

function notifyShared(key: string): void {
  for (const listener of sharedListeners.get(key) ?? []) listener();
}

function subscribeShared(key: string, listener: () => void): () => void {
  let set = sharedListeners.get(key);
  if (!set) { set = new Set(); sharedListeners.set(key, set); }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) sharedListeners.delete(key);
  };
}

export interface HeldWindow {
  candles: Candle[];
  dataset: HistoryRequest;
  /**
   * Carried in the same object as the bars it describes, so no render can see
   * a fresh series under a stale flag or the reverse.
   */
  stale: boolean;
}

const STREAM_INTERVALS: Readonly<Record<string, readonly Resolution[]>> = {
  // R24: none for COINBASE — Coinbase Exchange's public feed has no candle channel
  // ("candles is not a valid channel"); its bars refresh from the REST tail poll.
  BYBIT: ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d"],
  OKX: ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d"],
  KRAKEN: ["1m", "5m", "15m", "30m", "1h", "4h", "1d"],
  KUCOIN: ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d"],
  GATEIO: ["1m", "5m", "15m", "30m", "1h", "4h", "8h", "1d"],
  HYPERLIQUID: ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d"],
};

/**
 * R25 review finish-2 m2: one tail read per dataset at a time. The page and
 * the pane each hold the focused chart's history (two hook instances), so
 * every poll went out twice, a millisecond apart — double the venue's load and
 * a likely cause of Coinbase's 429s. A read started under a second ago is
 * joined instead.
 */
const tailReads = new Map<string, { at: number; read: Promise<Candle[]> }>();
export function sharedTailRead(key: string, read: () => Promise<Candle[]>, now = Date.now()): Promise<Candle[]> {
  const held = tailReads.get(key);
  if (held && now - held.at < 1_000) return held.read;
  const entry = { at: now, read: read() };
  tailReads.set(key, entry);
  entry.read.catch(() => { if (tailReads.get(key) === entry) tailReads.delete(key); });
  return entry.read;
}

/** The REST tail poll: a slow fallback beside a stream, the only source without one (R25 P0). */
export const STREAM_FALLBACK_POLL_MS = 15_000;
/** R25: the window drawn first on a cold switch, before the pane's full depth arrives. */
export const FIRST_PAINT_BARS = 1500;
export const POLL_ONLY_MS = 5_000;

/** Intervals the server relay folds from provider minutes (backend market/liveRelay.ts). */
export const RELAY_STREAM_INTERVALS: readonly Resolution[] = ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"];

/** A 24/7 crypto venue (spot/perpetual/future): the only kind polled at the fast rate when it has no stream. */
function continuousVenue(symbol: string): boolean {
  const parts = canonicalDisplayParts(symbol);
  return !!parts && ["spot", "perpetual", "future"].includes(parts.type);
}

/** Avoid asking for a stream the provider contract says cannot exist. */
export function canonicalCandleStreamSupported(symbol: string, interval: Resolution): boolean {
  // A calendar bar (`1W`, `1M`…) has no provider stream: see the calendar poll.
  if (isCalendarResolution(interval)) return false;
  const parts = canonicalDisplayParts(symbol);
  // Keyed providers (Alpaca stocks/ETFs, OANDA FX) stream through this app's server.
  if (parts && (["stock", "etf", "fx_pair"].includes(parts.type) || (parts.type === "commodity" && parts.venue === "OANDA"))) {
    return RELAY_STREAM_INTERVALS.includes(interval);
  }
  if (!parts || !["spot", "perpetual", "future"].includes(parts.type)) return false;
  if (parts.venue === "BINANCE") return true;
  return STREAM_INTERVALS[parts.venue]?.includes(interval) === true;
}

/**
 * One window, with its freshness measured against the grid at `now`.
 *
 * Exported so a test can build a held window the same way the hook does,
 * rather than hand-assembling one whose `stale` flag disagrees with its bars.
 */
export function heldWindow(
  candles: Candle[], dataset: HistoryRequest, now = Date.now()
): HeldWindow {
  return { candles, dataset, stale: isSessionMarketId(dataset.symbol)
    ? false : isTailStale(candles, dataset.interval, now) };
}

function sameBar(a: Candle, b: Candle): boolean {
  return a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close
    && a.volume === b.volume && a.closeTime === b.closeTime && a.sourceBarCount === b.sourceBarCount
    && a.expectedSourceBarCount === b.expectedSourceBarCount && a.noTradeBefore === b.noTradeBefore;
}

/**
 * Fold a live bar (and the bar it closed) into a held window.
 *
 * Returns the same object when nothing changed — including when the bar
 * belongs to a different symbol or interval than the window holds, which is
 * the cross-dataset write this refuses to make. Exported for the tests.
 */
export function mergeLiveBarsInto(
  held: HeldWindow, closed: Candle | null, current: Candle
): HeldWindow {
  if (datasetKey(current) !== datasetKey(held.dataset)) return held;
  /*
   * W2D-01: a live bar is news about a HISTORY, never a history of its own.
   *
   * A window with no bars is a load that has not landed (a pane that has just
   * mounted, a market family cleared at its identity transition). Appending
   * here turned the first one to three frames of the feed — or the canonical
   * tail refresh's `limit=3` — into a "dataset" that every reader then drew
   * and every study computed over: an ATR of two points, an RSI with nothing
   * but its levels. The bars arrive with the load; until then there is
   * nothing to extend.
   */
  if (held.candles.length === 0) return held;
  const next = held.candles.slice();
  let changed = false;
  for (const bar of [closed, current]) {
    if (!bar || datasetKey(bar) !== datasetKey(held.dataset)) continue;
    const index = next.findIndex((candidate) => candidate.openTime === bar.openTime);
    if (index >= 0) {
      // R26 E-14: a frame that repeats the bar already held is not news.
      if (sameBar(next[index]!, bar)) continue;
      next[index] = bar; changed = true;
    }
    else if (next.length === 0 || bar.openTime > next[next.length - 1]!.openTime) {
      /*
       * A bar far past the tail is the FIRST frame after a sleep, an outage or
       * a backend restart, and appending it would stitch the series across a
       * multi-hour hole — then make the window measure as current, because its
       * newest bar now is. Refuse the append and say the window is behind
       * instead: the repair path is what closes a hole, not the tick that
       * revealed it.
       */
      const behind = barsBehind(next[next.length - 1]?.openTime ?? null,
        held.dataset.interval, bar.openTime);
      if (next.length > 0 && behind > TAIL_TOLERANCE_BARS) {
        return held.stale ? held : { ...held, stale: true };
      }
      next.push(bar); changed = true;
    }
  }
  if (!changed) return held;
  const bars = held.dataset.bars;
  // A tick that reaches the current slot is exactly what makes a stale window
  // current again, so freshness is re-measured here rather than left behind.
  return heldWindow(next.length > bars ? next.slice(-bars) : next, held.dataset);
}

/**
 * Whether the slow REST tail poll may rest because the relay is current.
 *
 * A relay that is live but says recent bars are missing (`gap_unfilled`: its
 * REST refill after a reconnect failed) is NOT current — it holds back every
 * bar that spans the hole — so the poll keeps the chart moving until the
 * relay's repaired snapshot arrives (review F3). Exported for the tests.
 */
export function relayPollSuppressed(status: Pick<RelayStatus, "state" | "reasonCode"> | null): boolean {
  if (!status) return false;
  if (status.state === "live") return status.reasonCode !== "gap_unfilled";
  return status.state === "market_closed" || status.state === "needs_connection";
}

/** Merge the relay's covered slots. The snapshot may omit a gap while REST repairs it. */
export function spliceRelayBarsInto(held: HeldWindow, bars: readonly Candle[]): HeldWindow {
  if (held.candles.length === 0) return held;
  const own = bars.filter((bar) => datasetKey(bar) === datasetKey(held.dataset));
  if (own.length === 0 || own[own.length - 1]!.openTime < held.candles[held.candles.length - 1]!.openTime) return held;
  const byOpen = new Map(held.candles.map((bar) => [bar.openTime, bar]));
  for (const bar of own) byOpen.set(bar.openTime, bar);
  const next = [...byOpen.values()].sort((a, b) => a.openTime - b.openTime).slice(-held.dataset.bars);
  return heldWindow(next, held.dataset);
}

/**
 * R24: how many whole slots are MISSING between the held tail and a live bar
 * that would be appended after it (0 = contiguous). 24/7 markets only: a
 * session market's overnight or weekend buckets are a closure, not a hole.
 */
export function liveGapSlots(held: HeldWindow, bar: Candle): number {
  const tail = held.candles[held.candles.length - 1];
  if (!tail || isSessionMarketId(held.dataset.symbol) || isCalendarResolution(held.dataset.interval)) return 0;
  const missing = Math.round((bar.openTime - tail.openTime) / resolutionMs(held.dataset.interval)) - 1;
  return missing > 0 ? missing : 0;
}

/**
 * R24: fill a hole with the provider's own bars — only slots the window does
 * NOT hold are added (a live bar already there is never overwritten by an
 * older REST read), nothing is synthesised for a slot the provider did not
 * return, and freshness is re-measured. Exported for the tests.
 */
export function fillGapInto(held: HeldWindow, bars: readonly Candle[]): HeldWindow {
  if (held.candles.length === 0) return held;
  const byOpen = new Map(held.candles.map((bar) => [bar.openTime, bar]));
  let added = false;
  for (const bar of bars) {
    if (datasetKey(bar) !== datasetKey(held.dataset) || byOpen.has(bar.openTime)) continue;
    byOpen.set(bar.openTime, bar); added = true;
  }
  if (!added) return held;
  const next = [...byOpen.values()].sort((a, b) => a.openTime - b.openTime).slice(-held.dataset.bars);
  return heldWindow(next, held.dataset);
}

export function useCandleHistory(
  request: HistoryRequest,
  options: {
    enabled?: boolean;
    /**
     * IO-A2: whether this reader wants the window kept CURRENT, as well as
     * loaded. Default true.
     *
     * `enabled` gated everything at once, so the only way to stop a live merge
     * was to stop loading, and a caller that needed the bars but not the ticks
     * could not say so. The chart page is exactly that caller during replay:
     * `useLivePrice` has been mounted `{ enabled: !replayActive }` for as long
     * as replay has existed, and the comment above `activeHistory` asserted it
     * "never receives live klines" — which was true of a legacy symbol and
     * false of a canonical one, where this hook runs its own provider stream
     * and a fifteen-second REST tail.
     *
     * A replay is a window onto history. Streaming new bars into it is work
     * nobody asked for even when it is harmless, and it was not harmless.
     */
    live?: boolean | "follow";
    /** R22-02: keep the relayed stream's quote events (they re-render on every tick). Default false. */
    quote?: boolean;
  } = {}
): CandleHistoryState {
  const enabled = options.enabled !== false;
  // R26 E-14: a follower adopts a live reader's published window instead of streaming itself.
  const follow = enabled && options.live === "follow";
  const live = enabled && options.live !== false && !follow;
  const { symbol, interval, bars } = request;
  // OWNER17 CH-01: a stock/ETF's series; undefined on every other market (`requestAdjustment`).
  const adjustment = request.adjustment;
  // Candles and their identity change together, in one state, so a render
  // can never see new candles under an old identity or the reverse.
  const [held, setHeld] = useState<HeldWindow>(
    () => heldWindow(candleHistory.peek(request) ?? [], windowOf(symbol, interval, bars, adjustment)));
  const [loading, setLoading] = useState(false);
  /*
   * REV-UX-01: the headline and the cause are SEPARATE, and always have been
   * in this hook's own documented contract above — the stream-warning path
   * honoured it and the hard-error path did not, so a 502 from the candles
   * route put `invalid SOLUSDT 15m backfill: invalid_close_time` across the
   * top of the plot as the most prominent sentence on the page.
   *
   * Holding one object rather than two pieces of state is what makes that
   * impossible rather than merely discouraged: there is no way to set the
   * headline without having said what the cause was.
   */
  const [failure, setFailure] = useState<FailureCopy | null>(null);
  const [streamWarning, setStreamWarning] =
    useState<{ message: string; detail: string | null } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  /** A relayed (keyed-provider) stream's truthful state, for the chart badge. Keyed by dataset. */
  const [relay, setRelay] = useState<{ key: string; status: RelayStatus } | null>(null);
  const relayStateRef = useRef<RelayStatus["state"] | null>(null);
  const relayStatusRef = useRef<RelayStatus | null>(null);
  const [relayQuote, setRelayQuote] = useState<{ key: string; quote: RelayQuote } | null>(null);
  const wantQuote = options.quote === true;
  const wantQuoteRef = useRef(wantQuote);
  wantQuoteRef.current = wantQuote;
  const heldRef = useRef(held);
  heldRef.current = held;
  /*
   * Which dataset's stream last delivered a frame, rather than a bare flag: a
   * key cannot go stale across a symbol or interval switch — another dataset's
   * stream simply is not this one's — so nothing has to remember to reset it.
   */
  const [liveStreamKey, setLiveStreamKey] = useState<string | null>(null);
  const ownStreamLive = liveStreamKey === datasetKey({ symbol: request.symbol, interval: request.interval });
  const [followedStreamLive, setFollowedStreamLive] = useState(false);
  const followedLiveRef = useRef(false);
  const streamLive = follow ? followedStreamLive : ownStreamLive;

  const requestSeq = useRef(new LatestRequest());
  const inFlight = useRef(new CancellableRequest());

  const load = useCallback(async () => {
    if (!enabled) return;
    const window_ = windowOf(symbol, interval, bars, adjustment);
    const token = requestSeq.current.next();
    const cached = candleHistory.peek(window_);
    if (cached) {
      setHeld(heldWindow(cached, window_));
      setFailure(null); setLoading(false); return;
    }
    // X5 credential/subscription-gated markets commonly fail before returning
    // their first bar. Keeping the previous symbol's window under the new FX,
    // futures or index legend would falsely relabel those prices. Clear only
    // this market family at the identity transition; the explicit feed error
    // then appears over an empty plot rather than over somebody else's bars.
    if (isTraditionalInstrumentId(symbol)) setHeld(heldWindow([], window_));
    const signal = inFlight.current.start();
    setLoading(true);
    setFailure(null);
    try {
      /*
       * R25 re-review #3: first paint from a SHORT window, then the full depth.
       *
       * A cold switch asked for the pane's whole depth (10 000 bars) before
       * drawing anything, and on a venue that pages 300 bars at a time and has
       * no native interval (Coinbase 4h = 40 000 1h bars, ~134 pages) that was
       * 12–13 s of server time with an empty or stale plot. The recent bars are
       * drawn as soon as they arrive; the full window follows in the SAME
       * request slot (sequential — the account allows two history loads at
       * once, and a parallel pair would starve the next pane) and replaces
       * them. Nothing is invented: both are the provider's bars.
       */
      if (bars > FIRST_PAINT_BARS && !isTraditionalInstrumentId(symbol)) {
        const quick = windowOf(symbol, interval, FIRST_PAINT_BARS, adjustment);
        const first = candleHistory.peek(quick) ?? await candleHistory.load(quick, loadCandleWindow, signal);
        if (!requestSeq.current.isCurrent(token)) return;
        if (first.length > 0) setHeld(heldWindow(first, window_));
      }
      const data = await candleHistory.load(window_, loadCandleWindow, signal);
      // The response is applied ONLY if it is still the one being waited for.
      if (!requestSeq.current.isCurrent(token)) return;
      setHeld(heldWindow(data, window_));
    } catch (cause) {
      // An abort is this pane superseding itself, not a failure to report.
      if (isAbortError(cause)) return;
      if (!requestSeq.current.isCurrent(token)) return;
      setFailure(describeFailure(cause, "Price history"));
    } finally {
      if (requestSeq.current.isCurrent(token)) setLoading(false);
    }
    // `reloadNonce` is a deliberate trigger, not a value this body reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, interval, bars, adjustment, enabled, reloadNonce]);

  useEffect(() => { void load(); }, [load]);

  // R26 E-14: a live reader publishes what it holds, for followers of the same window.
  const publishOwner = useRef({});
  const heldKey = historyKey(held.dataset);
  useEffect(() => {
    if (!live) return;
    sharedWindows.set(heldKey, { owner: publishOwner.current, held, streamLive: ownStreamLive });
    notifyShared(heldKey);
  }, [live, heldKey, held, ownStreamLive]);
  // Withdrawn only when this reader stops being live for that window (not on every tick).
  useEffect(() => {
    if (!live) return undefined;
    const owner = publishOwner.current;
    return () => {
      if (sharedWindows.get(heldKey)?.owner !== owner) return;
      sharedWindows.delete(heldKey);
      notifyShared(heldKey);
    };
  }, [live, heldKey]);

  const followKey = historyKey(windowOf(symbol, interval, bars, adjustment));
  useEffect(() => {
    if (!follow) { followedLiveRef.current = false; setFollowedStreamLive(false); return undefined; }
    const adopt = (): void => {
      const shared = sharedWindows.get(followKey);
      const liveNow = shared?.streamLive ?? false;
      if (followedLiveRef.current !== liveNow) { followedLiveRef.current = liveNow; setFollowedStreamLive(liveNow); }
      if (!shared || shared.held.candles.length === 0 || heldRef.current === shared.held) return;
      setHeld(shared.held);
    };
    adopt();
    return subscribeShared(followKey, adopt);
  }, [follow, followKey]);

  // Unmounting must not leave a request running against a dead pane. The cache
  // only cancels upstream when the LAST waiter has gone, so a pane closing
  // mid-load cannot pull the data out from under another pane.
  useEffect(() => {
    const controller = inFlight.current;
    const seq = requestSeq.current;
    return () => { controller.cancel(); seq.invalidate(); };
  }, []);

  const mergeLiveBars = useCallback((closed: Candle | null, current: Candle) => {
    setHeld((existing) => mergeLiveBarsInto(existing, closed, current));
    // Keep the shared window fresh so a pane opened a moment later does not
    // paint a bar that has already closed. Scoped by the BAR's own identity,
    // never by this pane's current request, which may be ahead of the bar.
    if (closed) candleHistory.applyLiveBar(closed.symbol, closed.interval, closed);
    candleHistory.applyLiveBar(current.symbol, current.interval, current);
  }, []);

  const reload = useCallback(() => {
    const window_ = windowOf(symbol, interval, bars, adjustment);
    candleHistory.invalidate(window_);
    // A reload is the user (or a recovering feed) saying "try again now", so
    // the repair cooldown is released for this window rather than making the
    // refresh a no-op after one failed attempt.
    releaseTailRepair(historyKey(window_));
    setReloadNonce((n) => n + 1);
  }, [symbol, interval, bars, adjustment]);

  /*
   * A feed coming back to life is the moment a window that fell behind can be
   * repaired.
   *
   * A chart left open across a sleep, an outage or a backend restart is never
   * re-loaded by anything: `load` runs on symbol, interval, depth and an
   * explicit reload, and none of those happen. The stream registry already
   * tells every consumer when its socket reaches `live`, so that transition is
   * the trigger — and only while the window is actually behind, so a normal
   * reconnect on a healthy chart costs nothing.
   *
   * Bounded twice over: once per transition rather than per frame, and the
   * repair itself still claims the per-window cooldown.
   */
  const staleRef = useRef(held.stale);
  staleRef.current = held.stale;
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  /*
   * OWNER17 CH-01 review L1: an adjusted stock window is scaled to the day it
   * was read (the server anchors it at that UTC date). A tab left open across
   * a split's ex-date would otherwise keep yesterday's scale under today's
   * post-split live bars. So the window is re-read just after each UTC
   * midnight — the anchor's own boundary — once per day, never per tick.
   */
  useEffect(() => {
    if (!enabled || !adjustment || adjustment === "raw" || typeof window === "undefined") return;
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(() => { reloadRef.current(); schedule(); }, msUntilNextUtcDay(Date.now()) + 5_000);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [enabled, adjustment]);

  useEffect(() => {
    if (!live || typeof window === "undefined" || isCanonicalInstrumentId(symbol) ||
      isCalendarResolution(interval)) return;
    let seenFirst = false;
    let wasLive = false;
    return marketFeed.subscribe(symbol, interval, {
      onStatus: (status) => {
        const live = status === "live" || status === "open";
        // The first callback is the CURRENT state, delivered synchronously on
        // subscribe. It is not a transition, and acting on it would re-fetch
        // the window the load that just ran has already repaired or failed to.
        if (seenFirst && live && !wasLive && staleRef.current) reloadRef.current();
        seenFirst = true;
        wasLive = live;
      },
    });
  }, [symbol, interval, live]);

  /* Canonical instruments stream through the provider contract. A slow REST
   * tail poll remains as an explicit degraded-mode fallback. */
  const canonicalStreamReady = datasetKey(held.dataset) === datasetKey({ symbol, interval }) &&
    held.candles.length > 0;
  useEffect(() => {
    /*
     * R25 review P0: the REST tail poll is NOT conditional on stream support.
     * R24 took COINBASE out of `STREAM_INTERVALS` (its public feed has no candle
     * channel) and this effect returned early for it — so the venue the comment
     * above says "refreshes from the REST tail poll" got neither a stream nor
     * the poll, and the owner's default Coinbase chart froze on its last bar
     * and turned "Data delayed". A venue with no stream is POLLED (faster, as
     * the poll is then its only source); one with a stream keeps the slow poll
     * as its fallback. Calendar bars have their own poll below.
     */
    if (!live || !isCanonicalInstrumentId(symbol) || !canonicalStreamReady || isCalendarResolution(interval)) return;
    const streaming = canonicalCandleStreamSupported(symbol, interval);
    let stopped = false;
    let gapFilling = false;
    let release: (() => void) | null = null;
    const controller = new AbortController();
    const key = datasetKey({ symbol, interval });
    relayStateRef.current = null;
    relayStatusRef.current = null;
    const refresh = async () => {
      // A live (or closed) relay is already current; polling would only race it.
      // A live relay with recent bars missing is not: the poll fills in (F3).
      if (relayPollSuppressed(relayStatusRef.current)) return;
      const now = Date.now();
      try {
        const tail = await sharedTailRead(`${symbol}|${interval}|${adjustment ?? ""}`, () => api.candlesRange(symbol, interval,
          now - resolutionMs(interval) * 2, now, 3, controller.signal, "chart", adjustment));
        if (stopped || tail.length === 0) return;
        const current = tail[tail.length - 1]!;
        mergeLiveBars(tail.length > 1 ? tail[tail.length - 2]! : null, current);
      } catch (cause) {
        if (!isAbortError(cause)) {
          setStreamWarning({
            message: "The latest bars could not be refreshed.",
            detail: (cause as Error).message,
          });
        }
      }
    };
    if (streaming) void api.marketStream(symbol, "candle", interval, controller.signal).then((config) => {
      if (stopped) return;
      const tail = heldRef.current.candles;
      release = subscribeCanonicalMarket(config, "candle", interval, {
        since: datasetKey(heldRef.current.dataset) === key ? tail[tail.length - 1]?.openTime : undefined,
        onRelayStatus: (status) => {
          relayStateRef.current = status.state;
          relayStatusRef.current = status;
          setRelay({ key, status });
          if (status.state !== "live") setLiveStreamKey(null);
          setStreamWarning(null);
        },
        onEvent: (event) => {
          if (event.kind === "candles") {
            setHeld((existing) => spliceRelayBarsInto(existing, event.candles));
            for (const bar of event.candles) candleHistory.applyLiveBar(bar.symbol, bar.interval, bar);
            if (relayStateRef.current === "live") setLiveStreamKey(key);
            return;
          }
          if (event.kind === "ticker") {
            if (wantQuoteRef.current) {
              setRelayQuote({ key, quote: { observedAt: event.observedAt, bid: event.bid, ask: event.ask } });
            }
            return;
          }
          if (event.kind !== "candle") return;
          setStreamWarning(null);
          if (relayStateRef.current === null || relayStateRef.current === "live") setLiveStreamKey(key);
          /*
           * R24: the first frame after a reconnect can land a slot or more past
           * the tail. It is still folded in (the chart keeps moving), and the
           * missing slots are read ONCE from the provider's REST history and
           * filled — never synthesised. Before this a one-slot hole stayed
           * until a reload: within tolerance, so nothing repaired it.
           */
          const missing = datasetKey(heldRef.current.dataset) === key ? liveGapSlots(heldRef.current, event.candle) : 0;
          if (missing > 0 && !gapFilling) {
            gapFilling = true;
            const from = heldRef.current.candles[heldRef.current.candles.length - 1]!.openTime;
            void api.candlesRange(symbol, interval, from, event.candle.openTime, missing + 2,
              controller.signal, "chart", adjustment)
              .then((bars) => { if (!stopped && bars.length > 0) setHeld((existing) => fillGapInto(existing, bars)); })
              .catch(() => { /* the gap stays visible ("missing" in the legend); the next reconnect retries */ })
              .finally(() => { gapFilling = false; });
          }
          mergeLiveBars(null, event.candle);
        },
        onState: (state) => {
          if (state.status === "live") setStreamWarning(null);
          else setLiveStreamKey(null);
          if (state.status === "stale" || (state.status === "reconnecting" && state.everLive)) {
            setStreamWarning({
              message: "Live updates are behind — refreshing on a timer.",
              detail: "The provider's stream went stale. The REST tail refresh remains active, "
                + "so bars keep arriving, just less promptly.",
            });
          }
        },
      });
    }).catch((cause) => {
      if (!isAbortError(cause)) {
        setStreamWarning({
          message: "Live updates unavailable — refreshing on a timer.",
          detail: (cause as Error).message,
        });
      }
    });
    void refresh();
    const timer = window.setInterval(() => { void refresh(); },
      streaming || !continuousVenue(symbol) ? STREAM_FALLBACK_POLL_MS : POLL_ONLY_MS);
    /*
     * R25 C5: a hidden tab's interval is throttled (Chrome: one wake-up a
     * minute after five minutes hidden), so a poll-only venue's chart and tab
     * title fell up to a minute behind and stayed there until the next tick of
     * the throttled timer. Coming back to the front reads the tail at once.
     */
    const onVisible = (): void => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true; controller.abort(); release?.(); window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [live, symbol, interval, adjustment, canonicalStreamReady, mergeLiveBars]);

  /*
   * Calendar bars (`1W`, `1M`, `3M`, `12M`; owner decision 2026-12-17) have no
   * kline or relay stream, and a mid-period subscription could not know the
   * period's open or volume. The forming period is re-read instead from the
   * server's calendar fold of the daily bars, on the same 15 s timer as the
   * canonical fallback above — for every market, Binance pairs included.
   */
  const calendarChart = isCalendarResolution(interval);
  useEffect(() => {
    if (!live || !calendarChart || !canonicalStreamReady || typeof window === "undefined") return;
    const controller = new AbortController();
    const refresh = async () => {
      const now = Date.now();
      try {
        const tail = await sharedTailRead(`${symbol}|${interval}|${adjustment ?? ""}`, () => api.candlesRange(symbol, interval,
          now - resolutionMs(interval) * 2, now, 3, controller.signal, "chart", adjustment));
        if (controller.signal.aborted || tail.length === 0) return;
        mergeLiveBars(tail.length > 1 ? tail[tail.length - 2]! : null, tail[tail.length - 1]!);
      } catch (cause) {
        if (!isAbortError(cause)) {
          setStreamWarning({
            message: "The latest bars could not be refreshed.",
            detail: (cause as Error).message,
          });
        }
      }
    };
    const timer = window.setInterval(() => { void refresh(); }, 15_000);
    // R25 C5: as above — a tab returning to the front does not wait for the throttled timer.
    const onVisible = (): void => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort(); window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [live, calendarChart, symbol, interval, adjustment, canonicalStreamReady, mergeLiveBars]);

  return useMemo(
    () => ({
      candles: held.candles, dataset: held.dataset, stale: held.stale,
      loading,
      error: failure?.headline ?? streamWarning?.message ?? null,
      errorDetail: failure?.detail ?? (failure ? null : streamWarning?.detail ?? null),
      errorLevel: failure ? "error" : streamWarning ? "notice" : null,
      streamLive,
      liveStatus: relay && relay.key === datasetKey({ symbol: request.symbol, interval: request.interval })
        ? relay.status : null,
      relayQuote: wantQuote && relayQuote && relayQuote.key === datasetKey({ symbol: request.symbol, interval: request.interval })
        ? relayQuote.quote : null,
      mergeLiveBars, reload,
    }),
    [held, loading, failure, streamWarning, streamLive, relay, relayQuote, wantQuote, request.symbol, request.interval,
      mergeLiveBars, reload]
  );
}

export type { Resolution };
