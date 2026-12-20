import type { FastifyInstance } from "fastify";
import * as symbols from "../../repositories/symbols";
import { parseResolution, sourceBarsNeeded } from "../../data/resolution";
import { admitHistoryRequest, MAX_HISTORY_BARS } from "../historyAdmission";
import { IncompleteDerivedCandleError, readResolvedCandles } from "../../data/resolvedCandles";
import { toCompact } from "../../data/candleWire";
import {
  fetch24hTickers, isUnknownSymbolRefusal, listExchangeSymbols, TICKER_BATCH_LIMIT, type Ticker24h,
} from "../../data/binanceRest";
import { InstrumentIdError, storedSymbol } from "../../types/instrument";
import { InstrumentDirectoryUnavailableError } from "../../data/instrumentRegistration";
import type { SymbolInfo } from "../../types/market";
import { binanceSpotRefusal, typedBinanceRefusal } from "../../market/binanceSpotAdapter";
import { ProviderUnavailableError } from "../../market/retry";
import {
  ensureInstrumentMetadata, syncMissingActiveInstrumentMetadata,
} from "../../data/instrumentMetadata";

/** Quote assets offered as filter chips, best-supported first. */
const QUOTE_ORDER = ["USDT", "FDUSD", "USDC", "BTC", "ETH", "BNB", "TRY", "EUR"];

/**
 * Ticker seeds are shared by every browser tab and change once a second at
 * most; a short cache keeps a watchlist of forty rows from costing forty
 * upstream calls a minute across a few open tabs.
 */
const TICKER_CACHE_TTL_MS = 3_000;

export interface SymbolRouteDeps {
  tickers?: (symbols: readonly string[]) => Promise<Ticker24h[]>;
  /** A recent Binance location refusal, as its plain reason; null when none is known. */
  binanceRefusal?: () => string | null;
  now?: () => number;
  ensureMetadata?: (symbols: readonly string[]) => Promise<(SymbolInfo | null)[]>;
  getSymbol?: (symbol: string) => Promise<SymbolInfo | null>;
}

export function symbolRoutes(deps: SymbolRouteDeps = {}): (app: FastifyInstance) => Promise<void> {
  // Typed so a 451 is said as "Binance is not available from this location"
  // and remembered for the candle read below; the request itself is unchanged.
  const loadTickers = deps.tickers ?? ((s) => typedBinanceRefusal(fetch24hTickers(s)));
  const binanceRefusal = deps.binanceRefusal ?? (() => binanceSpotRefusal());
  const now = deps.now ?? (() => Date.now());
  const tickerCache = new Map<string, { at: number; rows: Ticker24h[] }>();
  const ensureMetadata = deps.ensureMetadata ?? ((s) => ensureInstrumentMetadata(s));
  const getSymbol = deps.getSymbol ?? symbols.getSymbol;
  return async (app) => registerSymbolRoutes(app, {
    loadTickers, now, tickerCache, ensureMetadata, getSymbol, binanceRefusal,
  });
}

