/**
 * Live market data for KEYED providers, relayed by this server as
 * Server-Sent Events: `GET /api/market/v1/live/:canonicalId?interval=1m&since=<ms>`.
 *
 * Public crypto venues keep streaming browser-direct; the descriptor route
 * (`GET /api/market/v1/stream/:canonicalId`) answers `transport: "relay"` only
 * for the providers bound here (Alpaca IEX stocks/ETFs, OANDA practice FX).
 *
 * Events (each `data:` is JSON; no event ever carries a credential):
 *   status  {state, reasonCode, reason, lastUpdateAt, feed, delaySeconds}
 *   bars    {interval, bars:[{time,open,high,low,close,volume,providerTime,final}]}
 *           — a snapshot: the join with history on connect, and the gap
 *             refilled over REST after a reconnect. Clients splice it.
 *   bar     {interval, bar:{…}} — one updated bar.
 *   quote   {observedAt, last?, bid?, ask?, mid?}
 * `id:` is the newest bar open time, so a browser's automatic reconnect
 * (`Last-Event-ID`) resumes with exactly the bars it missed.
 *
 * Credentials are read only from process env:
 *   ALPACA_PAPER_API_KEY / ALPACA_PAPER_API_SECRET (with the existing
 *   ALPACA_EQUITY_CLASSIFICATION_FILE), OANDA_PRACTICE_TOKEN /
 *   OANDA_PRACTICE_ACCOUNT_ID. The local preview loads them from
 *   ~/.config/trading-scene/providers.env (mode 600). Absent keys answer
 *   "Needs your connection" without contacting the provider.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "../../config";
import { MARKET_CONTRACT_VERSION } from "../../market/model";
import { providerRegistry } from "../../market/providers";
import type { ProviderRegistry } from "../../market/registry";
import { ALPACA_EQUITY_VENUES } from "../../market/alpacaEquitiesAdapter";
import {
  ALPACA_BASIC_MAX_SYMBOLS, ALPACA_IEX_FEED_LABEL, createAlpacaIexUpstream, createEquitySessionClock,
  equityDayBucketOpen,
} from "../../market/alpacaStream";
import {
  createOandaPricingUpstream, createOandaV20Http, fxDayBucketOpen, oandaSession, OANDA_FEED_LABEL,
  OANDA_NEEDS_CONNECTION, OANDA_PROVIDER_ID, OANDA_RELAY_MAX_INSTRUMENTS, oandaPracticeCredentials,
} from "../../market/oandaV20";
import {
  isLiveRelayInterval, LiveRelay, type LiveEvent, type LiveStatus, type LiveRelayInterval,
} from "../../market/liveRelay";
import { DEV_ADMIN, type RequestUser } from "../../security/requestUser";
import { FixedWindowLimiter } from "../../security/rateLimit";

export const ALPACA_PROVIDER_ID = "alpaca-us-equities";
export const ALPACA_NEEDS_CONNECTION = "Needs your connection — add your free Alpaca account";

export interface LiveProviderBinding {
  providerId: string;
  venueIds: readonly string[];
  instrumentTypes: readonly string[];
  feed: string;
  /** null: credentials are absent; the reason is `missingReason`. */
  relay: LiveRelay | null;
  missingReason: string;
  /**
   * Whether the market is open at `now`, from the same calendar the relay
   * uses, without a stream (CH-03b / review F2: a 2m, 45m or 1W chart has no
   * relay stream, yet its countdown must still say "Market closed"). Absent
   * when no session calendar can be read (Alpaca without credentials).
   */
  session?: (providerSymbol: string, now: number) => Promise<{ open: boolean | null; reason?: string }>;
}

function canonicalParts(canonicalId: string): { venue: string; type: string } | null {
  const match = /^instrument:v1:([A-Z][A-Z0-9_]{1,23}):([a-z_]+):/i.exec(canonicalId);
  return match ? { venue: match[1]!.toUpperCase(), type: match[2]!.toLowerCase() } : null;
}

export function bindingFor(bindings: readonly LiveProviderBinding[], canonicalId: string): LiveProviderBinding | null {
  const parts = canonicalParts(canonicalId);
  if (!parts) return null;
  return bindings.find((item) => item.venueIds.includes(parts.venue) && item.instrumentTypes.includes(parts.type)) ?? null;
}

function needsConnection(binding: LiveProviderBinding): LiveStatus {
  return { state: "needs_connection", reasonCode: "credentials_missing", reason: binding.missingReason,
    lastUpdateAt: null, feed: binding.feed, delaySeconds: 0 };
}

async function providerSymbolFor(registry: ProviderRegistry, providerId: string, canonicalId: string): Promise<string | null> {
  const instruments = await registry.catalog(providerId);
  const found = instruments.find((item) => item.identity.canonicalId.toLowerCase() === canonicalId.toLowerCase());
  return found?.listing.providerSymbol ?? null;
}

