import type { Candle, Interval } from "../types/market";
import type { CanonicalInstrument, ExecutionCapabilities, PriceRoleCapabilities, Support } from "./model";

export interface ProviderHealthPolicy {
  staleAfterMs: number;
  unavailableAfterFailures: number;
}

export interface ProviderRateLimitPolicy {
  buckets: readonly {
    id: string;
    limit: { kind: "fixed"; requests: number } | { kind: "provider_reported"; source: string };
    windowMs: number;
  }[];
  retry: { maxAttempts: number; baseDelayMs: number; maximumDelayMs: number; retryableStatuses: readonly number[] };
}

export interface ProviderDocumentationSource {
  title: string;
  url: string;
  accessedOn: string;
  covers: readonly ("catalog" | "metadata" | "ticker" | "candles" | "ticker_stream" | "candle_stream" |
    "funding" | "open_interest" | "contract_terms" | "calendar" | "corporate_actions" |
    "paper_orders")[];
  access: "public" | "authentication_required";
  limits: readonly string[];
}

export type ProviderAccess =
  | { mode: "public"; proof: "official_contract" | "live_public" }
  | { mode: "authentication_required"; reason: string; proof: "official_contract_only" }
  | { mode: "unavailable"; reason: string; proof: "official_contract_only" };

export interface StreamContract {
  support: "supported" | "unsupported";
  reason?: string;
  origins?: readonly string[];
  protocol?: "url_subscription" | "json_subscription" | "tokenized_json_subscription";
  /** Provider topic template; `{symbol}` and `{interval}` are substituted by clients. */
  topic?: string;
  resolutions?: readonly Interval[];
}

export interface CandlePaginationPolicy {
  maxPageSize: number;
  direction: "forward" | "backward" | "latest_window_only";
  maximumBars?: number;
  limitation?: string;
}

export interface TickerObservation {
  canonicalInstrumentId: string;
  providerSymbol: string;
  observedAt: number;
  values: Partial<Record<"last" | "bid" | "ask" | "mid" | "mark" | "index", number>>;
  /** R23 A3: the best bid/ask's own observation time, when it differs from `observedAt` (a last-trade time). */
  quoteObservedAt?: number;
}

export type QuantityUnit = "contracts" | "base" | "quote" | "usd";

export interface UnitValue {
  value: number;
  unit: QuantityUnit;
  /** Present only when the provider publishes the conversion, never inferred from last price. */
  converted?: { value: number; unit: QuantityUnit; role: "provider_reported" };
}

export interface FundingObservation {
  canonicalInstrumentId: string;
  providerSymbol: string;
  /** Rate for one provider funding interval, as a decimal fraction. */
  rate: number;
  intervalMs: number;
  fundingAt: number;
  observedAt: number;
}

export interface DerivativeObservation {
  canonicalInstrumentId: string;
  providerSymbol: string;
  observedAt: number;
  prices: Partial<Record<"last" | "mark" | "index", number>>;
  funding: null | { rate: number; intervalMs: number; nextFundingAt: number | null };
  openInterest: UnitValue | null;
  volume24h: UnitValue | null;
  basis: null | { absolute: number; rate: number; mark: number; index: number };
  liquidation: null | {
    maintenanceMarginRate?: number;
    riskLimit?: UnitValue;
    source: "provider_contract_metadata";
  };
}

export type OptionalDerivativeMarketData =
  | { support: "unsupported"; reason: string }
  | {
      support: "supported";
      snapshot(providerSymbols: readonly string[]): Promise<DerivativeObservation[]>;
      fundingHistory:
        | { support: "unsupported"; reason: string }
        | { support: "supported"; fetch(providerSymbol: string, startMs: number, endMs: number): Promise<FundingObservation[]> };
      stream: StreamContract;
    };

export interface TradeObservation {
  canonicalInstrumentId: string;
  observedAt: number;
  price: number;
  quantity: number;
  aggressor: "buy" | "sell" | "unknown";
}

export interface OrderBookSnapshot {
  canonicalInstrumentId: string;
  observedAt: number;
  bids: readonly [price: number, quantity: number][];
  asks: readonly [price: number, quantity: number][];
}

