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

/**
 * At most this many markets in one batch, until the server states the
 * account's own limit (`batchMarkets`, OWNER17:CMP-04; 20 unless the
 * administrator raised it). The fallback is the default, so it never allows
 * more than the server would.
 */
export const MAX_BATCH_MARKETS = 20;
/** The most any tier may be set to (the server's ceiling): a saved batch larger than this is not one this page wrote. */
export const SAVED_BATCH_CEILING = 100;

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
  /** RESFIN-01: a restored row whose run could not be read again (deleted, or the read failed). */
  unreadable?: string;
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

// ── RESFIN-01: the last batch table survives a reload ─────────────────────────
//
// A batch is N ordinary jobs, and the server records no batch: nothing groups
// them once the page is gone, so the table was lost on reload while each run
// stayed in Results. What is kept here is ONLY the grouping — which markets, in
// what order, which job each started (or why it was not run). Every figure is
// read again from the server by job id when the table is shown, so nothing on
// screen comes from storage but the list. The `ts.` keys are this account's
// alone (`lib/accountStorage.ts` puts them away when another account signs in).

export const BACKTEST_BATCH_KEY = "ts.research.batch.backtest.v1";
export const SEARCH_BATCH_KEY = "ts.research.batch.search.v1";

/** What is stored for a backtest batch: the title and, per market, its run id or refusal. */
export interface SavedBacktestBatch {
  title: string;
  rows: { symbol: string; runId: string | null; refusal: string | null }[];
}
/** What is stored for a search batch: per market, its state, search id and note. */
export interface SavedSearchBatch {
  rows: Pick<SearchBatchRow, "symbol" | "state" | "runId" | "note">[];
}

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_STATES: readonly SearchBatchRow["state"][] = ["waiting", "running", "ended", "refused", "not_started", "unread"];
const str = (v: unknown, max = 2000): v is string => typeof v === "string" && v.length <= max;
const optStr = (v: unknown): v is string | null => v === null || str(v);
const optId = (v: unknown): v is string | null => v === null || (str(v, 64) && JOB_ID.test(v));

/** The stored backtest batch, or null when there is none or it is not one this page wrote. */
export function parseSavedBacktestBatch(raw: unknown): SavedBacktestBatch | null {
  const v = raw as Partial<SavedBacktestBatch> | null;
  if (!v || !str(v.title, 500) || !Array.isArray(v.rows) || v.rows.length === 0 || v.rows.length > SAVED_BATCH_CEILING) return null;
  const ok = v.rows.every((r) => r && str(r.symbol, 200) && optId(r.runId) && optStr(r.refusal)
    && (r.runId === null) !== (r.refusal === null));
  return ok ? { title: v.title, rows: v.rows.map((r) => ({ symbol: r.symbol, runId: r.runId, refusal: r.refusal })) } : null;
}

/** The stored search batch, or null when there is none or it is not one this page wrote. */
export function parseSavedSearchBatch(raw: unknown): SavedSearchBatch | null {
  const v = raw as Partial<SavedSearchBatch> | null;
  if (!v || !Array.isArray(v.rows) || v.rows.length === 0 || v.rows.length > SAVED_BATCH_CEILING) return null;
  const ok = v.rows.every((r) => r && str(r.symbol, 200) && SEARCH_STATES.includes(r.state) && optId(r.runId) && optStr(r.note));
  return ok ? { rows: v.rows.map((r) => ({ symbol: r.symbol, state: r.state, runId: r.runId, note: r.note })) } : null;
}

/** A backtest batch as stored: the grouping only, never the figures. */
export function backtestBatchToSave(title: string, rows: readonly BacktestBatchRow[]): SavedBacktestBatch {
  return { title, rows: rows.map((r) => ({ symbol: r.symbol, runId: r.run?.id ?? null, refusal: r.run ? null : r.refusal ?? "" })) };
}

/** A search batch as stored: the grouping only, never the figures. */
export function searchBatchToSave(rows: readonly SearchBatchRow[]): SavedSearchBatch {
  return { rows: rows.map((r) => ({ symbol: r.symbol, state: r.state, runId: r.runId, note: r.note })) };
}

/** Said in place of a market that had not started when the page that was starting them went away. */
export const NOT_STARTED_RELOADED = "Not started: the page was closed or reloaded before this market's turn.";

/**
 * A restored search batch's rows before the server is asked again: a market
 * still waiting will never start (the page that started them in turn is gone),
 * and a search that had started is re-read by its id.
 */
export function restoredSearchRows(saved: SavedSearchBatch): SearchBatchRow[] {
  return saved.rows.map((r) => r.state === "waiting"
    ? { ...r, state: "not_started", note: NOT_STARTED_RELOADED, detail: null }
    : { ...r, state: r.runId && r.state !== "refused" && r.state !== "not_started" ? "running" : r.state, detail: null });
}
