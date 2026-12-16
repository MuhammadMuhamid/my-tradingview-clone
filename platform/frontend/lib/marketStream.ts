"use client";
/**
 * The browser's connection to Binance's public market-data websocket.
 *
 * ── Why the origin is a list ────────────────────────────────────────────────
 *
 * `stream.binance.com` is the exchange's normal stream host and it is fenced
 * on some networks: the handshake is answered with HTTP 451 and the socket
 * closes before it ever opens. Binance publishes a market-data-only endpoint
 * for exactly that case, `data-stream.binance.vision`, which carries the same
 * public streams (kline, miniTicker, bookTicker) and no account or order
 * surface at all. It is listed first. The normal host stays as the second
 * candidate, so a network where the mirror is the one that is unreachable
 * still gets its prices.
 *
 * Every socket the browser opens to Binance goes through this file, and the
 * Content-Security-Policy in `next.config.mjs` names exactly these origins.
 * `tests/marketTransport.test.ts` asserts that the two lists agree, so an
 * origin cannot be added here and silently blocked by the policy.
 *
 * ── One registry for every stream ───────────────────────────────────────────
 *
 * The chart's kline feed, the watchlist's miniTicker stream and the order
 * ticket's bookTicker are three subscriptions with one lifecycle: open,
 * reconnect on close with a bounded ladder, rotate to the next origin when a
 * handshake is refused, treat silence as death, report an honest state, and
 * close only when the last consumer has gone. That lifecycle lives here once.
 * `lib/marketFeed` (kline parsing per pane), `lib/useWatchlistTickers` and
 * `lib/useBookQuote` are thin parsers over it.
 *
 * ── What "live" means ───────────────────────────────────────────────────────
 *
 * A socket that has completed its handshake is `open`; it becomes `live` only
 * when a frame has actually arrived. The distinction matters because the UI
 * must never say a price is streaming on the strength of a TCP connection
 * alone — a half-open socket looks exactly like a quiet market from outside.
 *
 * ── One socket, one reconnect chain ─────────────────────────────────────────
 *
 * A logical stream owns at most one socket and at most one pending reconnect
 * timer. Every path that opens a socket closes the one it replaces first;
 * every path that schedules a reconnect clears the one already waiting; and a
 * callback from a socket that is no longer the entry's current one is ignored
 * (`entry.socket === socket` is the ownership check). Without those three
 * rules the silence watchdog, firing every 45 s while a once-live host stays
 * unreachable, started a fresh ladder beside the one still running, and on
 * recovery every chain opened a socket of which only the last was tracked.
 */

/**
 * Every Binance Spot stream origin the browser is PERMITTED to open — the set
 * the CSP `connect-src` must name. Not a list that is tried in order.
 *
 * F1 (RUN-01): the browser used to try the `binance.vision` mirror first,
 * whatever the server's Binance host was set to, and fell back between the
 * two on its own. It now opens exactly ONE origin: the one the server's stream
 * descriptor names (`GET /api/market/v1/stream/…`, which follows the
 * operator's BINANCE_MARKET_DATA_BASE_URL). Official by default; the mirror
 * only when the operator selected it. A refused handshake is reported as
 * "Not available from this location" and never retried on the other host.
 */
export const MARKET_STREAM_ORIGINS: readonly string[] = [
  "wss://data-stream.binance.vision",
  "wss://stream.binance.com:9443",
];

/** The official Binance Spot stream host: the default until the server says otherwise. */
export const BINANCE_SPOT_STREAM_ORIGIN = "wss://stream.binance.com:9443";
/** Binance's market-data-only mirror: used only when the server's host choice is the mirror. */
export const BINANCE_VISION_STREAM_ORIGIN = "wss://data-stream.binance.vision";

/** A canonical Binance Spot instrument whose stream descriptor carries the server's origin choice. */
const BINANCE_REFERENCE_INSTRUMENT = "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot";

/**
 * The server's Binance Spot stream origin, from the existing stream
 * descriptor — the single source of the host choice. `null` when it cannot
 * be read, in which case the official default stands.
 */
export async function serverBinanceStreamOrigins(fetcher: typeof fetch = fetch): Promise<readonly string[] | null> {
  const response = await fetcher(
    `/api/market/v1/stream/${encodeURIComponent(BINANCE_REFERENCE_INSTRUMENT)}?kind=ticker`,
    { credentials: "same-origin", signal: AbortSignal.timeout(8_000) });
  if (!response.ok) return null;
  const body = await response.json() as { request?: { origins?: unknown } };
  const origins = Array.isArray(body.request?.origins) ? body.request!.origins.map(String) : [];
  return origins.length > 0 && origins.every((origin) => MARKET_STREAM_ORIGINS.includes(origin)) ? origins : null;
}