export type OptionalTrades =
  | { support: "unsupported"; reason: string }
  | { support: "supported";
      fetch(providerSymbol: string, limit: number, startMs?: number, endMs?: number): Promise<TradeObservation[]>;
      stream: StreamContract;
    };

export type OptionalOrderBook =
  | { support: "unsupported"; reason: string }
  | { support: "supported"; fetch(providerSymbol: string, depth: number): Promise<OrderBookSnapshot> };

export type OptionalDerivativeMetadata =
  | { support: "unsupported"; reason: string }
  | { support: "supported"; fetch(providerSymbols: readonly string[]): Promise<CanonicalInstrument[]> };

export interface MarketDataProviderAdapter {
  readonly id: string;
  readonly label: string;
  readonly venueIds: readonly string[];
  readonly healthPolicy: ProviderHealthPolicy;
  readonly rateLimits: ProviderRateLimitPolicy;
  readonly access: ProviderAccess;
  readonly documentation: readonly ProviderDocumentationSource[];

  readonly catalog: {
    availability: Support;
    list(): Promise<CanonicalInstrument[]>;
    metadata(providerSymbols: readonly string[]): Promise<CanonicalInstrument[]>;
    /**
     * OWNER17 UX-01: this catalogue names its crypto base assets
     * (`listing.name`), so search reads it as a naming source. Optional.
     */
    namesAssets?: true;
  };
  readonly candles: {
    availability: Support;
    resolutions: readonly Interval[];
    pagination: CandlePaginationPolicy;
    stream: StreamContract;
    /**
     * True only when `fetch` never returns a bar that has not closed. The
     * candle cache may then answer a window without asking the provider at
     * all until the next bar boundary; without it, the tail is re-read on
     * every request so a forming bar is always fresh. See `candleCache.ts`.
     */
    closedBarsOnly?: boolean;
    fetch(providerSymbol: string, interval: Interval, startMs: number, endMs: number,
      signal?: AbortSignal): Promise<Candle[]>;
    /**
     * RESBT-02: the bid and ask at each bar's open and close, for a provider
     * whose `fetch` bars are MID prices (OANDA). A backtest charges the spread
     * from these; absent, no spread is known and none is invented.
     */
    bidAsk?(providerSymbol: string, interval: Interval, startMs: number, endMs: number,
      signal?: AbortSignal): Promise<BidAskBar[]>;
  };
  readonly ticker: {
    availability: Support;
    prices: PriceRoleCapabilities;
    fetch(providerSymbols: readonly string[]): Promise<TickerObservation[]>;
    stream: StreamContract;
  };
  readonly trades: OptionalTrades;
  readonly orderBook: OptionalOrderBook;
  readonly derivativeMetadata: OptionalDerivativeMetadata;
  readonly derivatives: OptionalDerivativeMarketData;
  /** Cash-equity semantics. Absent on every non-equity adapter. */
  readonly equities?: EquityMarketData;
  /** Declaration only. All credentialed mutation remains behind the Bot boundary. */
  readonly execution: ExecutionCapabilities;
}

export type EquityAdjustmentMode = "raw" | "split" | "dividend" | "all";
/** Every adjustment mode, for validating a request (OWNER17 CH-01). */
export const EQUITY_ADJUSTMENT_MODES: readonly EquityAdjustmentMode[] = ["raw", "split", "dividend", "all"];
export type EquitySessionMode = "regular" | "extended" | "all";
export type EquitySessionPhase = "pre" | "regular" | "after" | "closed";

export interface MarketCalendarDay {
  /** Exchange-local YYYY-MM-DD. */
  date: string;
  /** Exact instants returned by the official provider calendar. */
  open: string;
  close: string;
}

export interface EquityCorporateAction {
  id: string;
  canonicalInstrumentId: string;
  providerSymbol: string;
  type: "split" | "dividend" | "symbol_change" | "merger";
  exDate: string;
  processDate: string;
  dataQuality: "complete" | "incomplete";
  splitRatio?: number;
  cashAmount?: number;
  currency?: string;
  oldSymbol?: string;
  newSymbol?: string;
}

/** One closed bar's bid and ask at its open and close (RESBT-02). */
export interface BidAskBar { openTime: number; bidOpen: number; askOpen: number; bidClose: number; askClose: number }

