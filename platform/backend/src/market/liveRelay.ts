/**
 * Server-side relay for KEYED market-data streams (Alpaca IEX, OANDA practice).
 *
 * Public crypto venues stay browser-direct (`spotStreams.ts`, the browser's
 * `lib/marketStream.ts`). A keyed provider cannot work that way: its key must
 * never reach a browser, and its free plan allows ONE upstream connection per
 * account (Alpaca) with a bounded symbol set. So this process holds exactly one
 * upstream connection per provider, shares every instrument subscription
 * between all viewers by reference count, and fans normalized events out.
 *
 * What one relay guarantees:
 *  - one upstream connection while anything is subscribed, none otherwise;
 *  - at most `maxSymbols` instruments; one more is refused with a typed reason;
 *  - exponential backoff with jitter on every reconnect, a slow retry after a
 *    fatal answer (bad key, connection limit), never a retry storm;
 *  - staleness: an upstream that stops proving it is alive (heartbeat, pong or
 *    any frame) is closed and reopened, and viewers are told "reconnecting";
 *  - a reconnect re-fills the minutes it missed over REST BEFORE it reports
 *    "live" again, and every viewer gets the repaired bars as one snapshot;
 *  - a truthful status per instrument: live / reconnecting / market_closed /
 *    delayed / unavailable (needs_connection is decided before a relay exists).
 *
 * Bars are kept as provider 1-minute bars (authoritative REST minutes, stream
 * minute bars, or a forming minute built from trades/prices) and folded into
 * the chart's interval on the same grid the history route uses: the UTC epoch
 * grid or regular-session open for intraday intervals, and a provider-defined
 * trading-day boundary for `1d` (00:00 ET for US equities, 17:00 New York for FX).
 *
 * Market data is the same for every signed-in user of this install, so nothing
 * here is keyed by user; the route still requires a session to subscribe.
 */
import type { Candle } from "../types/market";

/** Chart intervals the relay can fold from 1-minute bars. */
export const LIVE_RELAY_INTERVALS = Object.freeze(["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"] as const);
export type LiveRelayInterval = typeof LIVE_RELAY_INTERVALS[number];

