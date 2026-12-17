/**
 * PINEXS-01: `request.security` on ANOTHER symbol.
 *
 * The interpreter never fetches data; its declaration pass lists every symbol a
 * script asks for (`meta.securitySymbols`). This module turns each into an
 * exact platform market and reads its bars through the SAME readers the
 * chart's own bars come from, so a script reads the same numbers on a chart,
 * in a strategy test and in a settings search:
 *
 *   - a Binance Spot chart on the candle store: another Binance pair from the
 *     same store (`ctx.store`);
 *   - an indicator on a canonical chart: `readCanonicalBars`, the function
 *     behind the chart's candles route;
 *   - a strategy (direct run or search): `resolveSpotMarket` + `readSpotFeed`,
 *     the backtest market rules.
 *
 * Identity is exact. `BINANCE:ETHUSDT` is Binance's ETH/USDT spot pair and
 * nothing else; a bare `ETHUSDT` is looked up on the chart's own venue. A
 * symbol that is not listed there, matches more than one market, is not a
 * market a run can read, or has no bars is refused in words — never
 * substituted with another venue's or another type's instrument.
 *
 * Alignment (TradingView's lookahead_off, gaps_off) is the interpreter's: a
 * chart bar sees the other symbol's last bar that CLOSED at or before it,
 * carried forward over the other market's closed hours.
 */
import type { Candle, Interval } from "../types/market";
import { INTERVAL_MS, isInterval } from "../types/market";
import type { ProviderRegistry } from "../market/registry";
import type { CanonicalInstrument } from "../market/model";
import type { EquityAdjustmentMode } from "../market/provider";
import { chartAdjustmentAnchor } from "../market/usEquities";
import { venueRegistry } from "../market/venues";
import { ProviderUnavailableError } from "../market/retry";
import {
  canonicalCandleSource, providerResolutionPlan, readCanonicalBars, resolveCanonical,
} from "../api/routes/marketCatalog";
import { BacktestMarketError, readSpotFeed, resolveSpotMarket } from "../engine/marketSource";
import { toBars } from "../engine/mtf";
import { completedAtOrBefore } from "./horizon";
import { sameSymbol, securityFeedKey, type SecurityFeed, type SecuritySymbolRequest } from "./interpreter";

/** At most this many instruments besides the chart's own, per script. */
export const MAX_SECURITY_SYMBOLS = 5;

/** A refusal said to the script's author; `line` is the request's line when known. */
export class SecuritySymbolError extends Error {
  override readonly name = "SecuritySymbolError";
  constructor(message: string, readonly line = 1) {
    super(message);
  }
}

/** Instrument types whose bars a Pine run reads (the backtest set). */
const READABLE_TYPES: ReadonlySet<string> = new Set(["spot", "stock", "etf", "fx_pair", "commodity"]);

export type SecurityMarket =
  | { kind: "store"; ticker: string; pineSymbol: string; label: string }
  | { kind: "canonical"; canonicalId: string; pineSymbol: string; label: string };

/** `EXCHANGE:TICKER` or `TICKER`, upper-cased; separators inside the ticker dropped. */
export function parsePineSymbol(raw: string): { venue: string | null; ticker: string } {
  const text = raw.trim().toUpperCase();
  const at = text.lastIndexOf(":");
  const venue = at < 0 ? null : text.slice(0, at).trim();
  const ticker = (at < 0 ? text : text.slice(at + 1)).trim().replace(/[/_-]/g, "");
  return { venue: venue === "" ? null : venue, ticker };
}

function pineSymbolOf(instrument: CanonicalInstrument): string {
  const { venueId, instrumentType, baseAsset, quoteAsset } = instrument.identity;
  const single = instrumentType === "stock" || instrumentType === "etf" || instrumentType === "index";
  return `${venueId}:${single ? baseAsset : `${baseAsset}${quoteAsset}`}`.toUpperCase();
}