/** How long a stream may be silent before it is treated as dead and reopened. */
export const STREAM_SILENCE_TIMEOUT_MS = 45_000;
/**
 * How long a handshake may go unanswered before the ladder moves on.
 *
 * ── IO-A9: the one failure the ladder could not see ───────────────────────
 *
 * A refused handshake arrives as an error and a close, and the ladder handles
 * it. A socket that goes quiet after opening is caught by the silence
 * watchdog. The third case — `open()` returns and then NOTHING is ever called,
 * which is what a captive portal, a transparent proxy or a silently dropped
 * connection looks like from a browser — had no answer at all.
 *
 * `lastMessageAt` starts at 0 and `connect()` deliberately leaves it there on
 * a first attempt, so that a handshake in flight is not judged by the previous
 * socket's silence. The watchdog then disables itself for exactly that value.
 * Between them, a first connection that is never answered left the status on
 * "connecting…" for as long as the tab stayed open: `scheduleReconnect` was
 * never reached, `originIndex` never advanced, and the mirror-to-normal-host
 * ladder — the entire reason `MARKET_STREAM_ORIGINS` has two entries — never
 * ran. There was no way out except a reload.
 *
 * That matters more here than it would elsewhere. This is a network where
 * `api.binance.com` answers 451, and the ladder is what is supposed to find
 * the host that works.
 *
 * Fifteen seconds is long by the standard of a websocket handshake to a public
 * market-data endpoint — these open in well under one — and short by the
 * standard of a person waiting for a chart to go live.
 */
export const STREAM_CONNECT_TIMEOUT_MS = 15_000;
const WATCHDOG_INTERVAL_MS = 5_000;
/**
 * A handshake that is refused fails within a round trip. Waiting the full
 * ladder step before trying the next origin would leave the chart without
 * prices for seconds on a network where the mirror was going to work at once.
 */
const REFUSED_ROTATE_DELAY_MS = 250;
/**
 * How long a stream with no consumers is kept before it is closed. Maximising
 * a pane unmounts every other pane and remounts the survivor; restoring does
 * the reverse. Without a grace period the last consumer leaving and the first
 * arriving happen in the same commit, so the socket is closed and immediately
 * reopened — a visible "connecting…" caused entirely by a layout change.
 */
const RELEASE_GRACE_MS = 2_000;

export type StreamStatus =
  | "idle" | "connecting" | "open" | "live" | "reconnecting" | "stale";

/** Everything a consumer may need to say something true about its stream. */
export interface StreamState {
  status: StreamStatus;
  /** The origin of the socket currently open or being opened; null when idle. */
  origin: string | null;
  /** Consecutive failed attempts since the last frame; 0 once live. */
  attempt: number;
  /** True once any frame has ever arrived over this subscription's life. */
  everLive: boolean;
  /** Origins whose handshake was refused since the stream was last live. */
  refused: readonly string[];
  /** How many origins this stream may use (1 for Binance: the server's choice). */
  candidates?: number;
}

export interface StreamListener {
  /** One raw frame, as the socket delivered it. Parsing is the caller's. */
  onMessage?: (data: string) => void;
  onState?: (state: StreamState) => void;
}

export interface StreamSocket {
  close: () => void;
  send?: (data: string) => void;
}

/**
 * The socket shape the registry needs — an interface rather than `WebSocket`
 * so the tests can count connections deterministically without Binance.
 */
export interface StreamTransport {
  open: (url: string, handlers: {
    onOpen: () => void;
    onMessage: (data: string) => void;
    onClose: () => void;
    onError: () => void;
  }) => StreamSocket;
}

/** Timer functions, injectable so a test never leaves an interval running. */
export interface StreamScheduler {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  now: () => number;
}

export const browserStreamTransport: StreamTransport = {
  open(url, handlers) {
    const ws = new WebSocket(url);
    ws.onopen = () => handlers.onOpen();
    ws.onmessage = (event: MessageEvent) => handlers.onMessage(event.data as string);
    ws.onclose = () => handlers.onClose();
    ws.onerror = () => handlers.onError();
    return {
      send: (data) => ws.send(data),
      close: () => {
        // Detach first: a close we asked for must not re-enter the ladder.
        ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null;
        try { ws.close(); } catch { /* already gone */ }
      },
    };
  },
};

const realScheduler: StreamScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  now: () => Date.now(),
};

/** `/ws/<stream>` — one raw stream. */
export function singleStreamPath(stream: string): string {
  return `/ws/${stream}`;
}

/** `/stream?streams=a/b/c` — several streams multiplexed on one socket. */
export function combinedStreamPath(streams: readonly string[]): string {
  return `/stream?streams=${streams.join("/")}`;
}

export function klineStreamName(symbol: string, interval: string): string {
  return `${symbol.toLowerCase()}@kline_${interval}`;
}

export function miniTickerStreamName(symbol: string): string {
  return `${symbol.toLowerCase()}@miniTicker`;
}

export function bookTickerStreamName(symbol: string): string {
  return `${symbol.toLowerCase()}@bookTicker`;
}

export function aggregateTradeStreamName(symbol: string): string {
  return `${symbol.toLowerCase()}@aggTrade`;
}

export function streamUrl(origin: string, path: string): string {
  return `${origin}${path}`;
}