function safeError(error: unknown): string {
  return error instanceof Error && error.message ? error.message.slice(0, 200) : "provider unavailable";
}

/**
 * The stream descriptor for a relayed instrument, or null to let the existing
 * browser-direct descriptor answer. Called first by
 * `GET /api/market/v1/stream/:canonicalId` in marketCatalog.ts.
 */
export async function liveStreamDescriptor(canonicalId: string, kind: string | undefined, interval: string | undefined,
  registry: ProviderRegistry = providerRegistry,
  bindings: readonly LiveProviderBinding[] = defaultLiveBindings()): Promise<{ code: number; body: unknown } | null> {
  const binding = bindingFor(bindings, canonicalId);
  // Ticker streams stay on the existing REST polling: one EventSource per
  // watchlist row would exhaust a browser's six-connection HTTP/1.1 budget.
  if (!binding || kind !== "candle") return null;
  if (!isLiveRelayInterval(interval)) {
    return { code: 422, body: { error: `live updates for this market support ${["1m", "5m", "15m", "1h", "1d"].join(", ")} and other whole-minute intervals up to 4h` } };
  }
  const base = { contractVersion: MARKET_CONTRACT_VERSION, canonicalId, providerId: binding.providerId, interval,
    transport: "relay" as const };
  if (!binding.relay) {
    return { code: 200, body: { ...base, providerSymbol: null,
      relay: { path: null, available: false, feed: binding.feed, status: needsConnection(binding) } } };
  }
  let providerSymbol: string | null;
  try { providerSymbol = await providerSymbolFor(registry, binding.providerId, canonicalId); }
  catch (error) { return { code: 502, body: { error: safeError(error), providerId: binding.providerId } }; }
  if (!providerSymbol) return { code: 404, body: { error: "canonical instrument is not available" } };
  return { code: 200, body: { ...base, providerSymbol,
    relay: { path: `/api/market/v1/live/${encodeURIComponent(canonicalId)}?interval=${interval}`, available: true,
      feed: binding.feed, status: binding.relay.statusOf(providerSymbol) } } };
}

function sseFrame(event: LiveEvent): string {
  const { type, ...rest } = event;
  const data = type === "status" ? (rest as { status: LiveStatus }).status
    : type === "quote" ? (rest as { quote: unknown }).quote : rest;
  const id = type === "bar" ? event.bar.time : type === "bars" ? event.bars[event.bars.length - 1]?.time : undefined;
  return `event: ${type}\n${id !== undefined ? `id: ${id}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
}

export interface MarketLiveRouteOptions {
  registry?: ProviderRegistry;
  bindings?: () => readonly LiveProviderBinding[];
  /** Defaults to the process config; tests pin it. */
  authEnabled?: boolean;
  heartbeatMs?: number;
  /** Open live streams one account may hold at once (every tab, every pane). */
  maxStreamsPerUser?: number;
  /** Open live streams this process holds at once, all accounts together. */
  maxStreamsTotal?: number;
  /** Stream openings one account may attempt per minute. */
  maxStreamOpensPerUser?: number;
  /** A viewer this far behind (bytes buffered, unsent) is cut off; its browser resumes with Last-Event-ID. */
  maxBufferedBytes?: number;
  /** The clock the session route answers for; tests pin it. */
  now?: () => number;
}

/** A browser tab opens at most 4 (lib/marketStream MAX_RELAY_STREAMS); this allows a few tabs. */
export const LIVE_STREAMS_PER_USER = 12;
export const LIVE_STREAMS_TOTAL = 200;
const LIVE_STREAM_OPENS_PER_MINUTE = 24;

export function marketLiveRoutesFor(options: MarketLiveRouteOptions = {}): (app: FastifyInstance) => Promise<void> {
  return async (app) => registerMarketLiveRoutes(app, options);
}

export async function marketLiveRoutes(app: FastifyInstance): Promise<void> {
  return registerMarketLiveRoutes(app, {});
}

function signedIn(req: FastifyRequest, authEnabled: boolean): RequestUser | null {
  // The global session gate (api/server.ts) already refuses anonymous requests;
  // this repeats it so the route is safe even when mounted on its own.
  return (req as { user?: RequestUser | null }).user ?? (authEnabled ? null : DEV_ADMIN);
}