export interface SecurityContext {
  /** The chart's symbol as the interpreter sees it (`bars.symbol`). */
  chartSymbol: string;
  /** The chart's venue id (BINANCE for the candle store). */
  chartVenue: string;
  /** The chart's resolution (an Interval, or a derived one such as 45m). */
  chartInterval: string;
  /** Warm-up start of the chart feed, the run's start and end (completed bars only). */
  fromMs: number; startMs: number; endMs: number;
  /** "indicator": the chart's bars; "strategy": the backtest market rules. */
  mode: "indicator" | "strategy";
  /**
   * OWNER17 CH-01: an indicator on a stock/ETF chart reads another stock at
   * the chart's own adjustment, anchored at today like the chart. Raw when
   * absent. Strategy mode ignores it (split-adjusted, the backtest rule).
   */
  equityAdjustment?: EquityAdjustmentMode;
  /** The Binance Spot candle store, on a chart that reads from it. */
  store?: {
    has(ticker: string): Promise<boolean>;
    read(ticker: string, interval: Interval, fromMs: number, endMs: number): Promise<Candle[]>;
  };
  /** An account's per-feed bar ceiling (none for an admin). */
  maxBarsPerFeed?: number;
  /** A search's fixed warm-up start per interval (strategy mode). */
  warmupFloorMs?: Record<string, number>;
  signal?: AbortSignal; nowMs?: number;
}

/**
 * The requests that name ANOTHER instrument than the chart's, at most
 * `MAX_SECURITY_SYMBOLS` distinct symbols. Pure: reads nothing.
 */
export function otherSymbolRequests(requests: readonly SecuritySymbolRequest[] | undefined,
  chartSymbol: string): SecuritySymbolRequest[] {
  const others = (requests ?? []).filter((r) => r.symbol.trim() !== "" && !sameSymbol(r.symbol, chartSymbol));
  const distinct = [...new Set(others.map((r) => parsePineSymbol(r.symbol)).map((p) => `${p.venue ?? ""}:${p.ticker}`))];
  if (distinct.length > MAX_SECURITY_SYMBOLS) {
    throw new SecuritySymbolError(`This script reads ${distinct.length} other symbols with request.security; `
      + `a run may read at most ${MAX_SECURITY_SYMBOLS} besides the chart's own.`, others[0]?.line ?? 1);
  }
  return others;
}

