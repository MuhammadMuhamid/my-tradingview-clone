import type { FastifyInstance, FastifyReply } from "fastify";
import { ScannerServiceError, scannerRequest } from "../../scanner/client";
import { calendarRefusal, parseResolution } from "../../data/resolution";
import { userIdOf } from "../../security/requestUser";
import { listWatchlists } from "../../repositories/watchlists";
import {
  SCREENER_COLUMN_SETS, getScreenerPreferences, setScreenerPreferences, type ScreenerColumnSet,
} from "../../repositories/screenerPreferences";
import { PersonalScanCache, personalUniverse, scanPersonal, type CandleRead, type PersonalItem } from "../../scanner/personal";

const TIMEFRAMES = new Set(["5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d", "3d", "1w"]);
const INDICATORS = new Set([
  "ema", "rsi", "macd", "vfi", "adx", "candles", "supertrend", "sr", "classical",
]);
const SLOTS = new Set(["1h", "15m", "5m"]);
const ASSET = /^[A-Z0-9]{1,20}$/;
const PRESET = /^[A-Za-z0-9_. -]{1,80}$/;
// R20-01: a pair (BTCUSDT, EURUSD) or a stock/ETF ticker (F, BRK.B).
// Base (stock/ETF) or base+quote, from canonical tokens of up to 32 characters each (market/model.ts TOKEN).
const PATTERN_SYMBOL = /^[A-Z0-9][A-Z0-9._-]{0,63}$/;

function record(value: unknown, label = "request body"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ScannerServiceError(`${label} must be an object`, 400);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  const invalid = Object.keys(value).filter((key) => !allowed.has(key));
  if (invalid.length) throw new ScannerServiceError(`${label} contains unsupported field ${invalid[0]}`, 400);
}

/** Only timeframe selection is mutable here; Scanner rules and parameters stay canonical. */
export function scannerConfigPatch(body: unknown): Record<string, unknown> {
  const source = record(body);
  exactKeys(source, new Set(["indicators", "strategy"]), "config patch");
  const patch: Record<string, unknown> = {};

  if (source.indicators !== undefined) {
    const indicators = record(source.indicators, "indicators");
    exactKeys(indicators, INDICATORS, "indicators");
    const clean: Record<string, unknown> = {};
    for (const [name, raw] of Object.entries(indicators)) {
      const spec = record(raw, `indicator ${name}`);
      exactKeys(spec, new Set(["timeframe"]), `indicator ${name}`);
      if (typeof spec.timeframe !== "string" || !TIMEFRAMES.has(spec.timeframe)) {
        throw new ScannerServiceError(`unsupported timeframe for ${name}`, 400);
      }
      clean[name] = { timeframe: spec.timeframe };
    }
    patch.indicators = clean;
  }

  if (source.strategy !== undefined) {
    const strategy = record(source.strategy, "strategy");
    exactKeys(strategy, new Set(["timeframes"]), "strategy");
    const timeframes = record(strategy.timeframes, "strategy timeframes");
    exactKeys(timeframes, SLOTS, "strategy timeframes");
    const clean: Record<string, string> = {};
    for (const [slot, timeframe] of Object.entries(timeframes)) {
      if (typeof timeframe !== "string" || !TIMEFRAMES.has(timeframe)) {
        throw new ScannerServiceError(`unsupported timeframe for ${slot} slot`, 400);
      }
      clean[slot] = timeframe;
    }
    patch.strategy = { timeframes: clean };
  }

  if (Object.keys(patch).length === 0) throw new ScannerServiceError("config patch is empty", 400);
  return patch;
}

function asset(value: string): string {
  const clean = value.toUpperCase();
  if (!ASSET.test(clean)) throw new ScannerServiceError("invalid Scanner asset", 400);
  return clean;
}

function preset(value: string): string {
  if (!PRESET.test(value)) throw new ScannerServiceError("invalid preset name", 400);
  return encodeURIComponent(value);
}

/**
 * R20-01 (owner, 2026-12-18): the market types whose OHLC time bars the
 * pattern detectors analyze, on any canonical venue. Crypto spot and
 * perpetuals are one contiguous 24x7 grid (a missing bar is refused); the
 * others are session markets, analyzed over their charted bars with session
 * breaks counted and never filled. Must equal PATTERN_MARKET_TYPES in
 * screener/backend/app/api.py and frontend/lib/patternLibrary.ts.
 */
