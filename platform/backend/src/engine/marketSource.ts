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
 * RESBT-02: U.S. stocks and ETFs (Alpaca) and OANDA FX run on the same path.
 * Their markets close, so a closed night, weekend or holiday is not a gap;
 * only a missing bar while the market was open is (`assertNoSessionGaps`).
 * Stocks read regular-session, split-adjusted IEX bars; FX reads OANDA mid
 * bars and every fill pays half the bid/ask spread OANDA published for that
 * bar (`readHalfSpreads`), never mid at zero cost.
 *
 * Futures, perpetuals, commodities and indices are refused from the id alone,
 * before any read.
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
import { foldBars } from "../data/resolution";
import type { BidAskBar, EquityAdjustmentMode, MarketCalendarDay } from "../market/provider";
import type { SessionModel } from "../market/model";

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

/** What a backtest runs on, in one phrase, for refusals. */
export const BACKTEST_MARKETS_WORDS = "crypto spot markets, U.S. stocks and ETFs, and OANDA FX";

/** Instrument types a backtest may run on; the catalog row decides the rest (`resolveSpotMarket`). */
const RUNNABLE_TYPES: ReadonlySet<string> = new Set(["spot", "stock", "etf", "fx_pair"]);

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
  if (!RUNNABLE_TYPES.has(type)) {
    const words = CLASS_WORDS[type] ?? "not one of them";
    return { ok: false, error: `Backtests run on ${BACKTEST_MARKETS_WORDS}; ${marketWords(value)} is ${words}.` };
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
  /*
   * RESBT-02. OANDA standard (spread-only) accounts pay no commission: the
   * cost is the spread, which every FX fill is charged separately from
   * OANDA's own bid and ask candles (`readHalfSpreads`). Financing on
   * positions held past 17:00 New York is not modelled.
   */
  OANDA: {
    venueId: "OANDA", takerPct: 0,
    basis: "OANDA standard account: no commission; the bid/ask spread is charged on every fill instead",
    source: "https://www.oanda.com/us-en/trading/our-pricing/", checked: "2026-12-16",
  },
  ...Object.fromEntries((["NASDAQ", "NYSE", "ARCA", "AMEX", "BATS"] as const).map((venueId) => [venueId, {
    // U.S. stocks and ETFs read through Alpaca, which charges no commission on
    // self-directed stock/ETF trades. Its regulatory pass-through fees (FINRA
    // TAF on sales, CAT on both sides; docs.alpaca.markets/docs/regulatory-fees,
    // checked 2026-12-16) are fractions of a cent per share and not modelled.
    venueId, takerPct: 0,
    basis: "Alpaca: commission-free U.S. stock and ETF trades (regulatory pass-through fees are not modelled)",
    source: "https://docs.alpaca.markets/docs/regulatory-fees", checked: "2026-12-16",
  }])),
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

/**
 * Which kind of market a run reads. `crypto`: continuous 24/7 crypto spot;
 * `equity`: U.S. stock or ETF, regular session; `fx`: OANDA, mid prices with a
 * weekly session.
 */
export type MarketKind = "crypto" | "equity" | "fx";

/** Split-adjusted: a backtest across a split must not read it as a crash. Dividends are not added back. */
export const EQUITY_BACKTEST_ADJUSTMENT: EquityAdjustmentMode = "split";

export interface ResolvedSpotMarket {
  kind: MarketKind;
  /** The currency every amount of the run is in: capital, order size, profit. */
  quoteAsset: string;
  /** What the engine buys, and whether in whole steps (`entryQtyStep` > 0) or fractions. */
  sizing: { unit: "coins" | "shares" | "units"; entryQtyStep: number; note: string };
  /** U.S. equities: `tickSize` is set from the run's prices ($0.01, or $0.0001 below $1). */
  tickFromPrice: boolean;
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
  const identity = instrument.identity;
  const kind: MarketKind | null = identity.assetClass === "crypto" && identity.instrumentType === "spot" ? "crypto"
    : instrument.equity && (identity.instrumentType === "stock" || identity.instrumentType === "etf") ? "equity"
      : instrument.fx && instrument.sessions.kind === "calendar" ? "fx"
        : null;
  if (!kind) {
    throw new BacktestMarketError(`Backtests run on ${BACKTEST_MARKETS_WORDS}; ${marketWords(canonicalId)} is `
      + `${CLASS_WORDS[identity.instrumentType] ?? "not one of them"}.`);
  }
  const provider = registry.get(mapping.providerId)!;
  const known = (n: { state: string; value?: number }) => (n.state === "known" && typeof n.value === "number" ? n.value : 0);
  // U.S. stocks quote in $0.01 at or above $1 and $0.0001 below (Reg NMS Rule 612); the
  // run's own prices choose (`usEquityTick`). Everything else uses the catalog's tick.
  const tickSize = kind === "equity" ? 0.01 : known(instrument.precision.priceTick as { state: string; value?: number });
  if (!(tickSize > 0)) {
    throw new BacktestMarketError(`${provider.label} publishes no price tick for ${mapping.providerSymbol}, `
      + "so slippage in ticks cannot be priced.");
  }
  if (kind !== "crypto" && provider.candles.availability.support !== "supported") {
    throw new BacktestMarketError(`${marketWords(canonicalId)} cannot be read from this server: `
      + `${provider.candles.availability.reason ?? `${provider.label} is not connected`}`);
  }
  if (kind === "fx" && !provider.candles.bidAsk) {
    throw new BacktestMarketError(`${provider.label} cannot serve bid and ask prices here, so the spread `
      + `${marketWords(canonicalId)} costs cannot be charged. A backtest on mid prices with no spread is not offered.`);
  }
  const fractional = instrument.equity?.fractional.support === "supported";
  const sizing: ResolvedSpotMarket["sizing"] = kind === "crypto"
    ? { unit: "coins", entryQtyStep: 0, note: "Order size ÷ price, in fractions of a coin." }
    : kind === "equity"
      ? fractional
        ? { unit: "shares", entryQtyStep: 0, note: "Order size ÷ price, in fractional shares (Alpaca trades this one in fractions)." }
        : { unit: "shares", entryQtyStep: 1, note: "Whole shares only (Alpaca does not trade this one in fractions)." }
      : { unit: "units", entryQtyStep: 1, note: "Whole units of the base currency, as OANDA trades." };
  return {
    kind,
    quoteAsset: identity.quoteAsset,
    sizing,
    tickFromPrice: kind === "equity",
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
  /** Set when the venue's history begins inside the first bucket, which is then left out (review F3). */
  droppedLeadingBucket?: { openTime: number; reason: string };
  /** RESBT-02, stocks and FX: the trading hours the bars were checked against, and the stock price adjustment. */
  session?: string;
  adjustment?: EquityAdjustmentMode;
  /** FX: whole trading days with no bar, taken as days OANDA did not trade. */
  closedDays?: { fromMs: number; toMs: number; reason: string }[];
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

/** "about 12 hours" / "about 30 days": how far back a recent-history window reaches. */
function spanWords(ms: number): string {
  const hours = Math.round(ms / 3_600_000);
  return hours < 48 ? `about ${hours} hours` : `about ${Math.round(hours / 24)} days`;
}

/**
 * Source bars one provider read may span: a provider pages at most 512 times
 * per request (`pageByTime`, a per-request protection), so a long range is
 * read as several requests of this many bars, kept well inside it.
 */
export const CHUNK_PAGES = 400;

/**
 * `readCanonicalBars` over a range of any length (crypto spot and FX), in
 * consecutive reads of at most `CHUNK_PAGES` provider pages each, one after
 * another under the registry's own rate limits. Chunk edges fall on bucket
 * boundaries of the requested interval, so no folded bar is split. Before
 * this, a 120-day Coinbase run reading a 1m feed failed every time with
 * "requested candle range needs 579 pages; maximum is 512" (lead, 2026-12-16).
 */
export async function readCanonicalInChunks(registry: ProviderRegistry,
  input: Parameters<typeof readCanonicalBars>[1]): Promise<Candle[]> {
  const provider = registry.get(input.mapping.providerId);
  const sourceMs = INTERVAL_MS[input.source];
  const pageSize = provider?.candles.pagination.maxPageSize ?? 1;
  const span = Math.max(input.plan.ms, Math.floor((CHUNK_PAGES * pageSize * sourceMs) / input.plan.ms) * input.plan.ms);
  if (input.endMs - input.startMs < span) return (await readCanonicalBars(registry, input)).rows;
  const rows: Candle[] = [];
  for (let from = input.startMs; from <= input.endMs; from += span) {
    const to = Math.min(input.endMs, from + span - 1);
    const part = await readCanonicalBars(registry, { ...input, startMs: from, requestedStartMs: Math.max(from, input.requestedStartMs), endMs: to });
    rows.push(...part.rows.filter((row) => row.openTime >= from && row.openTime <= to));
  }
  return rows;
}

/**
 * Searches on a venue with a recent-history window fix their warm-up start
 * this many source bars inside the window (a tenth of it), so combinations
 * that run later in the search can still load exactly the same bars.
 */
export const SEARCH_WARMUP_MARGIN_FRACTION = 0.1;

/**
 * The earliest bar a run of `interval` may load at `nowMs`: the provider's
 * recent-history window aligned to whole `interval` buckets, plus `margin`
 * of the window for a search. Null when the provider pages back freely.
 */
export function historyFloorMs(registry: ProviderRegistry, market: Pick<ResolvedSpotMarket, "providerId" | "providerLabel">,
  interval: Interval, nowMs: number, marginFraction = 0): number | null {
  const { provider, plan } = spotFeedPlan(registry, market, interval);
  const maximumBars = provider.candles.pagination.maximumBars;
  const sourceMs = INTERVAL_MS[plan.source];
  const oldest = oldestReachableMs(maximumBars, sourceMs, nowMs);
  if (oldest === null) return null;
  const margin = Math.ceil(maximumBars! * marginFraction) * sourceMs;
  return Math.ceil((oldest + margin) / plan.ms) * plan.ms;
}

/**
 * Review F2: why a run cannot read the history every one of its feeds needs,
 * or null. Each feed (the chart's and every finer or coarser one a setting
 * reads) is checked against its own provider window; the run's start must lie
 * inside each of them.
 */
export function historyProblem(registry: ProviderRegistry, market: Pick<ResolvedSpotMarket, "providerId" | "providerLabel">,
  timeframe: Interval, intervals: readonly Interval[], startMs: number, nowMs: number, marginFraction = 0): string | null {
  for (const interval of [timeframe, ...intervals.filter((i) => i !== timeframe)]) {
    const floor = historyFloorMs(registry, market, interval, nowMs, marginFraction);
    if (floor === null || floor <= startMs) continue;
    const { provider, plan } = spotFeedPlan(registry, market, interval);
    const limit = provider.candles.pagination.maximumBars!;
    const kept = `${market.providerLabel} keeps only its most recent ${limit.toLocaleString("en-US")} ${plan.source} bars `
      + `(${spanWords(limit * INTERVAL_MS[plan.source])}, from ${new Date(floor).toISOString().slice(0, 16)} UTC)`;
    return interval === timeframe
      ? `${kept}, and this run starts ${new Date(startMs).toISOString().slice(0, 16)} UTC. Choose a later start date or a longer timeframe.`
      : `This strategy reads ${interval} bars with these settings, and ${kept}. `
        + `Choose a later start date, or settings that do not read ${interval} bars.`;
  }
  return null;
}

/**
 * Review F1: the warm-up start every combination of a search loads, per
 * interval, fixed when the search is created. Empty for a provider that pages
 * back freely (its warm-up never moves).
 */
export function searchWarmupFloors(registry: ProviderRegistry, market: Pick<ResolvedSpotMarket, "providerId" | "providerLabel">,
  intervals: readonly Interval[], nowMs: number): Record<string, number> {
  const floors: Record<string, number> = {};
  for (const interval of new Set(intervals)) {
    const floor = historyFloorMs(registry, market, interval, nowMs, SEARCH_WARMUP_MARGIN_FRACTION);
    if (floor !== null) floors[interval] = floor;
  }
  return floors;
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
export interface SpotFeedInput {
  interval: Interval; fromMs: number; startMs: number; endMs: number; nowMs?: number; signal?: AbortSignal;
  /**
   * A search combination's warm-up start, fixed when the search was created
   * (`searchWarmupFloors`): loaded from no earlier than this, and refused if
   * the venue no longer serves it, so every combination reads the same bars.
   */
  warmupFloorMs?: number;
  /** U.S. equities: the price adjustment; `EQUITY_BACKTEST_ADJUSTMENT` unless a caller states another. */
  equityAdjustment?: EquityAdjustmentMode;
}

/**
 * One feed of a run (see `readCryptoFeed` and `readSessionFeed`). The bars are
 * checked for gaps here for session markets; the caller still runs
 * `assertNoInternalCandleGaps` on crypto, exactly as on Binance.
 */
export async function readSpotFeed(registry: ProviderRegistry, market: ResolvedSpotMarket,
  input: SpotFeedInput): Promise<{ candles: Candle[]; source: SpotFeedSource }> {
  return market.kind === "crypto" ? readCryptoFeed(registry, market, input) : readSessionFeed(registry, market, input);
}

async function readCryptoFeed(registry: ProviderRegistry, market: ResolvedSpotMarket,
  input: SpotFeedInput): Promise<{ candles: Candle[]; source: SpotFeedSource }> {
  const { interval, startMs, endMs, signal } = input;
  const nowMs = input.nowMs ?? Date.now();
  const { provider, plan } = spotFeedPlan(registry, market, interval);
  const { sessionFold, source: native } = canonicalCandleSource(provider, market.instrument, plan, undefined);
  const sourceMs = INTERVAL_MS[native];
  const label = `${market.venueLabel} ${market.providerSymbol} ${interval}`;

  let fromMs = Math.floor(input.fromMs / plan.ms) * plan.ms;
  let warmupShortened: SpotFeedSource["warmupShortened"];
  const oldest = oldestReachableMs(provider.candles.pagination.maximumBars, sourceMs, nowMs);
  if (input.warmupFloorMs !== undefined) {
    if (oldest !== null && input.warmupFloorMs < oldest) {
      throw new BacktestMarketError(`This search fixed its warm-up to start at ${new Date(input.warmupFloorMs).toISOString().slice(0, 16)} UTC `
        + `when it was created, and ${market.providerLabel} no longer serves ${native} bars that old, so this setting cannot `
        + "run on the same history as the others. Start the search again.");
    }
    if (input.warmupFloorMs > startMs) {
      throw new BacktestMarketError(`${market.providerLabel} cannot serve ${interval} bars from this run's start. Choose a later start date.`);
    }
    if (fromMs < input.warmupFloorMs) {
      warmupShortened = { requestedFromMs: fromMs, loadedFromMs: input.warmupFloorMs,
        reason: `${market.providerLabel} keeps only its most recent ${provider.candles.pagination.maximumBars} ${native} bars, `
          + "so indicator warm-up before the start is shorter than the strategy asks for. Every setting of this search "
          + "loads the same warm-up, fixed when the search was created." };
      fromMs = input.warmupFloorMs;
    }
  } else if (oldest !== null && fromMs < oldest) {
    const reachable = Math.ceil(oldest / plan.ms) * plan.ms;
    const limit = provider.candles.pagination.maximumBars!;
    if (reachable > startMs) {
      throw new BacktestMarketError(`${market.providerLabel} serves only its most recent ${limit.toLocaleString("en-US")} `
        + `${native} bars (from ${new Date(reachable).toISOString().slice(0, 16)} UTC); this run starts `
        + `${new Date(startMs).toISOString().slice(0, 16)} UTC. Choose a later start date or a longer timeframe.`);
    }
    warmupShortened = { requestedFromMs: fromMs, loadedFromMs: reachable,
      reason: `${market.providerLabel} serves only its most recent ${limit} ${native} bars, so indicator warm-up before the start `
        + "is shorter than the strategy asks for. A re-run later loads a different warm-up and may not reproduce this result." };
    fromMs = reachable;
  }

  const horizon = Math.min(endMs, nowMs);
  const rows = await readCanonicalInChunks(registry, {
    canonicalId: market.canonicalId,
    mapping: { providerId: market.providerId, providerSymbol: market.providerSymbol, instrument: market.instrument },
    plan, sessionFold, source: native, startMs: fromMs, requestedStartMs: fromMs, endMs: horizon, signal,
  });
  const closed = completedAtOrBefore(rows, horizon) as (Candle & { complete?: boolean })[];
  /*
   * Review F3: at most ONE short bucket is left out — the first, and only when
   * the venue's history for this market begins inside it: its source bars
   * start after the bucket opens and run unbroken to the bucket's end, and
   * nothing earlier was published in the window asked for. Any other short
   * bucket is a gap and refused below. A drop is recorded on the result.
   */
  let first = 0;
  let droppedLeadingBucket: SpotFeedSource["droppedLeadingBucket"];
  const lead = closed[0];
  if (lead && lead.complete === false && !plan.native) {
    const nativePlan = providerResolutionPlan(native, provider.candles.resolutions)!;
    const { rows: inside } = await readCanonicalBars(registry, {
      canonicalId: market.canonicalId,
      mapping: { providerId: market.providerId, providerSymbol: market.providerSymbol, instrument: market.instrument },
      plan: nativePlan, sessionFold: false, source: native, startMs: lead.openTime, requestedStartMs: lead.openTime,
      endMs: lead.openTime + plan.ms - 1, signal,
    });
    const lastOpen = lead.openTime + plan.ms - sourceMs;
    const begins = inside.length > 0 && inside[0]!.openTime > lead.openTime && inside.at(-1)!.openTime === lastOpen
      && inside.length === (lastOpen - inside[0]!.openTime) / sourceMs + 1;
    if (begins) {
      first = 1;
      droppedLeadingBucket = { openTime: lead.openTime,
        reason: `${market.venueLabel}'s history for ${market.providerSymbol} begins inside this ${interval} bar, `
          + `at ${new Date(inside[0]!.openTime).toISOString().slice(0, 16)} UTC, so the bar is left out rather than built from part of its ${native} bars.` };
    }
  }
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
    source: { interval, native, folded: !plan.native, ...(warmupShortened ? { warmupShortened } : {}),
      ...(droppedLeadingBucket ? { droppedLeadingBucket } : {}) },
  };
}

// ── RESBT-02: markets that close ────────────────────────────────────────────

/** Is the market open at this instant? */
export type OpenAt = (ms: number) => boolean;

const ZONED = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * The catalog's weekly trading hours as a predicate (OANDA FX: Sunday 17:05
 * to Friday 16:59 New York, with a six-minute break each day). Holidays are
 * not in a weekly schedule: a holiday with no bars is refused as a gap rather
 * than assumed closed.
 */
export function weeklySessionOpen(sessions: SessionModel): OpenAt {
  if (sessions.kind === "continuous") return () => true;
  let format = ZONED.get(sessions.timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: sessions.timezone, weekday: "short", hour: "2-digit",
      minute: "2-digit", hourCycle: "h23" });
    ZONED.set(sessions.timezone, format);
  }
  const zone = format;
  const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const windows = sessions.weeklySessions.map((w) => ({ days: new Set(w.days), open: minutes(w.open), close: minutes(w.close) }));
  return (ms) => {
    let day = -1; let hour = 0; let minute = 0;
    for (const part of zone.formatToParts(new Date(ms))) {
      if (part.type === "weekday") day = WEEKDAYS[part.value] ?? -1;
      else if (part.type === "hour") hour = Number(part.value);
      else if (part.type === "minute") minute = Number(part.value);
    }
    const at = hour * 60 + minute;
    return windows.some((w) => w.days.has(day) && at >= w.open && at < w.close);
  };
}