export interface EquityBarSet {
  bars: Candle[];
  adjustmentMode: EquityAdjustmentMode;
  sessionMode: EquitySessionMode;
  phasesIncluded: readonly Exclude<EquitySessionPhase, "closed">[];
  feed: {
    id: string;
    entitlement: string;
    coverage: "single_venue" | "consolidated";
    delaySeconds: number;
    historicalEmbargoSeconds: number;
  };
  executionCompatible: boolean;
  studies: { regularSessionOnly: boolean; extendedHoursIncluded: boolean };
  completeness: {
    complete: boolean;
    expectedBars: number;
    presentBars: number;
    missingBars: number;
    closedSessionGapsIgnored: true;
  };
  corporateActionIds: readonly string[];
  /**
   * OWNER17 CH-01: the date (UTC, never earlier than New York's) the
   * adjustment is anchored at — the last date whose corporate actions were
   * read. Absent on raw bars. Bars before an action's ex-date are scaled to the
   * prices on and after it, so two reads anchored at the same date agree
   * wherever their windows overlap; a read that could not honour that
   * (`unpricedDividend`) is refused instead.
   */
  adjustedThrough?: string;
  /**
   * Set on daily-and-above bars: each is the provider's own aggregate for a
   * trading date, so the intraday session filter did not apply and
   * `phasesIncluded` describes the request, not the bar's composition.
   */
  sessionFilter?: "not_applied_to_daily_bars";
  /** The provider calendar days the bars were filtered against (regular-session bucket anchors). */
  sessionDays?: readonly MarketCalendarDay[];
  /**
   * OWNER17 CH-01 review M1: a dividend after the window's end date that an
   * anchored read would apply with the wrong reference close. `bars` are not
   * usable; a reader must refuse (`dividendOutsideWindowMessage`).
   */
  unpricedDividend?: { action: EquityCorporateAction; windowEndDate: string };
  /** Splits the provider marks incomplete, NOT applied to `bars` (review H2): a reader must refuse prices before them. */
  incompleteSplits?: readonly EquityCorporateAction[];
}

export interface EquityMarketData {
  readonly adjustmentModes: readonly EquityAdjustmentMode[];
  readonly sessionModes: readonly EquitySessionMode[];
  readonly defaultAdjustment: "raw";
  readonly defaultSession: "regular";
  readonly executionPriceAdjustment: "raw";
  readonly calendar: {
    timezone: "America/New_York";
    source: string;
    days(startDate: string, endDate: string): Promise<MarketCalendarDay[]>;
  };
  fetchCandles(input: {
    instrument: CanonicalInstrument;
    interval: Interval;
    startMs: number;
    endMs: number;
    adjustment: EquityAdjustmentMode;
    session: EquitySessionMode;
    feed: string;
    /**
     * OWNER17 CH-01: read the corporate actions through this New York date
     * (YYYY-MM-DD) rather than through the window's end. A chart anchors every
     * adjusted read at today, so a window that ends before a later split is on
     * the same scale as the window that includes it. Absent: the window's end
     * (a backtest's own range, unchanged). Ignored for raw bars.
     */
    adjustThrough?: string;
    signal?: AbortSignal;
  }): Promise<EquityBarSet>;
  corporateActions(input: {
    instrument: CanonicalInstrument;
    startDate: string;
    endDate: string;
    signal?: AbortSignal;
  }): Promise<EquityCorporateAction[]>;
}

export type ProviderHealthState = "unknown" | "healthy" | "degraded" | "rate_limited" | "unavailable";

export interface ProviderHealthSnapshot {
  providerId: string;
  state: ProviderHealthState;
  consecutiveFailures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  stale: boolean;
  retryAfterMs: number | null;
  /**
   * Present when the latest failure was a declared unavailability, with its
   * plain reason: "Binance is not available from this location" (HTTP 451)
   * or "Needs your connection — …". Absent after any success.
   */
  unavailable?: { kind: "restricted_location" | "not_connected" | "not_supported"; reason: string };
}

export function observationFreshness(observedAt: number, now: number, staleAfterMs: number):
  { state: "fresh"; ageMs: number } | { state: "stale"; ageMs: number } {
  const ageMs = Math.max(0, now - observedAt);
  return ageMs <= staleAfterMs ? { state: "fresh", ageMs } : { state: "stale", ageMs };
}