async function registerMarketLiveRoutes(app: FastifyInstance, options: MarketLiveRouteOptions): Promise<void> {
  const registry = options.registry ?? providerRegistry;
  const bindings = options.bindings ?? defaultLiveBindings;
  const authEnabled = options.authEnabled ?? config.authEnabled;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxPerUser = options.maxStreamsPerUser ?? LIVE_STREAMS_PER_USER;
  const maxTotal = options.maxStreamsTotal ?? LIVE_STREAMS_TOTAL;
  const maxBuffered = options.maxBufferedBytes ?? 1_000_000;
  const openLimiter = new FixedWindowLimiter(options.maxStreamOpensPerUser ?? LIVE_STREAM_OPENS_PER_MINUTE, 60_000);
  /** Open streams per account id. Bounded by the session gate: only signed-in accounts get here. */
  const open = new Map<string, number>();
  let openTotal = 0;

  /*
   * Open or closed now, for any interval: `{ open: true | false | null, reason }`.
   * null means the calendar could not be read yet — the chart then keeps its
   * countdown rather than guessing. Reads no market data and opens no stream.
   */
  app.get("/api/market/v1/session/:canonicalId", async (req, reply) => {
    const user = signedIn(req, authEnabled);
    if (!user) return reply.code(401).send({ error: "not authenticated" });
    const { canonicalId } = req.params as { canonicalId: string };
    const binding = bindingFor(bindings(), canonicalId);
    if (!binding) return reply.code(404).send({ error: "this instrument has no trading-session calendar here" });
    if (!binding.session) return reply.code(409).send({ error: binding.missingReason });
    let providerSymbol: string | null;
    try { providerSymbol = await providerSymbolFor(registry, binding.providerId, canonicalId); }
    catch (error) { return reply.code(502).send({ error: safeError(error) }); }
    if (!providerSymbol) return reply.code(404).send({ error: "canonical instrument is not available" });
    const at = (options.now ?? Date.now)();
    const state = await binding.session(providerSymbol, at);
    return { canonicalId, open: state.open, ...(state.reason ? { reason: state.reason } : {}), at };
  });

  app.get("/api/market/v1/live/:canonicalId", async (req, reply) => {
    const user = signedIn(req, authEnabled);
    if (!user) return reply.code(401).send({ error: "not authenticated" });
    const { canonicalId } = req.params as { canonicalId: string };
    const query = req.query as { interval?: string; since?: string };
    if (!isLiveRelayInterval(query.interval)) return reply.code(400).send({ error: "a supported interval is required" });
    const interval: LiveRelayInterval = query.interval;
    const binding = bindingFor(bindings(), canonicalId);
    if (!binding) return reply.code(404).send({ error: "this instrument has no server-relayed live stream" });
    // Not an SSE stream: a non-200 makes the browser's EventSource stop instead of retrying.
    if (!binding.relay) return reply.code(409).send({ error: binding.missingReason, status: needsConnection(binding) });

    // Bound sequential opens as well: a fresh subscription can fetch provider history even
    // if the viewer immediately closes the socket and frees its concurrent stream slot.
    const userId = user.id;
    const budget = openLimiter.hit(userId);
    if (!budget.allowed) {
      return reply.header("retry-after", String(budget.retryAfterSec)).code(429)
        .send({ error: "Too many live chart connections were opened recently. Try again shortly." });
    }
    let providerSymbol: string | null;
    try { providerSymbol = await providerSymbolFor(registry, binding.providerId, canonicalId); }
    catch (error) { return reply.code(502).send({ error: safeError(error) }); }
    if (!providerSymbol) return reply.code(404).send({ error: "canonical instrument is not available" });
    // The browser went away while the instrument was resolved: open nothing.
    if (req.raw.destroyed || reply.raw.destroyed) return reply;

    // Bounded per account and per process. Not SSE: a non-200 stops the browser's retries.
    if ((open.get(userId) ?? 0) >= maxPerUser) {
      return reply.code(429).send({ error: `At most ${maxPerUser} live charts can stream at once for one account; close one to stream this.` });
    }
    if (openTotal >= maxTotal) {
      return reply.code(503).send({ error: "This server is streaming as many live charts as it allows; try again shortly." });
    }

    const lastEventId = Number(req.headers["last-event-id"]);
    const sinceQuery = Number(query.since);
    const since = Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId
      : Number.isFinite(sinceQuery) && sinceQuery > 0 ? sinceQuery : undefined;

    reply.hijack();
    const raw = reply.raw;
    open.set(userId, (open.get(userId) ?? 0) + 1);
    openTotal += 1;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let stopped = false;
    // Registered before anything is subscribed, so a socket that closes at any point releases it.
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe?.();
      const left = (open.get(userId) ?? 1) - 1;
      if (left > 0) open.set(userId, left); else open.delete(userId);
      openTotal -= 1;
    };
    req.raw.once("close", stop);
    raw.once("close", stop);
    raw.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    raw.write("retry: 5000\n\n");
    const write = (chunk: string) => {
      if (stopped || raw.writableEnded || raw.destroyed) return;
      // A viewer that does not read (a stalled tab, a slow link) must not grow this
      // process's memory without bound: cut it off; its browser resumes with Last-Event-ID.
      if (raw.writableLength > maxBuffered) { raw.destroy(); stop(); return; }
      raw.write(chunk);
    };

    const result = binding.relay.subscribe(providerSymbol, interval, (event) => write(sseFrame(event)), { since });
    if (!result.ok) {
      // A bounded refusal, said in words; the browser retries in a minute.
      write("retry: 60000\n\n");
      write(sseFrame({ type: "status", status: { state: "unavailable", reasonCode: result.reasonCode,
        reason: result.reason, lastUpdateAt: null, feed: binding.feed, delaySeconds: 0 } }));
      raw.end();
      return;
    }
    if (stopped) { result.unsubscribe(); return; }
    unsubscribe = result.unsubscribe;
    heartbeat = setInterval(() => write(": keep-alive\n\n"), heartbeatMs);
    heartbeat.unref?.();
  });
}

