import type {
  Alert, Backtest, BacktestStatus, Candle, Deployment, DeliveryMode,
  Interval, Strategy, StrategyConfig, StrategyParams, SymbolInfo, Trade,
  StressBenchmarkPath, StressDiscovery, StressMethod, StressRun, StressRunDetail, StressWindow,
} from "./types";

/** The benchmark-only half of a stress request, shared by both stress calls. */
export interface StressDiscoveryRequest {
  benchmarkSymbol: string;
  benchmarkInterval: Interval;
  startTime: string;
  endTime: string;
  method: StressMethod;
  lengthBars: number;
  topN: number;
  minSeparationBars?: number;
  manualWindows?: { startMs: number; endMs: number; label?: string }[];
}
import { hydratePanels } from "./analysis/panels";
import type { Resolution } from "./resolution";
import type { TradingOverlayResponse } from "./tradingOverlays";
import { canonicalCandleSemantics } from "./instrument";
import type { EquityAdjustment } from "./equityAdjustment";
import { loadSession, redirectToSignIn } from "@/lib/session";

export interface OptimizerBest {
  symbol: string;
  rank: number;
  score: number | null;
  foundAt: string | null;
  metrics: {
    net_pct?: number | null;
    dd_pct?: number | null;
    win_rate?: number | null;
    trades?: number | null;
    profit_factor?: number | null;
  };
  params: StrategyParams;
  tunedParams: StrategyParams;
  properties: {
    // Null where the tree's own config.json does not state the figure. There is
    // no invented default: a fabricated order size silently mis-sizes every
    // reproduction of the leaderboard number (`OPT-11`).
    initialCapital: number | null;
    commissionPct: number | null;
    slippageTicks: number | null;
    qtyCash: number | null;
    qtyType: "percent_of_equity" | "cash";
    qtyValue: number | null;
    rangeStart: string | null;
    rangeEnd: string | null;
  };
  timeframe: Interval;
  strategyKey: string;
  tree?: OptimizerTree;
  /** The ranked scan hit its byte budget, so the rank is best-within-scanned. */
  rankTruncated?: boolean;
}

export interface SymbolSearchResult {
  symbol: string;
  /**
   * OWNER17 UX-01: the provider's plain name for what the row trades
   * ("Apple Inc. Common Stock", "Solana"), where a catalogue gives one.
   * Secondary text only — the ticker stays the row's primary label.
   */
  name?: string;
  canonicalId?: string;
  providerId?: string;
  providerSymbol?: string;
  venueId?: string;
  baseAsset: string;
  quoteAsset: string;
  settlementAsset?: string;
  instrumentType?: "spot" | "perpetual" | "future" | "continuous_future" | "stock" | "etf" | "fx_pair" | "commodity" | "index";
  series?: { kind: "spot" | "cash" | "perpetual" } | { kind: "dated"; expiry: string; delivery: string } |
    { kind: "continuous"; methodologyId: string };
  status?: "active" | "halted" | "delisted" | "unknown";
  derivative?: DerivativeTerms;
  currency?: string;
  equity?: EquitySemantics;
  fx?: { baseCurrency: string; quoteCurrency: string; marketStructure: "otc_provider_quote";
    defaultPriceBasis: "mid"; supportedPriceBases: ("bid" | "ask" | "mid")[]; pipSize: number;
    rollover: { capability: string; boundaryTime: string; timezone: string };
    feed: { status: string; label: string; delaySeconds: number | null } };
  futures?: { exchange: string; root: string; contractCode: string | null; monthCode: string | null;
    contractMonth: string | null; expiry: string | null; firstTradeDate: string | null; lastTradeDate: string | null;
    firstNoticeDate: string | null; lastDeliveryDate: string | null; multiplier: number; tickSize: number; tickValue: number;
    settlementCurrency: string; chainPosition: "front" | "next" | "other" | "continuous";
    feed: { status: string; label: string; delaySeconds: number | null } };
  referenceIndex?: { methodologyOwner: string; directlyTradable: false;
    feed: { status: string; label: string; delaySeconds: number | null } };
  /**
   * A crypto-venue contract that tracks a traditional underlying (a Binance
   * TradFi perpetual): what it tracks, and `label` saying it is not that asset.
   */
  underlyingReference?: { kind: "tracks_underlying"; underlyingSymbol: string;
    underlyingClass: "equity" | "commodity" | "fx" | "index" | "unknown"; directlyOwned: false; label: string };
  /** already in the local symbols table (has candles / can be charted at once) */
  tracked: boolean;
}

export interface MarketTrade {
  id: number;
  timestamp: number;
  price: number;
  quantity: number;
  aggressor: "buy" | "sell";
}

export interface EquitySemantics {
  securityType: "stock" | "etf";
  classificationSource: string;
  primaryListing: { venueId: string; mic: string | null };
  fractional: { support: "supported" } | { support: "unsupported"; reason: string };
  marketData: { defaultFeed: string; feedEntitlement: string; feedCoverage: "single_venue" | "consolidated";
    feedDelaySeconds: number; historicalEmbargoSeconds: number; defaultAdjustment: "raw";
    executionPriceAdjustment: "raw"; defaultSession: "regular";
    extendedHours: { support: "supported" } | { support: "unsupported"; reason: string };
    overnight: { support: "supported" } | { support: "unsupported"; reason: string } };
  borrow: { shortable: "yes" | "no" | "unknown"; status: "easy_to_borrow" | "hard_to_borrow" | "unknown";
    availabilityCheckRequired: true; source: string };
}

export interface EquityInstrumentResponse {
  contractVersion: "market.v1";
  providerId: string;
  providerSymbol: string;
  instrument: { identity: { canonicalId: string; venueId: string; instrumentType: "stock" | "etf";
      baseAsset: string; quoteAsset: "USD"; settlementAsset: "USD" };
    listing: { status: "active" | "halted" | "delisted" | "unknown" };
    currency: "USD"; equity: EquitySemantics;
    events: { corporateActions: { support: string; eventTypes?: string[] } };
    execution: { availability: { paper: boolean; testnet: boolean; live: boolean }; directions: { long: boolean; short: boolean } } };
}

export interface TraditionalInstrumentResponse {
  contractVersion: "market.v1"; providerId: string; providerSymbol: string;
  instrument: { identity: { canonicalId: string; venueId: string; instrumentType: string; baseAsset: string;
      quoteAsset: string; settlementAsset: string; assetClass?: string;
      series: { kind: string; expiry?: string; methodologyId?: string } };
    listing: { status: "active" | "halted" | "delisted" | "unknown" }; currency: string;
    fx?: SymbolSearchResult["fx"]; futures?: SymbolSearchResult["futures"];
    referenceIndex?: SymbolSearchResult["referenceIndex"]; derivative: DerivativeTerms;
    execution: { availability: { paper: boolean; testnet: boolean; live: boolean }; directions: { long: boolean; short: boolean } } };
}

export interface SymbolSearchResponse {
  total: number;
  /** UX-02: where this page starts, and where the next one does (null: no more). Absent from older servers. */
  offset?: number;
  nextOffset?: number | null;
  quotes: string[];
  results: SymbolSearchResult[];
  venues?: { id: string; label: string }[];
  errors?: { providerId: string; error: string }[];
}

// ── Pine editor ──
export interface PineScript {
  id: string;
  name: string;
  source: string;
  kind: "indicator" | "strategy";
  createdAt: string;
  updatedAt: string;
  /** Opaque decimal string; changes on every save. */
  revision?: string;
  /**
   * False for a BUILT-IN (the shared library every account reads). Built-ins
   * are read-only for every account (OWNER17:ACCT-B): saving one makes the
   * account's own copy; it cannot be edited or deleted in place.
   */
  owned?: boolean;
  /** OWNER17:SHARE-02: present only on a copy adopted from a shared research file (its source label). */
  importedFrom?: string;
}

/** A shared built-in script: read-only for every account; copy it to change it. */
export const isBuiltinScript = (s: Pick<PineScript, "owned">): boolean => s.owned === false;

export interface PineInputDef {
  key: string;
  title: string;
  type: "int" | "float" | "bool" | "string" | "source" | "color" | "timeframe";
  defval: number | string | boolean;
  minval?: number;
  maxval?: number;
  step?: number;
  options?: (string | number)[];
  group?: string;
  tooltip?: string;
  /** Where the default is written in the source, when it is a plain literal (PINEOPT-02: Save writes new defaults there). */
  defvalAt?: { line: number; col: number; len: number };
}

export interface PineMeta {
  kind: "indicator" | "strategy";
  title: string;
  shortTitle: string;
  overlay: boolean;
  format: string;
  precision: number | null;
  inputs: PineInputDef[];
  warnings: { line: number; message: string }[];
  /** A strategy's own strategy() properties, only those the script declares. */
  strategy?: { commissionType?: string; commissionValue?: number; initialCapital?: number };
}

export interface PineCompileError { line: number; col: number; message: string }

export interface PinePlotSeries {
  id: string;
  title: string;
  color: string;
  width: number;
  style: string;
  offset: number;
  forceOverlay: boolean;
  renderable: boolean;
  colors: (string | null)[];
  data: (number | null)[];
}

export interface PineFillSeries {
  id: string;
  title: string;
  firstId: string;
  secondId: string;
  forceOverlay: boolean;
  renderable: boolean;
  fillgaps: boolean;
  colors: (string | null)[];
}

export interface PineBackgroundSeries {
  id: string;
  title: string;
  offset: number;
  forceOverlay: boolean;
  colors: (string | null)[];
}

export interface PineBarColorSeries {
  id: string;
  title: string;
  offset: number;
  colors: (string | null)[];
}

export interface PineOhlcSeries {
  id: string;
  title: string;
  style: "candles" | "bars";
  color: string;
  forceOverlay: boolean;
  renderable: boolean;
  data: ({ open: number; high: number; low: number; close: number } | null)[];
  colors: (string | null)[];
  wickColors: (string | null)[];
  borderColors: (string | null)[];
}

export interface PineShapeMark {
  time: number;
  position: "above" | "below";
  color: string;
  text: string;
  shape: string;
  /** A glyph to draw instead of a marker (`plotchar`, a diamond/cross/flag shape). */
  char?: string;
  /** The bar's high or low the glyph sits against. */
  price?: number;
  size?: string;
}

/** Drawing objects a script left on the chart at the end of a run. */
export interface PineDrawings {
  lines: { x1: number; y1: number; x2: number; y2: number;
    color: string; width: number; style: string; extend: string }[];
  boxes: { left: number; top: number; right: number; bottom: number;
    borderColor: string; borderWidth: number; borderStyle: string;
    bgColor: string; text: string; textColor: string;
    /** Absent on older payloads: TradingView's box text is centred both ways. */
    textHalign?: string; textValign?: string; textSize?: string; extend?: string }[];
  labels: { x: number; y: number; text: string;
    color: string; textColor: string; style: string; size: string;
    yloc?: string; textAlign?: string }[];
  tables: { position: string;
    cells: { col: number; row: number; text: string; textColor: string; bgColor: string }[] }[];
}

export interface PineRunResult {
  ok: boolean;
  errors: PineCompileError[];
  meta: PineMeta;
  times?: number[];
  plots?: PinePlotSeries[];
  fills?: PineFillSeries[];
  backgrounds?: PineBackgroundSeries[];
  barColors?: PineBarColorSeries[];
  ohlcPlots?: PineOhlcSeries[];
  hlines?: { id: string; price: number; color: string; title: string;
    width: number; style: "solid" | "dashed" | "dotted"; renderable: boolean }[];
  shapes?: PineShapeMark[];
  drawings?: PineDrawings;
  trades?: Trade[];
  metrics?: Backtest["metrics"];
  equityCurve?: { t: number; equity: number; drawdownPct: number }[];
  /** RESBT-02: a strategy on a canonical market says what it ran on (backend `runStrategyOnCanonical`). */
  market?: PineStrategyMarket;
  /** OWNER17 CH-01: an indicator on a stock/ETF says which series it was computed on. */
  series?: { adjustment: EquityAdjustment; session: string; feed: string };
}

/** What a Pine strategy on a stock, FX or non-Binance crypto chart ran on; only the fields the result shows. */
export interface PineStrategyMarket {
  prices?: string;
  /** Stocks: the adjustment the strategy read (always split; backend `EQUITY_BACKTEST_ADJUSTMENT`). */
  adjustment?: EquityAdjustment;
  accountCurrency?: string;
  warmupShortened?: { reason?: string };
  noTradeBars?: { count?: number; note?: string };
  closedDays?: { reason?: string }[];
}

export type OptimizerSystem = "current" | "one-year" | "three-year";

/** One optimizer tree, as the backend registry (`<tree>/tree.json`) reports it. */
export interface OptimizerTree {
  id: string;
  label: string;
  strategy: string;
  timeframe: Interval;
  system: string;
  kind: "search" | "walk-forward" | "holdout" | "replay";
  status: "current" | "historical" | "not-comparable";
  note?: string;
  cost: {
    initialCapital: number | null;
    commissionPct: number | null;
    slippageTicks: number | null;
    range: { start?: string; end?: string; split?: string } | null;
    hasSplit: boolean;
  };
}

export interface OptimizerLeaderboard {
  tree: OptimizerTree;
  system: string;
  timeframe: Interval;
  range: { start?: string; end?: string; split?: string } | null;
  /** `snapshot` was exported elsewhere and may be old; `tree` is read live. */
  source: "snapshot" | "tree";
  totalBacktests: number;
  /** `pending` means the background line count has not finished — not zero. */
  testsState?: "ready" | "pending" | "unavailable";
  /** False when the tree exists but has produced no results yet (`X-04`). */
  resultsAvailable?: boolean;
  generatedAt?: string | null;
  ageMinutes?: number | null;
  stale?: boolean;
  /** The objective's `min_trades` floor, from the tree's own params.json. */
  minTrades?: number | null;
  leaderboard: Array<{
    symbol: string;
    score: number | null;
    tests: number;
    /** OPT-09: this winner sits on the objective's min_trades floor. */
    atTradeFloor?: boolean;
    metrics: {
      net_pct?: number | null;
      dd_pct?: number | null;
      win_rate?: number | null;
      trades?: number | null;
      profit_factor?: number | null;
      /** Out-of-sample: the window the optimiser never saw. Present on the
       *  MTF Lean trees; absent on older trees that predate the IS/OOS split. */
      oos_net_pct?: number | null;
      oos_dd_pct?: number | null;
      oos_win_rate?: number | null;
      oos_trades?: number | null;
      oos_profit_factor?: number | null;
      /** Share of entries STOPPED OUT AT A LOSS. Not "the stop filled": a
       *  trailing or break-even stop books a profitable exit as SL, which for a
       *  trailing config reads ~100% and says nothing. */
      sl_loss_rate?: number | null;
      oos_sl_loss_rate?: number | null;
    };
  }>;
}

export interface ServerLayout {
  id: string;
  name: string;
  symbol: string;
  /** The chart's resolution — a saved layout restores exactly what was saved. */
  timeframe: Resolution;
  bars: number;
  strategyKey: string;
  params: StrategyParams;
  properties: {
    initialCapital: number;
    qtyCash: number;
    qtyType?: "cash" | "percent_of_equity";
    qtyValue?: number;
    commissionPct: number;
    slippageTicks: number;
  };
  /** MA lines the layout draws; see lib/movingAverages.ts. */
  movingAverages: { type: MaType; length: number; visible: boolean }[];
  /**
   * TVP8: the rest of the arrangement — studies, drawings, chart type, the
   * per-pane settings, the price scale and the pane grid.
   *
   * Opaque on the wire; `lib/layouts.ts` owns its shape and normalises it on
   * restore. Null on a layout saved before this existed.
   */
  workspace?: unknown;
  createdAt: string;
  updatedAt: string;
}

/**
 * FE-07: every call accepts an `AbortSignal`.
 *
 * Without one, switching symbol while a 2.5 MB candle request is in flight
 * leaves that request running — still holding a connection, still parsed in
 * full by the browser — and its response can land after the newer one and
 * overwrite it. `lib/requestGuard.ts` carries the pieces that use this.
 */
// ── Compact candle wire format ──────────────────────────────────────────────

/** `[openTime, open, high, low, close, volume]`. Mirrors
 *  `platform/backend/src/data/candleWire.ts`. */
export type CompactBar = [number, number, number, number, number, number];

export interface Ticker24h {
  symbol: string;
  last: number;
  /** The price 24h ago — the same reference `@miniTicker` reports as `o`. */
  open: number;
  /** Exchange-side event time, ms. */
  at: number;
  /**
   * TVP8 R7-11: the 24h ticker the backend already receives carries these;
   * they used to be dropped on the way through. Optional because a row that
   * predates the field must not crash a reader, and because non-Binance
   * quote contracts do not supply them.
   */
  volume?: number;
  quoteVolume?: number;
  high?: number;
  low?: number;
}

export interface MarketTickerResponse {
  providers: Array<{ providerId: string; observations: Array<{
    canonicalInstrumentId: string; providerSymbol: string; observedAt: number;
    /** R23 A3: the bid/ask's own time when `observedAt` is the last trade's (Coinbase). */
    quoteObservedAt?: number;
    values: { last?: number; bid?: number; ask?: number; mid?: number; mark?: number; index?: number };
    freshness: { state: "fresh" | "stale"; ageMs: number };
  }> }>;
  errors: { providerId: string; error: string }[];
  missing: string[];
}