export const PATTERN_MARKET_TYPES: ReadonlySet<string> = new Set([
  "spot", "perpetual", "stock", "etf", "fx_pair", "commodity",
]);
const PATTERN_VENUE = /^[A-Z][A-Z0-9_]{1,23}$/;

const PATTERN_CONSUMER = "candlestick pattern analysis";

/** Strict allowlist for the explicit pattern-analysis service boundary. */
export function patternAnalysisRequest(value: unknown): Record<string, unknown> {
  const body = record(value, "pattern analysis");
  exactKeys(body, new Set([
    "venue", "market_type", "symbol", "timeframe", "as_of", "candles", "settings",
  ]), "pattern analysis");
  if (typeof body.venue !== "string" || !PATTERN_VENUE.test(body.venue)
    || typeof body.market_type !== "string" || !PATTERN_MARKET_TYPES.has(body.market_type)) {
    throw new ScannerServiceError(
      `pattern analysis requires a venue and one of these market types: ${[...PATTERN_MARKET_TYPES].join(", ")}`, 400);
  }
  if (typeof body.symbol !== "string" || !PATTERN_SYMBOL.test(body.symbol)) {
    throw new ScannerServiceError("invalid instrument symbol", 400);
  }
  if (typeof body.timeframe !== "string" || parseResolution(body.timeframe) === null) {
    throw new ScannerServiceError("invalid chart timeframe", 400);
  }
  // Review F6: the pattern service reads fixed bar grids only; say so in words.
  const calendar = calendarRefusal(body.timeframe, PATTERN_CONSUMER);
  if (calendar) throw new ScannerServiceError(calendar, 422);
  if (!Number.isSafeInteger(body.as_of) || Number(body.as_of) <= 0) {
    throw new ScannerServiceError("as_of must be a positive integer", 400);
  }
  if (!Array.isArray(body.candles) || body.candles.length < 1 || body.candles.length > 2_000) {
    throw new ScannerServiceError("candles must contain between 1 and 2000 bars", 400);
  }
  const allowedCandle = new Set(["open_time", "open", "high", "low", "close", "close_time"]);
  const candles = body.candles.map((raw, index) => {
    const candle = record(raw, `candle ${index}`);
    exactKeys(candle, allowedCandle, `candle ${index}`);
    for (const key of allowedCandle) {
      if (typeof candle[key] !== "number" || !Number.isFinite(candle[key])) {
        throw new ScannerServiceError(`candle ${index}.${key} must be finite`, 400);
      }
    }
    return candle;
  });
  if (body.settings !== undefined) record(body.settings, "settings");
  return { ...body, candles };
}