/**
 * Whether [fromMs, toMs) holds any instant the market is open. Probed at both
 * ends and every 30 minutes between: a session shorter than that cannot hide
 * inside a hole, and every weekly session here lasts hours.
 */
export function openDuring(fromMs: number, toMs: number, open: OpenAt): boolean {
  if (toMs <= fromMs) return false;
  const last = toMs - 60_000 >= fromMs ? toMs - 60_000 : fromMs;
  if (open(fromMs) || open(last)) return true;
  for (let t = fromMs + 1_800_000; t < last; t += 1_800_000) if (open(t)) return true;
  return false;
}

/** Whether [fromMs, toMs) overlaps a regular U.S. session on the provider's calendar (holidays and early closes included). */
export function regularSessionDuring(fromMs: number, toMs: number, days: readonly MarketCalendarDay[]): boolean {
  return days.some((day) => Date.parse(day.open) < toMs && Date.parse(day.close) > fromMs);
}

/**
 * Refuse a series with a bar missing while the market was open. Only the time
 * between two present bars is judged: a closed night, weekend or holiday is
 * not a gap, and the engine packs the bars either side together as every
 * charting tool does for a market that closes. A missing bar during trading
 * hours would pack time the market actually traded, so it is refused.
 */
export function assertNoSessionGaps(candles: readonly Candle[], label: string,
  openBetween: (fromMs: number, toMs: number) => boolean, hours: string,
  /**
   * FX has no holiday calendar here: a hole at least this long is taken as a
   * day the market did not trade (Christmas, New Year), returned so the result
   * says so. A shorter hole while the market was open is refused.
   */
  closedDayMs = Infinity): { fromMs: number; toMs: number }[] {
  const closures: { fromMs: number; toMs: number }[] = [];
  for (let k = 1; k < candles.length; k++) {
    const holeFrom = candles[k - 1]!.closeTime + 1;
    const holeTo = candles[k]!.openTime;
    if (holeTo > holeFrom && openBetween(holeFrom, holeTo)) {
      if (holeTo - holeFrom >= closedDayMs) { closures.push({ fromMs: holeFrom, toMs: holeTo }); continue; }
      throw new BacktestMarketError(`${label}: there is no bar from ${new Date(holeFrom).toISOString().slice(0, 16)} UTC `
        + `to ${new Date(holeTo).toISOString().slice(0, 16)} UTC, and the market was open then (${hours}). `
        + "The engine does not fill missing bars. Choose another timeframe or date range.");
    }
  }
  return closures;
}

