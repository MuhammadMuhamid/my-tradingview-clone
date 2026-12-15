/**
 * Alpaca real-time stock data over the IEX websocket, for the server relay.
 *
 * Official protocol (docs.alpaca.markets "Real-time Stock Pricing Data" and
 * "Streaming Market Data", read 2026-12-14 via DATA-02):
 *  - `wss://stream.data.alpaca.markets/v2/iex`; the server greets with
 *    `[{"T":"success","msg":"connected"}]`;
 *  - within 10 s the client sends `{"action":"auth","key":…,"secret":…}` and
 *    is answered `[{"T":"success","msg":"authenticated"}]` or a typed error
 *    (402 auth failed, 406 connection limit exceeded, 405 symbol limit
 *    exceeded, 409 insufficient subscription, 404 auth timeout, …);
 *  - `{"action":"subscribe","trades":[…],"bars":[…],"updatedBars":[…]}`;
 *  - every frame is a JSON array of messages: `T:"t"` trade, `T:"b"` minute
 *    bar (open time `t`), `T:"u"` a correction of a minute bar already sent.
 *
 * Basic (free) plan limits: 30 symbols, and ONE active stream connection per
 * account. That is why this is a server relay and not a browser stream.
 *
 * The IEX feed is ONE exchange, not the consolidated US tape: its volume and
 * prints are a small fraction of the market. Every status carries that label.
 *
 * Only this market-data stream is opened. No trading endpoint is reachable
 * from here (see tests/liveNoTradingEndpoints.test.ts).
 */
import WebSocket from "ws";
import type { MarketCalendarDay } from "./provider";
import { equityCalendarDate, equitySessionPhase, needsSessionAnchoredBuckets, regularSessionBucket } from "./usEquities";
import { newYorkInstant, type LiveUpstream, type UpstreamFailure, type UpstreamTick } from "./liveRelay";

export const ALPACA_IEX_STREAM_URL = "wss://stream.data.alpaca.markets/v2/iex";
export const ALPACA_IEX_FEED_LABEL = "IEX exchange only — not the whole US market";
export const ALPACA_BASIC_MAX_SYMBOLS = 30;

export type AlpacaStreamMessage =
  | { kind: "connected" }
  | { kind: "authenticated" }
  | { kind: "error"; code: number; message: string }
  | { kind: "subscription"; trades: string[]; bars: string[]; updatedBars: string[] }
  | { kind: "tick"; tick: UpstreamTick };

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];

/** Normalize one Alpaca frame (a JSON array of messages). Unknown messages are dropped. */
export function parseAlpacaStreamFrame(raw: string): AlpacaStreamMessage[] {
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return []; }
  const items = Array.isArray(decoded) ? decoded : [decoded];
  return items.flatMap((item): AlpacaStreamMessage[] => {
    const row = record(item);
    switch (row.T) {
      case "success":
        if (row.msg === "connected") return [{ kind: "connected" }];
        if (row.msg === "authenticated") return [{ kind: "authenticated" }];
        return [];
      case "error":
        return [{ kind: "error", code: Number(row.code), message: String(row.msg ?? "") }];
      case "subscription":
        return [{ kind: "subscription", trades: strings(row.trades), bars: strings(row.bars),
          updatedBars: strings(row.updatedBars) }];
      case "t": {
        const time = Date.parse(String(row.t ?? ""));
        const price = Number(row.p), size = Number(row.s);
        if (!row.S || !Number.isFinite(time) || !(price > 0) || !Number.isFinite(size)) return [];
        return [{ kind: "tick", tick: { kind: "trade", symbol: String(row.S), price, size, time } }];
      }
      case "b":
      case "u": {
        const time = Date.parse(String(row.t ?? ""));
        const bar = { open: Number(row.o), high: Number(row.h), low: Number(row.l), close: Number(row.c), volume: Number(row.v) };
        if (!row.S || !Number.isFinite(time) || !Object.values(bar).every(Number.isFinite)) return [];
        return [{ kind: "tick", tick: { kind: "minute_bar", symbol: String(row.S), time, ...bar } }];
      }
      default:
        return [];
    }
  });
}

