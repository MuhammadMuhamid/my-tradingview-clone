/**
 * OANDA v20 PRACTICE market data: REST candles and pricing, and the pricing
 * stream for the server relay.
 *
 * Official contract (developer.oanda.com rest-live-v20, via DATA-02):
 *  - REST host `https://api-fxpractice.oanda.com`, stream host
 *    `https://stream-fxpractice.oanda.com` (the live `-fxtrade` hosts are
 *    never compiled here);
 *  - `Authorization: Bearer <token>`;
 *  - `GET /v3/instruments/{instrument}/candles` — `granularity` must always be
 *    sent (the default is S5), `price` M|B|A|combinations, `count` ≤ 5000,
 *    each candle carries `complete`; `D` aligns to 17:00 New York by default;
 *  - `GET /v3/accounts/{id}/pricing?instruments=…` — current prices;
 *  - `GET /v3/accounts/{id}/pricing/stream?instruments=…` — newline-delimited
 *    JSON: `PRICE` (bids/asks/tradeable) and a `HEARTBEAT` every 5 s.
 *
 * Environment (same NAMES the Bot already reads): `OANDA_PRACTICE_TOKEN`,
 * `OANDA_PRACTICE_ACCOUNT_ID`. A practice token is ALSO a demo trading token;
 * this module builds only the three read paths above, through
 * `oandaReadUrl`, which refuses anything else (orders, trades, positions,
 * transactions…). See tests/liveNoTradingEndpoints.test.ts.
 *
 * These are indicative dealer quotes from one practice account: FX is OTC,
 * there is no exchange tape and no consolidated last trade.
 */
import type { Candle, Interval } from "../types/market";
import { supported, type CanonicalInstrument, type FeedStatus } from "./model";
import type { BidAskBar, MarketDataProviderAdapter, TickerObservation } from "./provider";
import { oandaFxSessionOpen, weeklySessionOpen } from "./traditionalMarkets";
import { OANDA_METALS_SESSIONS, oandaFxInstrument, oandaMetalInstrument } from "./officialTraditionalAdapters";
import { newYorkDate, newYorkInstant, type LiveUpstream, type UpstreamFailure } from "./liveRelay";

export const OANDA_PRACTICE_REST_ORIGIN = "https://api-fxpractice.oanda.com";
export const OANDA_PRACTICE_STREAM_ORIGIN = "https://stream-fxpractice.oanda.com";
export const OANDA_FEED_LABEL = "Indicative mid prices from an OANDA practice account — OTC FX/metals quotes, not exchange-traded";
export const OANDA_PROVIDER_ID = "oanda-v20-fx-practice";
export const OANDA_NEEDS_CONNECTION = "Needs your connection — add your free OANDA practice account";
export const OANDA_RELAY_MAX_INSTRUMENTS = 20;

const GRANULARITY: Partial<Record<Interval, string>> = { "1m": "M1", "5m": "M5", "15m": "M15", "1h": "H1", "1d": "D" };
const STEP: Partial<Record<Interval, number>> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "1d": 86_400_000 };
export const OANDA_RESOLUTIONS = Object.freeze(["1m", "5m", "15m", "1h", "1d"] as const);
/** Longest pending (unterminated) stream text held before the stream is treated as broken. */
const MAX_STREAM_LINE_CHARS = 256 * 1024;
const INSTRUMENT = /^[A-Z0-9]{2,10}_[A-Z0-9]{2,10}$/;
const ACCOUNT = /^\d{3}-\d{3}-\d{4,12}-\d{3}$/;

export interface OandaCredentials { token: string; accountId: string }

/** Both names or neither: a half-configured account is treated as not configured. */
export function oandaPracticeCredentials(env: NodeJS.ProcessEnv = process.env): OandaCredentials | null {
  const token = (env.OANDA_PRACTICE_TOKEN ?? "").trim();
  const accountId = (env.OANDA_PRACTICE_ACCOUNT_ID ?? "").trim();
  if (!token || !ACCOUNT.test(accountId)) return null;
  return { token, accountId };
}