/** One symbol, resolved to exactly one readable market on the venue it names (or the chart's). */
export async function resolveSecuritySymbol(registry: ProviderRegistry, request: SecuritySymbolRequest,
  ctx: Pick<SecurityContext, "chartVenue" | "store">): Promise<SecurityMarket> {
  const asked = request.symbol.trim();
  const line = request.line ?? 1;
  const { venue: named, ticker } = parsePineSymbol(asked);
  if (ticker === "") throw new SecuritySymbolError(`request.security names no ticker in '${asked}'.`, line);
  const venueId = (named ?? ctx.chartVenue).toUpperCase();
  const venue = venueRegistry.get(venueId);
  if (!venue) {
    throw new SecuritySymbolError(`request.security asks for ${asked}, but ${venueId} is not a venue this platform reads. `
      + `Write the symbol as VENUE:TICKER with one of: ${venueRegistry.all().map((v) => v.id).join(", ")}.`, line);
  }
  const where = named ? `${venue.label}` : `${venue.label}, the chart's venue`;
  // A Binance Spot chart reads Binance pairs from the same store the chart's own bars come from.
  if (venueId === "BINANCE" && ctx.store) {
    if (await ctx.store.has(ticker)) {
      return { kind: "store", ticker, pineSymbol: ticker, label: `Binance ${ticker}` };
    }
    throw new SecuritySymbolError(`request.security asks for ${asked}, which is not a Binance Spot pair here `
      + `(looked up on ${where}). Name a listed pair, or another venue as VENUE:TICKER.`, line);
  }
  const providers = registry.forVenue(venueId).filter((p) => p.catalog.availability.support === "supported");
  const found = new Map<string, CanonicalInstrument>();
  const failures: string[] = [];
  for (const provider of providers) {
    try {
      for (const item of await registry.catalog(provider.id)) {
        const id = item.identity;
        if (id.venueId.toUpperCase() !== venueId || !READABLE_TYPES.has(id.instrumentType)) continue;
        const single = id.instrumentType === "stock" || id.instrumentType === "etf";
        const spelled = (single ? id.baseAsset : `${id.baseAsset}${id.quoteAsset}`).toUpperCase().replace(/[/_-]/g, "");
        if (spelled === ticker) found.set(id.canonicalId, item);
      }
    } catch (error) {
      failures.push(error instanceof ProviderUnavailableError ? error.reason : (error as Error).message?.slice(0, 160) ?? "error");
    }
  }
  if (found.size === 0) {
    if (failures.length > 0) {
      throw new SecuritySymbolError(`request.security asks for ${asked}, but the market list for ${venue.label} `
        + `could not be read here (${failures[0]}), so it cannot be found.`, line);
    }
    throw new SecuritySymbolError(`request.security asks for ${asked}, which is not a market this platform reads on ${where} `
      + "(spot pairs, U.S. stocks and ETFs, OANDA FX and metals). The engine does not substitute another venue's "
      + "or another type's instrument; name the exact market as VENUE:TICKER.", line);
  }
  if (found.size > 1) {
    throw new SecuritySymbolError(`request.security asks for ${asked}, which matches ${found.size} markets on ${venue.label} `
      + `(${[...found.keys()].join(", ")}); this engine will not choose one for you.`, line);
  }
  const [canonicalId, instrument] = [...found.entries()][0]!;
  const pineSymbol = pineSymbolOf(instrument);
  return { kind: "canonical", canonicalId, pineSymbol, label: `${venue.label} ${pineSymbol.split(":")[1]}` };
}

/** The platform interval a request reads, null when it is lower than the chart's (the interpreter refuses it). */
function feedInterval(request: SecuritySymbolRequest, chartInterval: string): Interval | null {
  const raw = request.timeframe.trim();
  const own = raw === "" || raw.toLowerCase() === "chart" || raw === chartInterval;
  let tf: Interval | null = null;
  if (own) {
    tf = isInterval(chartInterval) ? chartInterval : null;
  } else {
    tf = timeframeInterval(raw);
    if (tf !== null && isInterval(chartInterval) && INTERVAL_MS[tf] < INTERVAL_MS[chartInterval]) return null;
    if (tf !== null && isInterval(chartInterval) && INTERVAL_MS[tf] === INTERVAL_MS[chartInterval]) tf = chartInterval;
  }
  if (tf === null && PINE_CALENDAR_TF.test(raw)) {
    // Review F5: "1M" is one MONTH in Pine, never one minute.
    throw new SecuritySymbolError(`request.security(${request.symbol}, '${raw}') asks for ${raw.endsWith("W")
      ? "weekly" : "monthly"} bars of another symbol; other symbols are read only on standard timeframes `
      + "(1m, 5m, 15m, 30m, 1h, 4h, 1d…), not on weeks or months.", request.line ?? 1);
  }
  if (tf === null) {
    throw new SecuritySymbolError(`request.security(${request.symbol}, '${raw}') asks for ${raw === "" || own
      ? `the chart's ${chartInterval}` : `'${raw}'`} bars of another symbol, and other symbols are read only on `
      + "standard timeframes (1m, 5m, 15m, 30m, 1h, 4h, 1d…).", request.line ?? 1);
  }
  return tf;
}

/** Pine's weekly / monthly timeframe strings: "W", "2W", "M", "1M", "3M", "12M". */
const PINE_CALENDAR_TF = /^\d*[WM]$/;