async function send<T>(reply: FastifyReply, action: () => Promise<T>) {
  try { return await action(); }
  catch (error) {
    if (error instanceof ScannerServiceError) {
      // R22: an unreachable service is logged with its transport cause (observed once under load as a 503 at ~5 s).
      if (error.reachFailure) reply.log.warn({ scannerReachFailure: error.reachFailure }, "screener service unreachable");
      return reply.code(error.status).send({ error: error.message });
    }
    throw error;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** R20-02: validate an account's Screener choice; `watchlistId: null` is the shared starter list. */
export function screenerPreferencesChange(body: unknown): { watchlistId?: string | null; columnSet?: ScreenerColumnSet } {
  const source = record(body);
  exactKeys(source, new Set(["watchlistId", "columnSet"]), "screener preferences");
  const change: { watchlistId?: string | null; columnSet?: ScreenerColumnSet } = {};
  if (source.watchlistId !== undefined) {
    if (source.watchlistId !== null && (typeof source.watchlistId !== "string" || !UUID.test(source.watchlistId))) {
      throw new ScannerServiceError("watchlistId must be one of your lists, or null for the starter list", 400);
    }
    change.watchlistId = source.watchlistId as string | null;
  }
  if (source.columnSet !== undefined) {
    if (!SCREENER_COLUMN_SETS.includes(source.columnSet as ScreenerColumnSet)) {
      throw new ScannerServiceError(`columnSet must be one of ${SCREENER_COLUMN_SETS.join(", ")}`, 400);
    }
    change.columnSet = source.columnSet as ScreenerColumnSet;
  }
  return change;
}

/** Explicit operation list: this is intentionally not a generic HTTP proxy. */
export async function scannerRoutes(app: FastifyInstance): Promise<void> {
  /*
   * R20-02: each account's own Screener list and view. The list is one of the
   * account's watchlists; its markets' bars are read through the Platform's
   * own candle and session routes AS THIS ACCOUNT (same providers, calendars,
   * cache and connections), then scored by the screener service.
   */
  const personalScans = new PersonalScanCache();
  let requirementsCache: { at: number; value: Promise<{ timeframes: string[]; bars: number }> } | null = null;
  const requirements = () => {
    if (!requirementsCache || Date.now() - requirementsCache.at > 60_000) {
      const value = scannerRequest<{ timeframes: string[]; bars: number }>({ method: "GET", path: "/api/screener/requirements" });
      requirementsCache = { at: Date.now(), value };
      value.catch(() => { requirementsCache = null; });
    }
    return requirementsCache.value;
  };

  app.get("/api/scanner/preferences", async (req) => getScreenerPreferences(userIdOf(req)));
  app.put("/api/scanner/preferences", (req, reply) => send(reply, async () => {
    const stored = await setScreenerPreferences(userIdOf(req), screenerPreferencesChange(req.body));
    if (!stored) throw new ScannerServiceError("watchlist not found", 404);
    return stored;
  }));

  app.get("/api/scanner/mine", (req, reply) => send(reply, async () => {
    const userId = userIdOf(req);
    const preferences = await getScreenerPreferences(userId);
    if (!preferences.watchlistId) return { universe: { kind: "starter" }, preferences };
    const list = (await listWatchlists(userId)).find((item) => item.id === preferences.watchlistId);
    if (!list) return { universe: { kind: "starter" }, preferences };
    const { items, skipped } = personalUniverse(list.symbols);
    const refresh = (req.query as { refresh?: string }).refresh === "1";
    const headers = { ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
      ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) };
    const read = async (url: string) => {
      const response = await app.inject({ method: "GET", url, headers });
      return { status: response.statusCode, body: response.json() as Record<string, unknown> };
    };
    const candles = async (item: PersonalItem, tf: string, bars: number): Promise<CandleRead> => {
      const basis = item.marketType === "fx_pair" || item.marketType === "commodity" ? "&priceBasis=mid" : "";
      try {
        // Review L5: the screener names a week "1w" (ccxt); the Platform's interval is "1W".
        const interval = tf.replace(/^(\d+)w$/, "$1W");
        const response = await read(`/api/market/v1/candles/${encodeURIComponent(item.id)}?interval=${interval}` +
          `&limit=${bars}&format=compact&session=regular&adjustment=raw&purpose=chart${basis}`);
        if (response.status === 200 && Array.isArray(response.body.bars)) {
          return { bars: response.body.bars as number[][], fetchedAt: Date.now() };
        }
        const error = typeof response.body.error === "string" && response.status < 500 ? response.body.error
          : "The market data service did not answer.";
        return { failure: error };
      } catch { return { failure: "The market data service did not answer." }; }
    };
    const session = async (item: PersonalItem) => {
      try {
        const response = await read(`/api/market/v1/session/${encodeURIComponent(item.id)}`);
        return response.status === 200 && typeof response.body.open === "boolean"
          ? { open: response.body.open, ...(typeof response.body.reason === "string" ? { reason: response.body.reason } : {}) }
          : null;
      } catch { return null; }
    };
    const scan = await personalScans.get(userId, `${list.id}:${list.revision}`, refresh, () => scanPersonal(items, skipped, {
      requirements, candles, session, now: Date.now,
      // R22-04: reads end by PERSONAL_READ_BUDGET_MS (55 s); scoring gets 45 s; together under the web proxy's 120 s.
      rows: (body) => scannerRequest({ method: "POST", path: "/api/screener/rows", body }, { timeoutMs: 45_000 }),
    }));
    return {
      universe: { kind: "watchlist", id: list.id, name: list.name, markets: items.length, listed: list.symbols.length },
      preferences, computedAt: scan.computedAt, timeframes: scan.timeframes, rows: scan.rows, skipped: scan.skipped,
      // R22-04: the settings the rows were scored with, so the page never waits on the shared table for them.
      ...(scan.settings !== undefined ? { settings: scan.settings } : {}),
    };
  }));

  app.get("/api/scanner", (_req, reply) => send(reply,
    () => scannerRequest({ method: "GET", path: "/api/screener" })));
  app.get("/api/scanner/health", (_req, reply) => send(reply,
    () => scannerRequest({ method: "GET", path: "/api/health" })));
  app.get("/api/scanner/presets", (_req, reply) => send(reply,
    () => scannerRequest({ method: "GET", path: "/api/presets" })));
  app.get("/api/scanner/patterns/catalog", (_req, reply) => send(reply,
    () => scannerRequest({ method: "GET", path: "/api/patterns/catalog" })));
  app.post("/api/scanner/patterns/analyze", (req, reply) => send(reply,
    () => scannerRequest({
      method: "POST", path: "/api/patterns/analyze", body: patternAnalysisRequest(req.body),
    }, { timeoutMs: 30_000 })));
  app.get("/api/scanner/classical-patterns/catalog", (_req, reply) => send(reply,
    () => scannerRequest({ method: "GET", path: "/api/classical-patterns/catalog" })));
  app.post("/api/scanner/classical-patterns/analyze", (req, reply) => send(reply,
    () => scannerRequest({
      method: "POST", path: "/api/classical-patterns/analyze",
      body: patternAnalysisRequest(req.body),
    }, { timeoutMs: 30_000 })));

  app.patch("/api/scanner/config", (req, reply) => send(reply,
    () => scannerRequest({ method: "PATCH", path: "/api/config", body: scannerConfigPatch(req.body) })));
  app.post("/api/scanner/refresh", (req, reply) => send(reply, () => {
    const force = (req.query as { force?: unknown }).force;
    if (force !== undefined && force !== "true" && force !== "false") {
      throw new ScannerServiceError("force must be true or false", 400);
    }
    return scannerRequest({ method: "POST", path: `/api/refresh?force=${force === "true"}` });
  }));

  app.post("/api/scanner/symbols", (req, reply) => send(reply, () => {
    const body = record(req.body);
    exactKeys(body, new Set(["symbol"]), "symbol request");
    if (typeof body.symbol !== "string" || !/^[A-Za-z0-9]{1,20}\/[A-Za-z0-9]{1,20}$/.test(body.symbol)) {
      throw new ScannerServiceError("symbol must look like BASE/QUOTE", 400);
    }
    return scannerRequest({ method: "POST", path: "/api/symbols", body: { symbol: body.symbol.toUpperCase() } });
  }));
  app.delete<{ Params: { base: string; quote: string } }>("/api/scanner/symbols/:base/:quote", (req, reply) =>
    send(reply, () => scannerRequest({ method: "DELETE",
      path: `/api/symbols/${asset(req.params.base)}/${asset(req.params.quote)}` })));

  app.get<{ Params: { base: string; quote: string } }>("/api/scanner/calibration/:base/:quote", (req, reply) =>
    send(reply, () => scannerRequest({ method: "GET",
      path: `/api/calibration/${asset(req.params.base)}/${asset(req.params.quote)}` })));
  app.post<{ Params: { base: string; quote: string } }>("/api/scanner/calibrate/:base/:quote", (req, reply) =>
    send(reply, () => scannerRequest({ method: "POST",
      path: `/api/calibrate/${asset(req.params.base)}/${asset(req.params.quote)}?with_sr=true` },
      { timeoutMs: 60_000 })));

  app.post("/api/scanner/presets", (req, reply) => send(reply, () => {
    const body = record(req.body);
    exactKeys(body, new Set(["name"]), "preset request");
    if (typeof body.name !== "string") throw new ScannerServiceError("preset name is required", 400);
    preset(body.name);
    return scannerRequest({ method: "POST", path: "/api/presets", body: { name: body.name } });
  }));
  app.post<{ Params: { name: string } }>("/api/scanner/presets/:name/load", (req, reply) =>
    send(reply, () => scannerRequest({ method: "POST", path: `/api/presets/${preset(req.params.name)}/load` })));
  app.delete<{ Params: { name: string } }>("/api/scanner/presets/:name", (req, reply) =>
    send(reply, () => scannerRequest({ method: "DELETE", path: `/api/presets/${preset(req.params.name)}` })));
}