export type OandaReadPath =
  | { kind: "candles"; instrument: string; granularity: string; price: "M" | "B" | "A" | "BA" | "MBA"; from: number; count: number }
  | { kind: "pricing"; accountId: string; instruments: readonly string[] }
  | { kind: "pricing_stream"; accountId: string; instruments: readonly string[] }
  /** The instruments this practice account may price (read-only account metadata). */
  | { kind: "account_instruments"; accountId: string };

/** The ONLY URL builder in this module. Every path is a read-only market-data path. */
export function oandaReadUrl(path: OandaReadPath, origins: { rest?: string; stream?: string } = {}): URL {
  if (path.kind === "candles") {
    if (!INSTRUMENT.test(path.instrument)) throw new Error("invalid OANDA instrument");
    if (!Number.isInteger(path.count) || path.count < 1 || path.count > 5000) throw new Error("OANDA count must be 1..5000");
    const url = new URL(`/v3/instruments/${path.instrument}/candles`, origins.rest ?? OANDA_PRACTICE_REST_ORIGIN);
    url.searchParams.set("granularity", path.granularity);
    url.searchParams.set("price", path.price);
    url.searchParams.set("from", new Date(path.from).toISOString());
    url.searchParams.set("count", String(path.count));
    return url;
  }
  if (!ACCOUNT.test(path.accountId)) throw new Error("invalid OANDA practice account id");
  if (path.kind === "account_instruments") {
    return new URL(`/v3/accounts/${path.accountId}/instruments`, origins.rest ?? OANDA_PRACTICE_REST_ORIGIN);
  }
  if (path.instruments.length === 0 || !path.instruments.every((item) => INSTRUMENT.test(item))) {
    throw new Error("invalid OANDA instrument list");
  }
  const url = path.kind === "pricing"
    ? new URL(`/v3/accounts/${path.accountId}/pricing`, origins.rest ?? OANDA_PRACTICE_REST_ORIGIN)
    : new URL(`/v3/accounts/${path.accountId}/pricing/stream`, origins.stream ?? OANDA_PRACTICE_STREAM_ORIGIN);
  url.searchParams.set("instruments", path.instruments.join(","));
  return url;
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(record) : [];

/** RFC3339 with nanoseconds ("…47.960449532Z") → epoch ms. */
export function oandaTime(value: unknown): number {
  const text = String(value ?? "");
  const trimmed = text.replace(/(\.\d{3})\d+/, "$1");
  return Date.parse(trimmed);
}

export type OandaCandle = Candle & { complete: boolean };

export function parseOandaCandles(payload: unknown, symbol: string, interval: Interval,
  basis: "mid" | "bid" | "ask" = "mid"): OandaCandle[] {
  const step = STEP[interval];
  if (!step) throw new Error(`OANDA mapping does not support ${interval}`);
  return rows(record(payload).candles).flatMap((row): OandaCandle[] => {
    const prices = record(row[basis]);
    const openTime = oandaTime(row.time);
    const open = Number(prices.o), high = Number(prices.h), low = Number(prices.l), close = Number(prices.c);
    const volume = Number(row.volume);
    if (![openTime, open, high, low, close, volume].every(Number.isFinite)) return [];
    return [{ symbol, interval, openTime, closeTime: openTime + step - 1, open, high, low, close, volume,
      complete: row.complete === true }];
  });
}

export type OandaStreamMessage =
  | { kind: "price"; instrument: string; time: number; bid: number; ask: number; tradeable: boolean }
  | { kind: "heartbeat"; time: number };

export function parseOandaStreamLine(line: string): OandaStreamMessage | null {
  let decoded: unknown;
  try { decoded = JSON.parse(line); } catch { return null; }
  const row = record(decoded);
  const time = oandaTime(row.time);
  if (!Number.isFinite(time)) return null;
  if (row.type === "HEARTBEAT") return { kind: "heartbeat", time };
  if (row.type !== "PRICE" || typeof row.instrument !== "string") return null;
  const bid = Number(record(rows(row.bids)[0]).price ?? row.closeoutBid);
  const ask = Number(record(rows(row.asks)[0]).price ?? row.closeoutAsk);
  if (!(bid > 0) || !(ask > 0)) return null;
  const tradeable = row.tradeable === true || (row.tradeable === undefined && row.status === "tradeable");
  return { kind: "price", instrument: row.instrument, time, bid, ask, tradeable };
}

function httpFailure(status: number): UpstreamFailure {
  if (status === 401 || status === 403) {
    return { code: "auth_failed", fatal: true,
      message: `OANDA rejected the practice token (HTTP ${status}). Check OANDA_PRACTICE_TOKEN and OANDA_PRACTICE_ACCOUNT_ID.` };
  }
  if (status === 400 || status === 404) {
    return { code: "protocol", fatal: true,
      message: `OANDA refused the request (HTTP ${status}); the practice account id or instrument is not valid for this token.` };
  }
  if (status === 429) return { code: "rate_limited", fatal: false, message: "OANDA is rate-limiting this connection; retrying." };
  return { code: "network", fatal: false, message: `OANDA answered HTTP ${status}; retrying.` };
}

export class OandaHttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export interface OandaHttp {
  candles(instrument: string, interval: Interval, startMs: number, endMs: number,
    options?: { basis?: "mid" | "bid" | "ask"; signal?: AbortSignal }): Promise<OandaCandle[]>;
  pricing(instruments: readonly string[], signal?: AbortSignal): Promise<OandaStreamMessage[]>;
  /** The account's tradeable instrument list (`GET /v3/accounts/{id}/instruments`). Optional for fakes. */
  instruments?(signal?: AbortSignal): Promise<OandaAccountInstrument[]>;
  /** RESBT-02: complete bars' bid and ask (one `price=BA` request per page). */
  bidAsk?(instrument: string, interval: Interval, startMs: number, endMs: number, signal?: AbortSignal): Promise<BidAskBar[]>;
}

export interface OandaAccountInstrument { name: string; type: string; pipLocation: number; displayPrecision: number }

export function parseOandaAccountInstruments(payload: unknown): OandaAccountInstrument[] {
  return rows(record(payload).instruments).flatMap((row) => {
    const name = String(row.name ?? ""), type = String(row.type ?? "");
    const pipLocation = Number(row.pipLocation), displayPrecision = Number(row.displayPrecision);
    if (!INSTRUMENT.test(name) || !type || !Number.isInteger(pipLocation) || !Number.isInteger(displayPrecision)) return [];
    return [{ name, type, pipLocation, displayPrecision }];
  });
}

/** Complete bars' bid and ask from one `price=BA` payload; a bar missing either side is left out. */
export function parseOandaBidAsk(payload: unknown, instrument: string, interval: Interval): BidAskBar[] {
  const asks = new Map(parseOandaCandles(payload, instrument, interval, "ask").map((bar) => [bar.openTime, bar]));
  return parseOandaCandles(payload, instrument, interval, "bid").flatMap((bid) => {
    const ask = asks.get(bid.openTime);
    if (!ask || !bid.complete || !ask.complete) return [];
    return [{ openTime: bid.openTime, bidOpen: bid.open, askOpen: ask.open, bidClose: bid.close, askClose: ask.close }];
  });
}

export function createOandaV20Http(input: OandaCredentials & { fetchImpl?: typeof fetch; restOrigin?: string }): OandaHttp {
  const fetchImpl = input.fetchImpl ?? fetch;
  const headers = { authorization: `Bearer ${input.token}`, "accept-datetime-format": "RFC3339" };
  const get = async (url: URL, signal?: AbortSignal) => {
    const response = await fetchImpl(url, { headers, signal });
    if (!response.ok) throw new OandaHttpError(httpFailure(response.status).message, response.status);
    return response.json() as Promise<unknown>;
  };
  /** Forward pages of up to 5000 candles from `startMs` to `endMs`. */
  const pages = async <T extends { openTime: number }>(instrument: string, interval: Interval, startMs: number,
    endMs: number, price: "M" | "BA", signal: AbortSignal | undefined, parse: (payload: unknown) => T[]): Promise<T[]> => {
    const granularity = GRANULARITY[interval];
    const step = STEP[interval];
    if (!granularity || !step) throw new Error(`OANDA candles do not support ${interval}`);
    const out: T[] = [];
    let from = startMs;
    for (let page = 0; page < 200 && from <= endMs; page += 1) {
      const count = Math.min(5000, Math.max(1, Math.ceil((endMs - from) / step) + 1));
      const payload = await get(oandaReadUrl({ kind: "candles", instrument, granularity, price, from, count },
        { rest: input.restOrigin }), signal);
      const parsed = parse(payload).filter((bar) => bar.openTime >= from && bar.openTime <= endMs);
      out.push(...parsed);
      // DATA-07: the last page is the one OANDA answered SHORT. Judge that by
      // the candles it sent, not by those kept: an unaligned `from` makes OANDA
      // start with the bar that contains it, which the filter above drops, so a
      // full page kept count − 1 and the read used to stop after one page
      // (a cold 15m FX chart ended a month early).
      if (rows(record(payload).candles).length < count || parsed.length === 0) break;
      from = parsed[parsed.length - 1]!.openTime + 1;
    }
    return out;
  };
  return {
    async candles(instrument, interval, startMs, endMs, options = {}) {
      const basis = options.basis ?? "mid";
      const out = await pages(instrument, interval, startMs, endMs, basis === "mid" ? "M" : "BA", options.signal,
        (payload) => parseOandaCandles(payload, instrument, interval, basis));
      // Only the newest candle may be incomplete: it is the forming bar. Any other
      // incomplete candle is not a fact about the market and is dropped.
      return out.filter((bar, index) => bar.complete || index === out.length - 1);
    },
    async instruments(signal) {
      return parseOandaAccountInstruments(await get(oandaReadUrl({ kind: "account_instruments", accountId: input.accountId },
        { rest: input.restOrigin }), signal));
    },
    async bidAsk(instrument, interval, startMs, endMs, signal) {
      return pages(instrument, interval, startMs, endMs, "BA", signal,
        (payload) => parseOandaBidAsk(payload, instrument, interval));
    },
    async pricing(instruments, signal) {
      const payload = await get(oandaReadUrl({ kind: "pricing", accountId: input.accountId, instruments },
        { rest: input.restOrigin }), signal);
      return rows(record(payload).prices).flatMap((row) => {
        const parsed = parseOandaStreamLine(JSON.stringify({ ...row, type: "PRICE" }));
        return parsed ? [parsed] : [];
      });
    },
  };
}

/** One pricing-stream connection for every subscribed instrument. A new set reopens it. */
export function createOandaPricingUpstream(input: OandaCredentials & {
  fetchImpl?: typeof fetch; streamOrigin?: string;
}): LiveUpstream {
  const fetchImpl = input.fetchImpl ?? fetch;
  return {
    open(initialSymbols, handlers) {
      let controller: AbortController | null = null;
      let closed = false;
      let symbols = [...new Set(initialSymbols)];
      let wanted = symbols;
      let changeTimer: ReturnType<typeof setTimeout> | null = null;
      let generation = 0;
      let ready = false;

      const run = async (mine: number) => {
        controller = new AbortController();
        const signal = controller.signal;
        let failure: UpstreamFailure | null = null;
        try {
          const response = await fetchImpl(oandaReadUrl({ kind: "pricing_stream", accountId: input.accountId,
            instruments: symbols }, { stream: input.streamOrigin }),
          { headers: { authorization: `Bearer ${input.token}`, "accept-datetime-format": "RFC3339" }, signal });
          if (closed || mine !== generation) {
            await response.body?.cancel().catch(() => undefined);
            return;
          }
          if (!response.ok || !response.body) {
            failure = httpFailure(response.status);
            await response.body?.cancel().catch(() => undefined);
          } else {
            handlers.onReady(ready ? "subscription_change" : undefined);
            ready = true;
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            for (;;) {
              const { value, done } = await reader.read();
              if (done || mine !== generation) break;
              buffer += decoder.decode(value, { stream: true });
              if (buffer.length > MAX_STREAM_LINE_CHARS) {
                // One PRICE line is well under 1 KB; a line this long is not the documented stream.
                failure = { code: "protocol", fatal: false, message: "The OANDA pricing stream sent an unreadable line; reconnecting." };
                controller?.abort();
                break;
              }
              let newline = buffer.indexOf("\n");
              while (newline >= 0) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                newline = buffer.indexOf("\n");
                if (!line) continue;
                const message = parseOandaStreamLine(line);
                if (!message) continue;
                handlers.onAlive();
                if (message.kind === "price") {
                  handlers.onTick({ kind: "price", symbol: message.instrument, bid: message.bid, ask: message.ask,
                    time: message.time, tradeable: message.tradeable });
                }
              }
            }
          }
        } catch {
          if (!signal.aborted) failure = { code: "network", fatal: false, message: "The OANDA pricing stream dropped; retrying." };
        }
        if (closed || mine !== generation) return; // a close or a re-subscribe we asked for
        if (failure) handlers.onFailure(failure);
        closed = true;
        if (changeTimer !== null) clearTimeout(changeTimer);
        handlers.onClose();
      };

      void run(generation);
      return {
        setSymbols(next) {
          if (closed) return;
          wanted = [...new Set(next)];
          if (changeTimer !== null) return;
          // Opening a workspace or switching its layout can change several
          // subscriptions together. Replace the upstream once for that set.
          changeTimer = setTimeout(() => {
            changeTimer = null;
            if (wanted.length === symbols.length && wanted.every((symbol) => symbols.includes(symbol))) return;
            symbols = wanted;
            generation += 1;
            controller?.abort();
            void run(generation);
          }, 250);
          changeTimer.unref?.();
        },
        close() {
          closed = true;
          generation += 1;
          if (changeTimer !== null) clearTimeout(changeTimer);
          controller?.abort();
        },
      };
    },
  };
}

