export type IndicatorKey =
  | "ema" | "rsi" | "macd" | "vfi" | "adx" | "candles" | "supertrend" | "sr"
  | "classical";

export const INDICATOR_KEYS: IndicatorKey[] = [
  "ema", "rsi", "macd", "vfi", "adx", "candles", "supertrend", "sr", "classical",
];

export const TIMEFRAMES = [
  "5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d", "3d", "1w",
] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export interface MarketIdentity {
  exchange: string;
  /** Canonical Platform venue the rows were computed from (COINBASE, KRAKEN, BINANCE). */
  venue?: string;
  /** Reader-facing venue name ("Coinbase"). */
  label?: string;
  /** Set when the venue serves no deeper history (Kraken: 720 bars). */
  history_limit_bars?: number | null;
  /** "spot" on the shared list; R20-02: an account's own list also scores perpetual, stock, etf, fx_pair, commodity. */
  market_type: string;
  contract_type: string | null;
  linear: boolean;
  spot: boolean;
  config_symbol?: string;
  native_symbol?: string | null;
  /** R20-02 (own list): the exact canonical instrument the row was scored from. */
  instrument_id?: string;
  /** R20-02 (own list): plain ticker (AAPL, BTCUSDT, EURUSD). */
  symbol?: string;
  base?: string;
  quote?: string;
  /** R20-02: false where the market's prices carry no traded volume (FX, metals). */
  volume?: boolean;
  /** R20-02: the market's trading session now, for session markets. */
  session?: { open: boolean; reason?: string };
}

/** The latest failed read of one series, kept until a read succeeds (SCR-01). */
export interface SeriesFailure {
  kind: string;
  /** Fixed reader-facing text, e.g. "rate-limited by the exchange". */
  reason: string;
  at: number;
  attempts: number;
  retry_at: number;
  /** Raw exception text: a tooltip/bug-report detail, never primary copy. */
  detail?: string;
}

export interface SeriesInfo {
  timeframe: string;
  last_bar_ts: number | null;
  last_close_ts: number | null;
  /** True when the latest read failed or the data stops more than two bars ago (evaluated when served). */
  stale: boolean;
  bars: number;
  /** The last successful read. Absent from older Screener builds. */
  fetched_at?: number | null;
  /** Until when the values are known complete. */
  data_through?: number | null;
  error?: string | null;
  failure?: SeriesFailure | null;
  /** Strategy slots only: why this slot's conditions are not current (null when current). */
  reason?: string | null;
}

/**
 * Whether a row's values describe now (SCR-01), computed by the service from
 * the row's own series when the snapshot is served. A stale or failed row
 * shows its last valid values and is never ranked with current rows.
 */
export interface RowFreshness {
  /**
   * R20-02: "closed" is never sent by the service; the page derives it for a
   * session market (stock, ETF, FX, metal) whose session is closed now and
   * whose data only stopped at that close (see `freshnessOf`).
   */
  state: "current" | "stale" | "failed" | "closed";
  /** Oldest `data_through` among the row's series. */
  as_of: number | null;
  stale_timeframes: string[];
  failed_timeframes: string[];
  reason: string | null;
}

/** One count of failing series, shared by /api/health (Operations) and the snapshot. */
export interface SeriesSummary {
  total: number;
  failing: number;
  failing_by_reason: Record<string, number>;
}

export interface CandlePattern {
  name: string;
  direction: "bull" | "bear" | "none";
  strength: number;
  basis: string;
  bars_ago: number;
}

export interface SrLevel {
  price: number;
  strength: number;
  side: "support" | "resistance";
  formed_at: number;
  dist_pct: number | null;
  dist_atr: number | null;
}

/** Indicator payloads are flat records of primitives, plus two list-valued extras. */
export type IndicatorResult = Record<string, unknown> & {
  patterns?: CandlePattern[];
  levels?: SrLevel[];
};

export interface ScoreBucket {
  sub_score: number | null;
  weight: number;
  effective_weight: number;
  contribution: number | null;
  available: boolean;
  components: Record<string, number>;
}

export interface ScoreGate {
  regime: string | null;
  di_direction: string | null;
  di_conflicts_with_trend: boolean;
  multiplier: number;
  applies_to: string[];
}

export interface RowScore {
  label: string;
  disclaimer: string;
  /** 0-100 long bias. 50 is neutral. NOT a probability. */
  score: number | null;
  signed: number | null;
  coverage: number;
  gate: ScoreGate;
  buckets: Record<string, ScoreBucket>;
  note: string | null;
}

export interface CalibrationDecile {
  index: number;
  score_lo: number;
  score_hi: number;
  n: number;
  hits: number;
  unresolved: number;
  ambiguous: number;
  sufficient: boolean;
  hit_rate: number | null;
  display: string;
}

export interface Calibration {
  symbol: string;
  timeframe: string;
  available: boolean;
  reason?: string | null;
  in_sample?: boolean;
  settings?: Record<string, unknown>;
  window?: { start_ts: number | null; end_ts: number; days: number; bars: number };
  samples?: number;
  resolved?: number;
  unresolved?: number;
  ambiguous?: number;
  base_rate?: number;
  deciles: CalibrationDecile[];
  warnings: string[];
  generated_at?: number;
  current?: boolean;
  stale?: boolean;
  stale_reason?: string | null;
  fingerprint?: string;
  provenance?: Record<string, unknown>;
}