/** The reconnect ladder: 2s, 4s, 8s, 16s, 30s, 30s… Never gives up. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(1000 * 2 ** Math.min(attempt, 5), 30_000);
}

interface StreamEntry {
  key: string;
  path: string;
  origins: readonly string[];
  subscribeMessage: string | null;
  usesDefaultOrigins: boolean;
  listeners: Set<StreamListener>;
  socket: StreamSocket | null;
  status: StreamStatus;
  origin: string | null;
  /** Index into the origin list for the NEXT connection attempt. */
  originIndex: number;
  attempt: number;
  everLive: boolean;
  refused: string[];
  /** Whether the current socket completed its handshake. */
  opened: boolean;
  /** When the current handshake was started, for `STREAM_CONNECT_TIMEOUT_MS`. */
  connectStartedAt: number;
  lastMessageAt: number;
  reconnectTimer: unknown;
  watchdog: unknown;
  releaseTimer: unknown;
  closed: boolean;
  /** Waiting for the server to say which origin the default streams use. */
  awaitingOrigins: boolean;
}

export interface MarketStreamRegistryOptions {
  transport?: StreamTransport;
  scheduler?: StreamScheduler;
  /** Default origins. Absent: the official Binance Spot stream host only. */
  origins?: readonly string[];
  /**
   * Where the default origins really come from (the server's host choice).
   * Asked once, lazily, on the first default-origin subscription; streams
   * wait for the answer before opening. A failure keeps `origins`.
   */
  resolveOrigins?: () => Promise<readonly string[] | null>;
}

export interface StreamConnection {
  origins?: readonly string[];
  subscribeMessage?: string | null;
}

export class MarketStreamRegistry {
  private readonly entries = new Map<string, StreamEntry>();
  private readonly transport: StreamTransport;
  private readonly schedule: StreamScheduler;
  private origins: readonly string[];
  private resolveOrigins: (() => Promise<readonly string[] | null>) | null;
  /** Pending server answer for the default origins; streams on them wait for it. */
  private originsPending: Promise<void> | null = null;
  private readonly observers = new Set<() => void>();
  /**
   * The origin most recently proven to deliver frames. A new subscription
   * starts there rather than at the top of the list, so on a network where
   * the first candidate is fenced only the first stream pays for finding out.
   */
  private preferredIndex = 0;
  private opened = 0;
  private closedCount = 0;

  constructor(options: MarketStreamRegistryOptions = {}) {
    this.transport = options.transport ?? browserStreamTransport;
    this.schedule = options.scheduler ?? realScheduler;
    const origins = options.origins ?? [BINANCE_SPOT_STREAM_ORIGIN];
    if (origins.length === 0) throw new Error("MarketStreamRegistry needs at least one origin");
    this.origins = origins;
    this.resolveOrigins = options.resolveOrigins ?? null;
  }

  /** Distinct upstream sockets currently held (open, reconnecting or lingering). */
  get activeStreams(): number { return this.entries.size; }

  /** Streams held open with no consumers, waiting out the remount grace period. */
  get lingeringStreams(): number {
    let total = 0;
    for (const entry of this.entries.values()) if (entry.releaseTimer !== null) total += 1;
    return total;
  }

  /** Total consumers attached across all streams. */
  get consumerCount(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.listeners.size;
    return total;
  }

  /** Sockets opened and closed over this registry's life, for leak checks. */
  get socketsOpened(): number { return this.opened; }
  get socketsClosed(): number { return this.closedCount; }

  /** The origin a brand-new subscription would try first. */
  get preferredOrigin(): string { return this.origins[this.preferredIndex]!; }

  stateOf(key: string): StreamState {
    const entry = this.entries.get(key);
    return entry ? snapshot(entry) : IDLE_STATE;
  }

  /** Every held stream's state, keyed — for a registry-wide summary. */
  states(): Map<string, StreamState> {
    const out = new Map<string, StreamState>();
    for (const [key, entry] of this.entries) out.set(key, snapshot(entry));
    return out;
  }

  /**
   * Be told whenever any stream's state changes. For surfaces that summarise
   * the whole tab's market connectivity rather than one stream.
   */
  observe(fn: () => void): () => void {
    this.observers.add(fn);
    return () => { this.observers.delete(fn); };
  }

