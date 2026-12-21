"use client";
/**
 * Last price and 24h change for the symbols a watchlist shows.
 *
 * ── Two sources, one row ────────────────────────────────────────────────────
 *
 * The rows used to be blank until the first `@miniTicker` frame arrived, and
 * stayed blank forever on a network where the stream host is fenced. Now the
 * list is SEEDED through this app's own server (`/api/symbols/tickers`, which
 * proxies Binance's public 24h ticker through the backend's configured
 * market-data host) and then kept moving by the stream. A seeded value is a
 * real exchange quote a few seconds old, and the row says which it has.
 *
 * ── Stream lifecycle ────────────────────────────────────────────────────────
 *
 * The socket is `lib/marketStream`'s: origin fallback, bounded reconnect and
 * the silence watchdog come with it. The old per-component socket had none of
 * those — a closed socket stayed closed until the symbol set changed.
 */
import { useEffect, useMemo, useState } from "react";
import { api, ApiError, type Ticker24h } from "./api";
import { describeFailure, failureReason } from "./errorCopy";
import { isAbortError } from "./requestGuard";
import {
  combinedStreamPath, marketStreams, miniTickerStreamName, type StreamState,
} from "./marketStream";
import { canonicalDisplayParts, isCanonicalInstrumentId } from "./instrument";
import { subscribeCanonicalMarket } from "./canonicalMarketStream";
import { percentChange } from "./changeMetric";
import { startVisiblePolling } from "./visiblePolling";
import type { SymbolInfo } from "./types";

export interface WatchlistTicker {
  last: number;
  chg: number;
  chgPct: number;
  /** `stream` once a frame has arrived for this symbol; `seed` before then. */
  source: "seed" | "stream" | "poll";
  stale?: boolean;
  changeKnown?: boolean;
  providerId?: string;
  /**
   * The rest of the 24h ticker, where the provider supplies it (TVP8 R7-07).
   *
   * `undefined` means NOT SUPPLIED, and the details block says so rather than
   * printing a zero. Only the Binance 24h seed carries these today; a value
   * that arrives once survives the stream frames that follow, because a
   * `@miniTicker` frame is last-and-open only and losing the volume on the
   * first tick would make the row flicker between a number and a dash.
   */
  volume?: number;
  quoteVolume?: number;
  high?: number;
  low?: number;
}

/** The 24h statistics a stream frame does not carry, kept across one. */
function retainedStats(previous: WatchlistTicker | undefined): Pick<WatchlistTicker,
  "volume" | "quoteVolume" | "high" | "low"> {
  return previous === undefined ? {} : {
    volume: previous.volume, quoteVolume: previous.quoteVolume,
    high: previous.high, low: previous.low,
  };
}

interface RawMiniTicker {
  data?: { s: string; c: string; o: string };
}

export function watchlistStreamKey(symbols: readonly string[]): string {
  return `watchlist|${symbols.map((s) => s.toUpperCase()).sort().join(",")}`;
}

export function tickerFrom(last: number, open: number, source: WatchlistTicker["source"]): WatchlistTicker {
  // R25 C2: the `24h` basis of `lib/changeMetric`, by its one formula.
  return { last, chg: last - open, chgPct: percentChange(last, open) ?? 0,
    source, changeKnown: true };
}

/** R26 E-13: the REST refresh cadence the header promises ("refresh every 15 seconds"). */
export const WATCHLIST_POLL_MS = 15_000;
let watchlistPollMs = WATCHLIST_POLL_MS;
/** Tests only: refresh faster than every 15 s. */
export function setWatchlistPollMsForTests(ms: number | null): void { watchlistPollMs = ms ?? WATCHLIST_POLL_MS; }

const IDLE: StreamState = { status: "idle", origin: null, attempt: 0, everLive: false, refused: [] };
export const MAX_CANONICAL_WATCHLIST_STREAMS = 12;
const DIRECT_STREAM_VENUES = new Set(["COINBASE", "BYBIT", "OKX", "KRAKEN", "KUCOIN", "GATEIO"]);

/** Catalog-only/auth-gated markets deliberately stay on the shared snapshot.
 * Asking their stream endpoint only to receive an expected 422 turns an
 * honest capability limitation into noisy console/network failures. */