/** The most recent 17:00 New York at or before `epochMs`: OANDA's default daily alignment. */
export function fxDayBucketOpen(epochMs: number): number {
  const date = newYorkDate(epochMs);
  const today = newYorkInstant(date, 17);
  if (today <= epochMs) return today;
  // The previous New York DATE by calendar arithmetic: `epochMs - 24 h` lands
  // two dates back in the first hour after a 23-hour spring-forward day (F5).
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return newYorkInstant(new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10), 17);
}

const METALS_WEEK = { kind: "calendar" as const, timezone: "America/New_York", calendarId: "OANDA_METALS_WEEK",
  supports24x7: false as const, weeklySessions: OANDA_METALS_SESSIONS };

/** OANDA metals (XAU_USD, …) keep their own week; every other relayed OANDA instrument is an FX pair. */
export function oandaSession(symbol: string, now: number, tradeable: boolean | null): { open: boolean; reason?: string } {
  if (!/^X(AU|AG|PT|PD|CU)_/.test(symbol)) return fxSession(now, tradeable);
  if (tradeable === false) return { open: false, reason: "Market closed (OANDA reports the price is not tradeable)" };
  if (!weeklySessionOpen(METALS_WEEK, now)) return { open: false, reason: "Metals market closed" };
  return { open: true };
}