export type QuantityUnit = "contracts" | "base" | "quote" | "usd";
export type DerivativeTerms = { kind: "none" } | {
  kind: "contract";
  contractSize: { value: number; unit: "base" | "quote" };
  multiplier: number;
  quantityUnit: "contracts" | "base" | "quote";
  settlement: "linear" | "inverse";
  maturity: { kind: "perpetual" } | { kind: "dated"; expiry: string; expiresAt: string; delivery: string };
} | {
  kind: "continuous_series"; root: string; methodologyId: string; selection: "front" | "next";
  rollTrigger: "calendar" | "volume" | "open_interest";
  adjustment: "none" | "back_adjusted_difference" | "back_adjusted_ratio";
  rollScheduleSource: string; directlyTradable: false;
};
export interface DerivativeObservation {
  canonicalInstrumentId: string;
  providerSymbol: string;
  observedAt: number;
  prices: { last?: number; mark?: number; index?: number };
  funding: null | { rate: number; intervalMs: number; nextFundingAt: number | null };
  openInterest: null | { value: number; unit: QuantityUnit;
    converted?: { value: number; unit: QuantityUnit; role: "provider_reported" } };
  volume24h: null | { value: number; unit: QuantityUnit;
    converted?: { value: number; unit: QuantityUnit; role: "provider_reported" } };
  basis: null | { absolute: number; rate: number; mark: number; index: number };
  liquidation: null | { maintenanceMarginRate?: number;
    riskLimit?: { value: number; unit: QuantityUnit }; source: "provider_contract_metadata" };
}
export interface DerivativeInstrument {
  identity: { canonicalId: string; venueId: string; instrumentType: "perpetual" | "future";
    baseAsset: string; quoteAsset: string; settlementAsset: string;
    series: { kind: "perpetual" } | { kind: "dated"; expiry: string; delivery: string } };
  listing: { providerId: string; providerSymbol: string; status: string };
  derivative: Exclude<DerivativeTerms, { kind: "none" }>;
  execution: { mutationBoundary: "bot_only"; availability: { paper: boolean; testnet: boolean; live: boolean };
    leverage: { support: "unsupported"; reason: string } | { support: "supported"; minimum: number; maximum: number };
    marginModes: string[]; reduceOnly: boolean; positionModes: string[] };
}
export interface DerivativeSnapshotResponse {
  contractVersion: "market.v1";
  instrument: DerivativeInstrument;
  observation: DerivativeObservation | null;
  freshness: { state: "fresh" | "stale"; ageMs: number } | null;
  health: { state: string; stale: boolean };
}
export interface DerivativeCompareResponse {
  base: string;
  type: "perpetual" | "future";
  providers: Array<{ providerId: string; instruments: DerivativeInstrument[]; observations: DerivativeObservation[] }>;
  errors: Array<{ providerId: string; error: string }>;
}

export interface MarketStreamConfig {
  contractVersion: "market.v1";
  canonicalId: string;
  providerId: string;
  providerSymbol: string;
  interval: string;
  request: { origins: string[]; path: string; subscribeMessage: string | null; requiresBootstrapToken: false };
}

export interface CompactCandles {
  format: "compact-v1";
  symbol: string;
  interval: Resolution;
  stepMs: number;
  count: number;
  completeness?: { complete: boolean; missingBars: number; truncated: boolean; limitation?: string; note?: string;
    partialBars?: number };
  /** R25: open times, inside the window, of intervals the venue reported with no trades (no bar is served). */
  noTradeOpens?: number[];
  bars: CompactBar[];
  /** Per-bar close times, sent only for a calendar resolution (`1W`, `1M`…). */
  closeTimes?: number[];
  /** Calendar bars built from fewer daily bars than trading days: [openTime, present, expected]. */
  partialDays?: [number, number, number][];
}

/**
 * Expand the compact response into the `Candle` shape the chart uses.
 *
 * `closeTime` is derived rather than transmitted — it is
 * `openTime + stepMs - 1` by definition, and sending it per bar was a
 * meaningful share of the payload.
 */
export function expandCompact(payload: CompactCandles): Candle[] {
  const partial = new Map((payload.partialDays ?? []).map(([openTime, present, expected]) =>
    [openTime, { sourceBarCount: present, expectedSourceBarCount: expected }]));
  const { symbol, interval, stepMs } = payload;
  const noTrade = [...(payload.noTradeOpens ?? [])].sort((a, b) => a - b);
  let cursor = 0;
  return payload.bars.map(([openTime, open, high, low, close, volume], index) => {
    // How many no-trade intervals lie between the previous bar and this one.
    let before = 0;
    while (cursor < noTrade.length && noTrade[cursor]! < openTime) { cursor += 1; before += 1; }
    return {
    symbol,
    interval,
    openTime,
    open,
    high,
    low,
    close,
    volume,
    // A calendar period's length varies; its close comes from the server.
    closeTime: payload.closeTimes?.[index] ?? openTime + stepMs - 1,
    ...partial.get(openTime),
    ...(before > 0 ? { noTradeBefore: before } : {}),
    };
  });
}

// ── Operator console ────────────────────────────────────────────────────────

/**
 * `mode` has four states and none of them is a guess. A process that does not
 * hold the emitter lease cannot report on emission, and `DISABLED` means the
 * live runner is off by configuration rather than by an operator's decision.
 */
export type OpsMode = "LIVE" | "STANDBY" | "HALTED" | "DISABLED";

/**
 * `/api/ops/runner`: whether anything on this install evaluates active
 * automations. `off` is the runner never started (`LIVE_RUNNER_ENABLED` is
 * not true); `reason` is operator wording and is never page copy.
 */
export interface StrategyRunnerStatus {
  state: "off" | "halted" | "standby" | "live";
  evaluating: boolean;
  reason: string;
}
export type FeedState = "live" | "delayed" | "reconnecting" | "gap" | "error" | "unknown";
export type DeliveryState = "failing" | "stalled" | "degraded" | "idle" | "healthy";

export interface BotOperationalStatus {
  service: { reachable: true; name: string; version: string | null };
  execution: {
    mode: "DRY_RUN" | "HALTED" | "LIVE";
    dryRun: boolean;
    halted: boolean;
    haltedBy: string | null;
    haltedReason: string | null;
  };
  exchange: {
    mode: "TESTNET" | "MAINNET" | "MIXED";
    processDefault: "TESTNET" | "MAINNET";
    configuredAccounts: { total: number; testnet: number; mainnet: number };
  };
  realisedPnl: {
    currency: "USDT"; today: number; dayStart: string; timezone: "UTC";
    rollingWindowHours: number; rolling: number;
  };
  openTrades: { count: number; exposureQuote: number; currency: "USDT" };
  dailyLossProtection: {
    authority: "BOT"; limitQuote: number | null; windowHours: number;
    realisedPnlInWindow: number; enabled: boolean;
  };
  time: string;
}

export type BotStatusConnection =
  | { state: "CONNECTED"; configuredEndpoints: number; status: BotOperationalStatus }
  | { state: "NOT_CONFIGURED"; configuredEndpoints: 0; reason: "no_custom_bot_deployment" }
  | {
      state: "UNAVAILABLE"; configuredEndpoints: number;
      reason: "authentication_rejected" | "request_failed" | "invalid_response";
    };

export interface OpsStatus {
  mode: OpsMode;
  emitter: {
    thisProcess: string;
    liveRunnerEnabled: boolean;
    holdsLease: boolean;
    lease: {
      holder: string; hostname: string | null; pid: number | null;
      acquiredAt: string; expiresAt: string; isThisProcess: boolean;
    } | null;
  };
  risk: {
    tradingHalted: boolean;
    haltedReason: string | null;
    haltedBy: string | null;
    haltedAt: string | null;
    maxTotalExposureQuote: number | null;
    maxConcurrentPositions: number | null;
    maxDailyLossQuote: number | null;
    dailyLossWindowHours: number;
    snapshot: {
      currentExposureQuote: number;
      openPositions: number;
      realisedPnlInWindow: null;
    };
    summary: string;
    dailyLossControl: {
      state: "DISABLED_UNFED";
      authority: "BOT";
      note: string;
    };
  };
  bot: BotStatusConnection;
  database:
    | {
        ready: true;
        checks: { database: "ok"; schema: "current" };
        schema: { expected: number; applied: number; missing: string[] };
        time: string;
      }
    | {
        ready: false;
        checks: { database: "unavailable" | "ok"; schema: "unknown" | "unavailable" | "behind" };
        schema?: { expected: number; applied: number; missing: string[] };
        time: string;
      };
  alertRunner: {
    state: "healthy" | "degraded" | "unknown" | "disabled" | "not_configured";
    active: number;
    recent: number;
    stale: number;
    withoutEvidence: number;
    lastEvaluatedAt: string | null;
    reason: string;
  };
  deployments: {
    total: number; active: number; long: number; paused: number;
    paper: number; automated: number; signalOnly: number;
  };
  delivery: {
    state: DeliveryState;
    summary: string;
    windowHours: number;
    counts: Record<"pending" | "sent" | "failed" | "skipped" | "blocked", number>;
    total: number;
    lastSentAt: string | null;
    lastFailureAt: string | null;
    stuckPending: number;
    retried: number;
  };
  exchange: { testnetConfigured: boolean; note: string };
  feeds: {
    worst: FeedState;
    rows: Array<{
      symbol: string; interval: string; state: FeedState;
      lastBarTime: string | null; lastCheckedAt: string;
      barsBehind?: number | null; missingBars: number; detail?: string | null;
      integrity: {
        state: "healthy" | "degraded" | "invalid" | null;
        market: "spot";
        symbol: string;
        interval: string;
        latestCompletedBarTime: string | null;
        latestCompletedBarAgeMs: number | null;
        lastCheckedAt: string;
        issueCodes: string[];
        issueCounts: Record<string, number>;
      };
    }>;
  };
  time: string;
}

export interface UnresolvedIntents {
  count: number;
  intents: Array<{
    id: number; deploymentId: string; state: string; action: string;
    barTime: string; createdAt: string; resolvedAt: string | null;
    dedupeKey?: string | null;
  }>;
}

/** A paper deployment's simulated fills and their running result. */
export interface PaperResult {
  deploymentId: string;
  symbol: string;
  timeframe: Interval;
  buyQuoteQty: number | null;
  commissionPctPerSide: number;
  caveat: string;
  summary: {
    fills: number; buys: number; sells: number;
    realisedPnl: number; commissionPaid: number;
    wins: number; losses: number; winRatePct: number | null;
    openPosition: { qty: number; costBasis: number; entryPrice: number | null };
    unrealisedPnl: number | null;
  };
  fills: Array<{
    id: number; action: "buy" | "sell"; barTime: string; filledAt: string;
    price: number; qty: number; quote: number; commission: number;
    realisedPnl: number | null; positionQty: number; reason: string | null;
  }>;
}

/**
 * A failed request, with the one fact the caller cannot recover from prose.
 *
 * ── Why the status travels ─────────────────────────────────────────────────
 *
 * `req` used to throw a plain `Error` whose `message` was the server's own
 * `error` field WHEN THERE WAS ONE, and `"502 Bad Gateway"` when there was
 * not. Those two are not the same kind of string, and every consumer that
 * wanted to say something useful to a reader had to guess which it had got by
 * running a regular expression over it — `lib/errorCopy.ts` still carries the
 * regexes that were written for exactly that guess.
 *
 * The guess is wrong in both directions. A provider that replies
 * `invalid SOLUSDT 15m backfill: invalid_close_time` to a 502 contains no
 * status at all, so it reads as "no idea"; and a symbol or a price with three
 * digits in it reads as an HTTP code that was never sent. The response knew
 * the answer and discarded it.
 *
 * So the status is carried, and `detail` is the server's words kept verbatim
 * for a tooltip and a bug report. `message` is unchanged from what this threw
 * before, because callers up and down the app read `(e as Error).message` and
 * this is a subclass — nothing that worked stops working.
 */
export class ApiError extends Error {
  readonly status: number;
  /** What the server actually said, whether prose or a status line. */
  readonly detail: string;
  /** The server's typed refusal code, when it sent one (`step_up_required`, `entries_paused`, …). */
  readonly code: string | null;
  /** For a step-up refusal: which credential the server will accept. */
  readonly method: "totp" | "password" | null;
  constructor(status: number, detail: string, extra: { code?: string | null; method?: "totp" | "password" | null } = {}) {
    super(detail);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
    this.code = extra.code ?? null;
    this.method = extra.method ?? null;
  }
}

/** The server's `error` field if it sent one, else its status line; plus its typed code. */
async function failureOf(res: Response): Promise<{ detail: string; code: string | null; method: "totp" | "password" | null }> {
  let detail = `${res.status} ${res.statusText}`;
  let code: string | null = null;
  let method: "totp" | "password" | null = null;
  try {
    const body = (await res.json()) as { error?: string; code?: unknown; method?: unknown };
    if (body.error) detail = body.error;
    if (typeof body.code === "string") code = body.code;
    if (body.method === "totp" || body.method === "password") method = body.method;
  } catch { /* keep status text */ }
  return { detail, code, method };
}

async function failureError(res: Response): Promise<ApiError> {
  const failure = await failureOf(res);
  return new ApiError(res.status, failure.detail, failure);
}

/**
 * An expired session is recoverable, and used to be a dead end.
 *
 * The proxy gates on the cookie's PRESENCE, so a cookie that no longer
 * verifies lands the user inside the application with every request failing
 * 401. Each panel then rendered its own "you may need to sign in again", the
 * Sign-out button hid itself because `/api/auth/me` answers `username: null`,
 * and nothing anywhere offered a way back — escaping meant knowing to type
 * `/login` by hand.
 *
 * So the one place every request already passes through sends them there,
 * carrying where they were so the trip is invisible. Guarded three ways: it
 * never fires during SSR, never fires on the sign-in exchange itself (a wrong
 * password is a 401 the form has to be able to show), and never fires when the
 * user is already on `/login`, which would be a redirect loop.
 *
 * The function itself lives in `lib/session.ts` (`redirectToSignIn`), because
 * a session read that answers "not signed in" needs the same way back and that
 * module cannot import this one without a cycle.
 */

/**
 * OWNER17:LANE-D: endpoints that are no account's own — installation-wide
 * controls kept for the operator capability (inventory §3: `/api/ops/*`,
 * retired Packages records under `/api/admin/*`), plus two the backend has not
 * opened yet (the direct `*-execution` order APIs, and backtest-versus-live
 * parity, which reads a deployment by id without an owner check). The backend
 * refuses them to every other account; asking anyway only fills the network
 * log with refusals, so for a signed-in account without the capability the
 * answer is given here, without a request.
 */
export const INSTALLATION_CONTROL_SENTENCE =
  "This is an installation-wide control. Only this installation's operator can use it.";

const INSTALLATION_CONTROL_API = [
  // OWNER17:ACCT-A: Research (optimizer, strategies, configs, Stress) is every
  // account's, scoped server-side; the recipe leaderboards answer "the owner's"
  // in their route. Backtest-versus-live parity reads the bot's deployments.
  // OWNER17:ACCT-C: Trading (manual-trading, bot, trading-overlays, deployments, alerts,
  // journal, trading-timeline, layouts/sync-deployments) is each account's own now; the
  // installation-wide Bot controls are refused by the backend (403) as before.
  /^\/api\/(admin|ops|spot-execution|derivative-execution|equity-execution|traditional-execution)(\/|\?|$)/,
  /^\/api\/backtests\/[^/?]+\/parity/,
];

async function refusedForThisAccount(path: string): Promise<boolean> {
  if (typeof window === "undefined" || !INSTALLATION_CONTROL_API.some((re) => re.test(path))) return false;
  const session = await loadSession();
  return session.authEnabled && session.user?.role === "user";
}

/**
 * History reads the server may ask to wait (`api/historyAdmission.ts`): only a
 * few deep ones run at once, so a 429 here means "your turn is coming", and a
 * chart pane should wait for it rather than show an error. The wait is bounded,
 * after which the refusal is reported as any other.
 */
const HISTORY_READS =
  /^\/api\/(data\/(backfill|ensure)$|pine\/run$|symbols\/[^/]+\/candles|market\/v1\/candles\/)/;
const HISTORY_WAIT_MS = 90_000;

function sleepUnlessAborted(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal?.aborted) { aborted(); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); aborted(); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWaitingForHistorySlot(path: string, init: RequestInit): Promise<Response> {
  const deadline = Date.now() + HISTORY_WAIT_MS;
  for (;;) {
    const res = await fetch(path, init);
    if (res.status !== 429 || !HISTORY_READS.test(path) || Date.now() >= deadline) return res;
    const seconds = Number(res.headers.get("retry-after"));
    // Jittered, so panes refused together do not all come back together.
    const waitMs = (Number.isFinite(seconds) && seconds >= 0 ? seconds : 2) * 1000 + Math.random() * 500;
    await res.body?.cancel();
    await sleepUnlessAborted(waitMs, init.signal);
  }
}

/**
 * R25 perf: identical GETs in flight at the same moment share one request.
 *
 * Measured on the production preview (R25/EVIDENCE/perf/frontend): a 2×2
 * chart grid on one instrument issued every pane's `tickers`, `stream`
 * descriptor and `ma-alerts/events` read four times in the same millisecond —
 * and repeated the four tickers reads on every 15 s poll — and every chart
 * load read `/api/watchlists`, `/api/symbols` and its pane state twice,
 * overlapping. Each caller still gets its OWN parsed body (the text is parsed
 * per caller, so one caller mutating its result can never change another's),
 * its own error, and its own abort: a caller whose signal aborts is rejected
 * at once, and the shared request is cancelled only when every caller has
 * aborted. Nothing is cached: an entry exists only while its request is in
 * flight, so a read that STARTS after a response arrived always goes to the
 * server.
 *
 * Read-your-writes: any write sent from this module (`noteWrite`) detaches
 * every read in flight, so a read started after a write never joins one
 * started before it. And only the measured chart/market reference reads are
 * shared (`SHARED_READS`) — a list a page re-reads to learn what a run just
 * did (backtests, stress, bot state) always gets its own request. History
 * reads keep their own path (shared by `lib/candleHistory`, and they wait on
 * the server's admission slots).
 */
const SHARED_READS = [
  /^\/api\/market\/v1\/tickers\?/,
  /^\/api\/market\/v1\/stream\/[^/?]+\?/,
  /^\/api\/market\/v1\/instrument\/[^/?]+(\?refusal=body)?$/,
  /^\/api\/market\/v1\/providers$/,
  /^\/api\/ma-alerts\/events\?/,
  /^\/api\/chart-state\/panes\/[^/?]+$/,
  /^\/api\/watchlists$/,
  /^\/api\/symbols$/,
];
interface SharedRead {
  result: Promise<{ status: number; text: string }>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}
const sharedReads = new Map<string, SharedRead>();

function coalescible(path: string, init?: RequestInit): boolean {
  if (typeof window === "undefined") return false;
  if ((init?.method ?? "GET").toUpperCase() !== "GET") return false;
  if (init && Object.keys(init).some((key) => key !== "signal")) return false;
  return SHARED_READS.some((re) => re.test(path));
}