/** The U.S. equity tick for a run: $0.0001 if the price went below $1, else $0.01 (Reg NMS Rule 612). */
export function usEquityTick(candles: readonly { low: number }[]): number {
  return candles.some((c) => c.low < 1) ? 0.0001 : 0.01;
}

/**
 * Reads a search repeats for every combination, kept briefly: an Alpaca stock
 * read (bars, calendar and splits) or an OANDA spread read is the same for
 * each setting of one search. Only windows that have fully closed are kept.
 */
const READ_TTL_MS = 10 * 60_000;
const READ_MAX = 24;
const reads = new Map<string, { at: number; value: Promise<unknown> }>();
function remembered<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = reads.get(key);
  if (hit && Date.now() - hit.at < READ_TTL_MS) return hit.value as Promise<T>;
  const value = load();
  reads.set(key, { at: Date.now(), value });
  value.catch(() => { if (reads.get(key)?.value === value) reads.delete(key); });
  while (reads.size > READ_MAX) reads.delete(reads.keys().next().value!);
  return value;
}

/** Test hook: forget remembered reads. */
export function forgetRememberedReads(): void { reads.clear(); }

const OANDA_HOURS = "OANDA FX trades Sunday 17:05 to Friday 16:59 New York time";
/** A hole this long in OANDA's week is a day it did not trade (see `assertNoSessionGaps`). */
export const FX_CLOSED_DAY_MS = 20 * 3_600_000;
const US_HOURS = "regular U.S. trading hours on the exchange calendar";