/** Pine timeframe strings ("60", "240", "D", "1D", "4h") to a platform interval, or null. */
function timeframeInterval(raw: string): Interval | null {
  const t = raw.trim();
  if (/^\d+$/.test(t)) {
    const byMinutes: Record<number, Interval> = {
      1: "1m", 3: "3m", 5: "5m", 15: "15m", 30: "30m",
      60: "1h", 120: "2h", 240: "4h", 360: "6h", 720: "12h", 1440: "1d",
    };
    return byMinutes[Number(t)] ?? null;
  }
  if (/^1?D$/i.test(t)) return "1d";
  // Pine's "M" is a month and "W" a week (case-sensitive): never lower-cased
  // into "1m" minutes. Calendar periods are not read for other symbols.
  if (PINE_CALENDAR_TF.test(t)) return null;
  return isInterval(t) ? t : isInterval(t.toLowerCase()) ? (t.toLowerCase() as Interval) : null;
}

/**
 * Resolve and read every other symbol the script asks for, keyed for
 * `RunOptions.symbolFeeds`. Throws `SecuritySymbolError` for a refusal; a
 * cancelled read rethrows the abort.
 */
export async function loadSecurityFeeds(registry: ProviderRegistry,
  requests: readonly SecuritySymbolRequest[] | undefined, ctx: SecurityContext): Promise<Record<string, SecurityFeed>> {
  const others = otherSymbolRequests(requests, ctx.chartSymbol);
  const feeds: Record<string, SecurityFeed> = {};
  if (others.length === 0) return feeds;
  const markets = new Map<string, SecurityMarket>();
  const read = new Map<string, SecurityFeed>();
  for (const request of others) {
    const line = request.line ?? 1;
    const symKey = parsePineSymbol(request.symbol);
    const marketKey = `${symKey.venue ?? ""}:${symKey.ticker}`;
    let market = markets.get(marketKey);
    if (!market) {
      market = await resolveSecuritySymbol(registry, request, ctx);
      markets.set(marketKey, market);
    }
    const interval = feedInterval(request, ctx.chartInterval);
    if (interval === null) continue;
    const id = market.kind === "store" ? market.ticker : market.canonicalId;
    const cached = read.get(`${id}|${interval}`);
    if (cached) {
      feeds[securityFeedKey(request.symbol, request.timeframe)] = cached;
      continue;
    }
    const bars = Math.ceil((ctx.endMs - ctx.fromMs) / INTERVAL_MS[interval]) + 1;
    if (ctx.maxBarsPerFeed !== undefined && bars > ctx.maxBarsPerFeed) {
      throw new SecuritySymbolError(`request.security(${request.symbol}, ${interval}) would read about `
        + `${bars.toLocaleString("en-US")} bars (warm-up included); an account may read at most `
        + `${ctx.maxBarsPerFeed.toLocaleString("en-US")} per feed. Shorten the range or choose a coarser timeframe.`, line);
    }
    let candles: Candle[];
    let extra: { tickSize?: number; timezone?: string; warmupNote?: string } = {};
    try {
      ({ candles, extra } = await readMarket(registry, market, interval, ctx));
    } catch (error) {
      if (ctx.signal?.aborted || error instanceof SecuritySymbolError) throw error;
      const why = error instanceof ProviderUnavailableError ? error.reason
        : error instanceof BacktestMarketError ? error.message : (error as Error).message?.slice(0, 200) ?? "read failed";
      throw new SecuritySymbolError(`request.security could not read ${market.label} ${interval} bars: ${why}`, line);
    }
    const rows = completedAtOrBefore(candles, ctx.endMs);
    if (rows.length === 0) {
      throw new SecuritySymbolError(`request.security asks for ${market.label} ${interval}, which has no bars `
        + "in this period, so the script cannot run here.", line);
    }
    const feed: SecurityFeed = { ...toBars(rows), symbol: market.pineSymbol, interval, ...extra };
    read.set(`${id}|${interval}`, feed);
    feeds[securityFeedKey(request.symbol, request.timeframe)] = feed;
  }
  return feeds;
}

