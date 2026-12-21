import type { Interval } from "./market";
import type { StrategyParams } from "./strategy";

export type BacktestStatus = "queued" | "running" | "done" | "error";

export interface BacktestRequest {
  /** Null only for a combination of a Pine search (PINEOPT-01, migration 071). */
  strategyId: number | null;
  configId?: string;
  symbol: string;
  timeframe: Interval;
  startTime: number; // ms epoch
  endTime: number;   // ms epoch
  params: StrategyParams;
  initialCapital: number;
  commissionPct: number;  // % per fill, Pine commission_value
  slippageTicks: number;  // Pine slippage
  /**
   * How much of the run to freeze as a final holdout, strictly between 0 and 1.
   *
   * Absent takes the engine default of a fifth. It is a parameter because the
   * figure is a research-policy decision rather than an engineering one, and
   * because a constant nobody can see is a constant nobody can question.
   */
  holdoutFraction?: number;
  /**
   * The stress run this backtest answers one window of.
   *
   * A stress window is chosen with hindsight, so its result must never be
   * shown with the frozen-holdout split that an ordinary run carries — the two
   * are opposite kinds of evidence and `engine/stress.ts` says so explicitly.
   */
  stressRunId?: string;
  optimizationRunId?: string;
  optimizationOrdinal?: number;
  /** A Pine search combination: the script and the revision its parent froze. */
  pineScriptId?: string | null;
  pineRevision?: string;
}

export interface TradeRecord {
  tradeNo: number;
  direction: "long" | "short";
  entryTime: number;
  entryPrice: number;
  exitTime: number | null;
  exitPrice: number | null;
  qty: number;
  pnl: number | null;
  pnlPct: number | null;
  exitReason: string | null;
  runUpPct: number | null;
  drawdownPct: number | null;
  cumProfit: number | null;
  /** Protective trigger that caused a close-time market exit; not a fill price. */
  intendedTriggerPrice?: number | null;
}

export interface EquityPoint {
  t: number;           // ms epoch
  equity: number;
  drawdownPct: number;
  /** Equity marked at the bar's LOW. Needed to recompute intrabar-accurate
   *  drawdown for a sub-window (in-sample vs out-of-sample segments). */
  low?: number;
}

/**
 * A position still open when the backtest window ended. Reported so the UI can
 * show the running trade instead of hiding it until it closes, and so the chart
 * can draw its live stop/target lines.
 *
 * Never counted in the summary metrics — those stay closed-trades-only, exactly
 * like TradingView's Strategy Tester.
 */
export interface OpenTrade {
  entryTime: number;
  entryPrice: number;
  qty: number;
  /** Working exit legs at the end of the run (null when the strategy set none). */
  stop: number | null;
  target: number | null;
  /** Last close in the tested range, used for the mark-to-market numbers. */
  lastPrice: number;
  lastTime: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  barsHeld: number;
}

/** TradingView Strategy-Tester-style summary metrics. */
export interface BacktestMetrics {
  netProfit: number;
  netProfitPct: number;
  grossProfit: number;
  grossLoss: number;
  profitFactor: number | null;  // null when there are no losing trades
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  maxDrawdownPct: number;
  avgTradePct: number;
  avgBarsInTrade: number;
  commissionPaid: number;
  /** Distinct ENTRIES in the window (one entry may close as several legs). */
  entries?: number;
  /** Leg-based win rate / profit factor, kept for reference. The headline
   *  winRatePct and profitFactor are ENTRY-based so they share a denominator
   *  with the reported trade count. */
  legWinRatePct?: number;
  legProfitFactor?: number | null;
  /*
   * The trade figures per ENTRY, under names that cannot be mistaken for the
   * leg-based headline fields. Set on the headline and on every window of a
   * run recorded after they were added; absent on older rows, which must then
   * be read as legs. See `entryFigures` in `engine/metrics.ts`.
   */
  winningEntries?: number;
  losingEntries?: number;
  entryWinRatePct?: number;
  entryProfitFactor?: number | null;
  avgEntryPct?: number;
  avgBarsPerEntry?: number;
  /** Entries where at least one leg exited on the stop (win or lose). */
  slEntries?: number;
  /** Entries stopped out where the stopped portion LOST money. */
  slLossEntries?: number;
  /** Entries stopped out where the stopped portion was PROFITABLE (a trailing
   *  or break-even stop doing its job). */
  slProfitEntries?: number;
  /** Entries where at least one leg exited on a take-profit. */
  tpEntries?: number;
  /** slEntries / entries, as a percentage (any stop fill). */
  slRatePct?: number;
  /** slLossEntries / entries — the "how often did I get stopped out" number. */
  slLossRatePct?: number;
  /** slProfitEntries / entries — stops that locked in a gain. */
  slProfitRatePct?: number;
  otherLossEntries?: number;
  otherLossRatePct?: number;
  /**
   * Position still open at the end of the run, or null/absent. Carried inside
   * the metrics JSONB so no schema migration is needed; it is NOT a metric and
   * never contributes to any figure above.
   */
  openTrade?: OpenTrade | null;
}

export interface BacktestRow {
  id: string;
  optimizationRunId?: string | null;
  /** Null for a combination of a Pine search; `pineRevision` is set instead. */
  strategyId: number | null;
  /** PINEOPT-01: the Pine script a search combination ran, and its revision (decimal string). */
  pineScriptId?: string | null;
  pineRevision?: string | null;
  configId: string | null;
  symbol: string;
  timeframe: Interval;
  startTime: string;
  endTime: string;
  params: StrategyParams;
  initialCapital: number;
  commissionPct: number;
  slippageTicks: number;
  /** Fraction frozen as the final holdout; null uses the engine default. */
  holdoutFraction: number | null;
  status: BacktestStatus;
  error: string | null;
  metrics: BacktestMetrics | null;
  equityCurve: EquityPoint[] | null;
  /** Engine/correction-set identity that produced the stored result. */
  engineFingerprint: string | null;
  /** Complete X6+ semantic envelope. Historical rows deliberately remain null. */
  resultProvenance: Record<string, unknown> | null;
  /** IS/OOS/holdout scores, or the reason this run cannot honestly split. */
  segments: Record<string, unknown> | null;
  /** Covered window, bars processed, sizing and fill timing as they were. */
  executionTruth: Record<string, unknown> | null;
  /** Set when this run answers one window of a stress analysis. */
  stressRunId: string | null;
  /** Read-time label; it never mutates or guesses historical meaning. */
  semanticsStatus: "historical_unversioned" | "engine_only_legacy" | "reproducible";
  /**
   * C-02: the run's correction set against the one this server runs now, or
   * null when the run recorded no comparable fingerprint. Set by the read
   * routes (`api/backtestReadTruth.ts`), never stored.
   */
  engineCurrency?: {
    activeFingerprint: string;
    current: boolean;
    missing: string[];
    extra: string[];
  } | null;
  /**
   * C-07: the sentence this server would refuse the run's settings with as a
   * new request, or null. Set by the read routes, never stored.
   */
  refusedSettings?: string | null;
  /**
   * R26 verify: settings the run named that its strategy does not have — the
   * engine ignored them ("ignored unknown setting X for ma_rr_v9"). Set by the
   * create and read routes from the stored params; absent when there are none.
   */
  warnings?: string[];
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}