/** Live lookup of the decile the current score falls into. */
export interface EmpiricalLookup {
  available: boolean;
  decile?: number;
  hit_rate: number | null;
  n: number;
  display: string;
  current?: boolean;
  stale?: boolean;
  stale_reason?: string | null;
}

export interface RuleResult {
  id: string;
  label: string;
  passed: boolean | null;   // null = could not be evaluated; never counted as a pass
  required: boolean;
  detail: string | null;
  note: string | null;
}

export interface TimeframeResult {
  rules: RuleResult[];
  passed: number;
  total: number;
  pct: number | null;
  all: boolean;
  unknown: number;
}

export interface SideResult {
  side: "bull" | "bear";
  timeframes: Record<string, TimeframeResult>;
  passed: number;
  total: number;
  pct: number | null;
  aligned: boolean;
}

export interface StrategyResult {
  bull: SideResult;
  bear: SideResult;
  /** Share of the checklist passing. A count of conditions, NOT a probability. */
  bullish_pct: number | null;
  bearish_pct: number | null;
  bias: "bull" | "bear" | "none";
  setup: "bull" | "bear" | null;
  note: string;
  timeframes_used: Record<string, string>;
  series: Record<string, SeriesInfo>;
}

export interface ScreenerRow {
  symbol: string;
  market?: MarketIdentity;
  state: "ok" | "partial" | "unresolved" | "no_data";
  price: number | null;
  change_24h_pct: number | null;
  /** R20-02 Performance (absent from older Screener builds). */
  change_7d_pct?: number | null;
  change_30d_pct?: number | null;
  turnover_24h?: number | null;
  indicators: Partial<Record<IndicatorKey, IndicatorResult>>;
  series: Record<string, SeriesInfo>;
  errors: Record<string, string>;
  score: RowScore | null;
  empirical: EmpiricalLookup | null;
  strategy: StrategyResult | null;
  /** Every indicator at each strategy timeframe: mtf[slot][indicator][field]. */
  mtf: Record<string, Record<string, IndicatorResult | null>>;
  note: string | null;
  /** Absent from older Screener builds and on unresolved rows. */
  freshness?: RowFreshness;
  /**
   * Effective Shariah status of the row's exact listing for the signed-in
   * account, joined in by the page from the server gate (OWNER17 SH-01C) —
   * the scanner service knows nothing about it. Absent (undefined) means "not
   * joined yet"; "UNKNOWN" means this exact listing has no Shariah registry
   * identity, which is not the same thing as permitted.
   */
  shariah?: "ELIGIBLE" | "EXCLUDED" | "REVIEW" | "UNKNOWN";
  /** The gate's own reason for a refused BUY (Mode ON), shown on the Shariah cell's hover. */
  shariah_reason?: string | null;
}

export interface IndicatorSpec {
  enabled: boolean;
  timeframe: string;
  params: Record<string, unknown>;
}

export interface Snapshot {
  exchange: string;
  market: MarketIdentity;
  generated_at: number;
  last_refresh_at: number | null;
  last_refresh_error: string | null;
  timeframes: string[];
  indicators: Record<IndicatorKey, IndicatorSpec>;
  strategy: {
    enabled: boolean;
    name: string | null;
    timeframes: Record<string, string>;
    rules: Record<string, { id: string; label: string; required: boolean; note: string | null }[]>;
    note: string;
  };
  scoring: {
    label: string;
    mode: string;
    disclaimer: string;
    weights: Record<string, number>;
    ranging_multiplier: number | null;
  };
  unverified_symbols: { raw: string; note: string }[];
  rows: ScreenerRow[];
  compute_ms: number;
  /** SCR-01, absent from older builds: when this response was served (freshness evaluated then). */
  served_at?: number;
  series_summary?: SeriesSummary;
  freshness?: { current_rows: number; stale_rows: number; snapshot_computed_at: number; rule: string };
}

/** R20-02: the Screener views an account can choose. */
export type ScreenerColumnSet = "overview" | "performance" | "technicals" | "checklist";

export interface ScreenerPreferences {
  /** One of the account's own watchlists; null = the shared starter list. */
  watchlistId: string | null;
  columnSet: ScreenerColumnSet;
}

/** R20-02: the account's own list, scored. `kind: "starter"` = use the shared table. */
export type PersonalScreener =
  | { universe: { kind: "starter" }; preferences: ScreenerPreferences }
  | {
    universe: { kind: "watchlist"; id: string; name: string; markets: number; listed: number };
    preferences: ScreenerPreferences;
    computedAt: number;
    timeframes: string[];
    rows: ScreenerRow[];
    skipped: Array<{ symbol: string; reason: string }>;
    /**
     * R22-04: the screener's settings these rows were scored with (absent from
     * older servers). The page renders an own list from these, never waiting
     * for the shared table's first build.
     */
    settings?: Pick<Snapshot, "indicators" | "strategy" | "scoring"> | null;
  };