/** Closed when OANDA says the price is not tradeable, or outside OANDA's published FX week. */
export function fxSession(now: number, tradeable: boolean | null): { open: boolean; reason?: string } {
  if (tradeable === false) return { open: false, reason: "FX market closed (OANDA reports the price is not tradeable)" };
  if (!oandaFxSessionOpen(now)) return { open: false, reason: "FX market closed" };
  return { open: true };
}

/**
 * Switch the existing OANDA catalog stub (officialTraditionalAdapters.ts) to
 * real practice data when OANDA_PRACTICE_TOKEN and OANDA_PRACTICE_ACCOUNT_ID
 * are set. Without them the stub is returned unchanged: it already says
 * "Needs your connection" and never contacts OANDA. Any other adapter is
 * returned unchanged, so the registration loop passes every adapter through.
 */
/**
 * The rows an account's instrument list adds (DATA-06): every CURRENCY pair
 * and every METAL (XAU_USD gold, XAG_USD silver, …) this practice account
 * can price. CFDs (indices, energy, bonds, single stocks) are left out: their
 * hours and identities differ per contract and nothing here models them, so
 * listing them would chart them on the wrong session.
 */
export function oandaAccountRows(instruments: readonly OandaAccountInstrument[]): CanonicalInstrument[] {
  return instruments.flatMap((item) => {
    const [base, quote] = item.name.split("_") as [string, string];
    if (!/^[A-Z]{3}$/.test(base) || !/^[A-Z]{3}$/.test(quote)) return [];
    if (item.type === "CURRENCY") {
      return [oandaFxInstrument(item.name, base, quote, Number((10 ** item.pipLocation).toPrecision(1)),
        Number((10 ** -item.displayPrecision).toPrecision(1)))];
    }
    if (item.type === "METAL") return [oandaMetalInstrument(item.name, base, quote, Number((10 ** -item.displayPrecision).toPrecision(1)))];
    return [];
  });
}