async function readMarket(registry: ProviderRegistry, market: SecurityMarket, interval: Interval,
  ctx: SecurityContext): Promise<{ candles: Candle[]; extra: { tickSize?: number; timezone?: string; warmupNote?: string } }> {
  if (market.kind === "store") {
    return { candles: await ctx.store!.read(market.ticker, interval, ctx.fromMs, ctx.endMs), extra: { timezone: "Etc/UTC" } };
  }
  if (ctx.mode === "strategy") {
    // The backtest market rules: split-adjusted regular-session stocks, OANDA mid, completed bars only.
    const spot = await resolveSpotMarket(registry, market.canonicalId);
    const crypto = spot.kind === "crypto";
    const { candles, source } = await readSpotFeed(registry, spot, {
      interval, fromMs: ctx.fromMs, startMs: crypto ? ctx.startMs : ctx.fromMs, endMs: ctx.endMs,
      warmupBars: crypto ? Math.max(0, Math.floor((ctx.startMs - ctx.fromMs) / INTERVAL_MS[interval])) : 0,
      signal: ctx.signal, nowMs: ctx.nowMs,
      ...(crypto && ctx.warmupFloorMs?.[interval] !== undefined ? { warmupFloorMs: ctx.warmupFloorMs[interval] } : {}),
    });
    const sessions = spot.instrument.sessions;
    return { candles, extra: {
      ...(spot.kind !== "equity" && spot.tickSize > 0 ? { tickSize: spot.tickSize } : {}),
      ...(source.warmupShortened ? { warmupNote: `${market.label} ${interval}: ${source.warmupShortened.reason}` } : {}),
      timezone: sessions.kind === "calendar" ? sessions.timezone : "Etc/UTC",
    } };
  }
  // An indicator: the bars the chart would draw for that instrument.
  const mapping = await resolveCanonical(registry, market.canonicalId);
  if (!mapping) throw new SecuritySymbolError(`${market.label} is not a market this server can find.`);
  const provider = registry.get(mapping.providerId)!;
  const plan = providerResolutionPlan(interval, provider.candles.resolutions);
  if (!plan) throw new SecuritySymbolError(`${provider.label} cannot serve ${interval} bars of ${market.label} exactly.`);
  const adjustment = ctx.equityAdjustment ?? "raw";
  if (mapping.instrument.equity && !provider.equities?.adjustmentModes.includes(adjustment)) {
    throw new SecuritySymbolError(`${provider.label} does not serve ${adjustment} prices for ${market.label}.`);
  }
  const equity = mapping.instrument.equity
    ? { adjustment, session: "regular" as const, feed: "iex", adjustThrough: chartAdjustmentAnchor() } : undefined;
  const { sessionFold, source } = canonicalCandleSource(provider, mapping.instrument, plan, equity?.session);
  const maximumBars = provider.candles.pagination.maximumBars;
  const from = maximumBars === undefined ? ctx.fromMs
    : Math.max(ctx.fromMs, ctx.endMs - (maximumBars - 1) * INTERVAL_MS[source]);
  const { rows } = await readCanonicalBars(registry, {
    canonicalId: market.canonicalId, mapping, plan, sessionFold, source, startMs: from, requestedStartMs: ctx.fromMs,
    endMs: ctx.endMs, equity, signal: ctx.signal,
  });
  const tick = mapping.instrument.precision.priceTick;
  const sessions = mapping.instrument.sessions;
  return { candles: rows, extra: {
    ...(tick.state === "known" && tick.value > 0 ? { tickSize: tick.value } : {}),
    timezone: sessions.kind === "calendar" ? sessions.timezone : "Etc/UTC",
    ...(from > ctx.fromMs ? { warmupNote: `${market.label} ${interval}: ${provider.label} keeps only its most recent `
      + `${maximumBars} ${source} bars, so this symbol's warm-up before the start is shorter than the chart's.` } : {}),
  } };
}
