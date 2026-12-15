/**
 * RESBT-01: which market a native backtest reads, and how.
 *
 * The native engine (and the bounded settings search, whose combinations are
 * ordinary backtests) read only the Binance Spot candle store through
 * `ensureCandles`. From a host where Binance answers HTTP 451 no run could
 * produce a result. A run's `symbol` is now one of:
 *
 *   - a Binance Spot ticker (`BTCUSDT`), or a `instrument:v1:BINANCE:spot:…`
 *     id reduced to that ticker — the existing store path, unchanged;
 *   - any other crypto SPOT canonical id (`instrument:v1:COINBASE:spot:BTC:USD:USD:spot`)
 *     — read through the canonical candle service: `resolveCanonical`,
 *     `providerResolutionPlan`, `canonicalCandleSource` and `readCanonicalBars`
 *     from `api/routes/marketCatalog.ts`, the same functions the chart's
 *     candles route and PINE-MKT's Pine path use. There is no second candle
 *     implementation here, only the engine's admission rules around it.
 *
 * Identity is exact: a Coinbase BTC-USD run reads Coinbase BTC-USD bars and
 * nothing else. A strategy setting that reads a SECOND market (the BTC filter
 * of `ma_rr_v9`, which names Binance BTCUSDT) is refused on a non-Binance run
 * rather than substituted.
 *
 * Stocks, ETFs, FX, futures, perpetuals, commodities and indices are refused
 * from the id alone, before any read.
 */
import type { Candle, Interval } from "../types/market";
import { INTERVAL_MS } from "../types/market";
import type { CanonicalInstrument, InstrumentType } from "../market/model";
import type { ProviderRegistry } from "../market/registry";
import { venueRegistry } from "../market/venues";
import { ProviderUnavailableError } from "../market/retry";
import {
  canonicalCandleSource, providerResolutionPlan, readCanonicalBars, resolveCanonical,
} from "../api/routes/marketCatalog";
import { completedAtOrBefore } from "../pine/horizon";

/** A refusal a reader can act on. `statusCode` is what a route answers with it. */
export class BacktestMarketError extends Error {
  override readonly name = "BacktestMarketError";
  constructor(message: string, readonly statusCode: 404 | 422 = 422) {
    super(message);
  }
}

export type BacktestMarket =
  | { kind: "binance"; ticker: string }
  | { kind: "canonical"; canonicalId: string; venueId: string };

const CANONICAL = /^instrument:v1:([A-Z][A-Z0-9_]{1,23}):([a-z_]+):/i;
/** Same reduction as `binanceSpotTicker` in `routes/pine.ts` (PINE-MKT). */
const BINANCE_SPOT = /^instrument:v1:BINANCE:spot:([A-Z0-9]+):([A-Z0-9]+):/i;

const CLASS_WORDS: Record<InstrumentType, string> = {
  spot: "a spot market",
  perpetual: "a perpetual futures contract",
  future: "a dated futures contract",
  continuous_future: "a continuous futures series",
  stock: "a stock",
  etf: "an ETF",
  fx_pair: "an FX pair",
  commodity: "a commodity",
  index: "an index",
};

/** "Coinbase BTC/USD" from an id, for sentences. Never used as identity. */
export function marketWords(canonicalId: string): string {
  const parts = canonicalId.split(":");
  const venue = venueRegistry.get(parts[2] ?? "")?.label ?? parts[2] ?? "this venue";
  const type = parts[3];
  const single = type === "stock" || type === "etf" || type === "index";
  return `${venue} ${single ? parts[4] : `${parts[4]}/${parts[5]}`}`;
}