  /**
   * Attach a consumer to the stream at `path`, identified by `key`.
   *
   * The returned function detaches it and is the only way a socket is ever
   * closed. Calling it twice is harmless, so a React effect that runs its
   * cleanup twice cannot close a stream another consumer is still using.
   */
  subscribe(key: string, path: string, listener: StreamListener,
    connection: StreamConnection = {}): () => void {
    let entry = this.entries.get(key);
    if (!entry) {
      const origins = connection.origins ?? this.origins;
      if (origins.length === 0 || origins.some((origin) => !/^wss:\/\//.test(origin))) {
        throw new Error("market stream origins must be non-empty wss URLs");
      }
      entry = {
        key, path, origins, subscribeMessage: connection.subscribeMessage ?? null,
        usesDefaultOrigins: connection.origins === undefined,
        listeners: new Set(), socket: null, status: "idle", origin: null,
        originIndex: connection.origins === undefined ? this.preferredIndex : 0,
        attempt: 0, everLive: false, refused: [],
        opened: false, connectStartedAt: 0, lastMessageAt: 0,
        reconnectTimer: null, watchdog: null,
        releaseTimer: null, closed: false, awaitingOrigins: false,
      };
      this.entries.set(key, entry);
      // A default-origin stream waits for the server's host choice (F1).
      if (!(entry.usesDefaultOrigins && this.awaitDefaultOrigins(entry))) this.connect(entry);
      this.startWatchdog(entry);
    }
    if (entry.releaseTimer !== null) {
      // A consumer came back before the grace period expired: keep the socket.
      this.schedule.clearTimeout(entry.releaseTimer);
      entry.releaseTimer = null;
    }
    entry.listeners.add(listener);
    // A late joiner is told the current state at once rather than waiting for
    // the next transition, which on an idle stream may never come.
    listener.onState?.(snapshot(entry));

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.entries.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size > 0 || current.releaseTimer !== null) return;
      current.releaseTimer = this.schedule.setTimeout(() => {
        current.releaseTimer = null;
        // Re-checked: a consumer may have attached and detached again since.
        if (current.listeners.size === 0) this.teardown(current);
      }, RELEASE_GRACE_MS);
    };
  }

  /**
   * Hold `entry` until the server's origin choice is known. True when it is
   * being held (it connects once the answer, or a failure, arrives).
   */
  private awaitDefaultOrigins(entry: StreamEntry): boolean {
    if (this.resolveOrigins) {
      const resolve = this.resolveOrigins;
      this.resolveOrigins = null;
      this.originsPending = resolve().then((origins) => {
        if (origins && origins.length > 0 && origins.every((origin) => /^wss:\/\//.test(origin))) {
          this.origins = origins;
          this.preferredIndex = 0;
        }
      }, () => undefined).then(() => {
        this.originsPending = null;
        for (const waiting of this.entries.values()) {
          if (!waiting.awaitingOrigins || waiting.closed) continue;
          waiting.awaitingOrigins = false;
          waiting.origins = this.origins;
          waiting.originIndex = 0;
          this.connect(waiting);
        }
      });
    }
    if (!this.originsPending) return false;
    entry.awaitingOrigins = true;
    entry.status = "connecting";
    return true;
  }

  /** Close every stream. Called when the workspace unmounts. */
  closeAll(): void {
    for (const entry of [...this.entries.values()]) {
      entry.listeners.clear();
      this.teardown(entry);
    }
  }

  private publish(entry: StreamEntry): void {
    const state = snapshot(entry);
    for (const listener of entry.listeners) {
      try { listener.onState?.(state); }
      catch (error) { reportListenerError(error); }
    }
    for (const observer of this.observers) {
      try { observer(); }
      catch (error) { reportListenerError(error); }
    }
  }

  private setStatus(entry: StreamEntry, status: StreamStatus): void {
    if (entry.status === status) return;
    entry.status = status;
    this.publish(entry);
  }

  private connect(entry: StreamEntry): void {
    if (entry.closed) return;
    // Ownership moves to the socket opened below: whatever the entry still
    // holds — a handshake that never resolved, or a socket a stale caller
    // would have left behind — is closed first, and no reconnect stays
    // pending beside a live attempt.
    this.closeSocket(entry);
    this.clearReconnect(entry);
    // The silence clock belongs to the socket being opened: a handshake in
    // flight is not judged by how long ago the previous socket last spoke.
    // (Zero means "never opened", which keeps the watchdog off until then.)
    if (entry.lastMessageAt !== 0) entry.lastMessageAt = this.schedule.now();
    entry.origin = entry.origins[entry.originIndex % entry.origins.length]!;
    entry.opened = false;
    entry.connectStartedAt = this.schedule.now();
    entry.status = entry.attempt === 0 ? "connecting" : "reconnecting";
    this.publish(entry);
    this.opened += 1;
    const socket = this.transport.open(streamUrl(entry.origin, entry.path), {
      onOpen: () => {
        if (entry.closed || entry.socket !== socket) return;
        entry.opened = true;
        entry.lastMessageAt = this.schedule.now();
        if (entry.subscribeMessage) {
          try { socket.send?.(entry.subscribeMessage); }
          catch { this.scheduleReconnect(entry, "closed"); return; }
        }
        // Open is not live: nothing has been received yet.
        this.setStatus(entry, "open");
      },
      onMessage: (data) => { if (entry.socket === socket) this.handleMessage(entry, data); },
      onClose: () => { if (!entry.closed && entry.socket === socket) this.scheduleReconnect(entry, "closed"); },
      onError: () => { /* a close always follows; the ladder runs there */ },
    });
    entry.socket = socket;
  }

  private handleMessage(entry: StreamEntry, data: string): void {
    if (entry.closed) return;
    entry.lastMessageAt = this.schedule.now();
    if (entry.status !== "live") {
      // Frames are the only evidence of liveness. The first one also settles
      // which origin works, for every subscription that comes after.
      entry.attempt = 0;
      entry.everLive = true;
      entry.refused = [];
      if (entry.usesDefaultOrigins) this.preferredIndex = entry.originIndex % entry.origins.length;
      this.setStatus(entry, "live");
    }
    for (const listener of entry.listeners) {
      // One consumer throwing must not starve the others of the same frame.
      try { listener.onMessage?.(data); }
      catch (error) { reportListenerError(error); }
    }
  }

  /**
   * `cause` says why the current socket is being given up: `closed` when the
   * socket itself closed (a refused handshake is one whose close arrived
   * before its open), `silent` when the watchdog gave up on an open socket
   * that stopped speaking, `unanswered` when a handshake was never answered at
   * all (IO-A9). Only a socket that actually closed can have been refused; a
   * host that is merely being waited on must not be named as one that refused,
   * which is why `unanswered` rotates the ladder without recording a refusal —
   * not answering is not the same as answering no.
   */
  private scheduleReconnect(
    entry: StreamEntry, cause: "closed" | "silent" | "unanswered"
  ): void {
    if (entry.closed) return;
    this.closeSocket(entry);
    // One chain per stream: a reconnect already waiting is replaced, never joined.
    this.clearReconnect(entry);
    const refusedHandshake = cause === "closed" && !entry.opened;
    if (refusedHandshake && entry.origin && !entry.refused.includes(entry.origin)) {
      entry.refused = [...entry.refused, entry.origin];
    }
    entry.attempt += 1;
    // A refused handshake moves to the next origin almost at once, because the
    // answer is already known. A socket that was open and dropped — the
    // exchange recycles connections daily — retries its own origin first, and
    // rotates only when that fails again.
    // A handshake nobody answered tells us as much about this host as a
    // refusal does: move to the next one, at the same pace.
    const rotateNow = refusedHandshake || cause === "unanswered";
    if (rotateNow || entry.attempt > 1) entry.originIndex += 1;
    const untriedRemain = entry.attempt < entry.origins.length;
    const delay = rotateNow && untriedRemain
      ? REFUSED_ROTATE_DELAY_MS
      : reconnectDelayMs(entry.attempt);
    this.setStatus(entry, "reconnecting");
    entry.reconnectTimer = this.schedule.setTimeout(() => {
      entry.reconnectTimer = null;
      this.connect(entry);
    }, delay);
  }

  private startWatchdog(entry: StreamEntry): void {
    entry.watchdog = this.schedule.setInterval(() => {
      if (entry.closed) return;
      /*
       * IO-A9: a handshake that was never answered, checked BEFORE the
       * `lastMessageAt === 0` gate below — which exists so that a connection
       * in flight is not judged by the previous socket's silence, and which
       * therefore switched this watchdog off for precisely the case where
       * nothing will ever arrive to switch it back on.
       */
      if (!entry.opened && entry.socket !== null
        && this.schedule.now() - entry.connectStartedAt > STREAM_CONNECT_TIMEOUT_MS) {
        this.scheduleReconnect(entry, "unanswered");
        return;
      }
      if (entry.lastMessageAt === 0) return;
      // No socket means a reconnect is already waiting; the ladder owns the
      // recovery, and a second chain here is exactly the leak being avoided.
      if (entry.socket === null) return;
      if (this.schedule.now() - entry.lastMessageAt <= STREAM_SILENCE_TIMEOUT_MS) return;
      // Silent for too long. A socket that is open but delivering nothing looks
      // identical to a quiet market from the outside; treat it as dead.
      this.setStatus(entry, "stale");
      entry.lastMessageAt = this.schedule.now();
      this.scheduleReconnect(entry, "silent");
    }, WATCHDOG_INTERVAL_MS);
  }

  /** Close and forget the entry's current socket, if any. Idempotent. */
  private closeSocket(entry: StreamEntry): void {
    if (!entry.socket) return;
    entry.socket.close();
    entry.socket = null;
    this.closedCount += 1;
  }

  /** Drop the pending reconnect, if any. Idempotent. */
  private clearReconnect(entry: StreamEntry): void {
    if (entry.reconnectTimer === null) return;
    this.schedule.clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }

  private teardown(entry: StreamEntry): void {
    entry.closed = true;
    if (entry.releaseTimer !== null) {
      this.schedule.clearTimeout(entry.releaseTimer);
      entry.releaseTimer = null;
    }
    this.clearReconnect(entry);
    if (entry.watchdog !== null) {
      this.schedule.clearInterval(entry.watchdog);
      entry.watchdog = null;
    }
    this.closeSocket(entry);
    this.entries.delete(entry.key);
    for (const observer of this.observers) {
      try { observer(); } catch (error) { reportListenerError(error); }
    }
  }
}