export function directWatchlistStreamSupported(instrument: string): boolean {
  const parts = canonicalDisplayParts(instrument);
  return Boolean(parts && DIRECT_STREAM_VENUES.has(parts.venue) &&
    (parts.type === "spot" || parts.type === "perpetual" || parts.type === "future"));
}

/**
 * The rows that survive a change of membership: only symbols still on the
 * list. A symbol removed and later re-added must not come back wearing the
 * quote it had when it left — a `stream`-tagged value the seed would then
 * refuse to refresh — so its entry is dropped with it, and the row is `—`
 * until the seed or the next frame gives it a current value.
 */
export function retainTickers(
  current: Record<string, WatchlistTicker>, symbols: readonly string[],
): Record<string, WatchlistTicker> {
  const keep = new Set(symbols.map((s) => isCanonicalInstrumentId(s) ? s : s.toUpperCase()));
  const next: Record<string, WatchlistTicker> = {};
  for (const [symbol, ticker] of Object.entries(current)) if (keep.has(symbol)) next[symbol] = ticker;
  return next;
}

/**
 * DATA-06: the server's typed answer that Binance cannot be reached from this
 * installation (HTTP 422 with the venue's own reason, e.g. "Binance is not
 * available from this location"), or null for any other failure.
 */
export function binanceRefusal(cause: unknown): string | null {
  return cause instanceof ApiError && cause.status === 422 && cause.detail ? cause.detail : null;
}

/*
 * OWNER17 console: a refusal this page has already been given is not asked
 * for again. Each refused seed is a red 422 line in the browser console and
 * another upstream Binance call, and the answer is about this installation's
 * location, so the rows say "not available here" from the remembered reason
 * instead. Held as long as the server holds its own (BINANCE_SPOT_REFUSAL_
 * MEMORY_MS, 10 minutes); a reload asks once more. Where Binance answers
 * nothing is remembered and every seed is requested exactly as before.
 */
const BINANCE_REFUSAL_MEMORY_MS = 10 * 60_000;
let rememberedRefusal: { reason: string; at: number } | null = null;

/** Test seam: forget a remembered refusal (each DOM test is a fresh page). */
export function resetBinanceRefusalMemo(): void { rememberedRefusal = null; inflightSeed = null; }

/*
 * A seed already on its way. Two hook instances mounting together (or a dev
 * double mount) used to send two requests before either answer arrived, so a
 * refused location still logged two 422s per page load. A later caller waits
 * for the request in flight and then reads the memo: refused → no request;
 * answered → it asks for its own symbols exactly as before.
 */
let inflightSeed: Promise<unknown> | null = null;

function remembered(): string | null {
  return rememberedRefusal && Date.now() - rememberedRefusal.at < BINANCE_REFUSAL_MEMORY_MS
    ? rememberedRefusal.reason : null;
}

/** `api.tickers`, answering a location refusal already given on this page without a request. */
export async function binanceSeedTickers(symbols: readonly string[], signal?: AbortSignal): Promise<Ticker24h[]> {
  const known = remembered();
  if (known !== null) throw new ApiError(422, known);
  if (inflightSeed) {
    await inflightSeed.catch(() => undefined);
    const learned = remembered();
    if (learned !== null) throw new ApiError(422, learned);
  }
  const request = api.tickers(symbols, signal);
  inflightSeed = request;
  try {
    return await request;
  } catch (cause) {
    const reason = binanceRefusal(cause);
    if (reason !== null) rememberedRefusal = { reason, at: Date.now() };
    throw cause;
  } finally {
    if (inflightSeed === request) inflightSeed = null;
  }
}

/** The header sentence for Binance rows on an installation that cannot reach Binance. */
export function binanceRowsUnavailableIssue(reason: string, symbols: readonly string[]): string {
  const named = symbols.slice(0, 4).join(", ") + (symbols.length > 4 ? ` and ${symbols.length - 4} more` : "");
  return `${reason.replace(/\.$/, "")}: ${named} ${symbols.length === 1 ? "is a Binance symbol" : "are Binance symbols"}, ` +
    "so no quote is shown for them and none is substituted. Add the Coinbase or Kraken pair from search to see its quotes.";
}

/**
 * DATA-06: the symbols the first-run "Main Watchlist" is created with.
 *
 * It is seeded from the installation's tracked symbols, which are Binance
 * spot pairs. Where Binance refuses this location those rows can never show
 * a quote, so the default list is created on Coinbase instead — only with
 * pairs Coinbase actually answers for, each row naming Coinbase as its
 * venue. Nothing is relabelled: a Binance row is never shown with another
 * venue's price, and a list that already exists is never rewritten.
 */