/** Which path a run's symbol takes, or why it cannot run. Pure: reads nothing. */
export function classifyBacktestMarket(raw: string): { ok: true; market: BacktestMarket } | { ok: false; error: string } {
  const value = raw.trim();
  const binance = BINANCE_SPOT.exec(value);
  if (binance) return { ok: true, market: { kind: "binance", ticker: `${binance[1]}${binance[2]}`.toUpperCase() } };
  const canonical = CANONICAL.exec(value);
  if (!canonical) {
    if (/^[A-Z0-9]{2,30}$/i.test(value)) return { ok: true, market: { kind: "binance", ticker: value.toUpperCase() } };
    return { ok: false, error: "Choose a market." };
  }
  const type = canonical[2]!.toLowerCase() as InstrumentType;
  if (type !== "spot") {
    const words = CLASS_WORDS[type] ?? "not a crypto spot market";
    return { ok: false, error: `Backtests run on crypto spot markets; ${marketWords(value)} is ${words}.` };
  }
  return { ok: true, market: { kind: "canonical", canonicalId: value, venueId: canonical[1]!.toUpperCase() } };
}

// ── Venue fees ──────────────────────────────────────────────────────────────

export interface VenueFeeDefault {
  venueId: string;
  /** Taker commission per fill, in percent. The engine charges every fill as a taker. */
  takerPct: number;
  /** Which schedule and tier, in words. */
  basis: string;
  source: string;
  checked: string;
}

/**
 * Default taker fees per venue, used when a request states no commission.
 *
 * There is no venue fee model in this platform; these are the venues' own
 * published entry-tier (lowest 30-day volume) TAKER rates, stated so a
 * Coinbase or Kraken run is never charged Binance's 0.1 % silently. Every
 * result records which rate it ran with and whether it was this default or
 * the request's own figure (`feeBasis`). A venue that is not listed has no
 * default: its request must state the commission.
 *
 * BINANCE must equal `DEFAULT_COMMISSION_PCT` (`routes/backtests.ts`);
 * `tests/backtestMarkets.test.ts` asserts that, so the two cannot drift.
 */
export const VENUE_DEFAULT_TAKER_FEES: Readonly<Record<string, VenueFeeDefault>> = Object.freeze({
  BINANCE: {
    venueId: "BINANCE", takerPct: 0.1,
    basis: "Binance Spot regular-user taker (the platform's long-standing default)",
    source: "https://www.binance.com/en/fee/schedule", checked: "2026-12-15",
  },
  COINBASE: {
    // Coinbase Exchange, the venue whose public candles this feed reads. Its
    // $0–10K tier is 0.40 % maker / 0.60 % taker. Coinbase Advanced (retail)
    // publishes a separate, higher schedule; a reader trading there should
    // enter their own rate.
    venueId: "COINBASE", takerPct: 0.6,
    basis: "Coinbase Exchange $0–10K tier taker (Coinbase Advanced retail fees are higher)",
    source: "https://help.coinbase.com/en/exchange/trading-and-funding/exchange-fees", checked: "2026-12-15",
  },
  KRAKEN: {
    // Kraken Pro Tier 1 ($0+ to $2.5K 30-day spot volume): 0.40 % maker / 0.80 % taker.
    venueId: "KRAKEN", takerPct: 0.8,
    basis: "Kraken Pro Tier 1 ($0–2.5K) spot taker",
    source: "https://www.kraken.com/pro/fees", checked: "2026-12-15",
  },
});

export function venueDefaultFee(venueId: string): VenueFeeDefault | null {
  return VENUE_DEFAULT_TAKER_FEES[venueId.toUpperCase()] ?? null;
}

/** What a result records about the commission it was charged. */
export function feeBasis(venueId: string, commissionPct: number): Record<string, unknown> {
  const fee = venueDefaultFee(venueId);
  if (!fee) {
    return { venueId, appliedPct: commissionPct, basis: "stated_by_request",
      note: "No default fee is on file for this venue; the commission is the one the request stated." };
  }
  return {
    venueId, appliedPct: commissionPct,
    basis: commissionPct === fee.takerPct ? "venue_default_taker" : "stated_by_request",
    venueDefault: { takerPct: fee.takerPct, basis: fee.basis, source: fee.source, checked: fee.checked },
  };
}

// ── Resolution and reads ────────────────────────────────────────────────────

