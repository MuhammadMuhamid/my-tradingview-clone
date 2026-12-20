import type { ExecutionEnvironment } from "./environment";

export type { ExecutionEnvironment } from "./environment";
export type JournalSource = "MANUAL" | "AUTOMATED" | "PAPER";
export type JournalKind = "ACTIVITY" | "REALIZATION" | "CLOSED_TRADE";
export type JournalPeriod = "day" | "week" | "month";

export interface JournalIdentifiers {
  manualOrderId?: string;
  requestId?: string;
  clientOrderId?: string;
  exchangeOrderId?: string;
  executionId?: string;
  intentId?: string;
  realizedPnlId?: string;
  paperFillId?: string;
  /** A manual PAPER order (migration 096). */
  paperOrderId?: string;
  partialCloseId?: string;
  strategyOrderIntentId?: string;
  realizationEventId?: string;
  deploymentId?: string;
  strategyId?: string;
  configId?: string;
}

export interface JournalRow {
  id: string;
  kind: JournalKind;
  source: JournalSource;
  /** Per-row evidence only; see `./environment`. Never REAL by default. */
  environment: ExecutionEnvironment;
  symbol: string;
  side: "BUY" | "SELL" | null;
  title: string;
  occurredAt: string;
  entryAt: string | null;
  realizationAt: string | null;
  durationMs: number | null;
  quantity: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  grossRealizedPnl: number | null;
  fees: number | null;
  /** Persisted realized result even when storage does not state gross/net treatment. */
  realizedPnl: number | null;
  netRealizedPnl: number | null;
  economicsState: "KNOWN" | "UNKNOWN";
  feeState: "KNOWN" | "UNKNOWN";
  evidenceState: "COMPLETE" | "INCOMPLETE";
  evidenceDetail: string;
  strategy: { id: string; key: string | null; name: string | null } | null;
  deploymentId: string | null;
  config: { id: string; name: string | null } | null;
  reason: string | null;
  identifiers: JournalIdentifiers;
}

export interface JournalSummarySlice {
  knownRealizedPnl: number;
  knownRealizedRows: number;
  realizationRows: number;
  knownFees: number;
  feeKnownRows: number;
  wins: number;
  losses: number;
  scratches: number;
  incompleteRows: number;
  unknownEconomicRows: number;
  durationKnownRows: number;
  averageDurationMs: number | null;
}

/**
 * The root slice spans EVERY environment. Its counts (incomplete rows, rows
 * scanned) are meaningful; its P&L figures are not a real-money total and the
 * page does not render them as one. Money is read from the per-environment
 * slices, and every grouping is keyed by environment as well as source, so a
 * testnet, dry-run, paper or unknown result is never added to a real one.
 */
export interface JournalSummary extends JournalSummarySlice {
  /** REAL rows only — the "Real money evidence" card. */
  real: JournalSummarySlice;
  paper: JournalSummarySlice;
  testnet: JournalSummarySlice;
  dryRun: JournalSummarySlice;
  /** Rows whose environment nothing proves. Never part of `real`. */
  unknownEnvironment: JournalSummarySlice;
  bySource: Array<{ source: JournalSource; environment: ExecutionEnvironment; summary: JournalSummarySlice }>;
  bySymbol: Array<{
    symbol: string; source: JournalSource; environment: ExecutionEnvironment; summary: JournalSummarySlice;
  }>;
  byPeriod: Array<{
    bucket: string; source: JournalSource; environment: ExecutionEnvironment; summary: JournalSummarySlice;
  }>;
  evidenceRowsScanned: number;
  truncated: boolean;
}

export interface JournalResponse {
  rows: JournalRow[];
  page: { number: number; limit: number; hasNext: boolean };
  range: { from: string; toExclusive: string; period: JournalPeriod };
  summary: JournalSummary;
  limitations: string[];
}