const IDLE_STATE: StreamState = {
  status: "idle", origin: null, attempt: 0, everLive: false, refused: [],
};

function snapshot(entry: StreamEntry): StreamState {
  return {
    status: entry.status, origin: entry.origin, attempt: entry.attempt,
    everLive: entry.everLive, refused: entry.refused, candidates: entry.origins.length,
  };
}

function reportListenerError(error: unknown): void {
  if (typeof console !== "undefined") console.error("market stream listener failed", error);
}

/**
 * The words the UI uses for a stream's state.
 *
 * `label` is short enough for a chip; `detail` is the sentence behind it. The
 * cause is named whenever it is known: a user on a fenced network should read
 * "refused" and the host, not "reconnecting…" forever.
 */
export function describeStreamState(state: StreamState): { label: string; detail: string } {
  const host = (origin: string): string => origin.replace(/^wss?:\/\//, "");
  const everyOriginRefused = state.refused.length > 0 &&
    state.refused.length >= (state.candidates ?? MARKET_STREAM_ORIGINS.length);
  switch (state.status) {
    case "idle":
      return { label: "not live", detail: "No live stream is attached." };
    case "connecting":
      return {
        label: "connecting…",
        detail: state.origin ? `Opening the market stream at ${host(state.origin)}.` : "Opening the market stream.",
      };
    case "open":
      return {
        label: "connected — waiting for data",
        detail: state.origin
          ? `Connected to ${host(state.origin)}; no update has arrived yet.`
          : "Connected; no update has arrived yet.",
      };
    case "live":
      return {
        label: "live",
        detail: state.origin ? `Streaming from ${host(state.origin)}.` : "Streaming.",
      };
    case "reconnecting": {
      if (everyOriginRefused && !state.everLive) {
        return {
          label: "Not available from this location",
          detail: `The market stream host refused the connection (${state.refused.map(host).join(", ")}); ` +
            "Binance answers HTTP 451 from some locations and networks. " +
            "Candle history keeps loading through this app's own server; prices on screen are not streaming. " +
            "No other host is tried: the browser uses only the host this server is configured for. Retrying.",
        };
      }
      if (state.refused.length > 0) {
        return {
          label: "stream refused — trying another host…",
          detail: `${state.refused.map(host).join(", ")} refused the connection` +
            (state.origin ? `; trying ${host(state.origin)}.` : "."),
        };
      }
      return {
        label: "reconnecting…",
        detail: state.origin
          ? `The market stream dropped; reconnecting to ${host(state.origin)}.`
          : "The market stream dropped; reconnecting.",
      };
    }
    case "stale":
      return {
        label: "feed stalled — price is not current",
        detail: "The market stream has been silent too long; it is being reopened.",
      };
  }
}

/**
 * The registry the application uses: one per tab, module scope, because the
 * chart, the watchlist and the order ticket are not in one provider tree.
 */
export const marketStreams = new MarketStreamRegistry({
  resolveOrigins: () => serverBinanceStreamOrigins(),
});

// ── Server-relayed live data (keyed providers: Alpaca IEX, OANDA practice) ──
//
// A keyed provider's key never reaches the browser, so its live data arrives
// from this app's own server as Server-Sent Events
// (`GET /api/market/v1/live/:canonicalId`), not from the provider. The stream
// descriptor says so with `transport: "relay"`. One EventSource per
// (instrument, interval) is shared by every pane in the tab; the browser's own
// EventSource reconnect resends `Last-Event-ID`, and the server answers with
// exactly the bars that were missed.

export type RelayLiveState = "live" | "reconnecting" | "market_closed" | "delayed" | "unavailable" | "needs_connection";

export interface RelayStatus {
  state: RelayLiveState;
  reasonCode: string;
  reason: string;
  /** Provider timestamp of the newest data, epoch ms. */
  lastUpdateAt: number | null;
  feed: string;
  delaySeconds: number;
}

export interface RelayBar {
  time: number; open: number; high: number; low: number; close: number; volume: number;
  providerTime: number; final: boolean;
}

export interface RelayQuote { observedAt: number; last?: number; bid?: number; ask?: number; mid?: number }

export interface RelayDescriptor {
  contractVersion: string;
  canonicalId: string;
  providerId: string;
  providerSymbol: string | null;
  interval: string;
  transport: "relay";
  relay: { path: string | null; available: boolean; feed: string; status: RelayStatus };
}

export function isRelayDescriptor(value: unknown): value is RelayDescriptor {
  const row = value as Partial<RelayDescriptor> | null;
  return row !== null && typeof row === "object" && row.transport === "relay" &&
    typeof row.relay === "object" && row.relay !== null;
}

export interface RelayListener {
  onBar?: (interval: string, bar: RelayBar) => void;
  /** A snapshot (history join, or bars refilled after a reconnect): splice, do not append. */
  onBars?: (interval: string, bars: RelayBar[]) => void;
  onQuote?: (quote: RelayQuote) => void;
  onStatus?: (status: RelayStatus) => void;
}

/** The slice of the browser's EventSource the registry uses; injectable for tests. */
export interface EventSourceLike {
  readonly readyState: number;
  onerror: ((event: unknown) => void) | null;
  onopen: ((event: unknown) => void) | null;
  addEventListener(type: string, listener: (event: { data: string }) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

const EVENT_SOURCE_CLOSED = 2;
/**
 * Per tab. Over HTTP/1.1 a browser holds at most six connections per origin,
 * and every other request of this app shares them.
 */
export const MAX_RELAY_STREAMS = 4;

interface RelayEntry {
  path: string;
  source: EventSourceLike;
  listeners: Set<RelayListener>;
  status: RelayStatus | null;
  releaseTimer: unknown;
  /** Open time of the newest bar received: the `since` of a recreated stream. */
  lastBarTime: number | null;
  /** Consecutive recreations without a frame from the server. */
  attempt: number;
  retryTimer: unknown;
}

/** Recreating a stream the browser gave up on: 5 s doubling to 60 s, jittered into [d/2, d]. */
export const RELAY_RETRY_BASE_MS = 5_000;
export const RELAY_RETRY_MAX_MS = 60_000;

export function relayRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const capped = Math.min(RELAY_RETRY_MAX_MS, RELAY_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(capped * (0.5 + random() * 0.5));
}

function relayStatus(state: RelayLiveState, reasonCode: string, reason: string, previous: RelayStatus | null): RelayStatus {
  return { state, reasonCode, reason, lastUpdateAt: previous?.lastUpdateAt ?? null,
    feed: previous?.feed ?? "", delaySeconds: previous?.delaySeconds ?? 0 };
}

const withSince = (path: string, since: number | null | undefined) =>
  Number.isFinite(since) ? `${path}${path.includes("?") ? "&" : "?"}since=${since}` : path;

export class RelayStreamRegistry {
  private readonly entries = new Map<string, RelayEntry>();
  private readonly create: EventSourceFactory;
  private readonly schedule: StreamScheduler;
  private readonly maxStreams: number;
  private readonly random: () => number;

  constructor(options: { create?: EventSourceFactory; scheduler?: StreamScheduler; maxStreams?: number;
    random?: () => number } = {}) {
    this.create = options.create ?? ((url) => new EventSource(url) as unknown as EventSourceLike);
    this.schedule = options.scheduler ?? realScheduler;
    this.maxStreams = options.maxStreams ?? MAX_RELAY_STREAMS;
    this.random = options.random ?? Math.random;
  }

  get activeStreams(): number { return this.entries.size; }

  /**
   * Attach to the relay stream at `path` (from the descriptor). `since` is the
   * open time of the newest bar the caller already holds, so the server's
   * first snapshot joins history exactly. Returns the detach function.
   */
  subscribe(path: string, listener: RelayListener, options: { since?: number } = {}): () => void {
    let entry = this.entries.get(path);
    if (!entry && this.entries.size >= this.maxStreams) {
      // F9: a stream in its release grace period has no viewer; it never holds a slot a new chart needs.
      for (const lingering of [...this.entries.values()]) {
        if (lingering.listeners.size === 0) this.dispose(lingering);
      }
    }
    if (!entry) {
      if (this.entries.size >= this.maxStreams) {
        listener.onStatus?.(relayStatus("unavailable", "tab_limit",
          `Too many live charts in this tab (at most ${this.maxStreams} stocks/FX at once); close one to stream this.`, null));
        return () => {};
      }
      const created: RelayEntry = { path, source: null as unknown as EventSourceLike, listeners: new Set(), status: null,
        releaseTimer: null, lastBarTime: null, attempt: 0, retryTimer: null };
      entry = created;
      this.entries.set(path, created);
      this.open(created, options.since);
    }
    if (entry.releaseTimer !== null) {
      this.schedule.clearTimeout(entry.releaseTimer);
      entry.releaseTimer = null;
    }
    entry.listeners.add(listener);
    if (entry.status) listener.onStatus?.(entry.status);

    let released = false;
    const held = entry;
    return () => {
      if (released) return;
      released = true;
      held.listeners.delete(listener);
      if (held.listeners.size > 0 || held.releaseTimer !== null) return;
      held.releaseTimer = this.schedule.setTimeout(() => {
        held.releaseTimer = null;
        if (held.listeners.size > 0) return;
        this.dispose(held);
      }, RELEASE_GRACE_MS);
    };
  }

  closeAll(): void {
    for (const entry of [...this.entries.values()]) this.dispose(entry);
  }

  private dispose(entry: RelayEntry): void {
    if (entry.releaseTimer !== null) this.schedule.clearTimeout(entry.releaseTimer);
    if (entry.retryTimer !== null) this.schedule.clearTimeout(entry.retryTimer);
    entry.releaseTimer = null;
    entry.retryTimer = null;
    entry.source.close();
    if (this.entries.get(entry.path) === entry) this.entries.delete(entry.path);
  }

  private open(entry: RelayEntry, since: number | null | undefined): void {
    const source = this.create(withSince(entry.path, since));
    entry.source = source;
    const mine = () => entry.source === source && this.entries.get(entry.path) === entry;
    const each = (fn: (item: RelayListener) => void) => {
      if (!mine()) return;
      for (const item of entry.listeners) {
        try { fn(item); } catch (error) { reportListenerError(error); }
      }
    };
    const json = (raw: string): unknown => { try { return JSON.parse(raw); } catch { return null; } };
    const heard = () => { if (mine()) entry.attempt = 0; };
    source.addEventListener("status", (event) => {
      const status = json(event.data) as RelayStatus | null;
      if (!status || typeof status.state !== "string" || !mine()) return;
      heard();
      entry.status = status;
      each((item) => item.onStatus?.(status));
    });
    source.addEventListener("bars", (event) => {
      const body = json(event.data) as { interval?: string; bars?: RelayBar[] } | null;
      if (!body?.interval || !Array.isArray(body.bars)) return;
      heard();
      const last = body.bars[body.bars.length - 1];
      if (last && mine()) entry.lastBarTime = Math.max(entry.lastBarTime ?? -Infinity, last.time);
      each((item) => item.onBars?.(body.interval!, body.bars!));
    });
    source.addEventListener("bar", (event) => {
      const body = json(event.data) as { interval?: string; bar?: RelayBar } | null;
      if (!body?.interval || !body.bar) return;
      heard();
      if (mine()) entry.lastBarTime = Math.max(entry.lastBarTime ?? -Infinity, body.bar.time);
      each((item) => item.onBar?.(body.interval!, body.bar!));
    });
    source.addEventListener("quote", (event) => {
      const quote = json(event.data) as RelayQuote | null;
      if (quote && Number.isFinite(quote.observedAt)) { heard(); each((item) => item.onQuote?.(quote)); }
    });
    source.onerror = () => {
      if (!mine()) return;
      // The server's own last word wins while the browser waits: a refusal it
      // explained (symbol limit, rejected key, no keys) stays on screen until a
      // new status arrives, rather than turning into a generic "reconnecting".
      const said = entry.status?.state === "needs_connection" || entry.status?.state === "unavailable"
        ? entry.status : null;
      if (source.readyState !== EVENT_SOURCE_CLOSED) {
        // The browser is already reconnecting to this app's server on its own.
        const status = said ?? relayStatus("reconnecting", "relay_reconnecting",
          "The connection to this app's server dropped; reconnecting…", entry.status);
        entry.status = status;
        each((item) => item.onStatus?.(status));
        return;
      }
      /*
       * F4: CLOSED means the browser gave up after a non-200 answer. That is
       * as often a backend restart (the proxy answers 502) as a refusal, and an
       * EventSource never says which, so nothing is blamed. A market with no
       * keys configured will not gain them by retrying; anything else is
       * recreated with backoff from the newest bar held.
       */
      source.close();
      if (said?.state === "needs_connection") { entry.status = said; each((item) => item.onStatus?.(said)); return; }
      entry.attempt += 1;
      const delay = relayRetryDelayMs(entry.attempt, this.random);
      const status = said ?? relayStatus("reconnecting", "relay_retrying",
        `Lost the live connection to this app's server; retrying in ${Math.max(1, Math.round(delay / 1000))} s.`, entry.status);
      entry.status = status;
      each((item) => item.onStatus?.(status));
      if (entry.retryTimer !== null) this.schedule.clearTimeout(entry.retryTimer);
      entry.retryTimer = this.schedule.setTimeout(() => {
        entry.retryTimer = null;
        if (this.entries.get(entry.path) !== entry) return;
        this.open(entry, entry.lastBarTime ?? since);
      }, delay);
    };
  }
}

function clock(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * The chart badge's words for a relayed stream. `label` is the chip;
 * `detail` the sentence (feed, reason, last update time).
 */
/** "16:59" the same day; "Fri 16:59" across a weekend or holiday (local time). */
function closedSince(epochMs: number, now: number): string {
  const at = new Date(epochMs);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return new Date(now).toDateString() === at.toDateString() ? time
    : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

export function describeRelayStatus(status: RelayStatus, now: number = Date.now()): {
  label: string; detail: string; tone: "live" | "warn" | "closed" | "error"; lastUpdate: string | null;
} {
  const lastUpdate = status.lastUpdateAt ? clock(status.lastUpdateAt) : null;
  const tail = [status.feed, lastUpdate ? `Last update ${lastUpdate}.` : "No update yet."].filter(Boolean).join(". ");
  switch (status.state) {
    case "live":
      if (status.reasonCode === "gap_unfilled") {
        return { label: "Live — recent bars missing", tone: "warn", lastUpdate, detail: `${status.reason} ${tail}` };
      }
      return { label: "● Live", tone: "live", lastUpdate,
        detail: status.reasonCode === "session_unknown" ? `${status.reason}. ${tail}` : tail };
    case "reconnecting":
      if (status.reasonCode === "subscription_refresh") {
        return { label: "Updating live feed…", detail: `${status.reason} ${tail}`, tone: "warn", lastUpdate };
      }
      return { label: status.reasonCode === "connecting" ? "Connecting…" : "Reconnecting…", tone: "warn", lastUpdate,
        detail: `${status.reason} ${tail}` };
    case "market_closed":
      // DATA-06: closed is a state, not a fault: say when the last price was.
      return { label: status.lastUpdateAt ? `Market closed — last price ${closedSince(status.lastUpdateAt, now)}` : "Market closed",
        tone: "closed", lastUpdate, detail: `${status.reason}. ${status.feed}`.trim() };
    case "delayed":
      return { label: `Delayed ${Math.max(1, Math.round(status.delaySeconds / 60))} min`, tone: "warn", lastUpdate,
        detail: `${status.reason} ${tail}` };
    case "needs_connection":
      return { label: status.reason, tone: "closed", lastUpdate: null,
        detail: `${status.reason}. No prices are shown for this market until a free account is connected; nothing is substituted.` };
    case "unavailable":
    default:
      return { label: `Unavailable — ${status.reason}`, tone: "error", lastUpdate, detail: `${status.reason} ${tail}` };
  }
}

/**
 * Whether the chart shows a badge for this relayed status. Plain streaming is
 * the normal state and is not drawn (as for browser-direct streams); every
 * state in which the price on screen may not be current is.
 */
export function relayBadgeShown(status: RelayStatus): boolean {
  return status.state !== "live" || status.reasonCode === "gap_unfilled";
}

/** The relayed streams of this tab. */
export const relayStreams = new RelayStreamRegistry();