export interface ResolvedSpotMarket {
  canonicalId: string;
  venueId: string;
  venueLabel: string;
  providerId: string;
  providerLabel: string;
  providerSymbol: string;
  instrument: CanonicalInstrument;
  tickSize: number;
  qtyStep: number;
  minNotional: number;
}

/**
 * The provider listing `canonicalId` resolves to, checked to be crypto spot.
 * A market the registry says is unavailable here is a 422 with the registry's
 * reason; an unknown one a 404.
 */
export async function resolveSpotMarket(registry: ProviderRegistry, canonicalId: string): Promise<ResolvedSpotMarket> {
  let mapping;
  try {
    mapping = await resolveCanonical(registry, canonicalId);
  } catch (error) {
    if (error instanceof ProviderUnavailableError) {
      throw new BacktestMarketError(`${marketWords(canonicalId)} cannot be read from this server: ${error.reason}`);
    }
    throw new BacktestMarketError(`The market list for ${marketWords(canonicalId)} could not be read just now. Try again.`);
  }
  if (!mapping) throw new BacktestMarketError(`${marketWords(canonicalId)} is not a market this server can find.`, 404);
  const { instrument } = mapping;
  if (instrument.identity.assetClass !== "crypto" || instrument.identity.instrumentType !== "spot") {
    throw new BacktestMarketError(`Backtests run on crypto spot markets; ${marketWords(canonicalId)} is `
      + `${CLASS_WORDS[instrument.identity.instrumentType] ?? "not one"}.`);
  }
  const provider = registry.get(mapping.providerId)!;
  const known = (n: { state: string; value?: number }) => (n.state === "known" && typeof n.value === "number" ? n.value : 0);
  const tickSize = known(instrument.precision.priceTick as { state: string; value?: number });
  if (!(tickSize > 0)) {
    throw new BacktestMarketError(`${provider.label} publishes no price tick for ${mapping.providerSymbol}, `
      + "so slippage in ticks cannot be priced.");
  }
  return {
    canonicalId: instrument.identity.canonicalId,
    venueId: instrument.identity.venueId,
    venueLabel: venueRegistry.get(instrument.identity.venueId)?.label ?? instrument.identity.venueId,
    providerId: provider.id,
    providerLabel: provider.label,
    providerSymbol: mapping.providerSymbol,
    instrument,
    tickSize,
    qtyStep: known(instrument.precision.quantityLot as { state: string; value?: number }),
    minNotional: known(instrument.precision.minimumNotional as { state: string; value?: number }),
  };
}

/** What one feed of a canonical run was read from, for the result's provenance. */
export interface SpotFeedSource {
  interval: Interval;
  /** The provider-native interval the bars were built from. */
  native: Interval;
  /** True when `native` bars were folded into `interval` bars (every bucket complete). */
  folded: boolean;
  /** Set when the provider's history limit shortened the warm-up before the start. */
  warmupShortened?: { requestedFromMs: number; loadedFromMs: number; reason: string };
}

/**
 * The provider-native interval that tiles `interval` exactly, or a refusal.
 * Pure; the request checks call it so a run that cannot be served is refused
 * before it is queued.
 */
export function spotFeedPlan(registry: ProviderRegistry, market: Pick<ResolvedSpotMarket, "providerId" | "providerLabel">,
  interval: Interval) {
  const provider = registry.get(market.providerId);
  if (!provider) throw new BacktestMarketError(`${market.providerLabel} is not available on this server.`);
  const plan = providerResolutionPlan(interval, provider.candles.resolutions);
  if (!plan) {
    throw new BacktestMarketError(`${market.providerLabel} does not publish bars that build ${interval} bars exactly. `
      + "Choose another timeframe.");
  }
  return { provider, plan };
}

/**
 * The oldest bar a provider with a recent-history window (Kraken: the 720
 * most recent bars) can serve at `nowMs`, or null when it pages back freely.
 */
export function oldestReachableMs(maximumBars: number | undefined, sourceMs: number, nowMs: number): number | null {
  if (maximumBars === undefined) return null;
  return Math.floor(nowMs / sourceMs) * sourceMs - (maximumBars - 1) * sourceMs;
}