/** A write is on its way: no read started from now on may join one started before it. */
function noteWrite(): void {
  sharedReads.clear();
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function sharedGet<T>(path: string, signal?: AbortSignal | null): Promise<T> {
  if (signal?.aborted) throw abortReason(signal);
  let entry = sharedReads.get(path);
  if (!entry) {
    const controller = new AbortController();
    const result = (async () => {
      const res = await fetchWaitingForHistorySlot(path, { signal: controller.signal, cache: "no-store" });
      if (!res.ok) {
        if (res.status === 401) redirectToSignIn(path);
        throw await failureError(res);
      }
      return { status: res.status, text: res.status === 204 ? "" : await res.text() };
    })();
    const created: SharedRead = { result, controller, waiters: 0, settled: false };
    entry = created;
    sharedReads.set(path, created);
    const settle = () => {
      created.settled = true;
      if (sharedReads.get(path) === created) sharedReads.delete(path);
    };
    result.then(settle, settle);
  }
  const shared = entry;
  shared.waiters += 1;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    shared.waiters -= 1;
    if (shared.waiters === 0 && !shared.settled) {
      if (sharedReads.get(path) === shared) sharedReads.delete(path);
      shared.controller.abort();
    }
  };
  const answer = shared.result.then(({ status, text }) => {
    leave();
    return (status === 204 ? undefined : JSON.parse(text)) as T;
  }, (error: unknown) => { leave(); throw error; });
  if (!signal) return answer;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { leave(); reject(abortReason(signal)); };
    signal.addEventListener("abort", onAbort, { once: true });
    answer.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  if (await refusedForThisAccount(path)) {
    throw new ApiError(403, INSTALLATION_CONTROL_SENTENCE);
  }
  if (coalescible(path, init)) return sharedGet<T>(path, init?.signal);
  if ((init?.method ?? "GET").toUpperCase() !== "GET") noteWrite();
  const hasBody = init?.body !== undefined && init.body !== null;
  const res = await fetchWaitingForHistorySlot(path, {
    ...init,
    headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  if (!res.ok) {
    if (res.status === 401) redirectToSignIn(path);
    throw await failureError(res);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/**
 * A write whose 409 is an ANSWER rather than a failure.
 *
 * `req` throws on any non-2xx, which is right for every other endpoint. Chart
 * state is different: a stale write is refused with the state that is actually
 * stored, and that body is exactly what the caller needs. Routing it through
 * `req` would turn "here is what is true" into `Error: 409 Conflict` and force
 * a second round trip to learn something the server already said.
 *
 * ── Why `conflicted` is carried out of here ────────────────────────────────
 *
 * Because the caller cannot work it out. It used to infer the refusal from
 * arithmetic — "my write landed if the version came back as the one I sent
 * plus one" — and that is true except in the case it was most needed: a FIRST
 * write, `baseVersion: 0`, refused because the row already existed at version
 * 1. Zero plus one is one, so a refusal looked exactly like a success, and the
 * study or drawing the user had just added was reported saved and was not on
 * the server at all. Two panes reach that state on any pane whose two halves
 * are first written a moment apart. The status code is the only thing that
 * actually knows, so the status code is what travels.
 */
async function reqAcceptingConflict<T>(
  path: string, body: unknown
): Promise<T & { conflicted: boolean }> {
  noteWrite();
  const text = JSON.stringify(body);
  const res = await fetch(path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: text,
    cache: "no-store",
    /*
     * R25: a chart-state write (studies, drawings) outlives the page that sent
     * it — the last edit before a tab closes is flushed on `pagehide` and must
     * still arrive. Browsers cap keepalive bodies at 64 KiB, so a larger body
     * (a long Pine source) goes as an ordinary request.
     */
    keepalive: text.length < 60_000,
  });
  if (res.ok || res.status === 409) {
    const payload = (await res.json()) as T;
    return { ...payload, conflicted: res.status === 409 };
  }
  throw await failureError(res);
}

/** One instrument's drawings, or one pane's studies, as the server holds them. */
export interface StoredDrawingState {
  venue: string;
  symbol: string;
  drawings: unknown[];
  /** 0 means nothing is stored; every write carries the version it read. */
  version: number;
  updatedAt: string;
}

export interface StoredPaneState {
  scope: string;
  pine: unknown[];
  native: unknown[];
  version: number;
  updatedAt: string;
  /**
   * Whether each half has ever been written.
   *
   * The two halves share one `version`, so "the row exists" stopped meaning
   * "my half was written" the moment they were written separately. These say
   * what the version cannot.
   */
  pineWritten: boolean;
  nativeWritten: boolean;
}

/** Alert modes the MA watcher understands; mirrors backend types/maAlerts.ts. */
export type MaAlertMode = "touch" | "cross_up" | "cross_down" | "near_above" | "near_below";
export type MaType = "sma" | "ema";

/** What an alert watches. `ma` is the original family. */
export type ConditionKind =
  | "price" | "ma" | "ma_vs_ma" | "sr_zone" | "pivot_level" | "rsi" | "macd"
  | "supertrend" | "bollinger" | "stochastic" | "adx" | "fib_level"
  | "msb" | "order_block" | "liquidity_swing";

/** Which zones an order-block alert watches. */
export type ObZone = "bu_ob" | "be_ob" | "bu_bb" | "be_bb" | "bullish" | "bearish" | "any";

/** What an RSI alert crosses: a fixed level, or its own moving average. */
/** Mirrors the backend's RSI_TARGETS. `ema` arrived with migration 048. */
export type RsiTarget = "level" | "sma" | "ema";
/** What a MACD alert crosses: its signal line, or zero. */
export type MacdTarget = "signal" | "zero";

/** Which side of a gate's reference the market must be on. */
export type FilterSide = "above" | "below";

/** Which average of true range a Supertrend uses. `rma` is Wilder's. */
export type StAtrMethod = "rma" | "sma";

/**
 * The timeframes a gate may be measured on. Mirrors `FILTER_TIMEFRAMES`.
 *
 * Omitting one means the alert's own timeframe, which is what every gate
 * written before the list form meant.
 */
export const FILTER_TIMEFRAMES = [
  "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d",
] as const;
export type FilterTimeframe = (typeof FILTER_TIMEFRAMES)[number];

/** Mirrors the backend's `MAX_ALERT_FILTERS`. */
export const MAX_ALERT_FILTERS = 10;

/** Mirrors the backend's `FILTER_KINDS`, in the order the editor offers them. */
export const FILTER_KINDS = ["rsi", "ma", "supertrend", "rsi_ma", "macd", "sr_touch"] as const;
export type FilterKind = (typeof FILTER_KINDS)[number];

/** One gate. Mirrors the backend's `AlertFilter` union exactly. */
export type AlertGate =
  | { kind: "rsi"; timeframe?: FilterTimeframe; side: FilterSide; length: number; level: number }
  | { kind: "ma"; timeframe?: FilterTimeframe; side: FilterSide; type: MaType; length: number }
  | {
      kind: "supertrend"; timeframe?: FilterTimeframe; side: FilterSide;
      period: number; multiplier: number; atrMethod: StAtrMethod;
    }
  | {
      kind: "rsi_ma"; timeframe?: FilterTimeframe; side: FilterSide;
      length: number; maType: MaType; maLength: number;
    }
  | {
      kind: "macd"; timeframe?: FilterTimeframe; side: FilterSide;
      fastLength: number; slowLength: number; signalLength: number; target: MacdTarget;
    }
  | {
      /**
       * "above": retested a live Flux Charts support and bounced; "below":
       * retested a resistance and was rejected. The middle row is the
       * indicator's own General / Breaks settings.
       */
      kind: "sr_touch"; timeframe?: FilterTimeframe; side: FilterSide;
      pivotLength: number; strength: number; invalidation: "close" | "wick";
      avoidFalseBreaks: boolean; breakVolumeThreshold: number; inverseBroken: boolean;
      lookback: number; tolerancePct: number;
    };

/** Mirrors the backend's `FILTER_DEFAULTS`. */
export const FILTER_DEFAULTS = {
  rsi: { length: 50, level: 50, side: "above" as FilterSide },
  ma: { type: "ema" as MaType, length: 200, side: "above" as FilterSide },
  supertrend: {
    period: 10, multiplier: 3, atrMethod: "rma" as StAtrMethod, side: "above" as FilterSide,
  },
  rsi_ma: {
    length: 50, maType: "ema" as MaType, maLength: 14, side: "above" as FilterSide,
  },
  macd: {
    fastLength: 12, slowLength: 26, signalLength: 9,
    target: "signal" as MacdTarget, side: "above" as FilterSide,
  },
  sr_touch: {
    pivotLength: 15, strength: 1, invalidation: "close" as "close" | "wick",
    avoidFalseBreaks: false, breakVolumeThreshold: 0.3, inverseBroken: false,
    lookback: 10, tolerancePct: 0, side: "above" as FilterSide,
  },
} as const;

/** A fresh gate of one kind, at its defaults. */
export function defaultGate(kind: FilterKind): AlertGate {
  switch (kind) {
    case "rsi": return { kind, ...FILTER_DEFAULTS.rsi };
    case "ma": return { kind, ...FILTER_DEFAULTS.ma };
    case "supertrend": return { kind, ...FILTER_DEFAULTS.supertrend };
    case "rsi_ma": return { kind, ...FILTER_DEFAULTS.rsi_ma };
    case "macd": return { kind, ...FILTER_DEFAULTS.macd };
    case "sr_touch": return { kind, ...FILTER_DEFAULTS.sr_touch };
  }
}

/** Mirrors the backend's `RSI_DEFAULTS` / `MACD_DEFAULTS` / `SUPERTREND_DEFAULTS`. */
export const RSI_DEFAULTS = { length: 50, level: 50, maLength: 14 } as const;
export const MACD_DEFAULTS = { fast: 12, slow: 26, signal: 9 } as const;
export const SUPERTREND_DEFAULTS = {
  period: 10, multiplier: 3, atrMethod: "rma" as StAtrMethod,
} as const;

/** Which Bollinger band an alert watches. Mirrors `BOLLINGER_BANDS`. */
export type BollingerBand = "upper" | "basis" | "lower";
/** What a Stochastic alert compares %K against. Mirrors `STOCHASTIC_TARGETS`. */
export type StochasticTarget = "signal" | "level";

/**
 * The three families' own study defaults, so an armed alert watches the line
 * the chart is already drawing. Mirrors `BOLLINGER_DEFAULTS`,
 * `STOCHASTIC_DEFAULTS` and `ADX_DEFAULTS`.
 */
export const BOLLINGER_DEFAULTS = {
  length: 20, mult: 2, band: "upper" as BollingerBand, maType: "sma" as MaType,
} as const;
export const STOCHASTIC_DEFAULTS = {
  kLength: 14, kSmooth: 1, dSmooth: 3, level: 20,
} as const;
export const ADX_DEFAULTS = { diLength: 14, smoothing: 14, level: 25 } as const;

/**
 * Bars of history the alert runner evaluates against.
 *
 * Mirrors `ALERT_HISTORY_BARS` in `backend/src/types/maAlerts.ts`, checked by
 * `tests/alertEditing.test.ts`. It is the ceiling a family's warm-up must fit
 * under: lengths that stack past it produce an alert that reads as armed and
 * can never fire, and the server refuses them. This copy exists so the dialog
 * says so beside the field rather than after a round trip.
 */
export const ALERT_HISTORY_BARS = 1200;

/**
 * Mirrors `NOTE_MAX_LENGTH` on the server and `ma_alerts_note_len_ck` in the
 * schema. Served by `/api/ma-alerts/options` too; this copy is what the dialogs
 * count against before that arrives.
 */
export const NOTE_MAX_LENGTH = 280;

/** Which side of the market a support/resistance alert watches. */
export type SrSide = "support" | "resistance" | "either";

/** Pivot families the engine computes. Fibonacci is the default. */
export type PivotType = "Traditional" | "Fibonacci" | "Woodie" | "Classic" | "Camarilla";
export type PriceDirection = "cross_up" | "cross_down" | "either";

/**
 * How often a true condition may notify.
 *
 * `once_per_bar` and `once_per_minute` evaluate the candle currently forming,
 * which is a different promise to the user and must always be shown with the
 * warning the server serves from `/api/ma-alerts/options`.
 */
export type AlertFrequency =
  | "once_only"
  | "once_per_bar"
  | "once_per_bar_close"
  | "once_per_minute";

export const DEFAULT_ALERT_FREQUENCY: AlertFrequency = "once_per_bar_close";

export const INTRABAR_FREQUENCIES: AlertFrequency[] = ["once_per_bar", "once_per_minute"];

export const isIntrabarFrequency = (f: AlertFrequency): boolean =>
  INTRABAR_FREQUENCIES.includes(f);

/**
 * OWNER17 AL-01: what the alert runner last found on a market it reads through
 * the shared market layer (every market but Binance Spot). Backend
 * `alerts/alertFeeds.ts`. `message` is our sentence; `detail` is the
 * provider's or engine's own words, for a tooltip only.
 */
export interface AlertFeedStatus {
  state: "evaluating" | "paused" | "unavailable";
  message: string;
  detail: string | null;
  checkedAt: string;
  lastBarTime: string | null;
}

export interface MaAlert {
  id: string;
  symbol: string;
  canonicalInstrumentId?: string | null;
  providerId?: string | null;
  priceBasis?: "last" | "bid" | "ask" | "mid" | "mark" | "index" | null;
  /**
   * AL-01: listed rows only, and only for markets other than Binance Spot —
   * null until the runner has looked (or when this install does not evaluate
   * alerts). Absent from older servers.
   */
  feedStatus?: AlertFeedStatus | null;
  timeframe: Interval;
  conditionKind: ConditionKind;
  patternId?: string | null;
  /** Auto Fib Retracement inputs, for `fib_level` (migration 049). */
  fibDeviation?: number | null;
  fibDepth?: number | null;
  fibReverse?: boolean | null;
  /** The ratio watched: 0.618 is the 61.8% retracement. */
  fibLevel?: number | null;
  /** MSB-OB inputs, for `msb` and `order_block` (migration 051). */
  msbZigzagLength?: number | null;
  msbFibFactor?: number | null;
  obZone?: ObZone | null;
  /** Liquidity Swings inputs, for `liquidity_swing` (migration 051). */
  lsLength?: number | null;
  lsArea?: "wick" | "full" | null;
  lsSide?: "high" | "low" | "either" | null;
  srSide: SrSide | null;
  srPivotLength: number | null;
  srInvalidation: string | null;
  pivotType: PivotType | null;
  pivotLevelName: string | null;
  pivotAnchor: string | null;
  /** Populated for `rsi`. */
  rsiLength: number | null;
  rsiLevel: number | null;
  rsiMaLength: number | null;
  /** Populated for `macd`. */
  macdFast: number | null;
  macdSlow: number | null;
  macdSignal: number | null;
  /** Populated for `supertrend`. */
  stPeriod: number | null;
  stMultiplier: number | null;
  stAtrMethod: string | null;
  /** Populated for `bollinger`. */
  bbLength: number | null;
  bbMult: number | null;
  bbBand: string | null;
  bbMaType: MaType | null;
  /** Populated for `stochastic`. */
  stochKLength: number | null;
  stochKSmooth: number | null;
  stochDSmooth: number | null;
  stochLevel: number | null;
  /** Populated for `adx`. */
  adxDiLength: number | null;
  adxSmoothing: number | null;
  adxLevel: number | null;
  /**
   * `RsiTarget` for `rsi`, `MacdTarget` for `macd`, `StochasticTarget` for
   * `stochastic`. One field because all three answer the same question.
   */
  indicatorTarget: string | null;
  /**
   * The gates this alert carries, in order. Null on a row written before the
   * list form, where the legacy `filter*` fields below are read instead.
   */
  filters: AlertGate[] | null;
  /** Legacy single gates, superseded by `filters`; null when unset. */
  filterRsiLength: number | null;
  filterRsiLevel: number | null;
  filterRsiSide: string | null;
  filterMaType: MaType | null;
  filterMaLength: number | null;
  filterMaSide: string | null;
  filterStPeriod: number | null;
  filterStMultiplier: number | null;
  filterStAtrMethod: string | null;
  filterStSide: string | null;
  /** Populated for `ma` and `ma_vs_ma`. */
  maType: MaType | null;
  maLength: number | null;
  mode: MaAlertMode | null;
  /** The slow line, for `ma_vs_ma`. */
  ma2Type: MaType | null;
  ma2Length: number | null;
  /** Populated for `price`. */
  targetPrice: number | null;
  priceDirection: PriceDirection | null;
  /** Band edges in percent; only meaningful for the near_* modes. */
  nearMinPct: number;
  nearMaxPct: number;
  enabled: boolean;
  frequency: AlertFrequency;
  cooldownMin: number;
  note: string | null;
  lastSide: "above" | "below" | null;
  lastFiredAt: string | null;
  lastFiredBarTime: string | null;
  lastBarTime: string | null;
  /** Set once a `once_only` alert has delivered and retired itself. */
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MaAlertEvent {
  id: number;
  alertId: string;
  firedAt: string;
  barTime: string;
  price: number;
  /** The value compared against: the MA, the slow MA, or the price target. */
  maValue: number;
  distancePct: number;
  title: string;
  body: string;
  pushedTo: number;
  pushFailed: number;
  pushPruned: number;
  deliveryStatus: "delivered" | "partial_failure" | "failed" | "no_devices";
  /** Whether this fired on a candle that had not closed yet. */
  intrabar: boolean;
  frequency: AlertFrequency | null;
}

export interface AlertFrequencyOption {
  value: AlertFrequency;
  label: string;
  explanation: string;
  intrabar: boolean;
  /** The exact warning to display for an intrabar mode, or null. */
  warning: string | null;
}

export interface MaAlertOptions {
  maTypes: MaType[];
  maLengths: number[];
  modes: MaAlertMode[];
  conditionKinds: ConditionKind[];
  priceDirections: PriceDirection[];
  defaultFrequency: AlertFrequency;
  intrabarWarning: string;
  /** The server's own cap on a note, so the dialogs never invent their own. */
  noteMaxLength?: number;
  frequencies: AlertFrequencyOption[];
  /**
   * C-03: whether this install evaluates alerts at all. Optional because an
   * older backend does not send it — and absence is "unknown", never "off".
   */
  evaluation?: { enabled: boolean; reason: string | null };
}

/**
 * What a single alert edit may change.
 *
 * Every key here is one the server also accepts at creation, read back through
 * the same validators — an edit cannot store a configuration the create route
 * would have refused. The alert's `conditionKind` is deliberately absent: a
 * family is fixed for the life of a row, because its id carries the event log
 * and the per-kind uniqueness rule.
 *
 * Nothing about firing state (`lastSide`, `lastFiredAt`, `completedAt`) appears
 * either. Those belong to the runner, and the server refuses them outright
 * rather than ignoring them.
 */
export interface MaAlertUpdate {
  // ── fib_level ──
  fibDeviation?: number; fibDepth?: number; fibReverse?: boolean; fibLevel?: number;
  // ── msb / order_block / liquidity_swing ──
    msbZigzagLength?: number; msbFibFactor?: number; obZone?: ObZone;
    lsLength?: number; lsArea?: "wick" | "full"; lsSide?: "high" | "low" | "either";
  // ── common to every family ──
  symbol?: string;
  canonicalInstrumentId?: string;
  providerId?: string;
  priceBasis?: "last" | "bid" | "ask" | "mid" | "mark" | "index";
  timeframe?: Interval;
  frequency?: AlertFrequency;
  cooldownMin?: number;
  note?: string | null;
  enabled?: boolean;
  /** Echoed back on save so the server can confirm the family is unchanged. */
  conditionKind?: ConditionKind;
  // ── price ──
  targetPrice?: number;
  priceDirection?: PriceDirection;
  // ── ma / ma_vs_ma ──
  maType?: MaType;
  maLength?: number;
  ma2Type?: MaType;
  ma2Length?: number;
  mode?: MaAlertMode;
  nearMinPct?: number;
  nearMaxPct?: number;
  // ── sr_zone ──
  srSide?: SrSide;
  pivotLength?: number;
  invalidation?: "close" | "wick";
  // ── pivot_level ──
  pivotType?: PivotType;
  levelName?: string;
  anchor?: string;
  // ── rsi / macd ──
  rsiLength?: number;
  rsiLevel?: number;
  rsiMaLength?: number;
  macdFast?: number;
  macdSlow?: number;
  macdSignal?: number;
  /**
   * `RsiTarget` for an RSI alert, `MacdTarget` for a MACD one,
   * `StochasticTarget` for a Stochastic one. One field because all three
   * answer the same question, and the server stores them in one column.
   */
  target?: RsiTarget | MacdTarget | StochasticTarget;
  // ── supertrend ──
  stPeriod?: number;
  stMultiplier?: number;
  stAtrMethod?: StAtrMethod;
  // ── bollinger ──
  bbLength?: number;
  bbMult?: number;
  bbBand?: BollingerBand;
  bbMaType?: MaType;
  // ── stochastic ──
  stochKLength?: number;
  stochKSmooth?: number;
  stochDSmooth?: number;
  stochLevel?: number;
  // ── adx ──
  adxDiLength?: number;
  adxSmoothing?: number;
  adxLevel?: number;
  // ── optional trend gates, accepted on every family ──
  /**
   * The gate list. Sending it REPLACES the alert's gates outright; sending an
   * empty array removes them all. Omitting it keeps whatever the alert has.
   *
   * There is deliberately no merge: "add this to whatever each alert already
   * carries" cannot be shown honestly for a selection whose alerts carry
   * different gates.
   */
  filters?: AlertGate[];
  filterRsi?: boolean;
  filterRsiLength?: number;
  filterRsiLevel?: number;
  filterRsiSide?: FilterSide;
  filterMa?: boolean;
  filterMaType?: MaType;
  filterMaLength?: number;
  filterMaSide?: FilterSide;
  filterSt?: boolean;
  filterStPeriod?: number;
  filterStMultiplier?: number;
  filterStAtrMethod?: StAtrMethod;
  filterStSide?: FilterSide;
}

export type BulkAlertAction = "pause" | "resume" | "delete";
export interface BulkAlertResult {
  action: BulkAlertAction;
  requested: number;
  affected: number;
  missingIds: string[];
}

export interface ServerWatchlist {
  id: string;
  name: string;
  symbols: string[];
  position: number;
  updatedAt: string;
}

export interface ManualAccount {
  id: string; name: string; exchange: string; marketType: string;
  testnet: boolean; mode: "testnet" | "mainnet";
}
export interface ManualOrder {
  id: string; requestId: string; exchangeAccountId: string; linkedPositionId: string | null;
  symbol: string; side: "BUY" | "SELL"; orderType: "MARKET" | "LIMIT";
  quantityType: "quote" | "base"; requestedBaseQty: number | null;
  requestedQuoteQty: number | null; limitPrice: number | null;
  takeProfitPrice: number | null; stopLossPrice: number | null;
  protectionType: string | null; protectionState: string | null; status: string;
  exchangeOrderId: string | null; clientOrderId: string | null;
  filledBaseQty: number; filledQuoteQty: number;
  averageFillPrice: number | null; error: string | null; submittedAt: string | null;
  completedAt: string | null; createdAt: string; updatedAt: string;
  /** OD-1: cancelling this entry because its position was exited. Absent from an older Bot. */
  exitCancelState?: "pending" | "unknown" | "done" | "failed" | null;
}
export interface ManualPosition {
  id: string; exchangeAccountId: string; pair: string; status: string;
  entryPrice: number | null; currentPrice: number | null; quantity: number; quoteSpent: number;
  pnlUsdt: number; pnlPct: number; manualTpPrice: number | null; manualSlPrice: number | null;
  protectionType: string | null; protectionState: string | null;
  createdAt: string; closedAt: string | null; closedReason: string | null;
}
export interface ManualAssetBalance { asset: string; free: number; locked: number }
export interface ManualAccountStateView {
  symbol: string;
  base: ManualAssetBalance;
  quote: ManualAssetBalance;
  rules: { lotStep: number; minQty: number; priceTick: number; minNotional: number };
  simulated: boolean;
}
export interface ManualTradingState {
  enabled: boolean; mainnetEnabled: boolean; dryRun: boolean; mixed: boolean;
  /** The Bot's halt latch. Absent from an older Bot: unknown, never "not halted". */
  tradingHalted?: boolean;
  accounts: ManualAccount[]; orders: ManualOrder[]; positions: ManualPosition[];
  protection: {
    type: "bot-managed"; exchangeResting: false; note: string;
    /**
     * Whether the Bot's TP/SL poller is running (false while halted or with
     * manual trading off). Absent from an older Bot: unknown, NEVER "polling".
     */
    polling?: boolean;
    haltedBy?: string | null;
    /** Whether mainnet-account positions are checked (mainnet manual trading on). */
    mainnetPositionsChecked?: boolean;
  };
}

export type TimelineEvidenceClass =
  | "AUTHORITATIVE_EVENT"
  | "AUTHORITATIVE_HISTORICAL_EVENT"
  | "CURRENT_AUTHORITATIVE_STATE"
  | "SAFE_DERIVATION";

export interface TimelineItem {
  key: string;
  timestamp: string;
  kind: string;
  state?: string;
  evidenceClass: TimelineEvidenceClass;
  title: string;
  description: string;
  source: "MANUAL" | "AUTOMATED" | "PAPER" | "UNKNOWN";
  evidenceSource: string;
  linkageEvidenceClass?: "AUTHORITATIVE_LINKAGE";
  identifiers: Partial<Record<
    "requestId" | "clientOrderId" | "exchangeOrderId" | "deploymentId"
    | "strategyId" | "signalId" | "alertId" | "intentId" | "strategyOrderIntentId"
    | "sourceKey" | "callerDedupeKey" | "botId" | "manualOrderId" | "manualCommandId"
    | "commandRequestId" | "targetManualOrderId" | "partialCloseId", string
  >>;
  quantity?: Partial<Record<
    "requestedBase" | "requestedQuote" | "filledBase" | "filledQuote" | "price" | "averagePrice"
    | "reportedQuantity" | "baseQuantity" | "quoteRevenue" | "realizedPnlQuote"
    | "cumulativeExecutedBaseQuantity" | "cumulativeExecutedQuoteQuantity", number
  >>;
}

export interface TradingTimeline {
  scope: {
    kind: "manual_order" | "deployment";
    id: string;
    source: "MANUAL" | "AUTOMATED" | "PAPER" | "UNKNOWN";
    symbol: string | null;
    side: string | null;
    executionMode: string;
    delivery?: string;
    strategyId?: string;
    configId?: string | null;
  };
  finalKnownState: string | null;
  items: TimelineItem[];
  gaps: string[];
  truncated: boolean;
}

export interface BotSummary {
  mode: { dryRun: boolean; binanceTestnet: boolean };
  stats: {
    upnl: number; locked: number; activeCount: number; closedCount: number; todayPnl: number;
    totalRealizedPnl: number; botCount: number; activeBotCount: number; stoppedBotCount: number;
  };
}

// ── Bot controls (BOT_CONTROL_CONTRACT v1.2; backend `api/routes/botControl.ts`) ──

/** Signed reachability of the Bot, one word per distinct fact (contract §7). */
export type BotSignedState = "CONNECTED" | "REJECTED" | "UNREACHABLE" | "INVALID" | "RATE_LIMITED" | "NOT_CONFIGURED";
export type BotSignedCause = "auth" | "proxy" | "replay" | "bot_unconfigured" | null;
export interface BotRiskLimitsView {
  maxTotalExposureQuote: number | null; maxConcurrentTrades: number | null;
  maxDailyLossQuote: number | null; dailyLossWindowHours: number;
}
export interface BotRiskView {
  limits: BotRiskLimitsView;
  snapshot: { openExposureQuote: number; openTrades: number; realisedPnlInWindow: number };
  summary: string;
  /** The daily-loss halt is latched: resuming re-checks the loss. */
  latched: boolean;
  /** The loss is at or past the limit right now (Bot OD-3 and later; absent on an older Bot). */
  dailyLossBreached?: boolean;
  /** OWNER17 ACCT-C: "account" = `snapshot` is the signed-in account's own figures (an account-named C0). */
  snapshotScope?: "account";
  /**
   * R21 item 7 (installation reads only): the rolling loss the emergency daily-loss limit counts —
   * the accounts still trading, together. Absent on an account-named read and on an older Bot.
   */
  countedLossInWindow?: number;
}
/** C0, as the Bot reports it. `dryRun` and `halt` are independent facts. */
export interface BotControlStatus {
  operational: BotOperationalStatus;
  dryRun: boolean;
  halt: { halted: boolean; haltedBy: string | null; haltedReason: string | null; haltedAt: string | null };
  exchange: { defaultTestnet: boolean; accounts: { testnet: number; mainnet: number };
    routing: "TESTNET" | "MAINNET" | "MIXED" | "NONE" };
  risk: BotRiskView;
  bots: { active: number; paused: number };
  protection: { mode: string; intervalSec: number; exchangeResting: boolean; note: string };
  shariahFloor: { mode: string; policyVersion: string | null };
  manual: { enabled: boolean; mainnetEnabled: boolean };
  version: string | null;
  time: string;
  /** Pause new entries, the Bot half (OD-3, C9). Absent from an older Bot: unknown, never "not paused". */
  entries?: {
    paused: boolean; pausedAt: string | null; pausedBy: string | null; reason: string | null;
    workingEntryLimits?: number; unresolvedBuyIntents?: number;
  };
  /** What this Bot supports (e.g. "entries.v1", "manualPositionFull.v1"). Absent = an older Bot. */
  capabilities?: string[];
  /** Capabilities the Bot has but its settings switch off (e.g. "enroll.v1"). Wording only; absent = an older Bot. */
  capabilitiesOff?: string[];
}
/** Every Bot fact under its own name. `facts` null means "could not read", never "off". */
export interface BotControlPanel {
  channel: { configured: boolean };
  signed: { state: BotSignedState; cause: BotSignedCause };
  webhook: BotStatusConnection;
  preferred: "signed" | "webhook";
  facts: BotControlStatus | null;
  readAt: string;
  /** Only on `/api/bot/control/status`: the Platform's own, separate halt switch. */
  platformHalt?: { halted: boolean; haltedBy: string | null; haltedReason: string | null } | null;
  /** Only on `/api/bot/control/status`: the Platform half of "pause new entries" (OD-3); null = could not read. */
  platformEntries?: { paused: boolean; pausedAt: string | null; pausedBy: string | null; reason: string | null } | null;
  /** Only on `/api/bot/control/status`: whether this Platform has BOT_PUBLIC_ORIGIN (the Bot-origin enrollment page). */
  enrollmentOrigin?: boolean;
}
/** `/api/ops/status` carries the panel beside `bot`. */
export type OpsStatusBotControl = { botControl?: BotControlPanel };

export type BotCommandKind = "halt" | "resume" | "risk_limits" | "bot_status" | "trade_close" | "trade_partial_close";
/** Re-entered for every command; never stored and never sent on to the Bot. */
export interface BotCredential { password?: string; code?: string }

// ── investor packages: RETIRED for now (§8.4) ───────────────────────────────
// Only a member's own recorded statement is still read (`/portfolio`). The
// administrator's package, member and role clients (Mahamid's) are in Git at
// the archive ref in docs/PACKAGES.md; their routes answer 410.
export type CohortStatus = "open" | "running" | "settling" | "settled" | "cancelled";
export interface Holding {
  packageName: string; cohortId: string; status: CohortStatus; startsAt: string; endsAt: string;
  capitalIn: string; value: string; paidOut: string;
}
export interface PortfolioResponse {
  pending: { membershipId: string; status: "requested" | "rejected"; cohortId: string; packageName: string }[];
  holdings: Holding[];
}

export const portfolioApi = {
  mine: () => req<PortfolioResponse>("/api/portfolio"),
};

/**
 * What a command amounted to. `uncertain` is not a failure: the Bot may have
 * acted, and only C8 (`botControlApi.command`) can say. `refused` is
 * definitive: nothing ran.
 */
/** OWNER17 ACCT-C: `GET /api/bot/account/status` — this account's own controls beside the global ones. */
export interface BotAccountStatus {
  platformUserId: string;
  dryRun: boolean;
  global: { halted: boolean; haltedReason: string | null; haltedAt: string | null; entriesPaused: boolean };
  personal: {
    halted: boolean; haltedReason: string | null; haltedAt: string | null;
    entriesPaused: boolean; entriesPausedReason: string | null; entriesPausedAt: string | null;
  };
  bots: { active: number; paused: number };
  exchangeAccounts: { testnet: number; mainnet: number };
  openTrades: number;
  shariahFloor: { mode: "off" | "enforce"; policyVersion: string | null; source: "account" | "installation" | "unset" };
  /**
   * OWNER17 ACCT-E: this account's personal limits against its own trades.
   * `own` null = the installation's value; `installation` = the operator's
   * emergency limits for every account together. Absent from an older Bot.
   */
  risk?: {
    limits: { own: BotAccountLimits; effective: BotAccountLimits; installation: BotAccountLimits;
      dailyLossWindowHours: number };
    snapshot: { openExposureQuote: number; openTrades: number; realisedPnlInWindow: number };
    latched: boolean;
  };
  /**
   * R21 item 8: the Platform half of the same switches — this account's own
   * automations' 3Commas / custom-webhook deliveries. Absent = unknown.
   */
  automationDeliveries?: {
    halted: boolean; haltedReason: string | null; haltedAt: string | null;
    entriesPaused: boolean; entriesPausedReason: string | null; entriesPausedAt: string | null;
  };
  policy: string;
  time: string;
}

export interface BotAccountLimits {
  maxTotalExposureQuote: number | null;
  maxConcurrentTrades: number | null;
  maxDailyLossQuote: number | null;
}

export type BotCommandAnswer =
  | { kind: "succeeded"; requestId: string; result: Record<string, unknown>; replayed: boolean }
  | { kind: "pending"; requestId: string; result: Record<string, unknown> }
  | { kind: "uncertain"; requestId: string }
  | { kind: "refused"; status: number; code: string; message: string; method?: "totp" | "password" };
/** C8: what the Bot recorded for one request id. */
export interface BotCommandRecord {
  requestId: string; kind: string; target?: string;
  status: "processing" | "succeeded" | "failed" | "pending";
  result?: unknown; error?: string; code?: string;
  live?: { outcome?: "executed" | "not_executed" | "pending" | "unknown"; status?: string } | null;
  createdAt?: string; updatedAt?: string;
}
export type BotCommandLookup =
  | { kind: "found"; record: BotCommandRecord }
  /** The Bot has no record of this request id: the one case "nothing was changed" is true. */
  | { kind: "not_found" }
  | { kind: "unavailable"; message: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A Bot command. Never throws for anything the server or the network does.
 *
 * `req` would turn a 202 "outcome unknown" into a success and a coded refusal
 * into an `Error`, and a failed `fetch` into "could not". A request that may
 * have reached the Platform is uncertain, so a network failure here is too.
 */
export async function botControlSend(method: "POST" | "PATCH", path: string,
  body: Record<string, unknown> & { requestId: string }): Promise<BotCommandAnswer> {
  if (await refusedForThisAccount(path)) {
    return { kind: "refused", status: 403, code: "installation_control",
      message: INSTALLATION_CONTROL_SENTENCE };
  }
  let res: Response;
  noteWrite();
  try {
    res = await fetch(path, { method, headers: { "content-type": "application/json" },
      body: JSON.stringify(body), cache: "no-store" });
  } catch {
    return { kind: "uncertain", requestId: body.requestId };
  }
  let parsed: unknown;
  try { parsed = await res.json(); } catch { parsed = undefined; }
  return commandAnswerOf(res.status, isPlainObject(parsed) ? parsed : {}, path, body.requestId);
}

/** One answer body (or, for a two-half command, its Bot half) read as a `BotCommandAnswer`. */
function commandAnswerOf(status: number, payload: Record<string, unknown>, path: string,
  requestId: string, signInOn401 = true): BotCommandAnswer {
  if (status === 200 && payload.status === "succeeded") {
    return { kind: "succeeded", requestId,
      result: isPlainObject(payload.result) ? payload.result : {}, replayed: payload.replayed === true };
  }
  if (status === 202 && payload.status === "pending") {
    return { kind: "pending", requestId, result: isPlainObject(payload.result) ? payload.result : {} };
  }
  if (status === 401 && signInOn401) {
    redirectToSignIn(path);
    return { kind: "refused", status: 401, code: "not_authenticated", message: "Your session has ended. Sign in again." };
  }
  if (status >= 400 && typeof payload.code === "string") {
    return { kind: "refused", status, code: payload.code,
      message: typeof payload.error === "string" ? payload.error : payload.code,
      ...(payload.method === "totp" || payload.method === "password" ? { method: payload.method } : {}) };
  }
  return { kind: "uncertain", requestId };
}

/**
 * R21 item 8: the Platform half of the account's personal halt / pause — its
 * own automations' deliveries. Null when the command was refused before it.
 */
export interface AccountDeliveriesHalf { halted?: boolean; paused?: boolean; changed: boolean; reason: string | null }

/**
 * A personal halt / pause: the Platform half (the account's automations'
 * deliveries) and the Bot half, each read from its own answer — the Bot half
 * is never inferred from the Platform half.
 */
export async function botControlSendTwoHalves(path: string, body: Record<string, unknown> & { requestId: string }):
  Promise<{ platform: AccountDeliveriesHalf | null; answer: BotCommandAnswer }> {
  let res: Response;
  noteWrite();
  try {
    res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), cache: "no-store" });
  } catch {
    return { platform: null, answer: { kind: "uncertain", requestId: body.requestId } };
  }
  let parsed: unknown;
  try { parsed = await res.json(); } catch { parsed = undefined; }
  const payload = isPlainObject(parsed) ? parsed : {};
  if (res.status === 200 && isPlainObject(payload.platform) && isPlainObject(payload.bot)) {
    const p = payload.platform;
    const bot = payload.bot;
    const platform: AccountDeliveriesHalf = { changed: p.changed === true,
      reason: typeof p.reason === "string" ? p.reason : null,
      ...(typeof p.halted === "boolean" ? { halted: p.halted } : {}),
      ...(typeof p.paused === "boolean" ? { paused: p.paused } : {}) };
    const httpStatus = typeof bot.httpStatus === "number" ? bot.httpStatus : 0;
    // The Bot half's own status: a Bot-side 401 is not this browser's session ending.
    return { platform, answer: commandAnswerOf(httpStatus, bot, path, body.requestId, false) };
  }
  return { platform: null, answer: commandAnswerOf(res.status, payload, path, body.requestId) };
}

/**
 * OD-2 step-up grants: whether this browser holds one, and "Lock now". Neither
 * call carries or returns a secret; the grant itself is an HttpOnly cookie.
 */
export interface StepUpStatus {
  twoFactorEnabled: boolean;
  method: "totp" | "password" | null;
  grant: { valid: boolean; expiresAt?: string };
}
export const stepUpApi = {
  status: () => req<StepUpStatus>("/api/auth/step-up/status"),
  revoke: () => req<{ ok: true }>("/api/auth/step-up/revoke", { method: "POST" }),
};

/** The Bot's controls. Every mutating call carries the browser's request id and a credential. */
export const botControlApi = {
  status: () => req<BotControlPanel>("/api/bot/control/status"),
  riskLimits: () => req<BotRiskView>("/api/bot/control/risk-limits"),
  halt: (requestId: string, reason: string, credential: BotCredential) =>
    botControlSend("POST", "/api/bot/control/halt", { requestId, confirmation: "HALT_TRADING", reason, credential }),
  resume: (requestId: string, credential: BotCredential) =>
    botControlSend("POST", "/api/bot/control/resume", { requestId, confirmation: "RESUME_TRADING", credential }),
  setRiskLimits: (requestId: string, patch: Partial<BotRiskLimitsView>, credential: BotCredential) =>
    botControlSend("PATCH", "/api/bot/control/risk-limits", { requestId, ...patch, credential }),
  setBotStatus: (requestId: string, botId: string, status: "active" | "paused", credential: BotCredential) =>
    botControlSend("POST", `/api/bot/control/bots/${encodeURIComponent(botId)}/status`, { requestId, status, credential }),
  closeTrade: (requestId: string, tradeId: string, credential: BotCredential) =>
    botControlSend("POST", `/api/bot/control/trades/${encodeURIComponent(tradeId)}/close`, { requestId, credential }),
  partialCloseTrade: (requestId: string, tradeId: string, pct: number, credential: BotCredential) =>
    botControlSend("POST", `/api/bot/control/trades/${encodeURIComponent(tradeId)}/partial-close`,
      { requestId, pct, credential }),
  /** Feature B (`tradeArchive.v1`): hide (`true`) or show (`false`) a closed trade in History. P&L is unaffected. */
  archiveTrade: (requestId: string, tradeId: string, archived: boolean, credential: BotCredential) =>
    botControlSend("POST", `/api/bot/control/trades/${encodeURIComponent(tradeId)}/archive`,
      { requestId, archived, credential }),
  /** OWNER17 ACCT-C: this account's own halt / entries pause, beside the global ones. */
  accountStatus: () => req<BotAccountStatus>("/api/bot/account/status"),
  /**
   * R21 review MEDIUM-1: the same read, keeping the Platform half (this account's automations'
   * deliveries) when the Bot's read failed. `status` is null and `botError` says why in that case.
   */
  accountStatusWithDeliveries: async (): Promise<{ status: BotAccountStatus | null; botError: string | null;
    deliveries: BotAccountStatus["automationDeliveries"] | null }> => {
    const path = "/api/bot/account/status";
    let res: Response;
    try { res = await fetch(path, { cache: "no-store" }); } catch {
      return { status: null, botError: "Trading Scene could not be reached.", deliveries: null };
    }
    if (res.status === 401) { redirectToSignIn(path); }
    let parsed: unknown;
    try { parsed = await res.json(); } catch { parsed = undefined; }
    const body = isPlainObject(parsed) ? parsed : {};
    const d = body.automationDeliveries;
    const deliveries = isPlainObject(d) && typeof d.halted === "boolean" && typeof d.entriesPaused === "boolean"
      ? d as unknown as NonNullable<BotAccountStatus["automationDeliveries"]> : null;
    if (res.ok) return { status: body as unknown as BotAccountStatus, botError: null, deliveries };
    return { status: null, deliveries,
      botError: typeof body.error === "string" ? body.error : `The Bot's status could not be read (${res.status}).` };
  },
  /** R21 item 8: two halves — the account's own automations' deliveries (Platform) and the Bot. */
  setAccountHalt: (requestId: string, halted: boolean, reason: string, credential: BotCredential) =>
    botControlSendTwoHalves("/api/bot/account/halt",
      { requestId, halted, ...(halted ? { reason } : {}), credential }),
  setAccountEntries: (requestId: string, paused: boolean, reason: string, credential: BotCredential) =>
    botControlSendTwoHalves("/api/bot/account/entries",
      { requestId, paused, ...(paused ? { reason } : {}), credential }),
  /** OWNER17 ACCT-E: this account's own limits (null = use the installation's value). */
  setAccountRiskLimits: (requestId: string, patch: Partial<BotAccountLimits>, credential: BotCredential) =>
    botControlSend("PATCH", "/api/bot/account/risk-limits", { requestId, ...patch, credential }),
  /** C8. Reads never move anything, so any failure is simply "could not ask". */
  command: async (requestId: string): Promise<BotCommandLookup> => {
    const path = `/api/bot/control/commands/${encodeURIComponent(requestId)}`;
    if (await refusedForThisAccount(path)) return { kind: "unavailable", message: INSTALLATION_CONTROL_SENTENCE };
    try {
      const res = await fetch(path, { cache: "no-store" });
      let parsed: unknown;
      try { parsed = await res.json(); } catch { parsed = undefined; }
      const payload = isPlainObject(parsed) ? parsed : {};
      // Only the Bot's own "no such command", relayed under this code, means nothing ran.
      if (res.status === 404 && payload.code === "command_not_found") return { kind: "not_found" };
      if (res.ok && typeof payload.requestId === "string" && typeof payload.status === "string") {
        return { kind: "found", record: payload as unknown as BotCommandRecord };
      }
      return { kind: "unavailable", message: typeof payload.error === "string" ? payload.error : `${res.status}` };
    } catch (error) {
      return { kind: "unavailable", message: error instanceof Error ? error.message : String(error) };
    }
  },
};

export interface BotViewAccount {
  name: string; testnet: boolean;
  /** The exchange account's id, when the Bot's view sends it (older Bots do not). */
  id?: string;
}
export interface BotViewBot {
  id: string; name: string; status: string; pairs: string[]; investment: string;
  entryEnabled: boolean; exitEnabled: boolean;
  takeProfitPct: number | null; stopLossPct: number | null;
  maxEntryOrders: number | null; maxActiveSmartTrades: number | null;
  account: BotViewAccount | null;
  activeTrades: number; closedTrades: number; realizedPnl: number; signalCount: number;
  createdAt: string;
}
export interface BotViewTrade {
  id: string; botId: string | null; botName: string | null; source: string; pair: string; status: string;
  entryPrice: number | null; currentPrice: number | null; quantity: number; quoteSpent: number;
  pnlUsdt: number; pnlPct: number; exchangeOrderId: string | null; closedReason: string | null;
  partialCloses: number; account: BotViewAccount | null; createdAt: string; closedAt: string | null;
  /** Summed P&L of this trade's partial closes, when the Bot sends it (it does not yet). */
  partialPnlUsdt?: number | null;
  /** A manual position's protection state; `race_fill_sweep` = a late entry fill being sold (OD-1). */
  protectionState?: string | null;
  /** Feature B: when the trade was hidden from History (null = shown). Absent from older Bots. */
  archivedAt?: string | null;
  /** Why the Bot would refuse Archive for this closed trade now (null = allowed). */
  archiveBlocked?: { code: string; message: string } | null;
}

/** History filter for archived trades (`tradeArchive.v1`). */
export type BotArchivedFilter = "exclude" | "include" | "only";
export interface BotTradesPage { total: number; page: number; pageSize: number; rows: BotViewTrade[] }

export type JournalSource = "MANUAL" | "AUTOMATED" | "PAPER";
/**
 * Which money a Journal row is about, from that row's own evidence (backend
 * `journal/environment`). REAL is never a default; unproven is UNKNOWN.
 */
export type JournalEnvironment = "REAL" | "TESTNET" | "DRY_RUN" | "PAPER" | "UNKNOWN";
export interface JournalSummarySlice {
  knownRealizedPnl: number; knownRealizedRows: number; realizationRows: number;
  knownFees: number; feeKnownRows: number; wins: number; losses: number; scratches: number;
  incompleteRows: number; unknownEconomicRows: number; durationKnownRows: number;
  averageDurationMs: number | null;
}
export interface JournalRow {
  id: string; kind: "ACTIVITY" | "REALIZATION" | "CLOSED_TRADE";
  source: JournalSource; environment: JournalEnvironment; symbol: string;
  side: "BUY" | "SELL" | null; title: string; occurredAt: string;
  entryAt: string | null; realizationAt: string | null; durationMs: number | null;
  quantity: number | null; entryPrice: number | null; exitPrice: number | null;
  grossRealizedPnl: number | null; fees: number | null; realizedPnl: number | null;
  netRealizedPnl: number | null;
  economicsState: "KNOWN" | "UNKNOWN"; feeState: "KNOWN" | "UNKNOWN";
  evidenceState: "COMPLETE" | "INCOMPLETE"; evidenceDetail: string;
  strategy: { id: string; key: string | null; name: string | null } | null;
  deploymentId: string | null; config: { id: string; name: string | null } | null;
  reason: string | null; identifiers: Record<string, string | undefined>;
}
/**
 * R20-Q1: manual PAPER trading (backend `routes/paperTrading.ts`). Simulated by
 * the Platform paper engine; never sent to an exchange, broker or the Bot.
 */
export interface PaperReference {
  price: number; basis: "last_close" | "ask_close" | "bid_close";
  barOpenAt: number; barCloseAt: number; ageMs: number; source: string;
}
export interface PaperAssumptions {
  feeRatePct: number; referenceMaxAgeMs: number; separation: string; reference: string; freshness: string;
  fees: string; slippage: string; limit: string; sizing: string; position: string;
}
export interface PaperOrderRow {
  id: number; instrumentId: string; side: "BUY" | "SELL"; orderType: "MARKET" | "LIMIT";
  quantity: number; limitPrice: number | null; reference: PaperReference; feeRatePct: number;
  status: "filled" | "not_filled"; fillPrice: number | null; fillQuantity: number | null;
  quoteAmount: number | null; fee: number | null; realisedPnl: number | null;
  positionQtyAfter: number; detail: string | null; createdAt: number;
}
export interface PaperPosition { instrumentId: string; qty: number; costBasis: number; entryPrice: number | null; openedAt: number | null }
export interface PaperState { environment: "PAPER"; assumptions: PaperAssumptions; positions: PaperPosition[]; orders: PaperOrderRow[] }
export interface PaperQuote { environment: "PAPER"; instrument: string; side: "BUY" | "SELL"; reference: PaperReference; assumptions: PaperAssumptions }
export interface PaperOrderRequest {
  idempotencyKey: string; instrument: string; side: "BUY" | "SELL"; orderType: "MARKET" | "LIMIT";
  quantity: string; limitPrice?: string;
}
export interface PaperOrderResult {
  environment: "PAPER"; replayed: boolean; order: PaperOrderRow; position?: PaperPosition | null; assumptions: PaperAssumptions;
}

export interface JournalResponse {
  rows: JournalRow[];
  page: { number: number; limit: number; hasNext: boolean };
  range: { from: string; toExclusive: string; period: "day" | "week" | "month" };
  /** The root slice spans every environment: read money from the environment slices. */
  summary: JournalSummarySlice & {
    real: JournalSummarySlice; paper: JournalSummarySlice;
    testnet: JournalSummarySlice; dryRun: JournalSummarySlice; unknownEnvironment: JournalSummarySlice;
    bySource: Array<{ source: JournalSource; environment: JournalEnvironment; summary: JournalSummarySlice }>;
    bySymbol: Array<{ symbol: string; source: JournalSource; environment: JournalEnvironment; summary: JournalSummarySlice }>;
    byPeriod: Array<{ bucket: string; source: JournalSource; environment: JournalEnvironment; summary: JournalSummarySlice }>;
    evidenceRowsScanned: number; truncated: boolean;
  };
  limitations: string[];
}

/**
 * One market-data provider as the Platform's registry reports it
 * (`GET /api/market/v1/providers`), narrowed to what Operations reads.
 */
export interface MarketProviderHealth {
  id: string;
  label: string;
  health: {
    state: "healthy" | "degraded" | "unavailable" | "rate_limited" | "unknown";
    consecutiveFailures: number;
    lastSuccessAt: number | null;
    lastFailureAt: number | null;
    stale: boolean;
    unavailable?: { kind: string; reason: string };
  };
  access?: { mode?: string; reason?: string };
  /**
   * What the provider declares it can serve. A provider whose access needs
   * credentials declares candles/catalog "supported" only once they are set up.
   */
  capabilities?: { catalog?: { support?: string };
    /** `resolutions`: the provider's native intervals (what the chart folds from). */
    candles?: { support?: string; resolutions?: string[] } };
}

export const api = {
  /** The provider registry's live health, one row per market-data provider. */
  marketProviders: () => req<{ providers: MarketProviderHealth[] }>("/api/market/v1/providers"),
  // symbols + market data
  listSymbols: (activeOnly = false) =>
    req<SymbolInfo[]>(`/api/symbols${activeOnly ? "?active=true" : ""}`),
  addSymbol: (symbol: string, baseAsset: string, quoteAsset: string) =>
    req<SymbolInfo>("/api/symbols", { method: "POST", body: JSON.stringify({ symbol, baseAsset, quoteAsset }) }),
  searchSymbols: (q: string, quote = "", limit = 50) =>
    req<SymbolSearchResponse>(
      `/api/symbols/search?q=${encodeURIComponent(q)}&quote=${encodeURIComponent(quote)}&limit=${limit}`
    ),
  searchMarket: (q: string, quote = "", venue = "", limit = 60,
    type: "all" | "spot" | "perpetual" | "future" | "continuous_future" | "stock" | "etf" | "fx_pair" | "commodity" | "index" = "all",
    expiry: "all" | "live" | "30d" | "90d" | "expired" = "live", underlying = "",
    /**
     * The asset CLASS the dialog's chip row is on, when it is on one.
     *
     * Trailing and optional, because it is additive on both sides: omitted, the
     * request is byte-for-byte the one this function has always sent, and the
     * route ignores an absent `assetClass` exactly as before. It is here
     * because "Crypto" is not a `type=` — it spans spot, perpetual and dated
     * crypto futures — and `identity.assetClass` is what names that set.
     */
    assetClass: "" | "crypto" | "equity" | "fx" | "commodity" | "index" = "",
    /** UX-02: the next page of the same answer; omitted for the first page. */
    offset = 0) =>
    req<SymbolSearchResponse>(
      `/api/market/v1/search?q=${encodeURIComponent(q)}&quote=${encodeURIComponent(quote)}` +
      `&venue=${encodeURIComponent(venue)}&type=${type}&expiry=${expiry}` +
      `&underlying=${encodeURIComponent(underlying)}&limit=${limit}` +
      (assetClass ? `&assetClass=${assetClass}` : "") +
      (offset > 0 ? `&offset=${offset}` : "")
    ),
  /** Which provider serves a canonical instrument (any market type). */
  /** Open or closed now (CH-03b): `open` null when the calendar is not known yet. */
  marketSession: (instrument: string, signal?: AbortSignal) => req<{ open: boolean | null; reason?: string; at: number }>(
    `/api/market/v1/session/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  /** R23 G1: the catalogue row for display facts (price tick); a recognised venue refusal comes back as a 200 `{unavailable}`. */
  instrumentCatalogRow: (instrument: string, signal?: AbortSignal) => req<unknown>(
    `/api/market/v1/instrument/${encodeURIComponent(instrument)}?refusal=body`, signal ? { signal } : undefined),
  instrumentProvider: (instrument: string, signal?: AbortSignal) => req<{ providerId?: string }>(
    `/api/market/v1/instrument/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  equityInstrument: (instrument: string, signal?: AbortSignal) => req<EquityInstrumentResponse>(
    `/api/market/v1/instrument/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  /** R20-Q1: this account's PAPER book and the simulation's stated assumptions. */
  paperState: (instrument: string, signal?: AbortSignal) => req<PaperState>(
    `/api/paper-trading/state?instrument=${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  /** The reference a paper order would be simulated at now, or its refusal (thrown). */
  paperQuote: (instrument: string, side: "BUY" | "SELL", signal?: AbortSignal) => req<PaperQuote>(
    `/api/paper-trading/quote?instrument=${encodeURIComponent(instrument)}&side=${side}`, signal ? { signal } : undefined),
  /** Places a PAPER order: simulated by Trading Scene, never sent anywhere. */
  paperOrder: (body: PaperOrderRequest) => req<PaperOrderResult>("/api/paper-trading/orders",
    { method: "POST", body: JSON.stringify(body) }),
  traditionalInstrument: (instrument: string, signal?: AbortSignal) => req<TraditionalInstrumentResponse>(
    `/api/market/v1/instrument/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  derivative: (instrument: string, signal?: AbortSignal) => req<DerivativeSnapshotResponse>(
    `/api/market/v1/derivatives/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  derivativeFunding: (instrument: string, from: number, to: number, signal?: AbortSignal) => req<{
    observations: Array<{ rate: number; intervalMs: number; fundingAt: number }> }>(
    `/api/market/v1/funding/${encodeURIComponent(instrument)}?from=${from}&to=${to}`,
    signal ? { signal } : undefined),
  compareDerivatives: (base: string, type: "perpetual" | "future", signal?: AbortSignal) =>
    req<DerivativeCompareResponse>(`/api/market/v1/compare?base=${encodeURIComponent(base)}&type=${type}`,
      signal ? { signal } : undefined),
  /** R23 C3: asset-level reference facts for a crypto spot listing (422 when no verified identity). */
  analysisCrypto: (instrument: string, signal?: AbortSignal) => req<import("./analysis/types").CryptoAnalysis>(
    `/api/market/v1/analysis/crypto/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined).then(hydratePanels),
  /** R25: which reference identity a listing has (the server's curated mapping; no upstream read). */
  analysisIdentity: (instrument: string, signal?: AbortSignal) => req<{
    instrumentId: string;
    crypto: { ok: true; entryId: string; entryName: string } | { ok: false; code: string; reason: string };
    /** U.S. stock: the SEC registrant's name (null for other markets; absent on an older server). */
    equity?: { ok: true; name: string } | { ok: false; code: string; reason: string } | null;
  }>(`/api/market/v1/analysis/identity/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  /** R25: on-chain Network / Ownership panels for a verified crypto asset (422 when no free source covers it). */
  analysisOnchain: (kind: "network" | "ownership" | "social", instrument: string, signal?: AbortSignal) =>
    req<import("./analysis/types").OnchainAnalysis>(
      `/api/market/v1/analysis/${kind}/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined).then(hydratePanels),
  /** R25: news — GDELT article index (crypto) or the company's own SEC filings (U.S. stock). */
  analysisNews: (instrument: string, signal?: AbortSignal, opts: { view?: "headlines"; offset?: number; limit?: number; scope?: "all" } = {}) => {
    const qs = new URLSearchParams();
    if (opts.view) qs.set("view", opts.view);
    if (opts.scope) qs.set("scope", opts.scope);
    if (opts.offset) qs.set("offset", String(opts.offset));
    if (opts.limit) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    return req<import("./analysis/types").NewsAnalysis>(
      `/api/market/v1/analysis/news/${encodeURIComponent(instrument)}${q ? `?${q}` : ""}`, signal ? { signal } : undefined);
  },
  /** R25: open-interest / funding / liquidation history per venue for a verified underlying. */
  analysisDerivativesHistory: (instrument: string, signal?: AbortSignal) =>
    req<import("./analysis/types").DerivativesHistory>(
      `/api/market/v1/analysis/derivatives/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined).then(hydratePanels),
  /** R23 C3: SEC filing overview for a U.S. stock listing (422 when the registrant is not confirmed). */
  analysisFilings: (instrument: string, signal?: AbortSignal) => req<import("./analysis/types").FilingsAnalysis>(
    `/api/market/v1/analysis/filings/${encodeURIComponent(instrument)}`, signal ? { signal } : undefined),
  /** A stock's corporate actions between two dates (YYYY-MM-DD), from its equity provider. */
  corporateActions: (instrument: string, start: string, end: string, signal?: AbortSignal) => req<{
    actions: Array<{ type: "split" | "dividend" | "symbol_change" | "merger"; exDate: string; splitRatio?: number }> }>(
    `/api/market/v1/corporate-actions/${encodeURIComponent(instrument)}?start=${start}&end=${end}`,
    signal ? { signal } : undefined),
  /**
   * Candles in the COMPACT wire format.
   *
   * Measured on the chart's default 10,000-bar 15m request
   * (`platform/backend/scripts/bench_candles.ts`): 2,487,844 -> 674,250 bytes
   * (249 -> 67 per bar) and 11.1 -> 4.2 ms to `JSON.parse`. That parse is on
   * the main thread before anything can be drawn, and it happens again on every
   * symbol and timeframe switch.
   */
  candles: (symbol: string, interval: Resolution, limit = 1000, signal?: AbortSignal,
    /** OWNER17 CH-01: a stock/ETF's series; raw when absent (and ignored by every other market). */
    adjustment: EquityAdjustment = "raw") =>
    req<CompactCandles>(
      symbol.toLowerCase().startsWith("instrument:v1:")
        ? `/api/market/v1/candles/${encodeURIComponent(symbol)}?interval=${interval}&limit=${limit}&format=compact&session=regular&adjustment=${adjustment}${canonicalCandleSemantics(symbol)}`
        : `/api/symbols/${encodeURIComponent(symbol)}/candles?interval=${interval}&limit=${limit}&format=compact`,
      signal ? { signal } : undefined
    ).then(expandCompact),

  /**
   * The same-origin watchlist seed: last price and the price 24h ago, from
   * Binance's public ticker through the backend's market-data host. Read once
   * per watchlist change so the rows are populated before — or without — the
   * browser's own market stream.
   */
  tickers: (symbols: readonly string[], signal?: AbortSignal) =>
    req<Ticker24h[] | { rows: Ticker24h[]; unavailable: { kind: string; reason: string } }>(
      `/api/symbols/tickers?symbols=${encodeURIComponent(symbols.join(","))}&refusal=body`,
      signal ? { signal } : undefined
    ).then((body) => {
      /*
       * R22-01: a recognised provider refusal (Binance refusing this location)
       * arrives as a 200 with its typed reason, so an expected answer is not a
       * red network error on every page load. It is still a refusal to every
       * caller: the same `ApiError(422, reason)` the typed 422 produced.
       */
      if (Array.isArray(body)) return body;
      throw new ApiError(422, body.unavailable.reason, { code: body.unavailable.kind });
    }),
  marketTickers: (instruments: readonly string[], signal?: AbortSignal) =>
    req<MarketTickerResponse>(
      `/api/market/v1/tickers?instruments=${encodeURIComponent(instruments.join(","))}`,
      signal ? { signal } : undefined
    ),
  marketStream: (instrument: string, kind: "ticker" | "candle", interval = "1m", signal?: AbortSignal) =>
    req<MarketStreamConfig>(
      `/api/market/v1/stream/${encodeURIComponent(instrument)}?kind=${kind}&interval=${encodeURIComponent(interval)}`,
      signal ? { signal } : undefined
    ),
  /** The verbose shape, for consumers that need quoteVolume or tradeCount. */
  candlesVerbose: (symbol: string, interval: Resolution, limit = 1000, signal?: AbortSignal) =>
    req<Candle[]>(
      `/api/symbols/${encodeURIComponent(symbol)}/candles?interval=${interval}&limit=${limit}`,
      signal ? { signal } : undefined
    ),
  marketTrades: (symbol: string, fromMs: number, toMs: number, limit = 10_000, signal?: AbortSignal) =>
    req<MarketTrade[]>(
      `/api/data/trades?symbol=${encodeURIComponent(symbol)}&from=${fromMs}&to=${toMs}&limit=${limit}`,
      signal ? { signal } : undefined
    ),
  /** Candles covering an explicit window — used to frame a backtest's own range. */
  candlesRange: (
    symbol: string, interval: Resolution, fromMs: number, toMs: number,
    limit = 200000, signal?: AbortSignal, purpose: "chart" | "backtest" = "chart",
    adjustment: EquityAdjustment = "raw",
  ) =>
    req<CompactCandles>(
      symbol.toLowerCase().startsWith("instrument:v1:")
        ? `/api/market/v1/candles/${encodeURIComponent(symbol)}?interval=${interval}&from=${fromMs}&to=${toMs}&limit=${limit}&format=compact&session=regular&adjustment=${adjustment}${canonicalCandleSemantics(symbol, purpose)}`
        : `/api/symbols/${encodeURIComponent(symbol)}/candles?interval=${interval}&from=${fromMs}&to=${toMs}&limit=${limit}&format=compact`,
      signal ? { signal } : undefined
    ).then(expandCompact),
  /**
   * Store what a resolution is folded FROM.
   *
   * A derived resolution has nothing of its own to fetch, so the server
   * backfills its source and names both in the reply. The caller passes the
   * resolution it is on; the translation belongs on the side that owns the
   * candle store.
   */
  backfill: (
    symbol: string, interval: Resolution, start: string, end: string,
    signal?: AbortSignal,
  ) => req<{ fetched: number; interval: Resolution; source: Interval }>(
    "/api/data/backfill",
    { method: "POST", body: JSON.stringify({ symbol, interval, start, end }), ...(signal ? { signal } : {}) },
  ),

  // strategies + configs
  listStrategies: () => req<Strategy[]>("/api/strategies"),
  listConfigs: (key: string) => req<StrategyConfig[]>(`/api/strategies/${key}/configs`),
  createConfig: (key: string, body: Partial<StrategyConfig>) =>
    req<StrategyConfig>(`/api/strategies/${key}/configs`, { method: "POST", body: JSON.stringify(body) }),
  updateConfig: (id: string, body: Partial<StrategyConfig>) =>
    req<StrategyConfig>(`/api/configs/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteConfig: (id: string) => req<void>(`/api/configs/${id}`, { method: "DELETE" }),

  // local optimizer winners
  optimizerBest: (symbol: string, rank = 1, strategy = "ma_rr_v9", timeframe: Interval = "15m") =>
    // RESFIN-01: an exact market id (Coinbase, Kraken, Alpaca, OANDA) keeps its spelling; a Binance ticker is upper-cased.
    req<OptimizerBest>(`/api/optimizer/best/${encodeURIComponent(/^instrument:v1:/i.test(symbol) ? symbol : symbol.toUpperCase())}?rank=${rank}&strategy=${strategy}&timeframe=${timeframe}`),
  /** Simulated fills for a `paper` deployment. 409 when it is not one. */
  paperResult: (deploymentId: string) =>
    req<PaperResult>(`/api/deployments/${deploymentId}/paper`),

  // operator console
  opsStatus: () => req<OpsStatus>(`/api/ops/status`),
  strategyRunnerStatus: () => req<StrategyRunnerStatus>(`/api/ops/runner`),
  opsUnresolvedIntents: () => req<UnresolvedIntents>(`/api/ops/unresolved-intents`),
  /*
   * OD-2: Platform halt/resume/limits are confirmed by step-up. The credential
   * (`{code}` or, for a halt with two-factor off, `{password}`) is sent once and
   * never kept; a recent code's grant cookie stands in for it at the grant tier.
   */
  opsHalt: (reason: string, credential?: BotCredential) =>
    req<{ halted: true; reason: string }>(`/api/ops/halt`, {
      method: "POST",
      body: JSON.stringify({ confirmation: "HALT_TRADING", reason, ...(credential ? { credential } : {}) }),
    }),
  opsResume: (credential?: BotCredential) =>
    req<{ halted: false; previousReason?: string | null; note?: string }>(`/api/ops/resume`, {
      method: "POST",
      body: JSON.stringify({ confirmation: "RESUME_TRADING", ...(credential ? { credential } : {}) }),
    }),
  opsSetRiskLimits: (patch: Record<string, number | null>, credential?: BotCredential) =>
    req<OpsStatus["risk"]>(`/api/ops/risk-limits`, {
      method: "PATCH",
      body: JSON.stringify({ ...patch, ...(credential ? { credential } : {}) }),
    }),

  // Manual Binance Spot commands (platform session -> HMAC service channel -> bot).
  /**
   * Advisory account context for the ticket. Bound to one symbol and one
   * account, and read-only: the execution Bot re-derives everything at
   * submission, so this can inform a human but never widen what executes.
   */
  manualAccountState: (symbol: string, accountId: string) => req<ManualAccountStateView>(
    `/api/manual-trading/account-state?symbol=${encodeURIComponent(symbol)}`
    + `&accountId=${encodeURIComponent(accountId)}`),
  manualState: (symbol?: string) => req<ManualTradingState>(
    `/api/manual-trading/state${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ""}`),
  submitManualOrder: (body: Record<string, unknown>) => req<ManualOrder>(
    "/api/manual-trading/orders", { method: "POST", body: JSON.stringify(body) }),
  cancelManualOrder: (id: string, body: Record<string, unknown>) => req<ManualOrder>(
    `/api/manual-trading/orders/${id}/cancel`, { method: "POST", body: JSON.stringify(body) }),
  updateManualProtection: (id: string, body: Record<string, unknown>) => req<ManualPosition>(
    `/api/manual-trading/positions/${id}/protection`, { method: "PATCH", body: JSON.stringify(body) }),
  manualOrderTimeline: (id: string) => req<TradingTimeline>(
    `/api/trading-timeline/manual-orders/${encodeURIComponent(id)}`),
  deploymentTimeline: (id: string, limit = 50) => req<TradingTimeline>(
    `/api/trading-timeline/deployments/${encodeURIComponent(id)}?limit=${limit}`),
  botSummary: () => req<BotSummary>("/api/bot/summary"),
  botList: () => req<BotViewBot[]>("/api/bot/bots"),
  botTrades: (query: {
    status: "active" | "closed"; botId?: string; page: number; pageSize?: number;
    /** Sent only when given: an older Bot without `tradeArchive.v1` refuses the parameter. */
    archived?: BotArchivedFilter;
  }) => {
    const params = new URLSearchParams({ status: query.status, page: String(query.page) });
    if (query.botId) params.set("botId", query.botId);
    if (query.pageSize) params.set("pageSize", String(query.pageSize));
    if (query.archived) params.set("archived", query.archived);
    return req<BotTradesPage>(`/api/bot/trades?${params.toString()}`);
  },
  journal: (query: {
    from: string; to: string; source?: JournalSource | ""; symbol?: string;
    deploymentId?: string; strategyId?: string; period: "day" | "week" | "month";
    page: number; limit?: number;
  }) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== "" && value !== undefined) params.set(key, String(value));
    }
    return req<JournalResponse>(`/api/journal?${params.toString()}`);
  },
  tradingOverlays: (query: {
    symbol: string; from: number; to: number; replayCutoff?: number;
    limit?: number; scope?: "all" | "historical" | "current";
  }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value));
    }
    return req<TradingOverlayResponse>(`/api/trading-overlays?${params.toString()}`, { signal });
  },

  /** Every tree the backend can actually reach, from its own registry. */
  optimizerTrees: () => req<{ root: string; trees: OptimizerTree[] }>(`/api/optimizer/trees`),
  optimizerLeaderboardByTree: (tree: string) =>
    req<OptimizerLeaderboard>(`/api/optimizer/leaderboard?tree=${encodeURIComponent(tree)}`),

  // backtests
  listBacktests: (symbol?: string) =>
    req<Backtest[]>(`/api/backtests${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ""}`),
  /**
   * R25 perf: the same list with `equityCurve: null` on every row — for lists
   * that never draw a curve (the Research and Stress run lists, which re-read it
   * every 2.5 s while a run is pending). One run's curve: `getBacktest(id)`.
   */
  listBacktestSummaries: (symbol?: string) =>
    req<Backtest[]>(`/api/backtests?view=summary${symbol ? `&symbol=${encodeURIComponent(symbol)}` : ""}`),
  getBacktest: (id: string) => req<Backtest>(`/api/backtests/${id}`),
  getBacktestTrades: (id: string) => req<Trade[]>(`/api/backtests/${id}/trades`),
  /** 204 when deleted; a 409 carries the sentence (running, or a stress window). */
  deleteBacktest: (id: string) => req<void>(`/api/backtests/${id}`, { method: "DELETE" }),
  createBacktest: (body: {
    strategyKey: string; configId?: string; symbol: string; timeframe: Interval;
    startTime: string; endTime: string; params?: StrategyParams;
    initialCapital?: number; commissionPct?: number; slippageTicks?: number;
    holdoutFraction?: number;
  }) => req<Backtest>("/api/backtests", { method: "POST", body: JSON.stringify(body) }),

  /*
   * Stress-regime analysis.
   *
   * Discovery is its own call on purpose: a user can ask "when was BTC at its
   * worst?" without naming a strategy, and that independence is what makes the
   * subsequent analysis mean anything. The run route discovers the same
   * windows and queues one ordinary backtest per window.
   */
  stressWindows: (body: StressDiscoveryRequest) =>
    req<{
      windows: StressWindow[]; discovery: StressDiscovery; epistemicNote: string;
      /** The searched period, thinned for a chart. Absent from an older server. */
      path?: StressBenchmarkPath;
    }>("/api/stress/windows", { method: "POST", body: JSON.stringify(body) }),
  createStressRun: (body: StressDiscoveryRequest & {
    strategyKey: string; configId?: string; symbol: string; timeframe: Interval;
    params?: StrategyParams; initialCapital?: number;
    commissionPct?: number; slippageTicks?: number;
    /** The finished run these settings were copied from — provenance, never discovery. */
    sourceBacktestId?: string;
  }) => req<StressRun>("/api/stress/runs", { method: "POST", body: JSON.stringify(body) }),
  listStressRuns: () => req<StressRun[]>("/api/stress/runs"),
  /** R20-03: delete one's own ended analysis with its windows (204; 409 while it runs; 404 for anyone else's). */
  deleteStressRun: (id: string) => req<void>(`/api/stress/runs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getStressRun: (id: string) =>
    req<StressRunDetail>(`/api/stress/runs/${encodeURIComponent(id)}`),
  /** The benchmark over the period a run searched — read once per opened run, not polled. */
  getStressBenchmark: (id: string) =>
    req<{ symbol: string; interval: Interval; path: StressBenchmarkPath }>(
      `/api/stress/runs/${encodeURIComponent(id)}/benchmark`),

  // chart layouts (server-persisted workspaces)
  listLayouts: () => req<ServerLayout[]>("/api/layouts"),
  getLayout: (id: string) => req<ServerLayout>(`/api/layouts/${id}`),
  upsertLayout: (body: {
    name: string; symbol: string; timeframe: Resolution; bars: number;
    strategyKey: string; params: StrategyParams; properties: unknown;
    movingAverages?: { type: MaType; length: number; visible: boolean }[];
    workspace?: unknown;
    /** R23 S4: refuse a taken name (409) rather than update that layout. */
    createOnly?: boolean;
  }) => req<ServerLayout>("/api/layouts", { method: "POST", body: JSON.stringify(body) }),
  updateLayout: (id: string, body: Partial<{
    name: string; symbol: string; timeframe: Resolution; bars: number;
    strategyKey: string; params: StrategyParams; properties: unknown;
    movingAverages: { type: MaType; length: number; visible: boolean }[];
  }>) => req<ServerLayout>(`/api/layouts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteLayout: (id: string) => req<void>(`/api/layouts/${id}`, { method: "DELETE" }),
  syncDeploymentLayouts: () =>
    req<{ synced: string[]; count: number }>("/api/layouts/sync-deployments", { method: "POST" }),

  // pine editor
  listPineScripts: () => req<PineScript[]>("/api/pine"),
  getPineScript: (id: string) => req<PineScript>(`/api/pine/${id}`),
  savePineScript: (name: string, source: string) =>
    req<PineScript>("/api/pine", { method: "POST", body: JSON.stringify({ name, source }) }),
  updatePineScript: (id: string, body: { name?: string; source?: string }) =>
    req<PineScript>(`/api/pine/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deletePineScript: (id: string) => req<void>(`/api/pine/${id}`, { method: "DELETE" }),
  compilePine: (source: string, signal?: AbortSignal) =>
    req<{ ok: boolean; meta: PineMeta; errors: PineCompileError[] }>(
      "/api/pine/compile", { method: "POST", body: JSON.stringify({ source }), signal }
    ),
  runPine: (body: {
    source: string; symbol: string; timeframe: Resolution;
    startTime?: string; endTime?: string;
    params?: Record<string, number | string | boolean>;
    initialCapital?: number; commissionPct?: number; slippageTicks?: number;
    qtyCash?: number; qtyPctEquity?: number; fillOnBarClose?: boolean;
    /** OWNER17 CH-01: a stock/ETF chart's series, so an indicator reads the bars the chart draws. */
    adjustment?: EquityAdjustment;
  }, signal?: AbortSignal) => req<PineRunResult>("/api/pine/run", {
    method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}),
  }),

  // deployments + alerts
  listDeployments: () => req<Deployment[]>("/api/deployments"),
  getDeployment: (id: string) => req<Deployment>(`/api/deployments/${id}`),
  /** OWNER17 SH-01 B1: the installation owner takes an ownerless (pre-account) automation as theirs. */
  claimDeployment: (id: string) => req<Deployment>(`/api/deployments/${id}/claim`, { method: "POST" }),
  claimLegacyDeployments: () => req<{ claimed: string[] }>("/api/deployments/claim-legacy", { method: "POST" }),
  createDeployment: (body: {
    strategyKey: string; configId?: string; symbol: string; timeframe: Interval;
    params?: StrategyParams; delivery: DeliveryMode; webhookUrl?: string;
    secret?: string; botUuid?: string; buyQuoteQty?: number;
  }) => req<Deployment>("/api/deployments", { method: "POST", body: JSON.stringify(body) }),
  updateDeployment: (id: string, body: Partial<{
    delivery: DeliveryMode; webhookUrl: string; secret: string;
    botUuid: string; buyQuoteQty: number;
  }>) => req<Deployment>(`/api/deployments/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  pauseDeployment: (id: string) => req<Deployment>(`/api/deployments/${id}/pause`, { method: "POST" }),
  deleteDeployment: (id: string) => req<void>(`/api/deployments/${id}`, { method: "DELETE" }),
  deploymentAlerts: (id: string, limit = 50) => req<Alert[]>(`/api/deployments/${id}/alerts?limit=${limit}`),
  listAlerts: (limit = 100) => req<Alert[]>(`/api/alerts?limit=${limit}`),

  // moving-average alerts (server-side watcher + Web Push to the phone)
  listMaAlerts: (opts: { symbol?: string; timeframe?: Interval } = {}) => {
    const q = new URLSearchParams();
    if (opts.symbol) q.set("symbol", opts.symbol);
    if (opts.timeframe) q.set("timeframe", opts.timeframe);
    const qs = q.toString();
    return req<MaAlert[]>(`/api/ma-alerts${qs ? `?${qs}` : ""}`);
  },
  maAlertOptions: () => req<MaAlertOptions>("/api/ma-alerts/options"),
  createMaAlert: (body: {
    symbol: string; timeframe: Interval;
    conditionKind?: ConditionKind;
    fibDeviation?: number; fibDepth?: number; fibReverse?: boolean; fibLevel?: number;
    msbZigzagLength?: number; msbFibFactor?: number; obZone?: ObZone;
    lsLength?: number; lsArea?: "wick" | "full"; lsSide?: "high" | "low" | "either";
    srSide?: SrSide;
    pivotType?: PivotType;
    levelName?: string;
    anchor?: string;
    rsiLength?: number; rsiLevel?: number; rsiMaLength?: number;
    macdFast?: number; macdSlow?: number; macdSignal?: number;
    stPeriod?: number; stMultiplier?: number; stAtrMethod?: StAtrMethod;
    /** `RsiTarget` or `MacdTarget`, depending on `conditionKind`. */
    target?: RsiTarget | MacdTarget;
    /**
     * Trend gates, accepted on every family. Send the `filter*` flag to enable
     * one with its defaults; omit them entirely to arm an ungated alert.
     */
    filterRsi?: boolean;
    filterRsiLength?: number; filterRsiLevel?: number; filterRsiSide?: FilterSide;
    filterMa?: boolean;
    filterMaType?: MaType; filterMaLength?: number; filterMaSide?: FilterSide;
    filterSt?: boolean;
    filterStPeriod?: number; filterStMultiplier?: number;
    filterStAtrMethod?: StAtrMethod; filterStSide?: FilterSide;
    maType?: MaType; maLength?: number; mode?: MaAlertMode;
    ma2Type?: MaType; ma2Length?: number;
    bbLength?: number; bbMult?: number; bbBand?: BollingerBand; bbMaType?: MaType;
    stochKLength?: number; stochKSmooth?: number; stochDSmooth?: number;
    stochLevel?: number;
    adxDiLength?: number; adxSmoothing?: number; adxLevel?: number;
    targetPrice?: number; priceDirection?: PriceDirection;
    frequency?: AlertFrequency;
    nearMinPct?: number; nearMaxPct?: number;
    cooldownMin?: number; note?: string | null;
    /* The route defaults this to true; sending false creates a paused alert. */
    enabled?: boolean;
  }) => req<MaAlert>("/api/ma-alerts", { method: "POST", body: JSON.stringify(body) }),
  createPatternAlert: (body: {
    symbol: string; timeframe: Interval; patternId: string;
  }) => req<Record<string, unknown>>("/api/ma-alerts", {
    method: "POST", body: JSON.stringify({
      ...body, conditionKind: "candlestick_pattern", frequency: "once_per_bar_close",
    }),
  }),
  updateMaAlert: (id: string, body: MaAlertUpdate) =>
    req<MaAlert>(`/api/ma-alerts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteMaAlert: (id: string) => req<void>(`/api/ma-alerts/${id}`, { method: "DELETE" }),
  /**
   * Apply one patch to many alerts.
   *
   * Every selected alert is PLANNED server-side before any is written, so a
   * refusal leaves all of them untouched — the caller never has to work out
   * which half landed. `filters` replaces each alert's gates outright.
   */
  bulkEditMaAlerts: (ids: string[], patch: MaAlertUpdate) =>
    req<{ updated: MaAlert[]; missingIds: string[] }>("/api/ma-alerts/bulk-edit", {
      method: "POST", body: JSON.stringify({ ids, patch }),
    }),
  bulkMaAlerts: (action: BulkAlertAction, ids: string[]) =>
    req<BulkAlertResult>("/api/ma-alerts/bulk", {
      method: "POST", body: JSON.stringify({ action, ids }),
    }),
  /**
   * Delivered alert events, optionally scoped to one chart.
   *
   * Pass both `symbol` and `timeframe` or neither: a symbol alone would return
   * a 1h alert's events to a 1m chart. Scoping matters for the chart's marks —
   * unscoped, this is the newest N across every alert on the account, so busy
   * alerts elsewhere hide this chart's and the absence of a mark stops meaning
   * anything.
   */
  maAlertEvents: (limit = 100, scope?: { symbol: string; timeframe: string }) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (scope) {
      query.set("symbol", scope.symbol);
      query.set("timeframe", scope.timeframe);
    }
    return req<MaAlertEvent[]>(`/api/ma-alerts/events?${query.toString()}`);
  },

  // watchlists (server-side, so the same lists appear on the phone)
  // chart state (drawings and applied studies, so a second device sees them)
  getChartDrawings: (symbol: string) =>
    req<StoredDrawingState>(`/api/chart-state/drawings/${encodeURIComponent(symbol)}`),
  putChartDrawings: (symbol: string, drawings: unknown[], baseVersion: number) =>
    reqAcceptingConflict<StoredDrawingState>(
      `/api/chart-state/drawings/${encodeURIComponent(symbol)}`, { drawings, baseVersion }),
  getChartPaneStudies: (scope: string) =>
    req<StoredPaneState>(`/api/chart-state/panes/${encodeURIComponent(scope)}`),
  /**
   * Write one pane's studies. An OMITTED half is left as the server has it.
   *
   * The two halves are owned by two different hooks, and a writer that has
   * nothing to say about the other must not erase it — sending `pine: []` from
   * the native hook is precisely how a pane's Pine studies got deleted.
   */
  putChartPaneStudies: (
    scope: string,
    body: { pine?: unknown[]; native?: unknown[]; baseVersion: number }
  ) =>
    reqAcceptingConflict<StoredPaneState>(
      `/api/chart-state/panes/${encodeURIComponent(scope)}`, body),
  listChartPanes: () => req<StoredPaneState[]>("/api/chart-state/panes"),
  /** JOURNEYS-C: the chart symbol this account last opened (null: never chose one). */
  getChartSymbol: () => req<{ symbol: string | null }>("/api/chart-state/symbol"),
  putChartSymbol: (symbol: string) =>
    req<{ symbol: string }>("/api/chart-state/symbol", { method: "PUT", body: JSON.stringify({ symbol }) }),

  listWatchlists: () => req<ServerWatchlist[]>("/api/watchlists"),
  upsertWatchlist: (body: { name: string; symbols: string[]; position?: number }) =>
    req<ServerWatchlist>("/api/watchlists", { method: "POST", body: JSON.stringify(body) }),
  updateWatchlist: (id: string, body: Partial<{ name: string; symbols: string[]; position: number }>) =>
    req<ServerWatchlist>(`/api/watchlists/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteWatchlist: (id: string) => req<void>(`/api/watchlists/${id}`, { method: "DELETE" }),

  // Web Push registration
  vapidKey: () => req<{ publicKey: string; devices: number }>("/api/push/vapid"),
  /** `refresh`: the page's own heartbeat, which never takes another account's device. */
  subscribePush: (sub: PushSubscriptionJSON, refresh = false) =>
    req<{ id: string; devices: number }>("/api/push/subscribe", {
      method: "POST", body: JSON.stringify(refresh ? { ...sub, refresh: true } : sub),
    }),
  unsubscribePush: (endpoint: string) =>
    req<{ ok: boolean; devices: number }>("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }) }),
  testPush: () =>
    req<{ sent: number; pruned: number; failed: number }>("/api/push/test", { method: "POST" }),

  // Bot execution notifications (P-81, admin only)
  botNotifications: () => req<BotNotificationStatus>("/api/bot/notifications"),
  setBotNotifications: (enabled: boolean) =>
    req<{ enabled: boolean; devices: number }>("/api/bot/notifications",
      { method: "PUT", body: JSON.stringify({ enabled }) }),
};

/** P-81: whether the Bot can feed confirmed executions, and this admin's opt-in. */
export interface BotNotificationStatus {
  featureEnabled: boolean;
  botFeed: "yes" | "no" | "unreachable" | "not_configured";
  enabled: boolean;
  devices: number;
  recent: Array<{
    eventId: string; side: "BUY" | "SELL"; symbol: string;
    environment: "DRY_RUN" | "TESTNET" | "MAINNET" | "UNKNOWN";
    executedBaseQty: number; averagePrice: number; source: string; orderComplete: boolean;
    executedAt: string; notified: string | null;
  }>;
}

export type { BacktestStatus };

/**
 * SAFE-01 (X-01, X-03). Which strategies the live runner can run — read from
 * the server, which derives it from the runner's own strategy map — and
 * activation that can carry a step-up credential. A live-delivery activation
 * answers `step_up_required` (or another step-up code) until confirmed; paper
 * and log-only activation never ask.
 */
/** R26 M-1: the owning account's attestation for a third-party / custom automation receiver. */
export interface ShariahAttestationState {
  receiver: "internal" | "first_party" | "third_party";
  required: boolean;
  statementVersion: string;
  statement: string;
  current: boolean;
  staleBecause: string | null;
  attestation: { attestedAt: string; revokedAt: string | null } | null;
}

export const automationApi = {
  automatableStrategies: () => req<{ keys: string[] }>("/api/deployments/automatable-strategies"),
  shariahAttestation: (id: string) => req<ShariahAttestationState>(`/api/deployments/${id}/shariah-attestation`),
  attest: (id: string, statementVersion: string, credential?: BotCredential) =>
    req<{ current: boolean }>(`/api/deployments/${id}/shariah-attestation`,
      { method: "POST", body: JSON.stringify({ confirm: true, statementVersion, ...(credential ? { credential } : {}) }) }),
  revokeAttestation: (id: string) =>
    req<{ revoked: number }>(`/api/deployments/${id}/shariah-attestation`, { method: "DELETE" }),
  activate: (id: string, acknowledgedRevision: string, credential?: BotCredential) =>
    req<Deployment>(`/api/deployments/${id}/activate`,
      { method: "POST", body: JSON.stringify({ acknowledgedRevision, ...(credential ? { credential } : {}) }) }),
};

// ── AI connections (MCP-01): Profile → Connected applications ─────────────

/** One AI connection. The token itself is never listed; it is shown once, at creation. */
export interface AiConnection {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  /** `ended`: signed out everywhere, password or role changed since it was made. */
  status: "active" | "expired" | "ended";
}

export interface AiConnectionCreated {
  connection: AiConnection;
  /** Shown once. Never stored by the browser. */
  token: string;
  /** For the connection commands: the local API, and the backend folder when it runs from a checkout. */
  connect: { url: string; backendDir: string | null };
}

export const aiConnectionsApi = {
  list: () => req<{ connections: AiConnection[] }>("/api/auth/ai-connections"),
  create: (name: string, access: "look" | "edit", credential?: BotCredential) =>
    req<AiConnectionCreated>("/api/auth/ai-connections",
      { method: "POST", body: JSON.stringify({ name, access, ...(credential ? { credential } : {}) }) }),
  rename: (id: string, name: string) =>
    req<{ ok: true }>(`/api/auth/ai-connections/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  revoke: (id: string) =>
    req<{ ok: true }>(`/api/auth/ai-connections/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// ── RES-01: Research — job lifecycle, "Find better settings", recipe gateway ──
// Appended (lib/api.ts is append-only for tickets). The backend routes are
// `backtests.ts` / `stress.ts` (cancel), `optimizerRuns.ts` and `researchGateway.ts`.

/** What the backtest reads add since migration 063. */
export interface JobFields {
  endReason?: "cancelled" | "interrupted" | null;
  cancelRequested?: boolean;
  heartbeatAt?: string | null;
  /** OWNER17:CMP-06: the name of the account's computer running it, when one is. */
  computeDevice?: string | null;
  /** OWNER17:CMP-06: why it has not started — waiting for one of the account's computers (hosted control only). */
  computeWaiting?: string | null;
  /** OWNER17:CMP-08: the stage the computer holding it last reported (preparing, sent, simulating, uploading). */
  computeStage?: string | null;
  /** OWNER17:CMP-08: how many times one of the account's computers took it; more than 1 = retried. */
  computeAttempts?: number;
}

export type OptimizationValue = number | boolean | string;
export interface OptimizationVaried { key: string; values: OptimizationValue[] }
export interface OptimizationRequest {
  /** A built-in strategy, or (PINEOPT-01) `pineScriptId` for one of the account's Pine strategies. */
  strategyKey?: string; pineScriptId?: string;
  symbol: string; timeframe: string; startTime: string; endTime: string;
  baseParams: StrategyParams; varied: OptimizationVaried[]; budget: number;
  objective?: OptimizationObjective;
  initialCapital?: number; commissionPct?: number; slippageTicks?: number; holdoutFraction?: number;
  /** Pine only: a cash order size for the search, over the script's own. */
  qtyCash?: number;
}
/** PINEOPT-01: a Pine search's script, its inputs (titles for the results) and the properties its runs use. */
export interface OptimizationPine {
  scriptId: string | null; revision: string | null; name: string | null;
  inputs: PineInputDef[]; labels: Record<string, string>;
  settings: { initialCapital?: number; commissionPct?: number; slippageTicks?: number; qtyCash?: number };
  effective: {
    initialCapital: number; commissionType: string; commissionValue: number; slippageTicks: number;
    qtyType: string; qtyValue: number; processOrdersOnClose: boolean;
  } | null;
}
/** What "better" means; every choice reads the in-sample part only. */
export type OptimizationMetric = "score" | "netPct" | "profitFactor";
export interface OptimizationObjective {
  metric?: OptimizationMetric; minTrades: number; ddWeight: number; maxDrawdownPct?: number | null;
}
/**
 * OWNER17:CMP-04 / ACCT-A: what an account's searches and backtests may cost —
 * one limit set on this server, the same for every account
 * (`backend/src/optimizer/searchLimits.ts`).
 */
export interface SearchLimits {
  combinations: number; variedSettings: number; valuesPerSetting: number;
  barsPerSetting: number; totalBars: number; candlesPerSetting: number; totalCandles: number;
  batchMarkets: number;
}
export interface OptimizationPreview {
  gridSize: number; total: number; sampled: boolean; seed: number | null; barsPerRun: number;
  feedBarsPerRun: number; feedBarsTotal: number; feeds: { symbol: string; interval: string; bars: number }[];
  budget: number; maxBudget: number; objectiveText: string;
  /** OWNER17:CMP-04: this account's limits, the ones the server checked (absent from older servers). */
  limits?: SearchLimits;
  /** The range every combination will run; the end is fixed at the last closed bar. */
  startTime?: string; endTime?: string;
  /** R20-03: the engine's split of that range (absent from older servers). */
  holdoutFraction?: number;
  segments?: Record<"inSample" | "outOfSample" | "holdout", { start: string; end: string }>;
  /** RESBT-01: the commission every setting is charged, and where the prices come from. */
  commissionPct?: number | null;
  dataSource?: { venueId: string; venueLabel: string; providerId: string; providerLabel: string; providerSymbol: string };
  pine?: OptimizationPine;
}
export interface OptimizationProgress {
  total: number; done: number; failed: number; cancelled: number; interrupted: number;
  running: number; waiting: number; finished: number;
}
export interface OptimizationRun {
  /** Null for a Pine search; `pine` names its script. */
  id: string; strategyId: number | null; pine?: OptimizationPine | null; symbol: string; timeframe: string; startTime: string; endTime: string;
  varied: OptimizationVaried[]; objective?: OptimizationObjective; objectiveText: string; budget: number; gridSize: number; total: number;
  sampled: boolean; seed: number | null; holdoutFraction: number;
  initialCapital: number; commissionPct: number; slippageTicks: number;
  status: "running" | "done" | "cancelled" | "error"; error: string | null; createdAt: string; finishedAt: string | null;
}
/** R25: a search's rank-1 setting as the list states it (absent from servers before R25). */
export interface OptimizationBest {
  backtestId: string; score: number | null; infinite: boolean;
  inSample: OptimizationRow["inSample"]; outOfSample: OptimizationRow["outOfSample"];
}
export interface OptimizationRow {
  rank: number | null; backtestId: string; settings: Record<string, OptimizationValue>;
  inSample: { netPct: number | null; worstDropPct: number | null; trades: number | null; profitFactor: number | null };
  outOfSample: { netPct: number | null; trades: number | null };
  score: number | null; infinite: boolean; unscored: string | null; fewTrades: boolean;
}
/** The immutable inputs a search recorded when it was created (backend `optimizer/nativeInputs.ts`). */
export interface OptimizationInputs {
  version: string;
  engine: { version: string; fingerprint: string };
  dataset: {
    provider: string; symbol: string; timeframe: string;
    requested: { startMs: number; endMs: number }; startMs: number; endMs: number; holdoutFraction: number;
    inSample: { startMs: number; endMs: number }; outOfSample: { startMs: number; endMs: number };
  };
  config: {
    strategyKey: string; pine?: { scriptId?: string; settings?: OptimizationPine["settings"] };
    baseParams: StrategyParams; seed: number | null; varied: OptimizationVaried[];
    budget: number; objective: OptimizationObjective; initialCapital: number; commissionPct: number; slippageTicks: number;
  };
  configDigest: string;
}
export interface OptimizationDetail {
  run: OptimizationRun; progress: OptimizationProgress; caution: string; rows: OptimizationRow[];
  inputs?: OptimizationInputs | null;
  /** Whether every finished combination simulated the same candles. */
  dataset?: { fingerprint: string | null; consistent: boolean; recorded: number; warning: string | null };
  engine?: { recorded: string | null; consistent: boolean; refused: number; warning: string | null };
  applied?: {
    covered: { startMs: number; endMs: number } | null;
    split: Record<"inSample" | "outOfSample" | "holdout", { startMs: number; endMs: number }> | null;
  } | null;
  holdout?: { backtestId: string; netPct: number | null; trades: number | null } | null;
  /** OWNER17:CMP-08: stage, last update, measured rate, computers (absent from older servers). */
  activity?: SearchActivity;
}

export type ResearchRecipeKind = "search" | "walk-forward" | "holdout" | "replay";
export interface ResearchRecipe {
  treeId: string; strategy: string; timeframe: string; label: string; status: string; note: string | null;
  symbols: string[];
  /**
   * `split` (search): from it on is the out-of-sample check. `selectedFrom` (CMP-01b, holdout/replay): the
   * reverse — from it on is where the saved settings were chosen (in-sample); only before it is out-of-sample.
   */
  dates: { start: string | null; split: string | null; end: string | null; selectedFrom?: string | null };
  costs: { initialCapital: number | null; commissionPct: number | null; slippageTicks: number | null };
  effort: { quick: number; standard: number; thorough: number }; budgetUnit: string; earlierSettings: number | null;
  /** CMP-01 (absent from older servers, which listed searches only). */
  kind?: ResearchRecipeKind; origin?: "built-in" | "custom";
  ownBudget?: number | null; folds?: string[]; topN?: number | null;
  defaultWorkers?: number | null; takesMarkets?: boolean;
  /** CMP-01b, holdout/replay: the saved Binance prices it reads here (null: not checked; absent: older server). */
  history?: ResearchSavedHistory | null;
  /** OWNER17:RES-02: "tree" = the installation owner's leaderboards; "run" = this account's own results. */
  resultsScope?: "tree" | "run";
  /** RES-02, holdout/replay for this account's own results: its own finished searches it can re-test. */
  retestsOwn?: { sourceTree: string; runs: ResearchOwnSearchRun[] } | null;
}
export interface ResearchOwnSearchRun { id: string; name: string | null; createdAt: string; symbols: string[] }
/** RES-02: metrics as a recipe wrote them (null: not reported). */
export interface ResearchRecipeMetrics {
  netPct: number | null; ddPct: number | null; winRate: number | null; trades: number | null; profitFactor: number | null;
}
/** RES-02: an account's own recipe results (backend `research/recipeResults.ts`). */
export interface ResearchRecipeResults {
  kind: string; provisional: boolean; readAt: string;
  /** Review L1: what this summary does not hold, in words (null/absent: everything the run wrote). */
  incomplete?: string | null;
  /** R25: why these results are partial (a stopped run: "Stopped at N of M evaluations…"); null/absent: the run ran to its end. */
  partial?: string | null;
  /** OWNER17:D1: computed on one of the account's own computers (its own Research service and data). */
  computedOn?: { where: "device"; deviceName: string } | null;
  /** `metrics` is in-sample; `outOfSample` the holdout after it and `full` the whole window, as the engine wrote them (null: none written). */
  search?: {
    symbol: string; score: number | null; metrics: ResearchRecipeMetrics;
    outOfSample?: ResearchRecipeMetrics | null; full?: ResearchRecipeMetrics | null; inputs: Record<string, unknown>;
  }[];
  folds?: {
    fold: string; symbol: string; skipped: string | null;
    train: { start: string | null; end: string | null; evaluations: number | null; valid: number | null } | null;
    test: { start: string | null; end: string | null } | null;
    /** R25: the fee the engine applied for this fold's market, % per side (absent/null: not written). */
    fee?: { appliedPct: number | null; basis: string | null } | null;
    rules: { rule: string; trainScore: number | null; train: ResearchRecipeMetrics; test: ResearchRecipeMetrics | null; inputs: Record<string, unknown> }[];
  }[];
  retests?: {
    symbol: string; skipped: string | null; retested: number; truncated: boolean;
    rows: { rank: number; inSample: { score: number | null; netPct: number | null; ddPct: number | null; trades: number | null }; retest: ResearchRecipeMetrics }[];
  }[];
}
export interface ResearchRecipeRunResults {
  id: string; scope: "tree" | "run"; state: string | null; results: ResearchRecipeResults | null;
  kind?: string; treeId?: string; name?: string | null; fromRun?: string | null; symbols?: string[];
}
/** CMP-01b: what a holdout or replay reads on this server — saved prices per symbol, never a download. */
export interface ResearchSavedHistory {
  source: string; interval: string; window: { start: string | null; end: string | null }; checkedAt: string;
  symbols: { symbol: string; bars: number; first: string | null; last: string | null }[];
  /** The server's refusal sentence for symbols with nothing saved; null when every symbol has saved prices. */
  missing: string | null;
}
export interface ResearchRecipeStrategy { key: string; name: string; recipes: ResearchRecipe[]; unavailable?: string }
export type ResearchComputerUse = "low" | "balanced" | "maximum";
/** CMP-01: the Research service's own worker counts for this computer (null: it states none). */
export interface ResearchResources { cpuCount: number; profiles: Record<ResearchComputerUse, number> }
/** CMP-01: other computers, as counts; never usable from here yet (`reason` says why). */
export interface ResearchHelpers {
  usableHere: false; reason: string; paired: number; online: number; working: number; workTypes: string[]; readAt: string | null;
}
export interface ResearchRecipeRun {
  id: string; name: string | null; treeId: string | null; createdAt: string; state: string;
  startedAt: string | null; endedAt: string | null; stopReason: string | null; symbolCount: number | null;
  /** CMP-01: as the Research service measured them (absent from older servers). */
  kind?: string; workers?: number | null;
  progress?: { completed: number | null; total: number | null };
  current?: { symbol: string | null; fold: string | null };
  /** RES-02: where its results went (absent from older servers: the leaderboards). */
  resultsScope?: "tree" | "run";
  /** OWNER17:D1: a run on one of the account's own computers — which computer, why it waits, how it ended (in words). */
  computer?: string | null; waiting?: string | null; note?: string | null;
  /** D1 recheck: when that computer last reported. */
  computerLastSeenAt?: string | null;
}
export interface ResearchRecipeStart {
  /** `effort`: a search's budget (required), or a walk-forward's smaller training budget (absent: the recipe's own). */
  treeId: string; symbols: string[]; effort?: "quick" | "standard" | "thorough";
  workers?: ResearchComputerUse; folds?: string[]; topN?: number;
  /** RES-02: the account's own finished search a holdout/replay re-tests. */
  fromRun?: string;
}

/** Can this server download Binance prices right now (backend `data/marketDataReach.ts`). */
export interface MarketDataReach {
  provider: "binance-spot"; label: string; host: string;
  state: "reachable" | "refused_here" | "unreachable";
  sentence: string | null; detail: string | null; checkedAt: string;
}

/** A venue's default taker fee, as the backend states it (`engine/marketSource.ts`). */
export interface VenueFeeDefault { venueId: string; takerPct: number; basis: string; source: string; checked: string }
export interface ResearchMarket { symbol: string; label: string; venueId: string; venueLabel: string; providerId: string }
/** RESBT-01: the markets the Backtest and Optimize forms offer, and the default for this server. */
export interface ResearchMarkets {
  binance: MarketDataReach;
  /** RESBT-02: per venue, where prices come from and how far back (absent from older servers). */
  sources?: Record<string, { providerLabel: string; history: string }>;
  suggestions: ResearchMarket[];
  defaultMarket: (ResearchMarket & { reason: string }) | null;
  fees: Record<string, VenueFeeDefault>;
}

export const researchApi = {
  /** Read by the Backtest and Optimize forms; reachable by an ordinary account. */
  marketDataSource: () => req<MarketDataReach>("/api/optimizer/runs/data-source"),
  /** RESBT-01: reachable markets, the default one on this server, and venue fees. */
  researchMarkets: () => req<ResearchMarkets>("/api/optimizer/runs/markets"),
  /** OWNER17:CMP-04 / ACCT-A: the search/backtest limits (one set for every account; no tier is named). */
  searchLimits: () => req<{ limits: SearchLimits }>("/api/optimizer/runs/limits"),
  cancelBacktest: (id: string) =>
    req<Backtest & JobFields>(`/api/backtests/${id}/cancel`, { method: "POST", body: "{}" }),
  cancelStressRun: (id: string) =>
    req<StressRun & { stopping: number }>(`/api/stress/runs/${id}/cancel`, { method: "POST", body: "{}" }),

  /** The strategies a search can run; reachable by an ordinary account (unlike `/api/strategies`). */
  optimizerStrategies: () =>
    req<{ strategies: { id: number; key: string; name: string }[] }>("/api/optimizer/runs/strategies"),
  previewOptimization: (body: OptimizationRequest) =>
    req<OptimizationPreview>("/api/optimizer/runs/preview", { method: "POST", body: JSON.stringify(body) }),
  createOptimization: (body: OptimizationRequest) =>
    req<{ run: OptimizationRun; progress: OptimizationProgress }>("/api/optimizer/runs", { method: "POST", body: JSON.stringify(body) }),
  listOptimizations: () =>
    req<{ runs: (OptimizationRun & { progress: OptimizationProgress; best?: OptimizationBest | null })[] }>("/api/optimizer/runs"),
  getOptimization: (id: string) => req<OptimizationDetail>(`/api/optimizer/runs/${id}`),
  cancelOptimization: (id: string) =>
    req<{ run: OptimizationRun; progress: OptimizationProgress; stopping: number }>(`/api/optimizer/runs/${id}/cancel`, { method: "POST", body: "{}" }),

  recipes: () => req<{
    controller: string | null; strategies: ResearchRecipeStrategy[];
    resources?: ResearchResources | null; helpers?: ResearchHelpers | null;
    /** OWNER17:D1: recipes run on the account's own computers (a hosted site): the sentence, and which computers offered them. */
    runsOn?: { sentence: string; computers: { name: string; reportedAt: string }[] | null };
  }>("/api/research/optimize/recipes"),
  recipeRuns: () => req<{ runs: ResearchRecipeRun[] }>("/api/research/optimize/runs"),
  startRecipe: (body: ResearchRecipeStart) =>
    req<{
      run: { id: string; state: string; startedAt: string | null }; queued: boolean; evaluationBudget: number | null;
      workers: { requested: string | number; effective: number; clamped: boolean } | null;
    }>(
      "/api/research/optimize/runs", { method: "POST", body: JSON.stringify(body) }),
  /** RES-02: the account's own results of one recipe run. */
  recipeResults: (id: string) => req<ResearchRecipeRunResults>(`/api/research/optimize/runs/${id}/results`),
  stopRecipe: (id: string) =>
    req<{ id: string; state: string; stopReason: string | null }>(`/api/research/optimize/runs/${id}/stop`, { method: "POST", body: "{}" }),

  /** OWNER17:CMP-07: the account's runs of every kind, newest first (`before` = the previous page's `next`). */
  runHistory: (before?: string | null, limit?: number) => {
    const q = new URLSearchParams();
    if (before) q.set("before", before);
    if (limit !== undefined) q.set("limit", String(limit));
    const qs = q.toString();
    return req<RunHistoryPage>(`/api/runs${qs ? `?${qs}` : ""}`);
  },
  /** OWNER17:CMP-07: one run by its canonical reference; another account's is a 404. */
  runByRef: (ref: RunRef) => req<{ run: RunHistoryItem; recipesNote: string | null }>(
    `/api/runs/${encodeURIComponent(ref.kind)}/${encodeURIComponent(ref.id)}`),
};

/** OWNER17:CMP-07: a run's canonical reference: its kind and the id in the store that already holds it. */
export type RunKind = "backtest" | "search" | "stress" | "recipe";
export interface RunRef { kind: RunKind; id: string }
export type RunState =
  | "waiting" | "running" | "cancelling" | "done" | "failed" | "cancelled" | "interrupted" | "stopped" | "unknown";

/** One row of the account's run history (`GET /api/runs`). */
export interface RunHistoryItem {
  ref: RunRef;
  kind: RunKind;
  id: string;
  createdAt: string;
  updatedAt: string | null;
  strategy: { id: number; key: string | null; name: string | null } | null;
  script: { id: string | null; name: string | null } | null;
  recipe: { treeId: string | null; kind: string | null; name: string | null; settings: Record<string, unknown> } | null;
  symbol: string | null;
  symbols: string[] | null;
  timeframe: string | null;
  startTime: string | null;
  endTime: string | null;
  state: RunState;
  reason: string | null;
  where: "server" | "device" | "both" | null;
  device: string | null;
  progress: { done: number | null; finished: number | null; total: number | null } | null;
}

export interface RunHistoryPage { runs: RunHistoryItem[]; next: string | null; recipesNote: string | null }

// ── MCP-03: Connected applications — extra abilities (appended) ─────────────

/** One ability a person may tick for a new AI connection, in the server's own words. */
export interface AiConnectionAbility { scope: string; label: string; help: string; needs: string[] }

export const aiConnectionAbilitiesApi = {
  /** The abilities offered beyond Look only / Look and edit my charts. */
  list: () => req<{ extra: AiConnectionAbility[] }>("/api/auth/ai-connections/abilities"),
  /** Create a connection with a preset plus the ticked abilities. Shown once, like `aiConnectionsApi.create`. */
  create: (name: string, access: "look" | "edit", extra: string[], credential?: BotCredential) =>
    req<AiConnectionCreated>("/api/auth/ai-connections",
      { method: "POST", body: JSON.stringify({ name, access, extra, ...(credential ? { credential } : {}) }) }),
};

// ── MCP-03 review F1: saves that name the revision they were read at (appended) ──

/**
 * The server's revision of a saved layout or watchlist, as decimal text. It
 * moves on every save from any source (this tab, another tab, an AI
 * connection), so a save naming a stale one is refused with a 409 instead of
 * silently undoing a change made elsewhere.
 */
export interface ServerWatchlist { revision?: string }
export interface ServerLayout { revision?: string }

/** Recheck N3: another part of this page changed a watchlist; an open panel re-reads. */
export const WATCHLISTS_CHANGED_EVENT = "ts:watchlists-changed";

/** R23 S4: a layout create or rename refused because the account already uses the name. */
export const isLayoutNameTaken = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 409 && e.code === "layout_name_taken";

/** A 409 from a save made at a revision that is no longer current. */
export const isStaleRevision = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 409 && !isLayoutNameTaken(e);

export const revisionedApi = {
  updateWatchlist: (id: string, body: Partial<{ name: string; symbols: string[]; position: number }>,
    baseRevision: string | undefined) =>
    req<ServerWatchlist>(`/api/watchlists/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify({ ...body, ...(baseRevision ? { baseRevision } : {}) }) }),
  updateLayout: (id: string, body: Parameters<typeof api.updateLayout>[1] & { workspace?: unknown },
    baseRevision: string | undefined) => {
    const text = JSON.stringify({ ...body, ...(baseRevision ? { baseRevision } : {}) });
    // R25: an autosave flushed on `pagehide` must outlive the page (64 KiB keepalive cap).
    return req<ServerLayout>(`/api/layouts/${encodeURIComponent(id)}`,
      { method: "PATCH", body: text, keepalive: text.length < 60_000 });
  },
};

// ── OWNER17:CMP-08: the account's computers and what a search is doing (appended) ──

/** A computer's own measured sample, as it last reported it (at most every 15 s). */
export interface ComputerSample {
  cpuPct: number; load1: number; cores: number; memFreeMb: number; memTotalMb: number; lanes: number; busyLanes: number;
  /**
   * OWNER17:CMP-11 — optional, as the computer's operating system measured
   * them (absent: not reported). Available memory (macOS: the kernel's memory
   * free level; Linux: MemAvailable), swap, and the pressure level with its source.
   */
  memAvailableMb?: number; swapUsedMb?: number; swapTotalMb?: number;
  memPressure?: "normal" | "warning" | "critical"; memPressureFrom?: "macos" | "linux-psi"; memStallPct?: number;
}

/** One of the account's computers (`GET /api/compute/devices`). */
export interface Computer {
  id: string; name: string;
  /** Its key still works. */
  authorized: boolean;
  status: "active" | "expired" | "ended" | "disconnected";
  createdAt: string; expiresAt: string;
  lastSeenAt: string | null;
  /** Reported within the last 45 s. */
  online: boolean;
  reportedAt: string | null; sample: ComputerSample | null; runner: string | null;
  /** The last claim's engine check; null before its first claim. */
  engineMatch: boolean | null;
  /** R25: false = native engine matches but its Pine engine differs (native runs only); null before a claim. Older servers omit it. */
  pineMatch?: boolean | null;
  /** Runs it holds now; results it computed that were stored. */
  running: number; finished: number; lastFinishedAt: string | null;
}

export interface ComputerEnrolled {
  device: { id: string; name: string; createdAt: string; expiresAt: string };
  /** Shown once. Never stored by the browser. */
  token: string;
}

export const computersApi = {
  list: () => req<{ mode: "local" | "devices"; limit: number; devices: Computer[]; engine?: string }>("/api/compute/devices"),
  enroll: (name: string, credential?: BotCredential) => req<ComputerEnrolled>("/api/compute/devices",
    { method: "POST", body: JSON.stringify({ name, ...(credential ? { credential } : {}) }) }),
  disconnect: (id: string) => req<{ ok: true; released: number }>(`/api/compute/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

export type SearchStage =
  | "waiting_computer" | "waiting_queue" | "preparing" | "running" | "finalizing"
  | "completed" | "cancelled" | "interrupted" | "failed";

/** What a settings search is doing, measured from its rows (`activity` on `GET /api/optimizer/runs/:id`). */
export interface SearchActivity {
  stage: SearchStage;
  sentence: string;
  updatedAt: string;
  stale: string | null;
  elapsedMs: number;
  retried: number;
  perMinute: number | null;
  etaMs: number | null;
  measuredOver: number;
  mode: "local" | "devices";
  server: { lanes: number; working: number; sample: ComputerSample; sampledAt: string } | null;
  computers: {
    id: string; name: string; authorized: boolean; online: boolean; working: number; finished: number;
    lastSeenAt: string | null; reportedAt: string | null; sample: ComputerSample | null; engineMatch: boolean | null;
  }[];
}