/** Alpaca stream error codes, in the owner's words. Never includes the key. */
export function alpacaStreamFailure(code: number, providerMessage: string): UpstreamFailure {
  const said = providerMessage ? ` (Alpaca: "${providerMessage.slice(0, 80)}")` : "";
  switch (code) {
    case 402:
      return { code: "auth_failed", fatal: true,
        message: `Alpaca rejected the API key${said}. Check ALPACA_PAPER_API_KEY and ALPACA_PAPER_API_SECRET.` };
    case 406:
      return { code: "connection_limit", fatal: true,
        message: `Alpaca allows one live data connection per account and another one is already open${said} — ` +
          "for example the Bot, or another copy of this app using the same key. Retrying in a few minutes." };
    case 405:
      return { code: "symbol_limit", fatal: false,
        message: `Alpaca's free plan streams at most ${ALPACA_BASIC_MAX_SYMBOLS} symbols at once${said}.` };
    case 409:
      return { code: "insufficient_subscription", fatal: true,
        message: `This Alpaca account is not entitled to the IEX real-time stream${said}.` };
    case 429:
      return { code: "rate_limited", fatal: false, message: `Alpaca is rate-limiting the stream${said}; retrying.` };
    default:
      return { code: "protocol", fatal: false, message: `Alpaca stream error ${Number.isFinite(code) ? code : "?"}${said}; retrying.` };
  }
}

export interface AlpacaUpstreamInput {
  key: string;
  secret: string;
  /** Tests point this at a local mock server. Production uses the constant. */
  url?: string;
  pingIntervalMs?: number;
}

export function createAlpacaIexUpstream(input: AlpacaUpstreamInput): LiveUpstream {
  const url = input.url ?? ALPACA_IEX_STREAM_URL;
  const pingIntervalMs = input.pingIntervalMs ?? 15_000;
  return {
    open(initialSymbols, handlers) {
      let wanted = [...new Set(initialSymbols)];
      let subscribed = new Set<string>();
      let authenticated = false;
      let closed = false;
      let reported = false;
      const socket = new WebSocket(url, { handshakeTimeout: 15_000 });
      const ping = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, pingIntervalMs);
      ping.unref?.();

      const send = (message: Record<string, unknown>) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      };
      const sync = () => {
        if (!authenticated) return;
        const next = new Set(wanted);
        const add = [...next].filter((symbol) => !subscribed.has(symbol));
        const remove = [...subscribed].filter((symbol) => !next.has(symbol));
        if (add.length > 0) send({ action: "subscribe", trades: add, bars: add, updatedBars: add });
        if (remove.length > 0) send({ action: "unsubscribe", trades: remove, bars: remove, updatedBars: remove });
        subscribed = next;
      };
      const fail = (failure: UpstreamFailure) => {
        if (reported) return;
        reported = true;
        handlers.onFailure(failure);
      };

      socket.on("message", (data) => {
        handlers.onAlive();
        for (const message of parseAlpacaStreamFrame(data.toString())) {
          if (message.kind === "connected") {
            // The credential goes into this one frame and nowhere else: not a log, not an event.
            send({ action: "auth", key: input.key, secret: input.secret });
          } else if (message.kind === "authenticated") {
            authenticated = true;
            sync();
            handlers.onReady();
          } else if (message.kind === "error") {
            const failure = alpacaStreamFailure(message.code, message.message);
            if (failure.code === "symbol_limit" && authenticated) continue; // relay bounds symbols itself
            fail(failure);
            socket.close();
          } else if (message.kind === "tick") {
            handlers.onTick(message.tick);
          }
        }
      });
      socket.on("pong", () => handlers.onAlive());
      socket.on("unexpected-response", (_request, response) => {
        fail(response.statusCode === 401 || response.statusCode === 403
          ? alpacaStreamFailure(402, `HTTP ${response.statusCode}`)
          : response.statusCode === 406 ? alpacaStreamFailure(406, "HTTP 406")
            : { code: "network", fatal: false, message: `Alpaca stream handshake answered HTTP ${response.statusCode}; retrying.` });
        socket.terminate();
      });
      socket.on("error", () => fail({ code: "network", fatal: false, message: "The Alpaca stream connection failed; retrying." }));
      socket.on("close", () => {
        clearInterval(ping);
        if (!closed) handlers.onClose();
        closed = true;
      });

      return {
        setSymbols(symbols) { wanted = [...new Set(symbols)]; sync(); },
        close() {
          if (closed) return;
          closed = true;
          clearInterval(ping);
          socket.removeAllListeners("message");
          socket.on("error", () => { /* a close we asked for */ });
          try { socket.terminate(); } catch { /* already gone */ }
        },
      };
    },
  };
}