/**
 * GOLD-01: precious metals OANDA prices for accounts whose instrument list
 * leaves them out (a U.S. practice account cannot TRADE metals, so
 * `/accounts/{id}/instruments` omits them, yet their candles and prices are
 * readable). A metal from this list is added only when the account's own
 * read-only pricing call returns a price for it — never assumed. Precision is
 * OANDA's published instrument precision. USD-quoted only: they share the
 * metals week this platform models.
 */
export const OANDA_PRICED_METALS: readonly OandaAccountInstrument[] = [
  { name: "XAU_USD", type: "METAL", pipLocation: -2, displayPrecision: 3 },
  { name: "XAG_USD", type: "METAL", pipLocation: -4, displayPrecision: 5 },
  { name: "XPT_USD", type: "METAL", pipLocation: -2, displayPrecision: 3 },
  { name: "XPD_USD", type: "METAL", pipLocation: -2, displayPrecision: 3 },
];

/** The metals the account list omits but the account's pricing answers for (read-only). */
export async function pricedMetalsMissingFrom(http: OandaHttp, listed: readonly OandaAccountInstrument[],
  signal?: AbortSignal): Promise<OandaAccountInstrument[]> {
  const have = new Set(listed.map((item) => item.name));
  const candidates = OANDA_PRICED_METALS.filter((metal) => !have.has(metal.name));
  if (candidates.length === 0) return [];
  const priced = new Set((await http.pricing(candidates.map((metal) => metal.name), signal))
    .flatMap((row) => row.kind === "price" && Number.isFinite(row.bid) && Number.isFinite(row.ask) ? [row.instrument] : []));
  return candidates.filter((metal) => priced.has(metal.name));
}