export async function defaultWatchlistSymbols(symbols: readonly SymbolInfo[], signal?: AbortSignal): Promise<string[]> {
  const ids = symbols.map((s) => s.canonicalId ?? s.symbol);
  const isBinance = (s: SymbolInfo) => {
    const parts = s.canonicalId ? canonicalDisplayParts(s.canonicalId) : null;
    return parts ? parts.venue === "BINANCE" && parts.type === "spot" : true;
  };
  const binance = symbols.filter(isBinance);
  if (binance.length === 0) return ids;
  try {
    await binanceSeedTickers(binance.map((s) => s.symbol.toUpperCase()), signal);
    return ids;
  } catch (cause) {
    if (binanceRefusal(cause) === null) return ids;
  }
  const candidates = [...new Set(binance.map((s) => s.baseAsset.toUpperCase()))]
    .map((base) => `instrument:v1:COINBASE:spot:${base}:USD:USD:spot`);
  const answered = await api.marketTickers(candidates, signal).catch(() => null);
  const found = new Set(answered?.providers.flatMap((group) => group.observations.map((row) => row.canonicalInstrumentId)) ?? []);
  const reachable = candidates.filter((id) => found.has(id));
  if (reachable.length === 0) return ids;
  return [...reachable, ...symbols.filter((s) => !isBinance(s)).map((s) => s.canonicalId ?? s.symbol)];
}