/**
 * A U.S. stock/ETF or OANDA FX feed: closed bars of `interval` over
 * [fromMs, endMs], read through `readCanonicalBars` like the chart.
 *
 *   - Stocks: regular session only (09:30–16:00 New York, the provider's
 *     calendar for holidays and early closes), split-adjusted, IEX feed, up to
 *     the end of Alpaca's 15-minute historical embargo. A bucket missing a
 *     15-minute source bar inside the session is refused.
 *   - FX: OANDA mid bars. Buckets are built on the UTC grid as the chart's;
 *     a bucket the session leaves short (Sunday's open, Friday's close) is a
 *     real bar of the hours that traded. Every source bar missing while the
 *     market was open is refused.
 *   - Both: only bars that had closed by min(endMs, now) — no forming bar.
 */
async function readSessionFeed(registry: ProviderRegistry, market: ResolvedSpotMarket,
  input: SpotFeedInput): Promise<{ candles: Candle[]; source: SpotFeedSource }> {
  const { interval, endMs, signal } = input;
  const nowMs = input.nowMs ?? Date.now();
  const { provider, plan } = spotFeedPlan(registry, market, interval);
  const label = `${market.venueLabel} ${market.providerSymbol} ${interval}`;
  const mapping = { providerId: market.providerId, providerSymbol: market.providerSymbol, instrument: market.instrument };
  const fromMs = Math.floor(input.fromMs / plan.ms) * plan.ms;

  if (market.kind === "equity") {
    const equity = market.instrument.equity!;
    const adjustment = input.equityAdjustment ?? EQUITY_BACKTEST_ADJUSTMENT;
    const horizon = Math.min(endMs, nowMs - equity.marketData.historicalEmbargoSeconds * 1000);
    const { sessionFold, source: native } = canonicalCandleSource(provider, market.instrument, plan, "regular");
    const key = `equity|${market.canonicalId}|${interval}|${fromMs}|${horizon}|${adjustment}`;
    const read = await remembered(key, () => readCanonicalBars(registry, {
      canonicalId: market.canonicalId, mapping, plan, sessionFold, source: native, startMs: fromMs,
      requestedStartMs: fromMs, endMs: horizon, signal,
      equity: { adjustment, session: "regular", feed: equity.marketData.defaultFeed },
    }));
    const days = read.dataset?.sessionDays ?? [];
    const closed = completedAtOrBefore(read.rows, horizon) as (Candle & { complete?: boolean })[];
    const short = closed.find((row) => row.complete === false);
    if (short) {
      throw new BacktestMarketError(`${label}: the bar at ${new Date(short.openTime).toISOString().slice(0, 16)} UTC `
        + `would be built from fewer ${native} bars than it spans, because ${market.providerLabel} published no bar for part of `
        + "a trading session. The engine does not fill missing bars. Choose another timeframe or date range.");
    }
    if (closed.length > 1 && days.length === 0) {
      throw new BacktestMarketError(`${label}: the exchange calendar for these dates could not be read, so closed `
        + "days cannot be told from missing bars. Try again.");
    }
    assertNoSessionGaps(closed, label, (a, b) => regularSessionDuring(a, b, days), US_HOURS);
    return {
      candles: closed.map((row) => ({ symbol: market.canonicalId, interval, openTime: row.openTime, closeTime: row.closeTime,
        open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume })),
      source: { interval, native, folded: sessionFold || !plan.native, session: "regular", adjustment },
    };
  }

  // FX: the native bars, checked against the weekly session, then folded.
  const native = plan.source;
  const nativePlan = providerResolutionPlan(native, provider.candles.resolutions)!;
  const horizon = Math.min(endMs, nowMs);
  const nativeRows = completedAtOrBefore(await readCanonicalInChunks(registry, {
    canonicalId: market.canonicalId, mapping, plan: nativePlan, sessionFold: false, source: native,
    startMs: fromMs, requestedStartMs: fromMs, endMs: horizon, signal,
  }), horizon) as Candle[];
  const open = weeklySessionOpen(market.instrument.sessions);
  const openBetween = (a: number, b: number) => openDuring(a, b, open);
  const closures = assertNoSessionGaps(nativeRows, `${market.venueLabel} ${market.providerSymbol} ${native}`, openBetween,
    OANDA_HOURS, FX_CLOSED_DAY_MS);
  let candles: Candle[] = nativeRows;
  if (!plan.native) {
    const sourceMs = INTERVAL_MS[native];
    const buckets = completedAtOrBefore(foldBars(nativeRows, plan) as Candle[], horizon);
    // Inside the series every hole was just checked; a bucket's own edges are checked here.
    for (const bucket of buckets) {
      const inside = nativeRows.filter((row) => row.openTime >= bucket.openTime && row.openTime <= bucket.closeTime);
      const first = inside[0]; const last = inside.at(-1);
      if (!first || !last) continue;
      // A bucket edge inside a day OANDA did not trade (`closures`) is closed time too.
      const missing = (a: number, b: number) => openBetween(a, b)
        && !closures.some((c) => c.fromMs <= a && b <= c.toMs);
      const leading = missing(bucket.openTime, first.openTime);
      const trailing = missing(last.openTime + sourceMs, bucket.closeTime + 1);
      if (leading || trailing) {
        throw new BacktestMarketError(`${label}: the bar at ${new Date(bucket.openTime).toISOString().slice(0, 16)} UTC `
          + `would be built from fewer ${native} bars than traded, because ${market.providerLabel} published no bar for part of it `
          + `while the market was open (${OANDA_HOURS}). The engine does not fill missing bars. Choose another timeframe or date range.`);
      }
    }
    candles = buckets;
  }
  return {
    candles: candles.map((row) => ({ symbol: market.canonicalId, interval, openTime: row.openTime, closeTime: row.closeTime,
      open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume })),
    source: { interval, native, folded: !plan.native, session: "oanda_fx_week",
      ...(closures.length > 0 ? { closedDays: closures.map((c) => ({ ...c,
        reason: `No ${native} bar for ${Math.round((c.toMs - c.fromMs) / 3_600_000)} hours of the trading week: taken as a day OANDA did not trade (a holiday).` })) } : {}) },
  };
}