/** 00:00 New York of the ET calendar date of `epochMs`: the stamp of Alpaca's `1Day` bar. */
export function equityDayBucketOpen(epochMs: number): number {
  return newYorkInstant(equityCalendarDate(epochMs), 0);
}

/**
 * The US equity session as the relay needs it, from the official provider
 * calendar (Alpaca `/v2/calendar`, via the adapter's `equities.calendar`), so
 * holidays, early closes and DST are the provider's, not a home-grown table.
 */
export function createEquitySessionClock(
  loadDays: (startDate: string, endDate: string) => Promise<MarketCalendarDay[]>,
  options: { now?: () => number; refreshMs?: number } = {},
): {
  prepare(): Promise<void>;
  isRegular(epochMs: number): boolean;
  /** The 09:30-anchored regular-session bucket holding `epochMs` (as the history route builds it). */
  bucket(epochMs: number, stepMs: number): { open: number; end: number } | null;
  session(now: number): { open: boolean | null; reason?: string; blocking?: boolean };
  setDays(days: MarketCalendarDay[]): void;
} {
  const now = options.now ?? Date.now;
  const refreshMs = options.refreshMs ?? 6 * 3_600_000;
  let days: MarketCalendarDay[] = [];
  let loadedAt = -Infinity;
  let inflight: Promise<void> | null = null;
  // F8: a failed load is retried with backoff (5 s doubling to 5 min), not on every status computation.
  let failures = 0;
  let retryAt = -Infinity;
  const covers = (epochMs: number) => days.length > 0 && days[0]!.date <= equityCalendarDate(epochMs) &&
    days[days.length - 1]!.date >= equityCalendarDate(epochMs);
  const refresh = (): Promise<void> => {
    if (inflight) return inflight;
    const at = now();
    if (at < retryAt) return Promise.reject(new Error("the US market calendar could not be loaded; retrying later"));
    const start = new Date(at - 7 * 86_400_000).toISOString().slice(0, 10);
    const end = new Date(at + 7 * 86_400_000).toISOString().slice(0, 10);
    const pending: Promise<void> = loadDays(start, end).then((loaded) => {
      days = loaded; loadedAt = now(); failures = 0; retryAt = -Infinity;
    }, (error: unknown) => {
      failures += 1;
      retryAt = now() + Math.min(300_000, 5_000 * 2 ** (failures - 1));
      throw error;
    }).finally(() => { if (inflight === pending) inflight = null; });
    inflight = pending;
    return pending;
  };
  return {
    prepare: async () => { if (now() - loadedAt > refreshMs || !covers(now())) await refresh(); },
    setDays: (next) => { days = next; loadedAt = now(); },
    isRegular: (epochMs) => covers(epochMs) && equitySessionPhase(epochMs, days) === "regular",
    bucket: (epochMs, stepMs) => needsSessionAnchoredBuckets(stepMs) ? regularSessionBucket(epochMs, stepMs, days) : null,
    session: (at) => {
      if (now() - loadedAt > refreshMs) void refresh().catch(() => { /* reported as unknown below */ });
      if (!covers(at)) {
        return { open: null, blocking: true, reason: failures > 0
          ? "The US market calendar could not be loaded from the provider; retrying"
          : "Loading the US market calendar" };
      }
      const phase = equitySessionPhase(at, days);
      if (phase === "regular") return { open: true };
      return { open: false, reason: phase === "pre" ? "Market closed (pre-market)"
        : phase === "after" ? "Market closed (after hours)" : "Market closed" };
    },
  };
}