/** How long one read of the account's instrument list is reused; a failed read is retried after a minute. */
const ACCOUNT_LIST_TTL_MS = 6 * 3_600_000;
const ACCOUNT_LIST_RETRY_MS = 60_000;
/**
 * The catalog (and so every search, crypto included) waits on the account read
 * at most this long, and only while no account rows are held yet; a hung call
 * is aborted and counts as a failed read.
 */
export const OANDA_ACCOUNT_LIST_TIMEOUT_MS = 5_000;

export function configuredOandaPracticeAdapter(adapter: MarketDataProviderAdapter,
  http: OandaHttp | null = (() => {
    const credentials = oandaPracticeCredentials();
    return credentials ? createOandaV20Http(credentials) : null;
  })(), clock: () => number = Date.now,
  accountTimeoutMs: number = OANDA_ACCOUNT_LIST_TIMEOUT_MS): MarketDataProviderAdapter {
  if (adapter.id !== OANDA_PROVIDER_ID || !http) return adapter;
  // The stub's rows say "needs your connection"; with credentials configured
  // that is false. The rows say what the prices are instead; live/reconnecting
  // is the relay's status on the chart, never a catalog claim.
  const feed: FeedStatus = { status: "provider_indicative", label: OANDA_FEED_LABEL, delaySeconds: 0 };
  const connected = (rows: readonly CanonicalInstrument[]): CanonicalInstrument[] =>
    rows.map((row) => row.fx ? { ...row, fx: { ...row.fx, feed } } : row);
  // The account's own list, read once and reused (search reads the catalog
  // every few seconds). Until it answers, or if it fails, the built-in pairs stand.
  // Once rows are held, a refresh runs behind them: search is never made to
  // wait on it. The read is bounded (`accountTimeoutMs`) even if the HTTP
  // client ignores its signal.
  let account: { rows: CanonicalInstrument[]; until: number } = { rows: [], until: 0 };
  let reading: Promise<void> | null = null;
  const readAccount = (instruments: NonNullable<OandaHttp["instruments"]>): Promise<OandaAccountInstrument[]> => {
    const signal = AbortSignal.timeout(accountTimeoutMs);
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      instruments.call(http, signal).then(async (listed) => {
        // GOLD-01: metals the list omits but the account prices. A failed
        // pricing probe keeps the list as it is (no metal is assumed).
        const extra = await pricedMetalsMissingFrom(http, listed, signal).catch(() => []);
        return [...listed, ...extra];
      }).then(resolve, reject);
    });
  };
  const accountRows = async (): Promise<CanonicalInstrument[]> => {
    if (http.instruments && clock() >= account.until) {
      reading ??= readAccount(http.instruments).then((list) => {
        account = { rows: connected(oandaAccountRows(list)), until: clock() + ACCOUNT_LIST_TTL_MS };
      }, () => { account = { rows: account.rows, until: clock() + ACCOUNT_LIST_RETRY_MS }; })
        .finally(() => { reading = null; });
      if (account.rows.length === 0) await reading;
    }
    return account.rows;
  };
  const list = async (): Promise<CanonicalInstrument[]> => {
    const builtIn = connected(await adapter.catalog.list());
    const known = new Set(builtIn.map((row) => row.listing.providerSymbol));
    return [...builtIn, ...(await accountRows()).filter((row) => !known.has(row.listing.providerSymbol))];
  };
  const bySymbol = async () => new Map((await list()).map((item: CanonicalInstrument) =>
    [item.listing.providerSymbol, item.identity.canonicalId]));
  return { ...adapter,
    catalog: { ...adapter.catalog,
      list,
      metadata: async (symbols) => (await list()).filter((row) => symbols.includes(row.listing.providerSymbol)) },
    access: { mode: "authentication_required", proof: "official_contract_only",
      reason: "OANDA practice token/account configured; read-only candles and pricing; trading paths are never built" },
    candles: { availability: supported(), resolutions: OANDA_RESOLUTIONS,
      pagination: { maxPageSize: 5000, direction: "forward" },
      stream: { support: "unsupported", reason: "streamed through the server relay (/api/market/v1/live), never browser-direct" },
      fetch: (symbol, interval, startMs, endMs, signal) => http.candles(symbol, interval, startMs, endMs, { basis: "mid", signal }),
      ...(http.bidAsk ? { bidAsk: http.bidAsk.bind(http) } : {}) },
    ticker: { ...adapter.ticker, availability: supported(),
      fetch: async (symbols): Promise<TickerObservation[]> => {
        const ids = await bySymbol();
        return (await http.pricing(symbols)).flatMap((row) => {
          const canonicalInstrumentId = row.kind === "price" ? ids.get(row.instrument) : undefined;
          return row.kind === "price" && canonicalInstrumentId ? [{ canonicalInstrumentId, providerSymbol: row.instrument,
            observedAt: row.time, values: { bid: row.bid, ask: row.ask, mid: (row.bid + row.ask) / 2 } }] : [];
        });
      } },
  };
}