async function registerSymbolRoutes(app: FastifyInstance, ctx: {
  loadTickers: (symbols: readonly string[]) => Promise<Ticker24h[]>;
  now: () => number;
  tickerCache: Map<string, { at: number; rows: Ticker24h[] }>;
  ensureMetadata: (symbols: readonly string[]) => Promise<(SymbolInfo | null)[]>;
  getSymbol: (symbol: string) => Promise<SymbolInfo | null>;
  binanceRefusal: () => string | null;
}): Promise<void> {
  app.get("/api/symbols", async (req) => {
    const { active } = req.query as { active?: string };
    try {
      await syncMissingActiveInstrumentMetadata();
    } catch (err) {
      // Catalog availability is useful even when the public metadata endpoint
      // is down. Unknown precision remains null and the frontend truthfully
      // disables the features that require it.
      req.log.warn({ err }, "instrument metadata sync unavailable");
    }
    return symbols.listSymbols(active === "true");
  });

  /**
   * Symbol search across every Binance spot pair (TradingView's symbol dialog).
   * Ranked exact → prefix → substring, with tracked pairs and mainstream quotes
   * floated up, so typing "zec" lands ZECUSDT first.
   */
  app.get("/api/symbols/search", async (req, reply) => {
    const q = req.query as { q?: string; quote?: string; limit?: string };
    const term = (q.q ?? "").trim().toUpperCase();
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 200);
    const quote = (q.quote ?? "").trim().toUpperCase();

    let all: Awaited<ReturnType<typeof listExchangeSymbols>>;
    try {
      all = await listExchangeSymbols();
    } catch (err) {
      return reply.code(502).send({ error: `symbol directory unavailable: ${(err as Error).message}` });
    }
    const tracked = new Set((await symbols.listSymbols()).map((s) => s.symbol));

    const scored: { row: (typeof all)[number]; rank: number }[] = [];
    for (const row of all) {
      if (row.status !== "TRADING") continue;
      if (quote && row.quoteAsset !== quote) continue;
      let rank: number;
      if (!term) rank = 3;
      else if (row.symbol === term) rank = 0;
      else if (row.baseAsset === term) rank = 1;
      else if (row.symbol.startsWith(term)) rank = 2;
      else if (row.symbol.includes(term)) rank = 4;
      else continue;
      // Tie-breakers: already-tracked pairs, then quote-asset popularity.
      const quoteRank = QUOTE_ORDER.indexOf(row.quoteAsset);
      rank = rank * 100 + (tracked.has(row.symbol) ? 0 : 10) +
        (quoteRank < 0 ? QUOTE_ORDER.length : quoteRank);
      scored.push({ row, rank });
    }
    scored.sort((a, b) => a.rank - b.rank || a.row.symbol.localeCompare(b.row.symbol));

    return {
      total: scored.length,
      quotes: QUOTE_ORDER,
      results: scored.slice(0, limit).map(({ row }) => ({
        symbol: row.symbol,
        baseAsset: row.baseAsset,
        quoteAsset: row.quoteAsset,
        tracked: tracked.has(row.symbol),
      })),
    };
  });

  /*
   * Ordinary accounts reach this (opening an untracked coin starts tracking
   * it) and every account reads the row it writes, so the assets come from the
   * venue, never from the body. `baseAsset`/`quoteAsset` are still accepted so
   * older clients keep working, and ignored.
   *
   *   venue lists it            201 with the row
   *   venue does not list it    404, nothing written (null row, or Binance -1121)
   *   directory unavailable     200 with an existing row, untouched, `degraded`;
   *                             otherwise 503, nothing written — a guessed
   *                             identity in the shared catalog outlives the outage
   */
  app.post("/api/symbols", async (req, reply) => {
    const body = req.body as { symbol?: string; baseAsset?: string; quoteAsset?: string };
    if (!body?.symbol) return reply.code(400).send({ error: "symbol is required" });
    let ticker: string;
    try { ticker = storedSymbol(body.symbol); }
    catch (err) {
      if (err instanceof InstrumentIdError) return reply.code(400).send({ error: err.message });
      throw err;
    }
    let created: SymbolInfo | null;
    try {
      [created = null] = await ctx.ensureMetadata([ticker]);
    } catch (err) {
      if (isUnknownSymbolRefusal(err)) {
        return reply.code(404).send({ error: `${ticker} is not a Binance spot symbol` });
      }
      const degraded = "instrument metadata unavailable";
      const existing = await ctx.getSymbol(ticker);
      if (existing) {
        req.log.warn({ err, symbol: ticker }, "instrument metadata unavailable; kept the existing symbol row");
        return reply.code(200).send({ ...existing, degraded });
      }
      req.log.warn({ err, symbol: ticker }, "instrument metadata unavailable; refused to register an unverified symbol");
      return reply.code(503).send({ error: new InstrumentDirectoryUnavailableError(ticker).message });
    }
    if (!created) return reply.code(404).send({ error: `${ticker} is not a Binance spot symbol` });
    return reply.code(201).send(created);
  });

  app.patch("/api/symbols/:symbol", async (req, reply) => {
    const { symbol } = req.params as { symbol: string };
    const { isActive } = req.body as { isActive?: boolean };
    if (typeof isActive !== "boolean") {
      return reply.code(400).send({ error: "isActive (boolean) is required" });
    }
    const updated = await symbols.setSymbolActive(symbol.toUpperCase(), isActive);
    if (!updated) return reply.code(404).send({ error: "symbol not found" });
    return updated;
  });

  /**
   * Same-origin watchlist seed: last price and 24h-ago price per symbol, from
   * Binance's public 24h ticker through the backend's market-data host. The
   * browser reads this once per watchlist change so its rows are never blank
   * while the stream connects — or forever, where the stream host is fenced.
   */
  app.get("/api/symbols/tickers", async (req, reply) => {
    const q = req.query as { symbols?: string; refusal?: string };
    const wanted = [...new Set((q.symbols ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))];
    if (wanted.length === 0) return reply.code(400).send({ error: "symbols is required (comma-separated)" });
    if (wanted.length > TICKER_BATCH_LIMIT) {
      return reply.code(400).send({ error: `at most ${TICKER_BATCH_LIMIT} symbols per request` });
    }
    if (!wanted.every((s) => /^[A-Z0-9]{2,24}$/.test(s))) {
      return reply.code(400).send({ error: "symbols must be Binance tickers" });
    }
    /*
     * R22-01: a RECOGNISED provider refusal is an answer about every row of
     * the batch, not a failure of this request. The watchlist opts in
     * (`refusal=body`) to receive it as a 200 with the same typed reason, so
     * an expected refusal is not a red network error on every page load;
     * any other caller keeps the typed 422 (DATA-06). Unrecognised upstream
     * failures are unchanged (502).
     */
    const refused = (kind: string, reason: string) => q.refusal === "body"
      ? reply.code(200).send({ rows: [], unavailable: { kind, reason } })
      : reply.code(422).send({ error: reason, unavailable: { kind, reason } });
    const key = [...wanted].sort().join(",");
    const cached = ctx.tickerCache.get(key);
    if (cached && ctx.now() - cached.at <= TICKER_CACHE_TTL_MS) return cached.rows;
    // A refusal this process observed moments ago is not asked of Binance again
    // (the same memory the candle read below answers from).
    const known = ctx.binanceRefusal();
    if (known !== null) return refused("restricted_location", known);
    let rows: Ticker24h[];
    try {
      rows = await ctx.loadTickers(wanted);
    } catch (err) {
      req.log.warn({ err }, "ticker seed unavailable");
      if (err instanceof ProviderUnavailableError) return refused(err.kind, err.reason);
      return reply.code(502).send({ error: "market-data host did not answer the ticker request" });
    }
    ctx.tickerCache.set(key, { at: ctx.now(), rows });
    // Bounded: a tab that walks many lists must not grow this without limit.
    if (ctx.tickerCache.size > 64) {
      const oldest = ctx.tickerCache.keys().next();
      if (!oldest.done) ctx.tickerCache.delete(oldest.value);
    }
    return rows;
  });

  // Chart data: OHLCV for one symbol at one resolution — stored directly when
  // the venue publishes it, folded from whole venue bars when it does not.
  app.get("/api/symbols/:symbol/candles", async (req, reply) => {
    const { symbol } = req.params as { symbol: string };
    const q = req.query as {
      interval?: string;
      from?: string;
      to?: string;
      limit?: string;
      /**
       * `compact` returns positional arrays instead of one object per bar.
       * Measured on the chart's default 10,000-bar request: 249 -> 67 bytes per
       * bar and 11.1 -> 4.2 ms to parse. Opt-in, so no existing consumer
       * changes shape. See `data/candleWire.ts`.
       */
      format?: string;
    };
    /*
     * Any resolution the venue's own bars can be folded into exactly.
     *
     * `parseResolution` refuses everything else — including a plausible
     * near-miss such as `7s` or `1w` — rather than serving the closest thing it
     * has under the requested name. See `data/resolution.ts`.
     */
    const plan = parseResolution(q.interval);
    if (plan === null) {
      return reply.code(400).send({
        error: "interval is required and must be a resolution this venue can " +
          "serve exactly (e.g. 1m, 45m, 30s, 3h)",
      });
    }
    const limit = q.limit !== undefined ? Number(q.limit) : 1000;
    if (!Number.isInteger(limit) || limit <= 0 || limit > 200000) {
      return reply.code(400).send({ error: "limit must be 1..200000" });
    }
    if (q.format !== undefined && q.format !== "compact") {
      return reply.code(400).send({ error: 'format must be "compact" when given' });
    }
    /*
     * Accepts the bare ticker every stored row and link already carries AND
     * the venue-qualified `BINANCE:BTCUSDT` form, which resolve to exactly the
     * same instrument. A venue this build does not implement is refused here
     * rather than silently served from Binance's tape — see
     * `types/instrument.ts`.
     */
    let ticker: string;
    try { ticker = storedSymbol(symbol); }
    catch (err) {
      if (err instanceof InstrumentIdError) return reply.code(400).send({ error: err.message });
      throw err;
    }
    // The read holds up to this many source rows in memory, so a deep one takes a slot.
    const admitted = admitHistoryRequest(req, reply,
      Math.min(sourceBarsNeeded(plan, limit), MAX_HISTORY_BARS));
    if (!admitted.ok) return reply;
    let rows;
    try {
      rows = await readResolvedCandles(ticker, plan, {
        from: q.from !== undefined ? Number(q.from) : undefined,
        to: q.to !== undefined ? Number(q.to) : undefined,
        limit,
        asOfMs: ctx.now(),
      });
    } catch (error) {
      if (error instanceof IncompleteDerivedCandleError) {
        return reply.code(409).send({
          error: "incomplete_closed_derived_candle",
          interval: plan.id,
          openTime: error.bar.openTime,
          sourceBarCount: error.bar.sourceBarCount,
          expectedSourceBarCount: error.bar.expectedSourceBarCount,
        });
      }
      throw error;
    } finally {
      admitted.release();
    }
    /*
     * MARKET-01 F2: this route reads only the local store, so an empty answer
     * on a machine Binance refuses used to be HTTP 200 `[]` — a chart with no
     * bars and no reason. When the store holds nothing AND Binance's last
     * answer was a location refusal, say so, typed. Any stored bars are
     * served exactly as before.
     */
    const refusal = rows.length === 0 ? ctx.binanceRefusal() : null;
    if (refusal) {
      return reply.code(422).send({ error: refusal, unavailable: { kind: "restricted_location", reason: refusal } });
    }
    return q.format === "compact" ? toCompact(rows, ticker, plan.id) : rows;
  });
}