export function useWatchlistTickers(symbols: readonly string[]): {
  tickers: Record<string, WatchlistTicker>;
  stream: StreamState;
  issues: string[];
  /** Rows that cannot have a quote here, with the reason (DATA-06: Binance refused at this location). */
  unavailable: Record<string, string>;
} {
  const [tickers, setTickers] = useState<Record<string, WatchlistTicker>>({});
  const [stream, setStream] = useState<StreamState>(IDLE);
  const [canonicalStates, setCanonicalStates] = useState<Record<string, StreamState>>({});
  const [issues, setIssues] = useState<string[]>([]);
  const [binancePollIssue, setBinancePollIssue] = useState<string | null>(null);
  const [canonicalStreamEligible, setCanonicalStreamEligible] = useState<string[]>([]);
  /*
   * DATA-06: the Binance rows' seed answer gates their socket. Where Binance
   * refuses this location (HTTP 451 upstream, a typed 422 here) the browser's
   * `wss://stream.binance.com` socket can only fail too, so it is never
   * opened; the rows say why instead of showing a bare "—".
   * `null` = not answered yet; "ok" = open the socket.
   */
  const [binanceSeed, setBinanceSeed] = useState<{ key: string; refusal: string | null } | null>(null);
  // Identity by content, so a re-rendered parent with the same list does not
  // re-open the socket.
  const contentKey = symbols.map((s) => isCanonicalInstrumentId(s) ? s : s.toUpperCase()).join("\u0000");
  const list = useMemo(() => contentKey ? contentKey.split("\u0000") : [], [contentKey]);
  const canonical = useMemo(() => list.filter((s) => s.toLowerCase().startsWith("instrument:v1:")), [list]);
  // Migrated Binance Spot rows keep the economical combined mini-ticker
  // socket. Canonical persistence must not turn one legacy socket into one
  // socket per row after reload.
  const combined = useMemo(() => list.flatMap((storageKey) => {
    const parts = canonicalDisplayParts(storageKey);
    if (parts) return parts.venue === "BINANCE" && parts.type === "spot"
      ? [{ storageKey, providerSymbol: `${parts.base}${parts.quote}` }] : [];
    return [{ storageKey, providerSymbol: storageKey.toUpperCase() }];
  }), [list]);
  const combinedByProviderSymbol = useMemo(() => new Map(combined.map((item) =>
    [item.providerSymbol, item.storageKey])), [combined]);
  /*
   * ── TVP8 R7-09: five of eight rows read `—` on a fresh load ───────────────
   *
   * A canonical `instrument:v1:BINANCE:spot:…` row is never in `legacy`, so
   * the seed used to reach it only through `api.marketTickers` — a contract
   * that supplies `last` and no `open`, which is why the row was built with
   * `changeKnown: false` and printed a dash in Chg and Chg% until the first
   * `@miniTicker` frame for that pair landed. On a thin pair that is seconds;
   * the reviewer's 300 ms capture caught five rows dashed under a header that
   * said "live". The reference's rows arrive complete.
   *
   * `combined` is already exactly the set of rows that ride the Binance
   * mini-ticker socket — legacy tickers AND canonical Binance spot — so it is
   * also exactly the set the Binance 24h seed can answer for. Seeding through
   * it brings `open` with the seed, and the provider snapshot is left to the
   * rows it is the only source for.
   */
  const combinedKeys = useMemo(() => new Set(combined.map((item) => item.storageKey)), [combined]);
  const canonicalRemoteKey = canonical.filter((id) => !combinedKeys.has(id)).join("\u0000");
  const canonicalRemote = useMemo(() => canonicalRemoteKey ? canonicalRemoteKey.split("\u0000") : [],
    [canonicalRemoteKey]);
  const key = useMemo(() => watchlistStreamKey(combined.map((item) => item.storageKey)), [combined]);
  const directCanonicalKey = canonicalStreamEligible.join("\u0000");
  const directCanonical = useMemo(() => directCanonicalKey ? directCanonicalKey.split("\u0000") : [],
    [directCanonicalKey]);
  const canonicalLive = useMemo(() => directCanonical.slice(0, MAX_CANONICAL_WATCHLIST_STREAMS), [directCanonical]);

  // Seed: one same-origin request per symbol-set change. A stream tick that
  // arrives first is never overwritten by the slower seed.
  useEffect(() => {
    setTickers((current) => retainTickers(current, list));
    setCanonicalStreamEligible([]);
    if (list.length === 0) return;
    const controller = new AbortController();
    const binanceSymbols = combined.map((item) => item.providerSymbol);
    const binanceRead = (binanceSymbols.length > 0 ? binanceSeedTickers(binanceSymbols, controller.signal) : Promise.resolve([]))
      .then((rows) => ({ rows, error: null as string | null, refusal: null as string | null }))
      // REV-UX-01: the header shows this line; the cause is not the copy.
      .catch((cause) => {
        const refusal = binanceRefusal(cause);
        // A refusal is said once, below, for as long as it stands (the 15 s poll resets `issues`).
        return { rows: [], refusal, error: refusal ? null : describeFailure(cause, "Binance quotes").headline };
      });
    const canonicalRead = (canonicalRemote.length > 0 ? api.marketTickers(canonicalRemote, controller.signal) : Promise.resolve(null))
      .then((market) => ({ market, error: null as string | null }))
      .catch((cause) => ({ market: null, error: describeFailure(cause, "Provider quotes").headline }));
    void Promise.all([binanceRead, canonicalRead]).then(([binanceResult, canonicalResult]) => {
      if (controller.signal.aborted) return;
      setBinanceSeed({ key, refusal: binanceResult.refusal });
      const rows = binanceResult.rows;
      const market = canonicalResult.market;
      setCanonicalStreamEligible(market?.providers.flatMap((group) => group.observations)
        .map((row) => row.canonicalInstrumentId).filter(directWatchlistStreamSupported) ?? []);
      setIssues([...(market?.errors ?? []).map((item) => `${item.providerId}: ${item.error}`),
        ...((market?.missing ?? []).length ? [`${market!.missing.length} saved instrument(s) unavailable`] : []),
        ...[binanceResult.error, canonicalResult.error].filter((item): item is string => item !== null)]);
      setTickers((current) => {
        const next = { ...current };
        for (const row of rows) {
          const storageKey = combinedByProviderSymbol.get(row.symbol) ?? row.symbol;
          const stats = { volume: row.volume, quoteVolume: row.quoteVolume, high: row.high, low: row.low };
          if (next[storageKey]?.source === "stream") {
            // A frame beat the seed to the price; the 24h statistics it does
            // not carry are still this row's, so take those and leave the rest.
            next[storageKey] = { ...next[storageKey]!, ...stats };
            continue;
          }
          next[storageKey] = { ...tickerFrom(row.last, row.open, "seed"), ...stats };
        }
        for (const group of market?.providers ?? []) for (const row of group.observations) {
          const last = row.values.last;
          if (last === undefined || !Number.isFinite(last)) continue;
          next[row.canonicalInstrumentId] = { ...tickerFrom(last, last, "seed"),
            changeKnown: false, stale: row.freshness.state === "stale", providerId: group.providerId };
        }
        return next;
      });
    });
    return () => controller.abort();
  }, [list, combined, combinedByProviderSymbol, canonicalRemote, key]);

  const binanceAnswered = binanceSeed !== null && binanceSeed.key === key;
  const binanceRefused = binanceAnswered ? binanceSeed.refusal : null;
  useEffect(() => {
    // Opened once the seed has answered, and never where Binance refused it.
    if (combined.length === 0 || !binanceAnswered || binanceRefused !== null) { setStream(IDLE); return; }
    const path = combinedStreamPath(combined.map((item) => miniTickerStreamName(item.providerSymbol)));
    const release = marketStreams.subscribe(key, path, {
      onState: setStream,
      onMessage: (data) => {
        let msg: RawMiniTicker;
        try { msg = JSON.parse(data) as RawMiniTicker; }
        catch { return; /* a malformed frame is dropped; the next one replaces it */ }
        const row = msg.data;
        if (!row) return;
        const last = parseFloat(row.c), open = parseFloat(row.o);
        if (!Number.isFinite(last) || !Number.isFinite(open)) return;
        const storageKey = combinedByProviderSymbol.get(row.s);
        if (!storageKey) return;
        setTickers((t) => ({ ...t,
          [storageKey]: { ...tickerFrom(last, open, "stream"), ...retainedStats(t[storageKey]) } }));
      },
    });
    return release;
  }, [key, combined, combinedByProviderSymbol, binanceAnswered, binanceRefused]);

  useEffect(() => {
    if (directCanonical.length === 0) return;
    const controller = new AbortController();
    const releases: Array<() => void> = [];
    let stopped = false;
    for (const instrument of canonicalLive) {
      void api.marketStream(instrument, "ticker", "1m", controller.signal).then((config) => {
        if (stopped) return;
        releases.push(subscribeCanonicalMarket(config, "ticker", "1m", {
          onState: (state) => setCanonicalStates((current) => ({ ...current, [instrument]: state })),
          onEvent: (event) => {
            if (event.kind !== "ticker") return;
            setTickers((current) => {
              const previous = current[instrument];
              const reference = previous && previous.changeKnown !== false ? previous.last - previous.chg : event.last;
              return { ...current, [instrument]: { ...tickerFrom(event.last, reference, "stream"),
                changeKnown: previous?.changeKnown ?? false, stale: false, providerId: config.providerId } };
            });
          },
        }));
      }).catch((cause) => {
        if (!controller.signal.aborted) setIssues((current) => [...new Set([...current,
          `Stream unavailable for ${instrument}. ${failureReason(cause)}`])]);
      });
    }
    return () => { stopped = true; controller.abort(); for (const release of releases) release();
      setCanonicalStates({}); };
  }, [directCanonical, canonicalLive]);

  /*
   * ── R26 E-13: the provider snapshot is refreshed on a real schedule ───────
   *
   * This poll used to live inside the effect above, which returns early when
   * no row is direct-streamable. A list of stocks, ETFs, FX, metals or
   * Hyperliquid rows was therefore read once at mount and never again, under
   * a header that said "refresh every 15 seconds". It is now its own loop,
   * gated only on there being provider-snapshot rows, and paused while the
   * tab is hidden (`lib/visiblePolling`; one read at once on return).
   */
  useEffect(() => {
    if (canonicalRemote.length === 0) return;
    const controller = new AbortController();
    const poll = () => void api.marketTickers(canonicalRemote, controller.signal).then((market) => {
      setIssues([...market.errors.map((item) => `${item.providerId}: ${item.error}`),
        ...(market.missing.length ? [`${market.missing.length} saved instrument(s) unavailable`] : [])]);
      setTickers((current) => {
        const next = { ...current };
        for (const group of market.providers) for (const row of group.observations) {
          const last = row.values.last;
          if (last !== undefined && Number.isFinite(last)) {
            const previous = next[row.canonicalInstrumentId];
            const reference = previous && previous.changeKnown !== false ? previous.last - previous.chg : last;
            next[row.canonicalInstrumentId] = { ...tickerFrom(last, reference, "poll"),
              changeKnown: previous?.changeKnown ?? false, stale: row.freshness.state === "stale",
              providerId: group.providerId };
          }
        }
        return next;
      });
    }).catch((cause) => {
      /*
       * ── IO-A7: an abort is this effect superseding itself ─────────────────
       *
       * This `.catch` had no abort check, unlike both of its siblings above.
       * Editing the watchlist aborts the controller while the fifteen-second
       * poll is in flight, so the rejection that follows painted
       *
       *   some quotes unavailable — Ticker refresh failed: signal is aborted…
       *
       * on a list that had just been edited. `issues` is tested BEFORE
       * `stream.status === "live"` in the header's ternary, so that message
       * also overrode a genuinely live indicator — and if the edit emptied the
       * canonical set there was nothing left to run and clear it.
       *
       * The raw cause is not the copy either: REV-UX-01's rule applies here
       * exactly as it does on the chart.
       */
      if (isAbortError(cause) || controller.signal.aborted) return;
      setIssues([describeFailure(cause, "Quotes").headline]);
    });
    const stop = startVisiblePolling(poll, watchlistPollMs);
    return () => { controller.abort(); stop(); };
  }, [canonicalRemote]);

  /*
   * R26 E-13: Binance rows get a REST fallback while their mini-ticker socket
   * is not live (connecting, reconnecting, stalled or closed). The 24h seed
   * route is re-read on the same 15 s schedule, visible tab only, and stops
   * the moment the socket delivers again. Never where Binance refused this
   * location: that answer is remembered and the rows already say why.
   */
  const binanceStreamLive = stream.status === "live";
  useEffect(() => {
    if (combined.length === 0 || !binanceAnswered || binanceRefused !== null || binanceStreamLive) {
      setBinancePollIssue(null);
      return;
    }
    const controller = new AbortController();
    const symbols = combined.map((item) => item.providerSymbol);
    const poll = () => void binanceSeedTickers(symbols, controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      setBinancePollIssue(null);
      setTickers((current) => {
        const next = { ...current };
        for (const row of rows) {
          const storageKey = combinedByProviderSymbol.get(row.symbol) ?? row.symbol;
          next[storageKey] = { ...tickerFrom(row.last, row.open, "poll"),
            volume: row.volume, quoteVolume: row.quoteVolume, high: row.high, low: row.low };
        }
        return next;
      });
    }).catch((cause) => {
      if (isAbortError(cause) || controller.signal.aborted) return;
      const refusal = binanceRefusal(cause);
      if (refusal !== null) { setBinanceSeed({ key, refusal }); return; }
      setBinancePollIssue(describeFailure(cause, "Binance quotes").headline);
    });
    const stop = startVisiblePolling(poll, watchlistPollMs);
    return () => { controller.abort(); stop(); };
  }, [key, combined, combinedByProviderSymbol, binanceAnswered, binanceRefused, binanceStreamLive]);

  const states = [
    ...(combined.length > 0 && stream.status !== "idle" ? [stream] : []),
    ...Object.values(canonicalStates),
  ];
  const aggregateStream = states.some((state) => state.status === "stale")
    ? states.find((state) => state.status === "stale")!
    : states.some((state) => state.status === "reconnecting")
      ? states.find((state) => state.status === "reconnecting")!
      : states.some((state) => state.status === "connecting" || state.status === "open")
        ? states.find((state) => state.status === "connecting" || state.status === "open")!
        : states.some((state) => state.status === "live") ? states.find((state) => state.status === "live")! : IDLE;
  const refusalIssues = binanceRefused === null ? (binancePollIssue === null ? [] : [binancePollIssue])
    : [binanceRowsUnavailableIssue(binanceRefused, combined.map((item) => item.providerSymbol))];
  const boundedIssues = directCanonical.length > MAX_CANONICAL_WATCHLIST_STREAMS
    ? [...refusalIssues, ...issues, `${directCanonical.length - MAX_CANONICAL_WATCHLIST_STREAMS} additional instruments use the shared 15-second provider snapshot to avoid excess subscriptions.`]
    : [...refusalIssues, ...issues];
  const unavailable = useMemo(() => binanceRefused === null ? {}
    : Object.fromEntries(combined.map((item) => [item.storageKey, binanceRefused])), [binanceRefused, combined]);
  return { tickers, stream: aggregateStream, issues: boundedIssues, unavailable };
}
