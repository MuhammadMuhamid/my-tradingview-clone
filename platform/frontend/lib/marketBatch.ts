/**
 * BATCH-01: one strategy, the same settings, over several markets.
 *
 * Nothing here runs anything. A batch is N ordinary single-market jobs —
 * backtests (`POST /api/backtests`) or searches (`POST /api/optimizer/runs`) —
 * each with its own market checks and its own result page. These helpers
 * keep the market list honest (no duplicates, a cap, nothing dropped without
 * saying so) and read each job's own figures for the side-by-side table.
 * Figures are per market: nothing is added up or averaged.
 */
import { ApiError, type JobFields, type OptimizationDetail, type OptimizationRow } from "@/lib/api";
import type { Backtest } from "@/lib/types";
import { describeAction } from "@/lib/errorCopy";
import { canonicalDisplayParts, displayTicker } from "@/lib/instrument";

/** At most this many markets in one batch. */
export const MAX_BATCH_MARKETS = 20;

export interface AddedMarkets {
  list: string[];
  /** Already in the list (or listed twice in what was added). */
  duplicates: string[];
  /** Left out because the list was full. */
  overCap: string[];
}

/** `current` plus `additions`, in order, without duplicates and never past `cap`. */
export function addMarkets(current: readonly string[], additions: readonly string[], cap = MAX_BATCH_MARKETS): AddedMarkets {
  const list = [...current];
  const duplicates: string[] = [];
  const overCap: string[] = [];
  for (const raw of additions) {
    const s = raw.trim();
    if (s === "") continue;
    if (list.includes(s)) { duplicates.push(s); continue; }
    if (list.length >= cap) { overCap.push(s); continue; }
    list.push(s);
  }
  return { list, duplicates, overCap };
}

/** One sentence about what an add left out, or null when everything was added. */
export function addedNote(r: Pick<AddedMarkets, "duplicates" | "overCap">, cap = MAX_BATCH_MARKETS): string | null {
  const parts: string[] = [];
  if (r.overCap.length > 0) {
    parts.push(`${r.overCap.length} not added: a batch holds at most ${cap} markets (${r.overCap.map(displayTicker).join(", ")}).`);
  }
  if (r.duplicates.length > 0) {
    parts.push(`${r.duplicates.length} already in the list.`);
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

const QUOTE_SUFFIXES = ["FDUSD", "USDT", "USDC", "BUSD", "TUSD", "BTC", "ETH", "BNB", "EUR", "TRY"];
const DOLLARS = new Set(["USD", "USDT", "USDC", "FDUSD", "BUSD", "TUSD"]);

/** The currency a market's amounts are in; dollar stablecoins read as USD. Null when it cannot be told. */
export function quoteCurrency(symbol: string): string | null {
  const quote = canonicalDisplayParts(symbol)?.quote
    ?? QUOTE_SUFFIXES.find((q) => symbol.toUpperCase().endsWith(q) && symbol.length > q.length) ?? null;
  if (quote === null) return null;
  return DOLLARS.has(quote) ? "USD" : quote;
}

/**
 * The starting balance and order size are read in each market's own quote
 * currency, so 1,000 on USD/JPY is 1,000 yen. When the markets do not share
 * one currency, the sentence that says so; otherwise null.
 */
export function mixedCurrencyNote(symbols: readonly string[]): string | null {
  const currencies = [...new Set(symbols.map((s) => quoteCurrency(s) ?? "an unknown currency"))];
  if (currencies.length < 2) return null;
  return `These markets are priced in ${currencies.join(", ")}. The starting balance and order size are read in each `
    + "market's own currency, so the runs do not start with the same money.";
}

/**
 * What a refused job says in its row. A 4xx is the server describing this
 * market in its own words; anything else is a cause, said as one.
 */
export function refusalText(e: unknown, action: string): string {
  if (e instanceof ApiError && e.status >= 400 && e.status < 500) return e.detail;
  return describeAction(e, action).headline;
}

/**
 * A refusal that will refuse every later market too, so the batch stops:
 * the account already has a search running (409), or the server is full (429).
 */
export function stopsBatch(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 409 || e.status === 429);
}

/** A search that has stopped changing: nothing running or waiting, and not marked running. */
export function searchEnded(d: Pick<OptimizationDetail, "run" | "progress">): boolean {
  return d.run.status !== "running" && d.progress.running + d.progress.waiting === 0;
}

/** The search's rank-1 setting, or null when no setting met the ranking rules (yet). */
export function bestSetting(d: Pick<OptimizationDetail, "rows">): OptimizationRow | null {
  return d.rows.find((r) => r.rank === 1) ?? null;
}

/** One market of a several-markets backtest: its queued run, or why it was not queued. */
export interface BacktestBatchRow {
  symbol: string;
  run: (Backtest & JobFields) | null;
  refusal: string | null;
}

/** One market of a several-markets search, in the order the searches run. */
export interface SearchBatchRow {
  symbol: string;
  /** `unread`: started, but its status could not be read again (it may still be running). */
  state: "waiting" | "running" | "ended" | "refused" | "not_started" | "unread";
  runId: string | null;
  detail: OptimizationDetail | null;
  /** The refusal, or why this market was not started. */
  note: string | null;
}