/** What a run's spread charge was built from, for the result. */
export interface SpreadSummary {
  basis: "oanda_bid_ask_at_bar_open";
  interval: Interval;
  bars: number;
  /** Mean and largest half-spread, in price units and as a percent of the mid. */
  meanHalfSpread: number;
  maxHalfSpread: number;
  meanHalfSpreadPct: number;
  note: string;
}

/**
 * OANDA's spread over [startMs, min(endMs, now)] at the chart's native
 * interval: half of (ask − bid) at each bar's open, for the broker's
 * `halfSpread` table. A buy fills half a spread above the mid bar's price and
 * a sell half a spread below. Refused, never assumed zero, when OANDA has no
 * bid/ask for the window.
 */
export async function readHalfSpreads(registry: ProviderRegistry, market: ResolvedSpotMarket, input: {
  interval: Interval; startMs: number; endMs: number; nowMs?: number; signal?: AbortSignal;
}): Promise<{ table: { times: number[]; values: number[] }; summary: SpreadSummary }> {
  const { provider, plan } = spotFeedPlan(registry, market, input.interval);
  const native = plan.source;
  const sourceMs = INTERVAL_MS[native];
  const fromMs = Math.floor(input.startMs / sourceMs) * sourceMs;
  const horizon = Math.min(input.endMs, input.nowMs ?? Date.now());
  const key = `spread|${market.canonicalId}|${native}|${fromMs}|${horizon}`;
  const rows = await remembered(key, () => registry.call(provider.id, (adapter) => {
    if (!adapter.candles.bidAsk) throw new BacktestMarketError(`${provider.label} cannot serve bid and ask prices here.`);
    return adapter.candles.bidAsk(market.providerSymbol, native, fromMs, horizon, input.signal);
  })) as BidAskBar[];
  const valid = rows.filter((row) => row.openTime + sourceMs - 1 <= horizon
    && Number.isFinite(row.bidOpen) && Number.isFinite(row.askOpen) && row.askOpen >= row.bidOpen && row.bidOpen > 0)
    .sort((a, b) => a.openTime - b.openTime);
  if (valid.length === 0) {
    throw new BacktestMarketError(`${market.providerLabel} returned no bid and ask prices for ${market.providerSymbol} `
      + "in this range, so the spread cannot be charged. Choose another date range.");
  }
  const times = valid.map((row) => row.openTime);
  const values = valid.map((row) => (row.askOpen - row.bidOpen) / 2);
  const pct = valid.map((row, k) => (values[k]! / ((row.askOpen + row.bidOpen) / 2)) * 100);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return {
    table: { times, values },
    summary: {
      basis: "oanda_bid_ask_at_bar_open", interval: native, bars: valid.length,
      meanHalfSpread: mean(values), maxHalfSpread: Math.max(...values), meanHalfSpreadPct: mean(pct),
      note: "Bars are OANDA mid prices. Each buy fills half the spread above the mid and each sell half below, "
        + `using OANDA's bid and ask at the open of the ${native} bar the fill falls in.`,
    },
  };
}