export function isLiveRelayInterval(value: unknown): value is LiveRelayInterval {
  return typeof value === "string" && (LIVE_RELAY_INTERVALS as readonly string[]).includes(value);
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const GAP_RETRY_BASE_MS = 5_000;
const GAP_RETRY_MAX_MS = 5 * MINUTE;
const STABLE_CONNECTION_MS = MINUTE;

function gapRetryDelay(attempts: number): number {
  return Math.min(GAP_RETRY_MAX_MS, GAP_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}
const INTERVAL_MS: Record<LiveRelayInterval, number> = {
  "1m": MINUTE, "3m": 3 * MINUTE, "5m": 5 * MINUTE, "15m": 15 * MINUTE, "30m": 30 * MINUTE,
  "1h": HOUR, "2h": 2 * HOUR, "4h": 4 * HOUR, "1d": 24 * HOUR,
};

export type LiveState = "live" | "reconnecting" | "market_closed" | "delayed" | "unavailable" | "needs_connection";

export interface LiveStatus {
  state: LiveState;
  /** Stable machine code: streaming, connecting, stale, upstream_closed, backfilling, gap_unfilled,
   * session_closed, auth_failed, connection_limit, symbol_limit, credentials_missing, … */
  reasonCode: string;
  /** One plain sentence for the UI. Never contains a credential. */
  reason: string;
  /** Provider timestamp of the newest data held for this instrument, epoch ms. */
  lastUpdateAt: number | null;
  /** What this feed is, e.g. "IEX exchange only — not the whole US market". */
  feed: string;
  delaySeconds: number;
}

export interface LiveBar {
  /** Bar open time, epoch ms, on the chart interval's grid. */
  time: number;
  open: number; high: number; low: number; close: number; volume: number;
  /** Provider timestamp of the newest input folded into this bar. */
  providerTime: number;
  /** True once every minute of the bar is final and the bar's period has ended. */
  final: boolean;
}

export interface LiveQuote {
  observedAt: number;
  last?: number; bid?: number; ask?: number; mid?: number;
}

export type LiveEvent =
  | { type: "status"; status: LiveStatus }
  | { type: "bar"; interval: LiveRelayInterval; bar: LiveBar }
  | { type: "bars"; interval: LiveRelayInterval; bars: LiveBar[] }
  | { type: "quote"; quote: LiveQuote };

// ── upstream contract (one implementation per provider) ─────────────────────

export type UpstreamTick =
  /** One trade print: forms the current minute until the provider's minute bar arrives. */
  | { kind: "trade"; symbol: string; price: number; size: number; time: number }
  /** A provider minute bar (final, or a provider correction of one). `time` is the bar open. */
  | { kind: "minute_bar"; symbol: string; time: number; open: number; high: number; low: number;
      close: number; volume: number }
  /** A dealer quote (FX). Bars are built from the mid; volume counts price updates. */
  | { kind: "price"; symbol: string; bid: number; ask: number; time: number; tradeable: boolean };

export type UpstreamFailureCode = "auth_failed" | "connection_limit" | "symbol_limit" |
  "insufficient_subscription" | "protocol" | "network" | "rate_limited";

export interface UpstreamFailure {
  code: UpstreamFailureCode;
  /** Plain sentence. Must never contain a credential. */
  message: string;
  /** Retrying soon cannot help (bad key, plan limit); retry only slowly. */
  fatal: boolean;
}

export interface UpstreamHandlers {
  /** Authenticated and subscribed: data may now flow. */
  onReady(reason?: "subscription_change"): void;
  onTick(tick: UpstreamTick): void;
  /** Any proof of life: a heartbeat, a pong, any frame. */
  onAlive(): void;
  /** A typed failure. `onClose` follows. */
  onFailure(failure: UpstreamFailure): void;
  onClose(): void;
}

export interface UpstreamConnection {
  /** Replace the subscribed symbol set (subscribe/unsubscribe, or reopen). */
  setSymbols(symbols: readonly string[]): void;
  close(): void;
}

export interface LiveUpstream {
  open(symbols: readonly string[], handlers: UpstreamHandlers): UpstreamConnection;
}

export interface MarketSessionState {
  /** true open, false closed, null unknown (e.g. calendar not loaded). */
  open: boolean | null;
  reason?: string;
  /**
   * With `open: null`: minutes are not accepted until the session is known
   * (e.g. equity ticks are gated on the calendar), so nothing is streaming.
   */
  blocking?: boolean;
}

export interface RelayClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const realClock: RelayClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface LiveRelayOptions {
  providerId: string;
  /** Human feed label shown with every status. */
  feed: string;
  delaySeconds?: number;
  maxSymbols: number;
  /** Why one more symbol is refused, in plain words. */
  symbolLimitReason?: string;
  upstream: LiveUpstream;
  /** REST provider 1-minute bars in [startMs, endMs]; used for joins and gap fills. */
  fetchMinutes(symbol: string, startMs: number, endMs: number): Promise<Candle[]>;
  /** Whether the market for `symbol` is open at `now`. */
  session(symbol: string, now: number, context: { tradeable: boolean | null }): MarketSessionState;
  /** Awaited once before a symbol's first backfill (e.g. load a session calendar). */
  prepare?(symbol: string): Promise<void>;
  /** Minutes outside the charted session (equity pre/after-hours) are dropped. */
  acceptMinute?(symbol: string, minuteOpen: number): boolean;
  /** Trading-day boundary for `1d` buckets; UTC midnight when absent. */
  dayBucketOpen?(epochMs: number): number;
  /**
   * Session-anchored intraday bucket [open, end) holding `epochMs` (US equity
   * regular session: 09:30-anchored hours, ending at the close), or null for
   * the UTC epoch grid. Must match the history route's buckets.
   */
  intradayBucket?(epochMs: number, stepMs: number): { open: number; end: number } | null;
  /** How long the upstream may be silent (no heartbeat/pong/frame) before it is reopened. */
  staleAfterMs?: number;
  connectTimeoutMs?: number;
  backoff?: { baseMs: number; maxMs: number };
  /** Delay before retrying after a fatal upstream answer. */
  fatalRetryMs?: number;
  /** How much 1-minute history is held per symbol. */
  retentionMs?: number;
  /** Coalesce bursts of ticks into one emission per symbol. 0 emits synchronously. */
  flushDelayMs?: number;
  watchdogMs?: number;
  clock?: RelayClock;
  random?: () => number;
}

export type RelaySubscribeResult =
  | { ok: true; unsubscribe: () => void }
  | { ok: false; reasonCode: "symbol_limit"; reason: string };

interface Minute {
  time: number; open: number; high: number; low: number; close: number; volume: number;
  providerTime: number; final: boolean;
}

interface Listener {
  interval: LiveRelayInterval;
  onEvent: (event: LiveEvent) => void;
  lastBucket: number | null;
  lastStatusKey: string;
}

interface RelayGap {
  from: number;
  until: number | null;
  subscriptionChange?: boolean;
  failed: boolean;
  attempts: number;
  retryAt: number;
}

interface SymbolState {
  symbol: string;
  listeners: Set<Listener>;
  minutes: Map<number, Minute>;
  /** Every minute from here on was fetched over REST (or is a REST gap fill). */
  coveredFrom: number | null;
  /** Every minute from here on was observed on the stream (the first whole minute after it was ready). */
  streamFrom: number | null;
  lastUpdateAt: number | null;
  tradeable: boolean | null;
  /**
   * Minutes from `from` on are not known to be complete (a reconnect's hole, or
   * a join whose REST read failed). `failed`: the last refill failed and is
   * retried at `retryAt`, with backoff, never in a loop. `until`: the first
   * whole minute the stream observed after the hole (a reconnect), or null to
   * use `streamFrom` (a failed join). A bucket overlapping [from, until) is
   * never sent until the refill succeeds (review F3).
   */
  gap: RelayGap | null;
  refilling: boolean;
  prepared: Promise<void> | null;
  dirty: Set<number>;
  quote: LiveQuote | null;
  flushTimer: unknown;
}

type Phase = "idle" | "connecting" | "ready" | "waiting";

/** Exponential backoff with full-range jitter in [delay/2, delay]. */
export function backoffDelayMs(attempt: number, policy: { baseMs: number; maxMs: number },
  random: () => number = Math.random): number {
  const capped = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(capped * (0.5 + random() * 0.5));
}

const ET_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const NY_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** "15:59 ET" for an epoch instant. */
export function formatEasternClock(epochMs: number): string {
  return `${ET_CLOCK.format(new Date(epochMs))} ET`;
}

function nyParts(epochMs: number): { date: string; hour: number; minute: number } {
  const parts = Object.fromEntries(NY_PARTS.formatToParts(new Date(epochMs))
    .filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** The exact instant of `hour`:00 New York wall time on the New York date `date` (YYYY-MM-DD). */
export function newYorkInstant(date: string, hour: number): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  // New York is UTC-4 (EDT) or UTC-5 (EST); exactly one of the two is right.
  for (const offset of [4, 5]) {
    const candidate = Date.UTC(y, m - 1, d, hour + offset);
    const seen = nyParts(candidate);
    if (seen.date === date && seen.hour === hour && seen.minute === 0) return candidate;
  }
  throw new Error(`no New York instant for ${date} ${hour}:00`);
}

/** The New York calendar date of an instant. */
export function newYorkDate(epochMs: number): string {
  return nyParts(epochMs).date;
}

export class LiveRelay {
  private readonly opts: Required<Pick<LiveRelayOptions, "staleAfterMs" | "connectTimeoutMs" | "backoff" |
    "fatalRetryMs" | "retentionMs" | "flushDelayMs" | "watchdogMs" | "delaySeconds">> & LiveRelayOptions;
  private readonly clock: RelayClock;
  private readonly random: () => number;
  private readonly symbols = new Map<string, SymbolState>();
  private phase: Phase = "idle";
  private conn: UpstreamConnection | null = null;
  private generation = 0;
  private attempt = 0;
  private everReady = false;
  private failure: UpstreamFailure | null = null;
  private retryAt: number | null = null;
  private lastAliveAt = 0;
  private connectStartedAt = 0;
  private readySince: number | null = null;
  private reconnectTimer: unknown = null;
  private watchdog: unknown = null;
  private opened = 0;
  /** The last drop was the staleness watchdog, not the provider closing. */
  private staleFlag = false;

  constructor(options: LiveRelayOptions) {
    this.opts = {
      staleAfterMs: 30_000, connectTimeoutMs: 15_000, backoff: { baseMs: 1_000, maxMs: 60_000 },
      fatalRetryMs: 120_000, retentionMs: 30 * HOUR, flushDelayMs: 250, watchdogMs: 5_000, delaySeconds: 0,
      ...options,
    };
    this.clock = options.clock ?? realClock;
    this.random = options.random ?? Math.random;
  }

  get providerId(): string { return this.opts.providerId; }
  get feed(): string { return this.opts.feed; }

  /** For tests and diagnostics. Never includes credentials. */
  stats(): { phase: Phase; symbols: string[]; listeners: number; connectionsOpened: number; attempt: number } {
    let listeners = 0;
    for (const state of this.symbols.values()) listeners += state.listeners.size;
    return { phase: this.phase, symbols: [...this.symbols.keys()], listeners, connectionsOpened: this.opened,
      attempt: this.attempt };
  }

  subscribe(symbol: string, interval: LiveRelayInterval, onEvent: (event: LiveEvent) => void,
    options: { since?: number } = {}): RelaySubscribeResult {
    let state = this.symbols.get(symbol);
    if (!state) {
      if (this.symbols.size >= this.opts.maxSymbols) {
        return { ok: false, reasonCode: "symbol_limit", reason: this.opts.symbolLimitReason ??
          `${this.opts.feed}: at most ${this.opts.maxSymbols} instruments can stream at once on this plan; close a chart to free one.` };
      }
      state = { symbol, listeners: new Set(), minutes: new Map(), coveredFrom: null,
        streamFrom: this.phase === "ready" ? this.nextMinute() : null, lastUpdateAt: null,
        tradeable: null, gap: null, refilling: false, prepared: null, dirty: new Set(), quote: null, flushTimer: null };
      this.symbols.set(symbol, state);
      this.syncUpstream();
    }
    const listener: Listener = { interval, onEvent, lastBucket: null, lastStatusKey: "" };
    state.listeners.add(listener);
    this.sendStatus(state, listener, true);
    void this.join(state, listener, options.since);

    let released = false;
    return { ok: true, unsubscribe: () => {
      if (released) return;
      released = true;
      const current = this.symbols.get(symbol);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size > 0) return;
      if (current.flushTimer !== null) this.clock.clearTimeout(current.flushTimer);
      this.symbols.delete(symbol);
      this.syncUpstream();
    } };
  }

  /** Close everything (process shutdown, tests). */
  close(): void {
    for (const state of this.symbols.values()) {
      if (state.flushTimer !== null) this.clock.clearTimeout(state.flushTimer);
    }
    this.symbols.clear();
    this.syncUpstream();
  }

  // ── history → live join ─────────────────────────────────────────────────────

  private async join(state: SymbolState, listener: Listener, since: number | undefined): Promise<void> {
    const now = this.clock.now();
    const from = Math.min(Number.isFinite(since) ? since! : Infinity, this.bucketOpen(listener.interval, now));
    try {
      state.prepared ??= this.opts.prepare ? this.opts.prepare(state.symbol) : Promise.resolve();
      await state.prepared;
    } catch {
      state.prepared = null; // retried on the next subscriber; session() reports unknown meanwhile
    }
    if (state.coveredFrom === null || from < state.coveredFrom) {
      const ok = await this.backfill(state, from);
      if (!ok && this.symbols.get(state.symbol) === state && !state.gap) {
        // No REST minutes: nothing before the stream's first whole minute is sent (it would be a
        // partial bar standing in for history), and the read is retried with backoff.
        state.gap = { from, until: null, failed: true, attempts: 1, retryAt: this.clock.now() + gapRetryDelay(1) };
      }
    }
    if (!state.listeners.has(listener)) return;
    const bars = this.snapshot(state, listener.interval, from);
    if (bars.length > 0) {
      listener.lastBucket = bars[bars.length - 1]!.time;
      this.deliver(listener, { type: "bars", interval: listener.interval, bars });
    }
    this.publishStatus(state);
  }

  private async backfill(state: SymbolState, fromMs: number, gap?: RelayGap): Promise<boolean> {
    const now = this.clock.now();
    const start = Math.floor(Math.max(fromMs, now - this.opts.retentionMs) / MINUTE) * MINUTE;
    const end = gap ? (gap.until ?? state.streamFrom ?? now) : now;
    if (start >= end) { state.coveredFrom = Math.min(state.coveredFrom ?? start, start); return true; }
    let rows: Candle[];
    try { rows = await this.opts.fetchMinutes(state.symbol, start, gap ? end - 1 : end); }
    catch { return false; }
    if (this.symbols.get(state.symbol) !== state || (gap && state.gap !== gap)) return false;
    for (const row of rows) {
      const time = Math.floor(row.openTime / MINUTE) * MINUTE;
      if (time !== row.openTime || ![row.open, row.high, row.low, row.close, row.volume].every(Number.isFinite)) continue;
      if (gap && (time < start || time >= end)) continue;
      const complete = time + MINUTE <= now && (row as Candle & { complete?: boolean }).complete !== false;
      // A provider may still mark a just-ended candle incomplete. A refill must
      // wait for its final value before claiming the missing minutes are repaired.
      if (gap && !complete) return false;
      const existing = state.minutes.get(time);
      // REST's forming view must not replace a streamed minute or downgrade a final one.
      if (existing && !complete) continue;
      state.minutes.set(time, { time, open: row.open, high: row.high, low: row.low, close: row.close,
        volume: row.volume, providerTime: Math.max(time, existing?.providerTime ?? 0), final: complete });
      state.lastUpdateAt = Math.max(state.lastUpdateAt ?? 0, existing?.providerTime ?? time);
    }
    state.coveredFrom = Math.min(state.coveredFrom ?? start, start);
    this.prune(state, now);
    return true;
  }

  // ── upstream lifecycle ──────────────────────────────────────────────────────

  private syncUpstream(): void {
    const symbols = [...this.symbols.keys()];
    if (symbols.length === 0) {
      this.closeConnection();
      this.clearReconnect();
      if (this.watchdog !== null) { this.clock.clearInterval(this.watchdog); this.watchdog = null; }
      this.phase = "idle";
      this.attempt = 0;
      this.readySince = null;
      // DATA-06: nobody is left to recover anything for. The next first viewer
      // opens a FRESH connection ("Connecting…"), not a recovery that refills a
      // "missed" gap under "Reconnecting…". A fatal refusal (rejected key,
      // connection limit) is kept with its retry time so it is neither hidden
      // nor retried early.
      this.everReady = false;
      this.staleFlag = false;
      if (this.failure && !this.failure.fatal && this.failure.code !== "connection_limit") this.failure = null;
      return;
    }
    if (this.watchdog === null) this.watchdog = this.clock.setInterval(() => this.tick(), this.opts.watchdogMs);
    if (this.conn) { this.conn.setSymbols(symbols); return; }
    if (this.phase === "waiting") return; // a scheduled retry will open with the current set
    if (this.retryAt !== null && this.clock.now() < this.retryAt) {
      this.phase = "waiting";
      this.scheduleReconnect(this.retryAt - this.clock.now());
      return;
    }
    this.connect();
  }

  private connect(): void {
    this.clearReconnect();
    this.closeConnection();
    const symbols = [...this.symbols.keys()];
    if (symbols.length === 0) { this.phase = "idle"; return; }
    const generation = ++this.generation;
    this.phase = "connecting";
    this.connectStartedAt = this.clock.now();
    this.opened += 1;
    this.publishAll();
    const mine = () => generation === this.generation;
    let failure: UpstreamFailure | null = null;
    this.conn = this.opts.upstream.open(symbols, {
      onReady: (reason) => { if (mine()) this.handleReady(reason); },
      onTick: (tick) => { if (mine()) { this.lastAliveAt = this.clock.now(); this.handleTick(tick); } },
      onAlive: () => { if (mine()) this.lastAliveAt = this.clock.now(); },
      onFailure: (reported) => { if (mine()) failure = reported; },
      onClose: () => {
        if (!mine()) return;
        this.conn = null;
        this.handleDrop(failure ?? { code: "network", fatal: false,
          message: `The ${this.opts.feed} connection closed.` });
      },
    });
  }

  private handleReady(reason?: "subscription_change"): void {
    const recovered = this.everReady;
    const firstWholeMinute = this.nextMinute();
    this.phase = "ready";
    this.everReady = true;
    this.staleFlag = false;
    this.readySince ??= this.clock.now();
    this.failure = null;
    this.retryAt = null;
    this.lastAliveAt = this.clock.now();
    for (const state of this.symbols.values()) state.streamFrom ??= firstWholeMinute;
    if (recovered) {
      for (const state of this.symbols.values()) {
        const last = this.lastMinute(state);
        // A new subscription still waiting on its initial REST join has no
        // earlier stream minutes to repair after the set changes.
        if (reason === "subscription_change" && last === null && state.coveredFrom === null && !state.gap) {
          state.streamFrom = firstWholeMinute;
          continue;
        }
        // From the newest minute held, or from an older hole that is still open.
        const from = Math.min(last ?? Infinity, state.gap?.from ?? Infinity);
        state.gap = { from: Number.isFinite(from) ? from : state.coveredFrom ?? this.clock.now(),
          until: firstWholeMinute, subscriptionChange: reason === "subscription_change",
          failed: false, attempts: 0, retryAt: firstWholeMinute };
      }
    }
    this.publishAll();
    for (const state of this.symbols.values()) this.maybeRefillGap(state, this.clock.now());
  }

  /** Refill the minutes a disconnect missed, then send every viewer the repaired bars. */
  private maybeRefillGap(state: SymbolState, now: number): void {
    const gap = state.gap;
    if (state.refilling || !gap || now < Math.max(gap.retryAt, gap.until ?? state.streamFrom ?? now)) return;
    gap.failed = false;
    state.refilling = true;
    void this.refillGap(state, gap).finally(() => { state.refilling = false; });
  }

  private async refillGap(state: SymbolState, gap: RelayGap): Promise<void> {
    this.publishStatus(state);
    const ok = await this.backfill(state, gap.from, gap);
    if (state.gap !== gap || this.symbols.get(state.symbol) !== state) return;
    if (!ok) {
      gap.failed = true;
      gap.attempts += 1;
      gap.retryAt = this.clock.now() + gapRetryDelay(gap.attempts);
      this.publishStatus(state);
      return;
    }
    state.gap = null;
    for (const listener of state.listeners) {
      const bars = this.snapshot(state, listener.interval, gap.from);
      if (bars.length === 0) continue;
      listener.lastBucket = Math.max(listener.lastBucket ?? -Infinity, bars[bars.length - 1]!.time);
      this.deliver(listener, { type: "bars", interval: listener.interval, bars });
    }
    this.publishStatus(state);
  }

  private handleDrop(failure: UpstreamFailure): void {
    this.failure = failure;
    if (this.symbols.size === 0) { this.phase = "idle"; return; }
    const now = this.clock.now();
    if (this.readySince !== null && now - this.readySince >= STABLE_CONNECTION_MS) this.attempt = 0;
    this.readySince = null;
    this.attempt += 1;
    const delay = failure.fatal ? this.opts.fatalRetryMs : backoffDelayMs(this.attempt, this.opts.backoff, this.random);
    this.retryAt = now + delay;
    this.phase = "waiting";
    this.scheduleReconnect(delay);
    this.publishAll();
  }

  private scheduleReconnect(delay: number): void {
    this.clearReconnect();
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.symbols.size > 0) this.connect();
    }, Math.max(0, delay));
  }

  private clearReconnect(): void {
    if (this.reconnectTimer === null) return;
    this.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private closeConnection(): void {
    const conn = this.conn;
    this.conn = null;
    this.generation += 1; // callbacks of the closed connection are ignored from here on
    conn?.close();
  }

  private tick(): void {
    const now = this.clock.now();
    if (this.phase === "ready" && now - this.lastAliveAt > this.opts.staleAfterMs) {
      this.closeConnection();
      this.staleFlag = true;
      this.handleDrop({ code: "network", fatal: false,
        message: `No data or heartbeat from ${this.opts.feed} for ${Math.round((now - this.lastAliveAt) / 1000)} s; reconnecting.` });
      return;
    }
    if (this.phase === "connecting" && now - this.connectStartedAt > this.opts.connectTimeoutMs) {
      this.closeConnection();
      this.handleDrop({ code: "network", fatal: false,
        message: `The ${this.opts.feed} connection did not answer; reconnecting.` });
      return;
    }
    for (const state of this.symbols.values()) {
      if (this.phase === "ready") this.maybeRefillGap(state, now);
      this.prune(state, now);
    }
    this.publishAll(); // session boundaries (open/close) change the status with no frame at all
  }

  // ── ticks → minutes → interval bars ─────────────────────────────────────────

  private handleTick(tick: UpstreamTick): void {
    const state = this.symbols.get(tick.symbol);
    if (!state || !Number.isFinite(tick.time)) return;
    this.staleFlag = false;
    if (tick.kind === "price") {
      state.tradeable = tick.tradeable;
      if (!(tick.bid > 0) || !(tick.ask > 0)) return;
      const mid = (tick.bid + tick.ask) / 2;
      state.quote = { observedAt: tick.time, bid: tick.bid, ask: tick.ask, mid };
      if (!tick.tradeable) { this.scheduleFlush(state); return; } // indicative only: never drawn as a bar
      this.applyPrint(state, mid, 1, tick.time);
      return;
    }
    const minuteOpen = Math.floor(tick.time / MINUTE) * MINUTE;
    if (this.opts.acceptMinute && !this.opts.acceptMinute(state.symbol, minuteOpen)) return;
    if (tick.kind === "trade") {
      if (!(tick.price > 0) || !(tick.size >= 0)) return;
      state.quote = { observedAt: tick.time, last: tick.price };
      this.applyPrint(state, tick.price, tick.size, tick.time);
      return;
    }
    if (![tick.open, tick.high, tick.low, tick.close, tick.volume].every(Number.isFinite) || tick.time !== minuteOpen) return;
    const existing = state.minutes.get(minuteOpen);
    state.minutes.set(minuteOpen, { time: minuteOpen, open: tick.open, high: tick.high, low: tick.low,
      close: tick.close, volume: tick.volume, providerTime: Math.max(existing?.providerTime ?? 0, tick.time), final: true });
    state.lastUpdateAt = Math.max(state.lastUpdateAt ?? 0, tick.time);
    state.dirty.add(minuteOpen);
    this.scheduleFlush(state);
  }

  private applyPrint(state: SymbolState, price: number, size: number, time: number): void {
    const minuteOpen = Math.floor(time / MINUTE) * MINUTE;
    if (this.opts.acceptMinute && !this.opts.acceptMinute(state.symbol, minuteOpen)) return;
    const minute = state.minutes.get(minuteOpen);
    if (minute?.final) {
      // The provider has already published this minute; a late print is its business to correct.
      state.lastUpdateAt = Math.max(state.lastUpdateAt ?? 0, time);
      this.scheduleFlush(state);
      return;
    }
    if (!minute) {
      state.minutes.set(minuteOpen, { time: minuteOpen, open: price, high: price, low: price, close: price,
        volume: size, providerTime: time, final: false });
    } else {
      minute.high = Math.max(minute.high, price);
      minute.low = Math.min(minute.low, price);
      if (time >= minute.providerTime) { minute.close = price; minute.providerTime = time; }
      minute.volume += size;
    }
    state.lastUpdateAt = Math.max(state.lastUpdateAt ?? 0, time);
    state.dirty.add(minuteOpen);
    this.scheduleFlush(state);
  }

  private scheduleFlush(state: SymbolState): void {
    if (this.opts.flushDelayMs <= 0) { this.flush(state); return; }
    if (state.flushTimer !== null) return;
    state.flushTimer = this.clock.setTimeout(() => { state.flushTimer = null; this.flush(state); }, this.opts.flushDelayMs);
  }

  private flush(state: SymbolState): void {
    if (!this.symbols.has(state.symbol)) return;
    const dirty = [...state.dirty].sort((a, b) => a - b);
    state.dirty.clear();
    for (const listener of state.listeners) {
      const buckets = [...new Set(dirty.map((minute) => this.bucketOpen(listener.interval, minute)))];
      for (const bucket of buckets) {
        const bar = this.covered(state, listener.interval, bucket) ? this.aggregate(state, listener.interval, bucket) : null;
        if (!bar) continue;
        const contiguous = listener.lastBucket === null || bucket <= listener.lastBucket ||
          bucket === listener.lastBucket + INTERVAL_MS[listener.interval];
        if (listener.lastBucket === null || bucket > listener.lastBucket) listener.lastBucket = bucket;
        // A bar that does not follow the last one sent (a session open, a weekend) is sent as a
        // snapshot so the client splices it rather than refusing an append across a hole.
        this.deliver(listener, contiguous ? { type: "bar", interval: listener.interval, bar }
          : { type: "bars", interval: listener.interval, bars: [bar] });
      }
      if (state.quote) this.deliver(listener, { type: "quote", quote: state.quote });
    }
    this.publishStatus(state);
  }

  private bucketOpen(interval: LiveRelayInterval, epochMs: number): number {
    if (interval === "1d") {
      return this.opts.dayBucketOpen ? this.opts.dayBucketOpen(epochMs) : Math.floor(epochMs / INTERVAL_MS["1d"]) * INTERVAL_MS["1d"];
    }
    const session = this.opts.intradayBucket?.(epochMs, INTERVAL_MS[interval]);
    if (session) return session.open;
    return Math.floor(epochMs / INTERVAL_MS[interval]) * INTERVAL_MS[interval];
  }

  private bucketEnd(interval: LiveRelayInterval, bucket: number): number {
    // +25 h always lands inside the next trading day, including 23 h and 25 h DST days.
    if (interval === "1d") return this.bucketOpen("1d", bucket + 25 * HOUR);
    const session = this.opts.intradayBucket?.(bucket, INTERVAL_MS[interval]);
    return session ? session.end : bucket + INTERVAL_MS[interval];
  }

  private aggregate(state: SymbolState, interval: LiveRelayInterval, bucket: number): LiveBar | null {
    const end = this.bucketEnd(interval, bucket);
    let bar: LiveBar | null = null;
    let allFinal = true;
    for (let time = bucket; time < end; time += MINUTE) {
      const minute = state.minutes.get(time);
      if (!minute) continue;
      allFinal &&= minute.final;
      if (!bar) {
        bar = { time: bucket, open: minute.open, high: minute.high, low: minute.low, close: minute.close,
          volume: minute.volume, providerTime: minute.providerTime, final: false };
        continue;
      }
      bar.high = Math.max(bar.high, minute.high);
      bar.low = Math.min(bar.low, minute.low);
      bar.close = minute.close;
      bar.volume += minute.volume;
      bar.providerTime = Math.max(bar.providerTime, minute.providerTime);
    }
    if (bar) bar.final = allFinal && this.clock.now() >= end;
    return bar;
  }

  private snapshot(state: SymbolState, interval: LiveRelayInterval, fromMs: number): LiveBar[] {
    const first = this.bucketOpen(interval, fromMs);
    const buckets = new Set<number>();
    for (const time of state.minutes.keys()) {
      if (time < first) continue;
      const bucket = this.bucketOpen(interval, time);
      if (this.covered(state, interval, bucket)) buckets.add(bucket);
    }
    return [...buckets].sort((a, b) => a - b).flatMap((bucket) => {
      const bar = this.aggregate(state, interval, bucket);
      return bar ? [bar] : [];
    });
  }

  /**
   * Whether every minute of the bucket opening at `bucket` is held: it starts at or
   * after the REST coverage or the stream's first whole minute. A bucket that starts
   * before both would be a partial bar (a wrong open, a short volume) that a chart
   * would splice over its correct history bar, so it is never sent.
   *
   * While a hole is open (a reconnect whose REST refill has not landed, or a
   * failed join read), a bucket that overlaps it is not known either: it would
   * be a bar with the outage's trades missing, labelled live. It is held back
   * until the refill succeeds and the repaired snapshot is sent (review F3).
   */
  private covered(state: SymbolState, interval: LiveRelayInterval, bucket: number): boolean {
    const held = (state.coveredFrom !== null && bucket >= state.coveredFrom) ||
      (state.streamFrom !== null && bucket >= state.streamFrom);
    if (!held || !state.gap) return held;
    const holeEnd = state.gap.until ?? state.streamFrom ?? Infinity;
    return !(bucket < holeEnd && this.bucketEnd(interval, bucket) > state.gap.from);
  }

  /** The next whole minute: the first one the stream observes from its start. */
  private nextMinute(): number {
    return Math.ceil(this.clock.now() / MINUTE) * MINUTE;
  }

  private lastMinute(state: SymbolState): number | null {
    let last: number | null = null;
    for (const time of state.minutes.keys()) if (last === null || time > last) last = time;
    return last;
  }

  private prune(state: SymbolState, now: number): void {
    const oldest = now - this.opts.retentionMs;
    for (const time of state.minutes.keys()) if (time < oldest) state.minutes.delete(time);
    if (state.coveredFrom !== null && state.coveredFrom < oldest) state.coveredFrom = oldest;
  }

  // ── status ──────────────────────────────────────────────────────────────────

  /** The truthful state of one instrument right now. */
  statusOf(symbol: string): LiveStatus {
    const state = this.symbols.get(symbol);
    return this.computeStatus(state ?? null, symbol);
  }

  private computeStatus(state: SymbolState | null, symbol: string): LiveStatus {
    const base = { lastUpdateAt: state?.lastUpdateAt ?? null, feed: this.opts.feed, delaySeconds: this.opts.delaySeconds };
    const failure = this.failure;
    if (this.phase !== "ready") {
      if (failure && (failure.fatal || failure.code === "connection_limit")) {
        return { ...base, state: "unavailable", reasonCode: failure.code, reason: failure.message };
      }
      if (!this.everReady && !failure) {
        return { ...base, state: "reconnecting", reasonCode: "connecting", reason: `Connecting to ${this.opts.feed}…` };
      }
      return { ...base, state: "reconnecting", reasonCode: this.staleFlag ? "stale" : "upstream_closed",
        reason: failure?.message ?? `Reconnecting to ${this.opts.feed}…` };
    }
    if (state?.gap && !state.gap.failed) {
      if (state.gap.subscriptionChange) {
        return { ...base, state: "reconnecting", reasonCode: "subscription_refresh",
          reason: "The live symbol list changed. Refilling recent bars…" };
      }
      return { ...base, state: "reconnecting", reasonCode: "backfilling", reason: "Reconnected; refilling the bars missed while disconnected…" };
    }
    const session = this.opts.session(symbol, this.clock.now(), { tradeable: state?.tradeable ?? null });
    if (session.open === null && session.blocking) {
      // F8: every tick is being dropped, so this is not "live".
      return { ...base, state: "reconnecting", reasonCode: "session_unknown",
        reason: `${session.reason ?? "Market hours are unknown"}; live bars resume when it loads.` };
    }
    if (session.open === false) {
      const at = base.lastUpdateAt;
      return { ...base, state: "market_closed", reasonCode: "session_closed",
        reason: `${session.reason ?? "Market closed"}${at ? ` — last price at ${formatEasternClock(at)}` : ""}` };
    }
    if (state?.gap?.failed) {
      return { ...base, state: this.opts.delaySeconds > 0 ? "delayed" : "live", reasonCode: "gap_unfilled",
        reason: "Streaming, but some recent bars could not be loaded from the provider yet; retrying." };
    }
    if (this.opts.delaySeconds > 0) {
      return { ...base, state: "delayed", reasonCode: "delayed",
        reason: `Delayed ${Math.round(this.opts.delaySeconds / 60)} min — ${this.opts.feed}` };
    }
    return { ...base, state: "live", reasonCode: session.open === null ? "session_unknown" : "streaming",
      reason: session.open === null ? `Streaming ${this.opts.feed}; ${session.reason ?? "market hours unknown"}`
        : `Streaming ${this.opts.feed}` };
  }

  private publishAll(): void {
    for (const state of this.symbols.values()) this.publishStatus(state);
  }

  private publishStatus(state: SymbolState): void {
    for (const listener of state.listeners) this.sendStatus(state, listener, false);
  }

  private sendStatus(state: SymbolState, listener: Listener, force: boolean): void {
    const status = this.computeStatus(state, state.symbol);
    const key = `${status.state}|${status.reasonCode}|${status.reason}`;
    if (!force && key === listener.lastStatusKey) return;
    listener.lastStatusKey = key;
    this.deliver(listener, { type: "status", status });
  }

  private deliver(listener: Listener, event: LiveEvent): void {
    try { listener.onEvent(event); }
    catch { /* one broken viewer must not starve the others */ }
  }
}