/**
 * One feed of a canonical run: closed bars of `interval` over
 * [fromMs, endMs], read through `readCanonicalBars`.
 *
 *   - Horizon: only bars that had CLOSED at or before min(endMs, now) —
 *     `completedAtOrBefore`, the Pine path's rule. No forming bar, no lookahead.
 *   - Folded bars (Coinbase 4h from 1h) must be built from every source bar of
 *     their bucket. A bucket the venue left short is a gap, refused, never a
 *     smaller bar passed off as a full one; only a leading partial bucket (the
 *     venue's history begins inside it) is dropped, as the Binance path accepts
 *     partial coverage at a boundary.
 *   - A provider with a recent-history window: a simulated range it cannot
 *     reach is refused; a warm-up it can only partly reach is shortened and
 *     recorded on the result.
 *
 * The caller still runs `assertNoInternalCandleGaps`, exactly as on Binance.
 */
export async function readSpotFeed(registry: ProviderRegistry, market: ResolvedSpotMarket, input: {
  interval: Interval; fromMs: number; startMs: number; endMs: number; nowMs?: number; signal?: AbortSignal;
}): Promise<{ candles: Candle[]; source: SpotFeedSource }> {
  const { interval, startMs, endMs, signal } = input;
  const nowMs = input.nowMs ?? Date.now();
  const { provider, plan } = spotFeedPlan(registry, market, interval);
  const { sessionFold, source: native } = canonicalCandleSource(provider, market.instrument, plan, undefined);
  const sourceMs = INTERVAL_MS[native];
  const label = `${market.venueLabel} ${market.providerSymbol} ${interval}`;

  let fromMs = Math.floor(input.fromMs / plan.ms) * plan.ms;
  let warmupShortened: SpotFeedSource["warmupShortened"];
  const oldest = oldestReachableMs(provider.candles.pagination.maximumBars, sourceMs, nowMs);
  if (oldest !== null && fromMs < oldest) {
    const reachable = Math.ceil(oldest / plan.ms) * plan.ms;
    const limit = provider.candles.pagination.maximumBars!;
    if (reachable > startMs) {
      throw new BacktestMarketError(`${market.providerLabel} serves only its most recent ${limit.toLocaleString("en-US")} `
        + `${native} bars (from ${new Date(reachable).toISOString().slice(0, 16)} UTC); this run starts `
        + `${new Date(startMs).toISOString().slice(0, 16)} UTC. Choose a later start date or a longer timeframe.`);
    }
    warmupShortened = { requestedFromMs: fromMs, loadedFromMs: reachable,
      reason: `${market.providerLabel} serves only its most recent ${limit} ${native} bars, so indicator warm-up before the start is shorter than the strategy asks for.` };
    fromMs = reachable;
  }

  const horizon = Math.min(endMs, nowMs);
  const { rows } = await readCanonicalBars(registry, {
    canonicalId: market.canonicalId,
    mapping: { providerId: market.providerId, providerSymbol: market.providerSymbol, instrument: market.instrument },
    plan, sessionFold, source: native, startMs: fromMs, requestedStartMs: fromMs, endMs: horizon, signal,
  });
  const closed = completedAtOrBefore(rows, horizon) as (Candle & { complete?: boolean })[];
  let first = 0;
  while (first < closed.length && closed[first]!.complete === false) first++;
  const short = closed.slice(first).find((row) => row.complete === false);
  if (short) {
    throw new BacktestMarketError(`${label}: the bar at ${new Date(short.openTime).toISOString().slice(0, 16)} UTC `
      + `would be built from fewer ${native} bars than it spans, because ${market.venueLabel} published no bar for part of it. `
      + "The engine does not fill missing bars. Choose another timeframe or date range.");
  }
  const candles: Candle[] = closed.slice(first).map((row) => ({
    symbol: market.canonicalId, interval, openTime: row.openTime, closeTime: row.closeTime,
    open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume,
  }));
  return {
    candles,
    source: { interval, native, folded: !plan.native, ...(warmupShortened ? { warmupShortened } : {}) },
  };
}