// ── default bindings, from process env only ────────────────────────────────

let defaults: LiveProviderBinding[] | null = null;

/** Built once per process. Relays open no connection until someone subscribes. */
export function defaultLiveBindings(): readonly LiveProviderBinding[] {
  if (defaults) return defaults;
  defaults = [alpacaBinding(providerRegistry), oandaBinding()];
  return defaults;
}

function alpacaBinding(registry: ProviderRegistry): LiveProviderBinding {
  const ready = Boolean(config.alpacaPaperApiKey && config.alpacaPaperApiSecret && config.alpacaEquityClassificationFile);
  const binding = { providerId: ALPACA_PROVIDER_ID, venueIds: ALPACA_EQUITY_VENUES, instrumentTypes: ["stock", "etf"],
    feed: ALPACA_IEX_FEED_LABEL, missingReason: ALPACA_NEEDS_CONNECTION };
  if (!ready) return { ...binding, relay: null };
  const calendar = createEquitySessionClock((startDate, endDate) =>
    registry.call(ALPACA_PROVIDER_ID, (provider) => provider.equities!.calendar.days(startDate, endDate)));
  return { ...binding, session: async (_symbol, now) => {
    // A failed calendar load is reported by `session` as unknown (open: null).
    await calendar.prepare().catch(() => undefined);
    return calendar.session(now);
  }, relay: new LiveRelay({
    providerId: ALPACA_PROVIDER_ID, feed: ALPACA_IEX_FEED_LABEL, maxSymbols: ALPACA_BASIC_MAX_SYMBOLS,
    symbolLimitReason: `Alpaca's free plan streams at most ${ALPACA_BASIC_MAX_SYMBOLS} symbols at once; close a stock chart to free one.`,
    upstream: createAlpacaIexUpstream({ key: config.alpacaPaperApiKey, secret: config.alpacaPaperApiSecret }),
    // The same adapter path as the chart's history: raw, regular session, IEX.
    fetchMinutes: (symbol, startMs, endMs) =>
      registry.call(ALPACA_PROVIDER_ID, (provider) => provider.candles.fetch(symbol, "1m", startMs, endMs)),
    prepare: () => calendar.prepare(),
    session: (_symbol, now) => calendar.session(now),
    acceptMinute: (_symbol, minuteOpen) => calendar.isRegular(minuteOpen),
    dayBucketOpen: equityDayBucketOpen,
    intradayBucket: (epochMs, stepMs) => calendar.bucket(epochMs, stepMs),
    // ws ping every 15 s; a missing pong for 35 s is a dead connection, not a quiet stock.
    staleAfterMs: 35_000,
    // Alpaca allows one connection per account: never hammer it after 406/402.
    fatalRetryMs: 180_000,
  }) };
}

function oandaBinding(): LiveProviderBinding {
  const credentials = oandaPracticeCredentials();
  const binding = { providerId: OANDA_PROVIDER_ID, venueIds: ["OANDA"], instrumentTypes: ["fx_pair", "commodity"],
    feed: OANDA_FEED_LABEL, missingReason: OANDA_NEEDS_CONNECTION,
    // OANDA's published FX / metals week; needs no credentials.
    session: async (symbol: string, now: number) => oandaSession(symbol, now, null) };
  if (!credentials) return { ...binding, relay: null };
  const http = createOandaV20Http(credentials);
  return { ...binding, relay: new LiveRelay({
    providerId: OANDA_PROVIDER_ID, feed: OANDA_FEED_LABEL, maxSymbols: OANDA_RELAY_MAX_INSTRUMENTS,
    upstream: createOandaPricingUpstream(credentials),
    fetchMinutes: (symbol, startMs, endMs) => http.candles(symbol, "1m", startMs, endMs, { basis: "mid" }),
    session: (symbol, now, context) => oandaSession(symbol, now, context.tradeable),
    dayBucketOpen: fxDayBucketOpen,
    // OANDA sends a HEARTBEAT every 5 s on the pricing stream.
    staleAfterMs: 15_000,
    fatalRetryMs: 180_000,
  }) };
}
