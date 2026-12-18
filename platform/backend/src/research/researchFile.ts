/**
 * OWNER17:SHARE-01 — `TS_RESEARCH_FILE_V1`: an account exports some or all of
 * its own research (Pine scripts, saved strategy configs, finished backtests
 * and finished settings searches), and another account previews the file and
 * deliberately adopts what it chooses (mission §8.3 "Share knowledge, not
 * private resources").
 *
 * The same model as the Shariah decision exchange (`shariah/decisionExchange.ts`):
 *
 * 1. THE FILE IS DATA. Nothing here runs, compiles-and-runs, queues or
 *    re-computes anything it carries. A preview writes nothing. Adoption is
 *    the receiving account's explicit choice, and every adopted copy is that
 *    account's OWN record (its id from the session, never from the file). The
 *    exporting account's records are only ever read.
 * 2. NO IDENTITY, NO SECRETS, NO MARKET DATA. A file names the source label
 *    the exporter chose (never an email), and carries no account, device,
 *    script, config or run ids of this installation. Settings whose names
 *    look like credentials (an alert webhook secret, a token) are left out of
 *    an export, and a file that carries one — or a Pine script whose source
 *    appears to hold a secret value — is refused. Results carry figures,
 *    trades and the equity curve the account's own run produced; never
 *    candles (an array of open/high/low/close bars is refused anywhere).
 * 3. RESULTS ARE THE SOURCE'S. An imported backtest or search result is kept
 *    as a separate record (`imported_research_results`, migration 085), always
 *    shown as "source-generated, not reproduced here", and never mixed into
 *    the account's own runs. Re-running it here is a normal new run.
 * 4. PROVENANCE IS RECORDED, NOT TRUSTED. Each item carries a SHA-256 digest
 *    of its content (detects an edited item; it is not a signature) and who
 *    exported it, in the exporter's own words, plus the first source when the
 *    item was itself imported.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, query } from "../db/pool";
import { isInterval } from "../types/market";
import { rankResults, type Objective, type VariedParam } from "../optimizer/gridSearch";

export const RESEARCH_FILE_FORMAT = "TS_RESEARCH_FILE_V1" as const;

// ── limits (each refused in words, never a 500) ─────────────────────────────
/** The route body limit for preview and adopt, and the largest file an export writes. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_ITEMS = 300;
/** A Pine script's source, as the editor's own save limit (routes/pine.ts). */
export const MAX_PINE_SOURCE = 200_000;
export const MAX_TRADES_PER_RESULT = 5_000;
export const MAX_EQUITY_POINTS_PER_RESULT = 5_000;
export const MAX_TRADES_PER_FILE = 50_000;
export const MAX_EQUITY_POINTS_PER_FILE = 100_000;
/** What one account may hold, counting what an adoption would add. */
export const MAX_IMPORTED_RESULTS_PER_ACCOUNT = 2_000;
export const MAX_SCRIPTS_PER_ACCOUNT = 1_000;
export const MAX_CONFIGS_PER_ACCOUNT = 2_000;
/** Ranked rows of a search kept in a file: the leaders, not every combination. */
export const SEARCH_ROWS_KEPT = 25;
const MAX_DEPTH = 12;
const MAX_NODES = 1_500_000;
const MAX_TEXT = 4_000;
const MAX_NAME = 120;
const MAX_LABEL = 60;
export const DEFAULT_SOURCE_LABEL = "A Trading Scene account";

const NOTICE = "Research shared by another account: scripts, settings and results with their assumptions and provenance. "
  + "Results in this file were computed by the source and are not reproduced by importing it; nothing in it runs on import.";

export type ItemKind = "pine_script" | "strategy_config" | "backtest_result" | "search_result" | "stress_result" | "recipe_result";
export const ITEM_KINDS: readonly ItemKind[] = ["pine_script", "strategy_config", "backtest_result", "search_result", "stress_result", "recipe_result"];
/** OWNER17:SHARE-02: result kinds, and the kind each is kept as in `imported_research_results`. */
type ResultKind = "backtest_result" | "search_result" | "stress_result" | "recipe_result";
const RESULT_KINDS: readonly ItemKind[] = ["backtest_result", "search_result", "stress_result", "recipe_result"];
const STORED_KIND: Record<ResultKind, ImportedKind> = {
  backtest_result: "backtest", search_result: "search", stress_result: "stress", recipe_result: "recipe",
};
export type ImportedKind = "backtest" | "search" | "stress" | "recipe";
const ITEM_KIND_OF: Record<ImportedKind, ResultKind> = {
  backtest: "backtest_result", search: "search_result", stress: "stress_result", recipe: "recipe_result",
};
/** A Research-service run id (an account's own recipe run, SHARE-02). */
const RECIPE_RUN = /^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;
const TREE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const RECIPE_KINDS = new Set(["search", "walk-forward", "holdout", "replay"]);

export interface FirstSource { label: string; exportId: string | null; exportedAt: string | null }
export interface ItemProvenance { exportedBy: string; origin: "created" | "imported"; originalSource: FirstSource | null }

/** A request or file this boundary refuses as a whole. */
export class ResearchFileError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "ResearchFileError";
  }
}

// ── canonical digest ────────────────────────────────────────────────────────

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** SHA-256 of the item without its `digest`, keys sorted. Detects an edited item; not a signature. */
export function researchItemDigest(item: Record<string, unknown>): string {
  const { digest: _ignored, ...rest } = item;
  return createHash("sha256").update(JSON.stringify(canonical(rest))).digest("hex");
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The exporter's own words for itself. Never an email: the file is written to leave the account. */
export function parseSourceLabel(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_SOURCE_LABEL;
  const label = String(raw).trim();
  if (label.length === 0) return DEFAULT_SOURCE_LABEL;
  if (label.length > MAX_LABEL) throw new ResearchFileError(`The source name can be at most ${MAX_LABEL} characters.`);
  if (label.includes("@") || !/^[\p{L}\p{N} .,'()_-]+$/u.test(label)) {
    throw new ResearchFileError("The source name may use letters, numbers, spaces and . , ' ( ) _ - only (no email address).");
  }
  return label;
}

// ── what a file may never carry ─────────────────────────────────────────────

/**
 * Key names that look like a credential. Left out of an export; refused in a
 * file. (`auth` but not `author`; never bare `seed`, which a search records.)
 */
const SECRET_KEY = /(secret|token|passw|passphrase|api_?key|access_?key|private_?key|credential|cookie|e_?mail|bot_?uuid|webhook|bearer|auth(?!or)|signature|mnemonic|seed_?phrase)/i;
/** This installation's own ids and account identities. */
const IDENTITY_KEY = /^(user_?id|owner|owner_?user_?id|owner_?id|account_?id|device_?id|device_?name|device_?grant|script_?id|backtest_?id|config_?id|run_?id|optimization_?run_?id|stress_?run_?id|compute_?device_?id|published_?by|created_?by)$/i;
/** A candle dump: a list under one of these names, or a list of open/high/low/close bars. */
const CANDLE_KEY = /^(candles|bars|klines|ohlc|ohlcv)$/i;
const isBar = (v: unknown): boolean => isRecord(v) && "open" in v && "high" in v && "low" in v && "close" in v;
/** C0 controls other than tab/newline/CR, and DEL: PostgreSQL text and jsonb refuse U+0000. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** Review L3: in a NAME, title or label also no format characters (bidi overrides such as U+202E) or line/paragraph separators. */
const FORMAT_CHAR = /[\p{Cf}\u2028\u2029]/u;

/**
 * Review M3: text that carries a credential whatever it is called — a URL with
 * a user:password, a URL whose query passes a token or key, a known webhook
 * address (Slack, Discord, Telegram bot, Zapier, IFTTT, Teams), or a token
 * with a well-known prefix. Searched anywhere in the text (a comment too).
 */
const CREDENTIAL_TEXT: readonly [RegExp, string][] = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:"'<>]+:[^\s/@"'<>]+@/i, "a link with a user name and password"],
  [/[?&#](?:token|access_?token|refresh_?token|key|api_?key|apikey|secret|client_?secret|sig|signature|auth|password|passwd|pwd|pass)=[^&\s"'#<>]{8,}/i,
    "a link whose query carries a token or key"],
  [/hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/|api\.telegram\.org\/bot\d+:|hooks\.zapier\.com\/hooks\/catch\/|maker\.ifttt\.com\/trigger\/[^\s"']*\/with\/key\/|webhook\.office\.com\/|outlook\.office\.com\/webhook\//i,
    "a private webhook address"],
  [/\b(?:sk_live_|rk_live_|xox[abprs]-|ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\b\d{6,}:[A-Za-z0-9_-]{30,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    "an access token"],
];
export function credentialInText(text: string): string | null {
  for (const [re, what] of CREDENTIAL_TEXT) if (re.test(text)) return what;
  return null;
}

/**
 * Walks the value ONCE, iteratively and bounded, before anything recursive
 * touches it, and names the first thing a research file may not carry.
 */
function forbiddenContent(raw: unknown, depthAt: number): string | null {
  const stack: [unknown, number, string | null][] = [[raw, depthAt, null]];
  let nodes = 0;
  while (stack.length > 0) {
    const [value, depth, key] = stack.pop()!;
    nodes += 1;
    if (nodes > MAX_NODES) return "it holds more values than a research file can";
    if (typeof value === "string") {
      if (CONTROL.test(value)) return "it contains a control character (such as NUL)";
      const credential = credentialInText(value);
      if (credential) return `it carries what looks like a credential (${credential})`;
      continue;
    }
    if (value === null || typeof value !== "object") continue;
    if (depth > MAX_DEPTH) return "it is nested deeper than a research file can be";
    if (Array.isArray(value)) {
      if (key !== null && CANDLE_KEY.test(key)) return `it carries market data ("${key.slice(0, 40)}"); a research file carries results, not candles`;
      if (value.some(isBar)) return "it carries open/high/low/close bars; a research file carries results, not candles";
      for (const child of value) stack.push([child, depth + 1, null]);
      continue;
    }
    for (const [k, child] of Object.entries(value as Record<string, unknown>)) {
      if (CONTROL.test(k) || FORMAT_CHAR.test(k)) return "it contains a control or text-direction character in a field name";
      if (SECRET_KEY.test(k)) return `it carries a setting named like a credential ("${k.slice(0, 40)}")`;
      if (IDENTITY_KEY.test(k)) return `it carries an account or installation id ("${k.slice(0, 40)}")`;
      stack.push([child, depth + 1, k]);
    }
  }
  return null;
}

/** A string value that carries a credential, anywhere inside it (nested values included). */
function holdsCredential(v: unknown): boolean {
  const stack = [v];
  let n = 0;
  while (stack.length > 0 && n++ < 100_000) {
    const x = stack.pop();
    if (typeof x === "string") { if (credentialInText(x)) return true; continue; }
    if (x !== null && typeof x === "object") {
      for (const [k, c] of Object.entries(x as Record<string, unknown>)) {
        if (!Array.isArray(x) && (SECRET_KEY.test(k) || IDENTITY_KEY.test(k))) return true;
        stack.push(c);
      }
    }
  }
  return false;
}

/**
 * Settings with every credential-named key, and every value that carries a
 * credential, left out (export side: params, baseParams, Pine strategy
 * settings). Returns the names that were dropped.
 */
function withoutSecretKeys(params: unknown): { value: Record<string, unknown>; dropped: string[] } {
  const dropped: string[] = [];
  const value: Record<string, unknown> = {};
  if (isRecord(params)) {
    for (const [k, v] of Object.entries(params)) {
      if (SECRET_KEY.test(k) || IDENTITY_KEY.test(k) || holdsCredential(v)) dropped.push(k); else value[k] = v;
    }
  }
  return { value, dropped };
}

/** An identifier or input title that names a credential. */
const SECRET_NAME = /(secret|token|passphrase|password|passwd|api[ _-]?key|access[ _-]?key|private[ _-]?key|bot[ _-]?uuid|webhook|bearer|auth(?!or))/i;
const PLACEHOLDER = /(replace|your[ _-]|example|placeholder|xxxx|changeme|<|\.\.\.)/i;
/** A value shaped like a key: long, unbroken, letters AND digits, not a placeholder. */
const keyShaped = (t: string): boolean =>
  t.length >= 16 && /^[A-Za-z0-9+/=_.:-]+$/.test(t) && /[0-9]/.test(t) && /[A-Za-z]/.test(t) && !PLACEHOLDER.test(t);
/** Inputs whose value is a market, timeframe or series, never a credential. */
const NOT_A_SECRET_INPUT = /input\.(symbol|timeframe|source|session|price|time|color|bool|int|float)\s*\(/;

/** One Pine line's string literals and where its code ends (a `//` outside quotes). */
function lineLiterals(line: string): string[] {
  const out: string[] = [];
  let quote: string | null = null;
  let buf = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < line.length) { buf += line[i + 1]; i += 1; continue; }
      if (ch === quote) { out.push(buf); quote = null; buf = ""; continue; }
      buf += ch;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "\"" || ch === "'") { quote = ch; buf = ""; }
  }
  return out;
}

/**
 * Lines of a Pine script that appear to hold a credential (review M3, L1):
 *   - any line (a comment too) carrying a credential link or token (`credentialInText`);
 *   - a key-shaped literal assigned to a secret-named identifier
 *     (`string ALERT_SECRET = input.string("q7Hk…")`) or given a secret-named
 *     input title — but not a symbol/timeframe/number input, and not a word
 *     that merely mentions "webhook" (`alert("webhook_entry_v2")`).
 * A heuristic, deliberately cautious: such a script is refused, and its owner
 * replaces the value (e.g. with REPLACE_ME) before sharing. 1-based lines.
 */
export function secretLikeLines(source: string): number[] {
  const found: number[] = [];
  source.split("\n").forEach((line, i) => {
    if (credentialInText(line)) { found.push(i + 1); return; }
    const literals = lineLiterals(line);
    if (literals.length === 0 || NOT_A_SECRET_INPUT.test(line)) return;
    const code = line.split("//")[0] ?? line;
    const assigned = /^\s*(?:var\s+|varip\s+)?(?:[A-Za-z_][\w.]*\s+)?([A-Za-z_]\w*)\s*:?=(?!=)/.exec(code)?.[1] ?? "";
    literals.forEach((lit, n) => {
      if (!keyShaped(lit)) return;
      const named = SECRET_NAME.test(assigned) || literals.some((other, m) => m !== n && SECRET_NAME.test(other));
      if (named && !found.includes(i + 1)) found.push(i + 1);
    });
  });
  return found;
}

// ── export ──────────────────────────────────────────────────────────────────

export interface ExportSelection {
  pineScripts?: readonly string[];
  configs?: readonly string[];
  backtests?: readonly string[];
  searches?: readonly string[];
  imported?: readonly string[];
  /** SHARE-02: the account's own finished Stress analyses and recipe runs (recipe runs by their Research run id). */
  stress?: readonly string[];
  recipes?: readonly string[];
}

export interface ResearchFileDocument {
  format: typeof RESEARCH_FILE_FORMAT;
  exportId: string;
  exportedAt: string;
  source: { label: string };
  itemCount: number;
  notice: string;
  items: Record<string, unknown>[];
}

interface ExportableEntry { id: string; title: string; detail: string | null; at: string | null }

/** This account's own records that can go in a file, for choosing. */
export async function listExportable(userId: string): Promise<Record<"pineScripts" | "configs" | "backtests" | "searches" | "stress" | "recipes" | "imported", ExportableEntry[]>> {
  const [pine, configs, backtests, searches, imported, stress, recipes] = await Promise.all([
    query<{ id: string; name: string; kind: string; updated_at: Date }>(
      "SELECT id, name, kind, updated_at FROM pine_scripts WHERE user_id = $1 ORDER BY lower(name)", [userId]),
    query<{ id: string; name: string; strategy_name: string; symbol: string | null; timeframe: string; updated_at: Date }>(
      `SELECT c.id, c.name, s.name AS strategy_name, c.symbol, c.timeframe, c.updated_at
         FROM strategy_configs c JOIN strategies s ON s.id = c.strategy_id
        WHERE c.owner_user_id = $1 ORDER BY s.name, c.name`, [userId]),
    query<BacktestDbRow>(`SELECT b.id, b.result_provenance->'pine'->>'name' AS pine_name, s.name AS strategy_name, b.symbol,
        b.timeframe, b.start_time, b.end_time, b.finished_at${BACKTEST_WHERE} ORDER BY b.created_at DESC LIMIT ${MAX_ITEMS}`, [userId]),
    query<SearchDbRow>(`SELECT r.id, s.name AS strategy_name, r.pine_name, r.symbol, r.timeframe, r.start_time, r.end_time, r.finished_at
        FROM optimization_runs r LEFT JOIN strategies s ON s.id = r.strategy_id
       WHERE r.owner_user_id = $1 AND r.status = 'done' ORDER BY r.created_at DESC LIMIT ${MAX_ITEMS}`, [userId]),
    query<{ id: string; title: string; kind: string; imported_at: Date }>(
      "SELECT id, title, kind, imported_at FROM imported_research_results WHERE owner_user_id = $1 ORDER BY imported_at DESC", [userId]),
    query<StressDbRow>(`${STRESS_SQL} ORDER BY st.created_at DESC LIMIT ${MAX_ITEMS}`, [userId]),
    query<RecipeDbRow>(`${RECIPE_SQL} ORDER BY q.created_at DESC LIMIT ${MAX_ITEMS}`, [userId]),
  ]);
  return {
    pineScripts: pine.rows.map((r) => ({ id: r.id, title: r.name, detail: r.kind, at: iso(r.updated_at) })),
    configs: configs.rows.map((r) => ({ id: r.id, title: `${r.strategy_name} · ${r.name}`,
      detail: `${r.symbol ?? "any market"} · ${r.timeframe}`, at: iso(r.updated_at) })),
    backtests: backtests.rows.map((r) => ({ id: r.id, title: backtestTitle(r), detail: null, at: iso(r.finished_at) })),
    searches: searches.rows.map((r) => ({ id: r.id, title: searchTitle(r), detail: null, at: iso(r.finished_at) })),
    stress: stress.rows.map((r) => ({ id: r.id, title: stressTitle(r), detail: null, at: iso(r.finished_at) })),
    recipes: recipes.rows.map((r) => ({ id: r.run_id, title: recipeTitle(r), detail: r.kind, at: iso(r.read_at) })),
    imported: imported.rows.map((r) => ({ id: r.id, title: r.title, detail: r.kind, at: iso(r.imported_at) })),
  };
}

/** SHARE-02: the account's own finished Stress analyses. */
interface StressDbRow {
  id: string; strategy_key: string; strategy_name: string; symbol: string; timeframe: string; params: unknown;
  initial_capital: number; commission_pct: number; slippage_ticks: number; benchmark_symbol: string; benchmark_interval: string;
  discovery: unknown; windows: unknown; finished_at: Date | null;
}
const STRESS_SQL = `
  SELECT st.id, s.key AS strategy_key, s.name AS strategy_name, st.symbol, st.timeframe, st.params, st.initial_capital::float8 AS initial_capital,
         st.commission_pct::float8 AS commission_pct, st.slippage_ticks, st.benchmark_symbol, st.benchmark_interval, st.discovery, st.windows, st.finished_at
    FROM stress_runs st JOIN strategies s ON s.id = st.strategy_id
   WHERE st.owner_user_id = $1 AND st.status = 'done'`;
function stressTitle(r: Pick<StressDbRow, "strategy_name" | "symbol" | "timeframe" | "benchmark_symbol">): string {
  return `Stress · ${r.strategy_name} · ${r.symbol} ${r.timeframe} · when ${r.benchmark_symbol} was under stress`;
}

/** SHARE-02: the account's own recipe runs whose results this Platform kept (RES-02, never the owner's leaderboards). */
interface RecipeDbRow { run_id: string; tree_id: string; kind: string; name: string | null; symbols: unknown; settings: unknown; results: unknown; read_at: Date }
const RECIPE_SQL = `
  SELECT q.run_id, q.tree_id, q.kind, q.name, q.symbols, q.settings, r.results, r.read_at
    FROM research_recipe_runs q JOIN research_recipe_results r ON r.run_id = q.run_id
   WHERE q.owner_user_id = $1 AND r.owner_user_id = $1 AND q.output_scope = 'run'`;
function recipeTitle(r: Pick<RecipeDbRow, "name" | "tree_id" | "kind">): string {
  return `Recipe · ${r.name ?? `${r.kind} ${r.tree_id}`}`.slice(0, 200);
}

interface BacktestDbRow {
  id: string; pine_name: string | null; strategy_key: string | null; strategy_name: string | null; symbol: string; timeframe: string;
  start_time: Date; end_time: Date; params: unknown; initial_capital: number; commission_pct: number; slippage_ticks: number;
  holdout_fraction: number | null; metrics: unknown; equity_curve: unknown; engine_fingerprint: string | null;
  result_provenance: Record<string, unknown> | null; segments: unknown; execution_truth: unknown; finished_at: Date | null;
}
/** The account's own finished ordinary backtests (not a search combination, not a Stress window). */
const BACKTEST_WHERE = `
    FROM backtests b LEFT JOIN strategies s ON s.id = b.strategy_id
   WHERE b.owner_user_id = $1 AND b.status = 'done' AND b.optimization_run_id IS NULL AND b.stress_run_id IS NULL`;
const BACKTEST_SQL = `
  SELECT b.id, b.result_provenance->'pine'->>'name' AS pine_name, s.key AS strategy_key, s.name AS strategy_name, b.symbol, b.timeframe, b.start_time, b.end_time, b.params,
         b.initial_capital, b.commission_pct, b.slippage_ticks, b.holdout_fraction, b.metrics, b.equity_curve,
         b.engine_fingerprint, b.result_provenance, b.segments, b.execution_truth, b.finished_at${BACKTEST_WHERE}`;

interface SearchDbRow {
  id: string; strategy_key: string | null; strategy_name: string | null; symbol: string; timeframe: string;
  start_time: Date; end_time: Date; base_params: unknown; varied: VariedParam[]; objective: Objective; budget: number;
  grid_size: string; total: number; sampled: boolean; seed: number | null; initial_capital: number; commission_pct: number;
  slippage_ticks: number; holdout_fraction: number; finished_at: Date | null; input_manifest: { engine?: { fingerprint?: string } } | null;
  pine_name: string | null; pine_revision: string | number | null; pine_source: string | null;
  pine_inputs: { key: string; title?: string }[] | null; pine_settings: unknown;
}
/** The account's own finished settings searches. */
const SEARCH_SQL = `
  SELECT r.id, s.key AS strategy_key, s.name AS strategy_name, r.symbol, r.timeframe, r.start_time, r.end_time, r.base_params,
         r.varied, r.objective, r.budget, r.grid_size, r.total, r.sampled, r.seed, r.initial_capital, r.commission_pct,
         r.slippage_ticks, r.holdout_fraction, r.finished_at, r.input_manifest,
         r.pine_name, r.pine_revision, r.pine_source, r.pine_inputs, r.pine_settings
    FROM optimization_runs r LEFT JOIN strategies s ON s.id = r.strategy_id
   WHERE r.owner_user_id = $1 AND r.status = 'done'`;

const day = (d: Date): string => d.toISOString().slice(0, 10);
function backtestTitle(r: Pick<BacktestDbRow, "strategy_name" | "pine_name" | "symbol" | "timeframe" | "start_time" | "end_time">): string {
  return `Backtest · ${r.strategy_name ?? r.pine_name ?? "strategy"} · ${r.symbol} ${r.timeframe} · ${day(r.start_time)} to ${day(r.end_time)}`;
}
function searchTitle(r: Pick<SearchDbRow, "strategy_name" | "pine_name" | "symbol" | "timeframe" | "start_time" | "end_time">): string {
  return `Search · ${r.strategy_name ?? r.pine_name ?? "strategy"} · ${r.symbol} ${r.timeframe} · ${day(r.start_time)} to ${day(r.end_time)}`;
}

/** A result's provenance as it may leave the account: no device, no installation row id. */
function shareableProvenance(p: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!p) return null;
  const out: Record<string, unknown> = { ...p };
  if (isRecord(out.computedOn)) {
    const { deviceId: _id, deviceName: _name, ...rest } = out.computedOn;
    out.computedOn = rest;
  }
  if (isRecord(out.pine)) {
    const { scriptId: _sid, ...rest } = out.pine;
    out.pine = rest;
  }
  return out;
}

interface Built { body: Record<string, unknown>; note: string | null }

async function tradesOf(backtestId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT trade_no, direction, entry_time, entry_price, exit_time, exit_price, qty, pnl, pnl_pct, exit_reason,
            run_up_pct, drawdown_pct, cum_profit
       FROM backtest_trades WHERE backtest_id = $1 ORDER BY trade_no LIMIT ${MAX_TRADES_PER_RESULT + 1}`, [backtestId]);
  return rows.map((t) => ({
    tradeNo: t.trade_no, direction: t.direction, entryTime: iso(t.entry_time), entryPrice: t.entry_price,
    exitTime: iso(t.exit_time), exitPrice: t.exit_price, qty: t.qty, pnl: t.pnl, pnlPct: t.pnl_pct, exitReason: t.exit_reason,
    runUpPct: t.run_up_pct, drawdownPct: t.drawdown_pct, cumProfit: t.cum_profit,
  }));
}

async function backtestBody(r: BacktestDbRow, includeOutput: boolean): Promise<Built> {
  const prov = shareableProvenance(r.result_provenance);
  const params = withoutSecretKeys(r.params);
  const pine = isRecord(prov?.pine) ? prov!.pine as Record<string, unknown> : null;
  let output: Record<string, unknown> | null = null;
  if (includeOutput) {
    const curve = Array.isArray(r.equity_curve) ? r.equity_curve : [];
    const trades = await tradesOf(r.id);
    const omitted: string[] = [];
    if (curve.length > MAX_EQUITY_POINTS_PER_RESULT) omitted.push(`the equity curve (more than ${MAX_EQUITY_POINTS_PER_RESULT} points)`);
    if (trades.length > MAX_TRADES_PER_RESULT) omitted.push(`the trade list (more than ${MAX_TRADES_PER_RESULT} trades)`);
    output = {
      equityCurve: curve.length > MAX_EQUITY_POINTS_PER_RESULT ? null : curve,
      trades: trades.length > MAX_TRADES_PER_RESULT ? null : trades,
      omitted: omitted.length > 0 ? `Left out: ${omitted.join(" and ")}.` : null,
    };
  }
  return {
    note: params.dropped.length > 0
      ? `${params.dropped.length} setting(s) named like a credential or carrying one were left out of "${backtestTitle(r)}"` : null,
    body: {
      kind: "backtest_result",
      title: backtestTitle(r),
      summary: {
        engine: {
          type: pine ? "pine" : "native",
          strategyKey: r.strategy_key, strategyName: r.strategy_name,
          pine: pine ? { name: pine.name ?? null, revision: pine.revision != null ? String(pine.revision) : null,
            sourceSha256: pine.sourceSha256 ?? null } : null,
          engineFingerprint: r.engine_fingerprint,
          engineVersion: prov?.engineVersion ?? null,
        },
        market: { symbol: r.symbol, canonicalInstrument: prov?.canonicalInstrument ?? null },
        timeframe: r.timeframe,
        startTime: iso(r.start_time), endTime: iso(r.end_time),
        assumptions: {
          initialCapital: r.initial_capital, commissionPct: r.commission_pct, slippageTicks: r.slippage_ticks,
          holdoutFraction: r.holdout_fraction, accountCurrency: prov?.accountCurrency ?? null,
          sizing: prov?.sizing ?? null, costs: prov?.costs ?? null, priceBasis: prov?.priceBasis ?? null,
          sessionMode: prov?.sessionMode ?? null, adjustmentMode: prov?.adjustmentMode ?? null,
        },
        params: params.value,
        metrics: r.metrics ?? null,
        segments: r.segments ?? null,
        executionTruth: r.execution_truth ?? null,
        resultProvenance: prov,
        finishedAt: iso(r.finished_at),
        output,
      },
    },
  };
}

async function searchBody(r: SearchDbRow): Promise<Built> {
  const { rows: kids } = await query<{ id: string; params: Record<string, unknown>; status: string; end_reason: string | null;
    metrics: never; segments: unknown; error: string | null }>(
    `SELECT id, params, status, end_reason, metrics, segments, error FROM backtests
      WHERE optimization_run_id = $1 ORDER BY optimization_ordinal ASC NULLS LAST, created_at, id`, [r.id]);
  const ranked = rankResults(kids.map((c) => ({
    backtestId: c.id, params: c.params as never, status: c.status as never, endReason: c.end_reason, metrics: c.metrics,
    segments: c.segments, error: c.error,
  })), r.varied, r.objective);
  const best = ranked.filter((row) => row.rank !== null).slice(0, SEARCH_ROWS_KEPT)
    .map(({ backtestId: _id, holdout: _h, ...row }) => row);
  const first = ranked[0];
  const base = withoutSecretKeys(r.base_params);
  const settingsDropped = r.pine_settings ? withoutSecretKeys(r.pine_settings).dropped.length : 0;
  const variedKeys = new Set(r.varied.map((v) => v.key));
  const varied = r.varied.filter((v) => !SECRET_KEY.test(v.key));
  return {
    note: base.dropped.length + settingsDropped > 0
      ? `${base.dropped.length + settingsDropped} setting(s) named like a credential or carrying one were left out of "${searchTitle(r)}"` : null,
    body: {
      kind: "search_result",
      title: searchTitle(r),
      summary: {
        engine: {
          type: r.pine_inputs ? "pine" : "native",
          strategyKey: r.strategy_key, strategyName: r.strategy_name,
          pine: r.pine_inputs ? {
            name: r.pine_name, revision: r.pine_revision != null ? String(r.pine_revision) : null,
            sourceSha256: r.pine_source ? sha256(r.pine_source) : null,
            inputs: r.pine_inputs.filter((i) => variedKeys.has(i.key) && !SECRET_KEY.test(i.key))
              .map((i) => ({ key: i.key, title: i.title ?? i.key })),
            settings: r.pine_settings ? withoutSecretKeys(r.pine_settings).value : null,
          } : null,
          engineFingerprint: r.input_manifest?.engine?.fingerprint ?? null,
        },
        market: { symbol: r.symbol },
        timeframe: r.timeframe,
        startTime: iso(r.start_time), endTime: iso(r.end_time),
        assumptions: {
          initialCapital: r.initial_capital, commissionPct: r.commission_pct, slippageTicks: r.slippage_ticks,
          holdoutFraction: r.holdout_fraction,
        },
        baseParams: base.value,
        varied,
        objective: r.objective,
        budget: r.budget, gridSize: Number(r.grid_size), total: r.total, sampled: r.sampled, seed: r.seed,
        finishedAt: iso(r.finished_at),
        tested: kids.filter((k) => k.status === "done").length,
        best,
        /** The final (holdout) window of the first-ranked setting, as the search reported it. */
        holdout: first && first.rank === 1 ? first.holdout : null,
      },
    },
  };
}

/** A script as it leaves the account. Whether it may leave (a secret in its source) is the item check's, below. */
function pineBody(r: { name: string; kind: string; source: string; revision: number | string }): Built {
  return { note: null, body: {
    kind: "pine_script", name: r.name, scriptKind: r.kind, source: r.source, revision: String(r.revision), sourceSha256: sha256(r.source),
  } };
}

/** Strips identity-named keys (a window's backtest id) from an object tree, keeping the rest as is. */
function withoutIdentity(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutIdentity);
  if (!isRecord(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !IDENTITY_KEY.test(k) && !/^backtest_?id$/i.test(k)).map(([k, x]) => [k, withoutIdentity(x)]));
}

/** SHARE-02: a Stress analysis — its windows (with hindsight) and each window's own result. */
async function stressBody(r: StressDbRow): Promise<Built> {
  const { rows } = await query<{ id: string; start_time: Date; end_time: Date; metrics: unknown; status: string }>(
    "SELECT id, start_time, end_time, metrics, status FROM backtests WHERE stress_run_id = $1", [r.id]);
  const byId = new Map(rows.map((w) => [w.id, w]));
  const windows = (Array.isArray(r.windows) ? r.windows : []).map((w) => {
    const row = isRecord(w) && typeof w.backtestId === "string" ? byId.get(w.backtestId) : undefined;
    return { ...(withoutIdentity(w) as Record<string, unknown>), result: row ? { status: row.status, metrics: row.metrics ?? null } : null };
  });
  const params = withoutSecretKeys(r.params);
  const starts = rows.map((w) => w.start_time.getTime());
  const ends = rows.map((w) => w.end_time.getTime());
  return {
    note: params.dropped.length > 0 ? `${params.dropped.length} setting(s) named like a credential were left out of "${stressTitle(r)}"` : null,
    body: {
      kind: "stress_result", title: stressTitle(r),
      summary: {
        engine: { type: "native", strategyKey: r.strategy_key, strategyName: r.strategy_name },
        market: { symbol: r.symbol }, timeframe: r.timeframe,
        startTime: starts.length > 0 ? new Date(Math.min(...starts)).toISOString() : null,
        endTime: ends.length > 0 ? new Date(Math.max(...ends)).toISOString() : null,
        assumptions: { initialCapital: r.initial_capital, commissionPct: r.commission_pct, slippageTicks: r.slippage_ticks },
        params: params.value,
        benchmark: { symbol: r.benchmark_symbol, interval: r.benchmark_interval },
        methodology: "Stress windows are chosen with hindsight from the benchmark's own prices; they are not out-of-sample evidence.",
        discovery: withoutIdentity(r.discovery),
        windows,
        finishedAt: iso(r.finished_at),
      },
    },
  };
}

/** SHARE-02: an account's own recipe run, as this Platform kept it (bounded summary, RES-02). */
function recipeBody(r: RecipeDbRow): Built {
  return { note: null, body: {
    kind: "recipe_result", title: recipeTitle(r),
    summary: {
      recipe: { treeId: r.tree_id, kind: r.kind, name: r.name },
      symbols: Array.isArray(r.symbols) ? r.symbols : [],
      settings: withoutSecretKeys(r.settings).value,
      results: r.results,
      methodology: r.kind === "search"
        ? "Best setting per symbol, chosen and scored on the same dates (in-sample)."
        : r.kind === "walk-forward" ? "Each fold trained on earlier data and tested on the data after it (out-of-sample)."
          : "Saved settings re-tested on dates they were not chosen on.",
      finishedAt: iso(r.read_at),
    },
  } };
}

function provenanceOf(label: string, importSource: unknown): ItemProvenance {
  if (isRecord(importSource)) {
    const first = isRecord(importSource.originalSource) ? importSource.originalSource as unknown as FirstSource : {
      label: String(importSource.sourceLabel ?? DEFAULT_SOURCE_LABEL),
      exportId: typeof importSource.exportId === "string" ? importSource.exportId : null,
      exportedAt: typeof importSource.exportedAt === "string" ? importSource.exportedAt : null,
    };
    return { exportedBy: label, origin: "imported", originalSource: first };
  }
  return { exportedBy: label, origin: "created", originalSource: null };
}

function recipeIds(v: readonly string[] | undefined): string[] {
  const list = [...new Set((v ?? []).map(String))];
  if (list.some((id) => !RECIPE_RUN.test(id))) throw new ResearchFileError("Choose recipe runs by id.");
  return list;
}

function ids(v: readonly string[] | undefined, what: string): string[] {
  const list = [...new Set((v ?? []).map(String))];
  if (list.some((id) => !UUID.test(id))) throw new ResearchFileError(`Choose ${what} by id.`);
  return list;
}

/**
 * Builds a file of THIS account's own records: the ones it names, or all of
 * them. A record that is not the account's own (another account's id, a
 * built-in script, an unfinished run) is refused by name, never silently
 * included or skipped.
 */
export async function buildResearchExport(input: {
  userId: string; select: "all" | ExportSelection; includeOutput?: boolean; label?: unknown; now?: Date; exportId?: string;
}): Promise<{ document: ResearchFileDocument; notes: string[] }> {
  const label = parseSourceLabel(input.label);
  const all = input.select === "all";
  const sel = all ? {} : input.select as ExportSelection;
  const want = {
    pine: all ? null : ids(sel.pineScripts, "scripts"), configs: all ? null : ids(sel.configs, "configs"),
    backtests: all ? null : ids(sel.backtests, "backtests"), searches: all ? null : ids(sel.searches, "searches"),
    imported: all ? null : ids(sel.imported, "imported results"),
    stress: all ? null : ids(sel.stress, "Stress analyses"),
    recipes: all ? null : recipeIds(sel.recipes),
  };
  const asked = Object.values(want).reduce((n, l) => n + (l?.length ?? 0), 0);
  if (!all && asked === 0) throw new ResearchFileError("Choose what to export, or export everything.");
  if (asked > MAX_ITEMS) throw new ResearchFileError(`At most ${MAX_ITEMS} items fit in one file. Export in smaller selections.`);

  const owned = (l: string[] | null, sql: string, param: number, type = "uuid") => l === null ? "" : ` AND ${sql} = ANY($${param}::${type}[])`;
  const [pine, configs, backtests, searches, imported, stress, recipes] = await Promise.all([
    query<{ id: string; name: string; kind: string; source: string; revision: number; import_source: unknown }>(
      `SELECT id, name, kind, source, revision, import_source FROM pine_scripts WHERE user_id = $1${owned(want.pine, "id", 2)} ORDER BY lower(name)`,
      want.pine ? [input.userId, want.pine] : [input.userId]),
    query<{ id: string; strategy_key: string; strategy_name: string; name: string; symbol: string | null; timeframe: string;
      params: unknown; import_source: unknown }>(
      `SELECT c.id, s.key AS strategy_key, s.name AS strategy_name, c.name, c.symbol, c.timeframe, c.params, c.import_source
         FROM strategy_configs c JOIN strategies s ON s.id = c.strategy_id
        WHERE c.owner_user_id = $1${owned(want.configs, "c.id", 2)} ORDER BY s.key, c.name`,
      want.configs ? [input.userId, want.configs] : [input.userId]),
    query<BacktestDbRow>(`${BACKTEST_SQL}${owned(want.backtests, "b.id", 2)} ORDER BY b.created_at`,
      want.backtests ? [input.userId, want.backtests] : [input.userId]),
    query<SearchDbRow>(`${SEARCH_SQL}${owned(want.searches, "r.id", 2)} ORDER BY r.created_at`,
      want.searches ? [input.userId, want.searches] : [input.userId]),
    query<{ id: string; kind: string; title: string; summary: unknown; import_source: unknown }>(
      `SELECT id, kind, title, summary, import_source FROM imported_research_results
        WHERE owner_user_id = $1${owned(want.imported, "id", 2)} ORDER BY imported_at`,
      want.imported ? [input.userId, want.imported] : [input.userId]),
    query<StressDbRow>(`${STRESS_SQL}${owned(want.stress, "st.id", 2)} ORDER BY st.created_at`,
      want.stress ? [input.userId, want.stress] : [input.userId]),
    query<RecipeDbRow>(`${RECIPE_SQL}${owned(want.recipes, "q.run_id", 2, "text")} ORDER BY q.created_at`,
      want.recipes ? [input.userId, want.recipes] : [input.userId]),
  ]);
  const missing = (l: string[] | null, rows: { id: string }[], what: string): string | null => {
    if (l === null) return null;
    const found = new Set(rows.map((r) => r.id));
    const gone = l.filter((id) => !found.has(id));
    return gone.length > 0 ? `${gone.length} chosen ${what}` : null;
  };
  const absent = [missing(want.pine, pine.rows, "script(s)"), missing(want.configs, configs.rows, "config(s)"),
    missing(want.backtests, backtests.rows, "backtest(s)"), missing(want.searches, searches.rows, "search(es)"),
    missing(want.imported, imported.rows, "imported result(s)"), missing(want.stress, stress.rows, "Stress analysis(es)"),
    missing(want.recipes, recipes.rows.map((r) => ({ id: r.run_id })), "recipe run(s)")].filter(Boolean);
  if (absent.length > 0) {
    throw new ResearchFileError(`Not yours to export: ${absent.join(", ")}. Only your own scripts and configs, `
      + "your own finished backtests, searches, Stress analyses and recipe runs, and results you imported can be shared.");
  }
  const count = pine.rows.length + configs.rows.length + backtests.rows.length + searches.rows.length + imported.rows.length
    + stress.rows.length + recipes.rows.length;
  if (count === 0) throw new ResearchFileError("You have nothing to export yet.");
  if (count > MAX_ITEMS) throw new ResearchFileError(`You have ${count} items; at most ${MAX_ITEMS} fit in one file. Export in smaller selections.`);

  const built: { body: Record<string, unknown>; importSource: unknown; note: string | null }[] = [];
  for (const r of pine.rows) built.push({ ...pineBody(r), importSource: r.import_source });
  for (const r of configs.rows) {
    const params = withoutSecretKeys(r.params);
    built.push({ importSource: r.import_source,
      note: params.dropped.length > 0 ? `${params.dropped.length} setting(s) named like a credential or carrying one were left out of "${r.name}"` : null,
      body: { kind: "strategy_config", strategy: { key: r.strategy_key, name: r.strategy_name }, name: r.name,
        market: r.symbol, timeframe: r.timeframe, params: params.value } });
  }
  for (const r of backtests.rows) built.push({ ...(await backtestBody(r, input.includeOutput === true)), importSource: null });
  for (const r of searches.rows) built.push({ ...(await searchBody(r)), importSource: null });
  for (const r of stress.rows) built.push({ ...(await stressBody(r)), importSource: null });
  for (const r of recipes.rows) built.push({ ...recipeBody(r), importSource: null });
  for (const r of imported.rows) {
    built.push({ importSource: r.import_source, note: null,
      body: { kind: ITEM_KIND_OF[r.kind as ImportedKind] ?? "backtest_result", title: r.title, summary: r.summary } });
  }
  // Never write an item this product would not read back. Review L1: a record
  // chosen by name that cannot be shared is refused, in words; under "export
  // everything" it is left out with a note naming it and why, and the rest go.
  const notes: string[] = [];
  const items: Record<string, unknown>[] = [];
  for (const b of built) {
    const item = { ...b.body, provenance: provenanceOf(label, b.importSource) };
    const signed = { ...item, digest: researchItemDigest(item) };
    const check = parseItem(JSON.parse(JSON.stringify(signed)), items.length);
    if (check.problems.length > 0) {
      const name = String(b.body.name ?? b.body.title ?? "An item").slice(0, MAX_NAME);
      const fix = b.body.kind === "pine_script" && /secret value|credential/.test(check.problems[0]!)
        ? " Replace it with a placeholder such as REPLACE_ME before sharing the script." : "";
      if (!all) throw new ResearchFileError(`"${name}" cannot be shared: ${check.problems[0]}.${fix}`);
      notes.push(`"${name}" was left out: ${check.problems[0]}`);
      continue;
    }
    if (b.note) notes.push(b.note);
    items.push(signed);
  }
  if (items.length === 0) throw new ResearchFileError(`Nothing could be exported. ${notes.join(" · ")}.`);
  const document: ResearchFileDocument = {
    format: RESEARCH_FILE_FORMAT,
    exportId: input.exportId ?? randomUUID(),
    exportedAt: (input.now ?? new Date()).toISOString(),
    source: { label },
    itemCount: items.length,
    notice: NOTICE,
    items,
  };
  // The size the import measures: the file as JSON, compact (review M2 — the page measures the same, after parsing).
  const size = Buffer.byteLength(JSON.stringify(document));
  if (size > MAX_FILE_BYTES) {
    throw new ResearchFileError(`The file would be ${Math.ceil(size / 1024 / 1024)} MB, more than the ${MAX_FILE_BYTES / 1024 / 1024} MB one import can take. `
      + "Export in smaller selections, or without trades and equity curves.");
  }
  parseResearchFile(JSON.parse(JSON.stringify(document)));
  return { document, notes };
}

// ── import: parse ───────────────────────────────────────────────────────────

const DOC_KEYS = new Set(["format", "exportId", "exportedAt", "source", "itemCount", "notice", "items"]);
const ITEM_KEYS: Record<ItemKind, ReadonlySet<string>> = {
  pine_script: new Set(["kind", "name", "scriptKind", "source", "revision", "sourceSha256", "provenance", "digest"]),
  strategy_config: new Set(["kind", "strategy", "name", "market", "timeframe", "params", "provenance", "digest"]),
  backtest_result: new Set(["kind", "title", "summary", "provenance", "digest"]),
  search_result: new Set(["kind", "title", "summary", "provenance", "digest"]),
  stress_result: new Set(["kind", "title", "summary", "provenance", "digest"]),
  recipe_result: new Set(["kind", "title", "summary", "provenance", "digest"]),
};
const SUMMARY_KEYS: Record<ResultKind, ReadonlySet<string>> = {
  stress_result: new Set(["engine", "market", "timeframe", "startTime", "endTime", "assumptions", "params", "benchmark",
    "methodology", "discovery", "windows", "finishedAt"]),
  recipe_result: new Set(["recipe", "symbols", "settings", "results", "methodology", "finishedAt"]),
  backtest_result: new Set(["engine", "market", "timeframe", "startTime", "endTime", "assumptions", "params", "metrics",
    "segments", "executionTruth", "resultProvenance", "finishedAt", "output"]),
  search_result: new Set(["engine", "market", "timeframe", "startTime", "endTime", "assumptions", "baseParams", "varied",
    "objective", "budget", "gridSize", "total", "sampled", "seed", "finishedAt", "tested", "best", "holdout"]),
};
const MARKET = /^[A-Za-z0-9:._/-]{1,120}$/;

export interface ParsedItem {
  index: number;
  kind: ItemKind | null;
  digest: string;
  title: string;
  problems: string[];
  provenance: ItemProvenance | null;
  /** The validated content; null when invalid. */
  body: Record<string, unknown> | null;
}
export interface ParsedFile { exportId: string; exportedAt: string; sourceLabel: string; items: ParsedItem[] }

function text(v: unknown, field: string, problems: string[], max = MAX_TEXT, required = true): string | null {
  if (v === null || v === undefined || v === "") { if (required) problems.push(`${field} is missing`); return null; }
  if (typeof v !== "string") { problems.push(`${field} must be text`); return null; }
  if (v.length > max) problems.push(`${field} is longer than ${max} characters`);
  return v;
}

/** A name, title or label: text without format (bidi) characters or line separators (review L3). */
function nameText(v: unknown, field: string, problems: string[], max: number, required = true): string | null {
  const t = text(v, field, problems, max, required);
  if (t !== null && (FORMAT_CHAR.test(t) || /[\n\r\t]/.test(t))) problems.push(`${field} contains a text-direction or invisible formatting character`);
  return t;
}

function stamp(v: unknown, field: string, problems: string[], required = true): string | null {
  if (v === null || v === undefined || v === "") { if (required) problems.push(`${field} is missing`); return null; }
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) { problems.push(`${field} is not a date`); return null; }
  if (ms > Date.now() + 60_000) problems.push(`${field} is in the future`);
  return new Date(ms).toISOString();
}

function unknownKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>, label: string, problems: string[]): void {
  const extra = Object.keys(raw).filter((k) => !allowed.has(k));
  for (const key of extra.slice(0, 5)) problems.push(`${label} has an unrecognised field ${JSON.stringify(key.slice(0, 40))}`);
  if (extra.length > 5) problems.push(`${label} has ${extra.length - 5} more unrecognised fields`);
}

function parseProvenance(raw: unknown, problems: string[]): ItemProvenance | null {
  if (!isRecord(raw)) { problems.push("provenance is missing"); return null; }
  unknownKeys(raw, new Set(["exportedBy", "origin", "originalSource"]), "provenance", problems);
  const exportedBy = nameText(raw.exportedBy, "provenance.exportedBy", problems, MAX_LABEL);
  if (exportedBy && exportedBy.includes("@")) problems.push("provenance.exportedBy looks like an email address");
  if (raw.origin !== "created" && raw.origin !== "imported") problems.push("provenance.origin must be created or imported");
  let originalSource: FirstSource | null = null;
  if (raw.originalSource !== null && raw.originalSource !== undefined) {
    const s = raw.originalSource;
    if (!isRecord(s)) problems.push("provenance.originalSource must be an object or null");
    else {
      unknownKeys(s, new Set(["label", "exportId", "exportedAt"]), "provenance.originalSource", problems);
      const label = nameText(s.label, "provenance.originalSource.label", problems, MAX_LABEL);
      if (label && label.includes("@")) problems.push("provenance.originalSource.label looks like an email address");
      const exportId = s.exportId === null || s.exportId === undefined ? null : String(s.exportId);
      if (exportId !== null && !UUID.test(exportId)) problems.push("provenance.originalSource.exportId is not an export id");
      originalSource = { label: label ?? "", exportId, exportedAt: stamp(s.exportedAt, "provenance.originalSource.exportedAt", problems, false) };
    }
  }
  return exportedBy ? { exportedBy, origin: raw.origin === "imported" ? "imported" : "created", originalSource } : null;
}

function countOutput(raw: Record<string, unknown>): { trades: number; points: number } {
  const summary = isRecord(raw.summary) ? raw.summary : null;
  const output = summary && isRecord(summary.output) ? summary.output : null;
  return {
    trades: output && Array.isArray(output.trades) ? output.trades.length : 0,
    points: output && Array.isArray(output.equityCurve) ? output.equityCurve.length : 0,
  };
}

/** SHARE-02: a recipe run's kept summary (backend `research/recipeResults.ts`). */
function parseRecipeSummary(raw: Record<string, unknown>, problems: string[]): void {
  const r = raw.recipe;
  if (!isRecord(r) || typeof r.treeId !== "string" || !TREE.test(r.treeId) || typeof r.kind !== "string" || !RECIPE_KINDS.has(r.kind)) {
    problems.push("summary.recipe must name a recipe and its kind");
  } else {
    unknownKeys(r, new Set(["treeId", "kind", "name"]), "summary.recipe", problems);
    nameText(r.name, "summary.recipe.name", problems, 200, false);
  }
  if (!Array.isArray(raw.symbols) || raw.symbols.length > 50 || !raw.symbols.every((x) => typeof x === "string" && MARKET.test(x))) {
    problems.push("summary.symbols must list at most 50 markets");
  }
  if (!isRecord(raw.settings)) problems.push("summary.settings must be an object");
  const res = raw.results;
  if (!isRecord(res) || res.kind !== (isRecord(r) ? r.kind : undefined) || res.provisional !== false) {
    problems.push("summary.results must be the finished results of that recipe");
  } else {
    unknownKeys(res, new Set(["kind", "provisional", "readAt", "incomplete", "search", "folds", "retests"]), "summary.results", problems);
    if (res.incomplete !== undefined && res.incomplete !== null) text(res.incomplete, "summary.results.incomplete", problems, 1_000);
    for (const k of ["search", "folds", "retests"]) {
      if (res[k] !== undefined && (!Array.isArray(res[k]) || (res[k] as unknown[]).length > 2_000)) problems.push(`summary.results.${k} must be a list`);
    }
  }
}

function parseSummary(kind: ResultKind, raw: unknown, problems: string[]): Record<string, unknown> | null {
  if (!isRecord(raw)) { problems.push("summary is missing"); return null; }
  unknownKeys(raw, SUMMARY_KEYS[kind], "summary", problems);
  if (kind === "recipe_result") { parseRecipeSummary(raw, problems); return raw; }
  const engine = raw.engine;
  if (!isRecord(engine) || (engine.type !== "native" && engine.type !== "pine")) problems.push("summary.engine must say native or pine");
  const market = raw.market;
  if (!isRecord(market) || typeof market.symbol !== "string" || !MARKET.test(market.symbol)) problems.push("summary.market must name its market");
  if (typeof raw.timeframe !== "string" || !isInterval(raw.timeframe)) problems.push("summary.timeframe is not a timeframe");
  // A Stress analysis's span is its windows' (none: no window ran).
  const start = stamp(raw.startTime, "summary.startTime", problems, kind !== "stress_result" || raw.startTime !== null);
  const end = stamp(raw.endTime, "summary.endTime", problems, kind !== "stress_result" || raw.endTime !== null);
  if (start && end && Date.parse(start) >= Date.parse(end)) problems.push("summary.startTime must be before summary.endTime");
  if (!isRecord(raw.assumptions)) problems.push("summary.assumptions is missing (capital, fees, slippage)");
  else for (const k of ["initialCapital", "commissionPct", "slippageTicks"]) {
    if (typeof raw.assumptions[k] !== "number" || !Number.isFinite(raw.assumptions[k] as number)) problems.push(`summary.assumptions.${k} must be a number`);
  }
  if (kind === "backtest_result") {
    if (!isRecord(raw.metrics)) problems.push("summary.metrics is missing");
    if (raw.output !== null && raw.output !== undefined) {
      const o = raw.output;
      if (!isRecord(o)) problems.push("summary.output must be an object or null");
      else {
        unknownKeys(o, new Set(["equityCurve", "trades", "omitted"]), "summary.output", problems);
        if (o.trades !== null && o.trades !== undefined && !Array.isArray(o.trades)) problems.push("summary.output.trades must be a list");
        if (o.equityCurve !== null && o.equityCurve !== undefined && !Array.isArray(o.equityCurve)) problems.push("summary.output.equityCurve must be a list");
        if (Array.isArray(o.trades) && o.trades.length > MAX_TRADES_PER_RESULT) problems.push(`it lists more than ${MAX_TRADES_PER_RESULT} trades`);
        if (Array.isArray(o.equityCurve) && o.equityCurve.length > MAX_EQUITY_POINTS_PER_RESULT) problems.push(`its equity curve has more than ${MAX_EQUITY_POINTS_PER_RESULT} points`);
      }
    }
  } else if (kind === "stress_result") {
    if (!isRecord(raw.benchmark) || typeof raw.benchmark.symbol !== "string" || !MARKET.test(raw.benchmark.symbol)) problems.push("summary.benchmark must name its market");
    if (!Array.isArray(raw.windows) || raw.windows.length > 200) problems.push("summary.windows must list at most 200 windows");
    if (!isRecord(raw.params)) problems.push("summary.params must be an object");
  } else {
    if (!Array.isArray(raw.varied)) problems.push("summary.varied must list the ranges searched");
    if (!Array.isArray(raw.best)) problems.push("summary.best must list the ranked settings");
    else if (raw.best.length > SEARCH_ROWS_KEPT) problems.push(`summary.best lists more than ${SEARCH_ROWS_KEPT} settings`);
  }
  return raw;
}

function parseItem(raw: unknown, index: number): ParsedItem {
  const problems: string[] = [];
  if (!isRecord(raw)) return { index, kind: null, digest: "", title: `Item ${index + 1}`, problems: ["the item is not an object"], provenance: null, body: null };
  const kind = (ITEM_KINDS as readonly unknown[]).includes(raw.kind) ? raw.kind as ItemKind : null;
  const title = typeof raw.name === "string" ? raw.name.slice(0, MAX_NAME)
    : typeof raw.title === "string" ? raw.title.slice(0, 200) : `Item ${index + 1}`;
  const statedDigest = typeof raw.digest === "string" && /^[0-9a-f]{64}$/.test(raw.digest) ? raw.digest : null;
  const forbidden = forbiddenContent(raw, 3);
  if (forbidden) return { index, kind, digest: statedDigest ?? "", title, problems: [forbidden], provenance: null, body: null };
  const digest = researchItemDigest(raw);
  if (statedDigest === null) problems.push("the item has no digest");
  else if (statedDigest !== digest) problems.push("the item was changed after it was exported (its digest does not match)");
  if (!kind) {
    problems.push("the item is not a script, config, backtest, search, Stress analysis or recipe run");
    return { index, kind, digest: statedDigest ?? digest, title, problems, provenance: null, body: null };
  }
  unknownKeys(raw, ITEM_KEYS[kind], "the item", problems);
  const provenance = parseProvenance(raw.provenance, problems);
  let body: Record<string, unknown> | null = null;
  if (kind === "pine_script") {
    const name = nameText(raw.name, "name", problems, MAX_NAME)?.trim() ?? null;
    const source = text(raw.source, "source", problems, MAX_PINE_SOURCE);
    if (raw.scriptKind !== "indicator" && raw.scriptKind !== "strategy") problems.push("scriptKind must be indicator or strategy");
    if (typeof raw.revision !== "string" || !/^[0-9]{1,19}$/.test(raw.revision)) problems.push("revision must be a whole number");
    if (source !== null && raw.sourceSha256 !== sha256(source)) problems.push("sourceSha256 does not match the source");
    if (source !== null) {
      const lines = secretLikeLines(source);
      if (lines.length > 0) problems.push(`the source appears to hold a secret value (line ${lines.slice(0, 3).join(", ")})`);
    }
    if (name && source !== null) body = { name, source, scriptKind: raw.scriptKind, revision: raw.revision };
  } else if (kind === "strategy_config") {
    const name = nameText(raw.name, "name", problems, MAX_NAME)?.trim() ?? null;
    const s = raw.strategy;
    if (!isRecord(s) || typeof s.key !== "string" || !/^[a-z0-9_]{1,64}$/.test(s.key)) problems.push("strategy must name a strategy key");
    if (isRecord(s)) nameText(s.name, "strategy.name", problems, MAX_NAME, false);
    // Review L4: the same market identity a result may carry (a ticker or a canonical id); whether this
    // installation tracks it is the preview's question ("incompatible here"), not the file's.
    if (raw.market !== null && (typeof raw.market !== "string" || !MARKET.test(raw.market))) problems.push("market must name a market or be null");
    if (typeof raw.timeframe !== "string" || !isInterval(raw.timeframe)) problems.push("timeframe is not a timeframe");
    if (!isRecord(raw.params)) problems.push("params must be an object");
    if (name && isRecord(s) && typeof s.key === "string") {
      body = { name, strategyKey: s.key, strategyName: typeof s.name === "string" ? s.name.slice(0, MAX_NAME) : s.key,
        market: raw.market ?? null, timeframe: raw.timeframe, params: raw.params };
    }
  } else {
    const t = nameText(raw.title, "title", problems, 200);
    const summary = parseSummary(kind as ResultKind, raw.summary, problems);
    if (t && summary) body = { title: t, summary };
  }
  return { index, kind, digest: statedDigest ?? digest, title, problems, provenance,
    body: problems.length === 0 ? body : null };
}

/** Whole-file checks (refused with 400), then each item on its own (an invalid item is reported, not fatal). */
export function parseResearchFile(raw: unknown): ParsedFile {
  if (!isRecord(raw)) throw new ResearchFileError("This is not a research file.");
  if (raw.format !== RESEARCH_FILE_FORMAT) {
    throw new ResearchFileError(`This is not a research file (expected format ${RESEARCH_FILE_FORMAT}).`);
  }
  const header = forbiddenContent({ ...raw, items: null }, 1);
  if (header) throw new ResearchFileError(`The file's header cannot be read: ${header}.`);
  const extra = Object.keys(raw).filter((k) => !DOC_KEYS.has(k));
  if (extra.length > 0) throw new ResearchFileError(`The file has unrecognised fields: ${extra.slice(0, 5).map((k) => k.slice(0, 40)).join(", ")}.`);
  if (typeof raw.exportId !== "string" || !UUID.test(raw.exportId)) throw new ResearchFileError("The file has no valid export id.");
  const exportedAt = typeof raw.exportedAt === "string" && Number.isFinite(Date.parse(raw.exportedAt)) ? new Date(raw.exportedAt).toISOString() : null;
  if (!exportedAt) throw new ResearchFileError("The file has no valid export date.");
  if (!isRecord(raw.source)) throw new ResearchFileError("The file does not say where it came from (source).");
  let sourceLabel: string;
  try { sourceLabel = parseSourceLabel(raw.source.label); } catch { throw new ResearchFileError("The file's source name is not valid."); }
  if (!Array.isArray(raw.items)) throw new ResearchFileError("The file has no list of items.");
  if (raw.items.length === 0) throw new ResearchFileError("The file has nothing in it.");
  if (raw.items.length > MAX_ITEMS) {
    throw new ResearchFileError(`The file has ${raw.items.length} items, more than the ${MAX_ITEMS} one import can take. Ask for it in smaller selections.`);
  }
  let trades = 0;
  let points = 0;
  for (const item of raw.items) {
    if (!isRecord(item)) continue;
    const n = countOutput(item);
    trades += n.trades;
    points += n.points;
  }
  if (trades > MAX_TRADES_PER_FILE || points > MAX_EQUITY_POINTS_PER_FILE) {
    throw new ResearchFileError(`The file carries ${trades} trades and ${points} equity points; one import takes at most `
      + `${MAX_TRADES_PER_FILE} and ${MAX_EQUITY_POINTS_PER_FILE}. Ask for it in smaller selections.`);
  }
  const items = raw.items.map(parseItem);
  const seen = new Set<string>();
  for (const it of items) {
    if (!it.digest) continue;
    if (seen.has(it.digest)) it.problems.push("this item appears more than once in the file");
    seen.add(it.digest);
  }
  for (const it of items) if (it.problems.length > 0) it.body = null;
  return { exportId: raw.exportId.toLowerCase(), exportedAt, sourceLabel, items };
}

// ── import: classify against THIS account ───────────────────────────────────

export type ResearchCategory = "new" | "identical" | "conflict" | "incompatible" | "invalid";
export const RESEARCH_CATEGORIES: readonly ResearchCategory[] = ["new", "identical", "conflict", "incompatible", "invalid"];

export interface PreviewItem {
  index: number;
  digest: string;
  kind: ItemKind | null;
  title: string;
  category: ResearchCategory;
  reasons: string[];
  /** Adopted by "Adopt all"? Conflicts never are: they need their own choice ("add as a copy"). */
  inBulk: boolean;
  /** What adopting would be called here (a copy's new name for a conflict). */
  adoptAs: string | null;
  provenance: ItemProvenance | null;
  /** Results only: what the file states, to read before adopting. Figures are the source's. */
  summary: Record<string, unknown> | null;
}
export interface ResearchPreview {
  format: typeof RESEARCH_FILE_FORMAT;
  exportId: string;
  exportedAt: string;
  sourceLabel: string;
  itemCount: number;
  counts: Record<ResearchCategory, number>;
  items: PreviewItem[];
}

type Db = Pick<PoolClient, "query">;

function copyName(name: string, taken: ReadonlySet<string>): string {
  for (let n = 1; n < 1000; n += 1) {
    const candidate = `${name.slice(0, MAX_NAME - 14)} (imported${n === 1 ? "" : ` ${n}`})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${name.slice(0, MAX_NAME - 40)} (imported ${randomUUID().slice(0, 8)})`;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** Sorts each item into one category for THIS account, with plain reasons. Reads only; writes nothing. */
export async function classifyResearchFile(db: Db, parsed: ParsedFile, userId: string): Promise<ResearchPreview> {
  // One connection, one query at a time (a pg client does not interleave queries).
  const scripts = await db.query<{ name: string; source: string }>("SELECT name, source FROM pine_scripts WHERE user_id = $1", [userId]);
  const configs = await db.query<{ key: string; name: string; symbol: string | null; timeframe: string; params: unknown }>(
    `SELECT s.key, c.name, c.symbol, c.timeframe, c.params FROM strategy_configs c JOIN strategies s ON s.id = c.strategy_id
      WHERE c.owner_user_id = $1`, [userId]);
  const strategies = await db.query<{ key: string }>("SELECT key FROM strategies");
  const imported = await db.query<{ item_digest: string }>("SELECT item_digest FROM imported_research_results WHERE owner_user_id = $1", [userId]);
  const markets = new Set<string>();
  const wantMarkets = [...new Set(parsed.items.flatMap((i) => i.kind === "strategy_config" && typeof i.body?.market === "string" ? [i.body.market] : []))];
  if (wantMarkets.length > 0) {
    const { rows } = await db.query<{ symbol: string }>("SELECT symbol FROM symbols WHERE symbol = ANY($1::text[])", [wantMarkets]);
    for (const r of rows) markets.add(r.symbol);
  }
  const scriptByName = new Map(scripts.rows.map((r) => [r.name.toLowerCase(), r]));
  const scriptNames = new Set(scriptByName.keys());
  const configByName = new Map(configs.rows.map((r) => [`${r.key}\u0000${r.name}`, r]));
  const configNames = new Map<string, Set<string>>();
  for (const r of configs.rows) configNames.set(r.key, (configNames.get(r.key) ?? new Set()).add(r.name.toLowerCase()));
  const knownStrategies = new Set(strategies.rows.map((r) => r.key));
  const importedDigests = new Set(imported.rows.map((r) => r.item_digest));

  const counts = Object.fromEntries(RESEARCH_CATEGORIES.map((c) => [c, 0])) as Record<ResearchCategory, number>;
  const items = parsed.items.map((p): PreviewItem => {
    const done = (category: ResearchCategory, reasons: string[], adoptAs: string | null): PreviewItem => {
      counts[category] += 1;
      const isResult = p.kind !== null && RESULT_KINDS.includes(p.kind);
      return { index: p.index, digest: p.digest, kind: p.kind, title: p.title, category, reasons,
        inBulk: category === "new", adoptAs, provenance: p.provenance,
        summary: isResult && p.body ? p.body.summary as Record<string, unknown> : null };
    };
    if (p.problems.length > 0 || !p.body) return done("invalid", p.problems.length > 0 ? p.problems : ["the item is incomplete"], null);
    const b = p.body;
    if (p.kind === "pine_script") {
      const name = String(b.name);
      const mine = scriptByName.get(name.toLowerCase());
      if (!mine && !scriptNames.has(name.toLowerCase())) {
        scriptNames.add(name.toLowerCase());
        return done("new", ["New for you: a Pine script, saved to your scripts. It is not run or added to a chart."], name);
      }
      if (mine && mine.source === b.source) return done("identical", ["You already have this script with the same source."], null);
      const copy = copyName(name, scriptNames);
      scriptNames.add(copy.toLowerCase());
      return done("conflict", [mine
        ? `You already have a script named "${mine.name}" with different source (another version). Keep yours, or add this one as "${copy}".`
        : `Another script in this file is also named "${name}". Add this one as "${copy}", or leave it out.`], copy);
    }
    if (p.kind === "strategy_config") {
      const key = String(b.strategyKey);
      const name = String(b.name);
      if (!knownStrategies.has(key)) return done("incompatible", [`This installation has no strategy "${key}", so the config has nothing to apply to.`], null);
      if (typeof b.market === "string" && !markets.has(b.market)) {
        return done("incompatible", [`This installation does not track ${b.market} yet. Open it on the chart once, then import again.`], null);
      }
      const mine = configByName.get(`${key}\u0000${name}`);
      const taken = configNames.get(key) ?? new Set<string>();
      configNames.set(key, taken);
      if (!mine && !taken.has(name.toLowerCase())) {
        taken.add(name.toLowerCase());
        return done("new", [`New for you: a saved config for ${String(b.strategyName)}. Nothing runs until you start a backtest.`], name);
      }
      if (mine && mine.symbol === b.market && mine.timeframe === b.timeframe && sameJson(mine.params, b.params)) {
        return done("identical", ["You already have this config with the same settings."], null);
      }
      const copy = copyName(name, taken);
      taken.add(copy.toLowerCase());
      return done("conflict", [mine
        ? `You already have a config named "${name}" for this strategy with different settings. Keep yours, or add this one as "${copy}".`
        : `Another config in this file is also named "${name}". Add this one as "${copy}", or leave it out.`], copy);
    }
    if (importedDigests.has(p.digest)) return done("identical", ["You already imported this result."], null);
    return done("new", ["Computed by the source, not reproduced here. Importing keeps it as a read-only result; run it yourself to reproduce it."],
      String(b.title));
  });
  return { format: RESEARCH_FILE_FORMAT, exportId: parsed.exportId, exportedAt: parsed.exportedAt,
    sourceLabel: parsed.sourceLabel, itemCount: items.length, counts, items };
}

/** Preview only: validates and classifies. Writes nothing; adopts nothing; runs nothing. */
export async function previewResearchFile(db: Db, raw: unknown, userId: string): Promise<ResearchPreview> {
  return classifyResearchFile(db, parseResearchFile(raw), userId);
}

// ── adoption ────────────────────────────────────────────────────────────────

export interface AdoptRequest {
  /** Every item "Adopt all" covers, or the digests of the items chosen one by one. */
  select: "all" | readonly string[];
  /** Conflicts the account chose to add as a renamed copy, by digest. Every other conflict keeps the account's own. */
  copy: readonly string[];
}
export interface AdoptResult {
  exportId: string;
  adopted: { index: number; digest: string; kind: ItemKind; name: string }[];
  skipped: { index: number; digest: string; category: ResearchCategory; reason: string }[];
}

export function parseAdoptRequest(raw: unknown): { document: unknown; request: AdoptRequest } {
  if (!isRecord(raw)) throw new ResearchFileError("Send the file and what to adopt.");
  const digests = (v: unknown, field: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MAX_ITEMS || !v.every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d))) {
      throw new ResearchFileError(`${field} must list items by their digest.`);
    }
    return [...new Set(v as string[])];
  };
  const select = raw.select === "all" ? "all" as const : digests(raw.select, "select");
  const copy = digests(raw.copy, "copy");
  if (select !== "all" && select.length === 0 && copy.length === 0) throw new ResearchFileError("Choose what to adopt: Adopt all, or select items.");
  return { document: raw.document, request: { select, copy } };
}

/** What a Pine script compiles to here, without running it: only its kind (indicator or strategy). */
export type PineKindOf = (source: string) => Promise<"indicator" | "strategy">;

/**
 * Adopts the chosen items as THIS account's own, in ONE transaction on a
 * dedicated connection taken after the chosen scripts are compiled, serialised per account, re-classified under that
 * lock so a preview is never what is adopted. Conflicts are added only as a
 * renamed copy and only when named in `copy`; identical, invalid and
 * incompatible items never are. Re-adopting the same file adopts nothing new.
 * Nothing is run, queued or activated.
 */
export async function adoptResearchFile(input: {
  document: unknown; userId: string; request: AdoptRequest; pineKind: PineKindOf;
  /** A dedicated connection for the adoption's transaction, taken only after the scripts are compiled (review L2). */
  connect: () => Promise<PoolClient>;
}): Promise<AdoptResult> {
  const parsed = parseResearchFile(input.document);
  const known = new Set(parsed.items.map((i) => i.digest));
  const asked = [...(input.request.select === "all" ? [] : input.request.select), ...input.request.copy];
  if (asked.some((d) => !known.has(d))) throw new ResearchFileError("Some chosen items are not in this file. Preview the file again.");
  const selected = input.request.select === "all" ? null : new Set(input.request.select);
  const copy = new Set(input.request.copy);
  const byIndex = new Map(parsed.items.map((i) => [i.index, i]));
  const isChosen = (p: PreviewItem): boolean =>
    p.category === "conflict" ? copy.has(p.digest) : selected === null ? p.inBulk : selected.has(p.digest);
  const adoptable = (p: PreviewItem): boolean => isChosen(p) && (p.category === "new" || p.category === "conflict");

  // Review L2: the kind of each Pine script that WILL be adopted, from the compiler (as an editor save does;
  // never run), BEFORE any connection is held — classified on the pool, which holds nothing meanwhile.
  const ahead = await classifyResearchFile(pool, parsed, input.userId);
  const kinds = new Map<number, "indicator" | "strategy">();
  for (const p of ahead.items) {
    if (p.kind !== "pine_script" || !adoptable(p)) continue;
    kinds.set(p.index, await input.pineKind(String(byIndex.get(p.index)!.body!.source)));
  }

  const db = await input.connect();
  try {
    return await adoptWithin(db, parsed, input.userId, kinds, adoptable, selected, byIndex);
  } finally {
    db.release();
  }
}

async function adoptWithin(db: Db, parsed: ParsedFile, userId: string, kinds: ReadonlyMap<number, "indicator" | "strategy">,
  adoptable: (p: PreviewItem) => boolean, selected: ReadonlySet<string> | null,
  byIndex: ReadonlyMap<number, ParsedItem>): Promise<AdoptResult> {
  const input = { userId };
  const result: AdoptResult = { exportId: parsed.exportId, adopted: [], skipped: [] };
  await db.query("BEGIN");
  try {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('research-file-adopt:' || $1))", [input.userId]);
    const preview = await classifyResearchFile(db, parsed, input.userId);
    const chosen = preview.items.filter(adoptable);
    const adding = (k: ItemKind[]) => chosen.filter((p) => p.kind !== null && k.includes(p.kind)).length;
    const caps: [ItemKind[], string, string, number, string][] = [
      [["pine_script"], "SELECT count(*)::int AS n FROM pine_scripts WHERE user_id = $1", "scripts", MAX_SCRIPTS_PER_ACCOUNT, "Delete some scripts"],
      [["strategy_config"], "SELECT count(*)::int AS n FROM strategy_configs WHERE owner_user_id = $1", "saved configs", MAX_CONFIGS_PER_ACCOUNT, "Delete some configs"],
      [[...RESULT_KINDS], "SELECT count(*)::int AS n FROM imported_research_results WHERE owner_user_id = $1",
        "imported results", MAX_IMPORTED_RESULTS_PER_ACCOUNT, "Delete some imported results"],
    ];
    for (const [k, sql, what, max, fix] of caps) {
      const n = adding(k);
      if (n === 0) continue;
      const have = (await db.query<{ n: number }>(sql, [input.userId])).rows[0]?.n ?? 0;
      if (have + n > max) {
        throw new ResearchFileError(`Adopting would give your account ${have + n} ${what}; an account holds at most ${max}. ${fix}, or adopt fewer.`, 409);
      }
    }
    for (const p of preview.items) {
      if (!adoptable(p) || p.adoptAs === null || p.kind === null) {
        if (p.category === "conflict") result.skipped.push({ index: p.index, digest: p.digest, category: p.category, reason: "Yours was kept." });
        else if (selected === null ? p.category !== "new" : selected.has(p.digest)) {
          result.skipped.push({ index: p.index, digest: p.digest, category: p.category, reason: p.reasons[0] ?? "Not adoptable." });
        }
        continue;
      }
      const item = byIndex.get(p.index)!;
      const b = item.body!;
      const importSource = {
        sourceLabel: parsed.sourceLabel, exportId: parsed.exportId, exportedAt: parsed.exportedAt, itemDigest: p.digest,
        exportedBy: item.provenance?.exportedBy ?? null, origin: item.provenance?.origin ?? null,
        originalSource: item.provenance?.originalSource ?? null, category: p.category,
        ...(p.kind === "pine_script" || p.kind === "strategy_config" ? { name: b.name, revision: b.revision ?? null } : {}),
      };
      if (p.kind === "pine_script" && !kinds.has(p.index)) {
        // Became adoptable after it was compiled (the account's scripts changed meanwhile): nothing is guessed.
        result.skipped.push({ index: p.index, digest: p.digest, category: p.category, reason: "Your scripts changed while adopting. Preview the file again." });
        continue;
      }
      if (p.kind === "pine_script") {
        await db.query(
          `INSERT INTO pine_scripts (user_id, name, source, kind, import_source) VALUES ($1, $2, $3, $4, $5)`,
          [input.userId, p.adoptAs, b.source, kinds.get(p.index)!, JSON.stringify(importSource)]);
      } else if (p.kind === "strategy_config") {
        await db.query(
          `INSERT INTO strategy_configs (strategy_id, name, symbol, timeframe, params, is_default, owner_user_id, import_source)
           SELECT id, $2, $3, $4, $5, false, $1, $6 FROM strategies WHERE key = $7`,
          [input.userId, p.adoptAs, b.market, b.timeframe, JSON.stringify(b.params), JSON.stringify(importSource), b.strategyKey]);
      } else {
        await db.query(
          `INSERT INTO imported_research_results (owner_user_id, kind, title, summary, import_source, export_id, item_digest)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [input.userId, STORED_KIND[p.kind as ResultKind], b.title, JSON.stringify(b.summary),
            JSON.stringify(importSource), parsed.exportId, p.digest]);
      }
      result.adopted.push({ index: p.index, digest: p.digest, kind: p.kind, name: p.adoptAs });
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  return result;
}

// ── imported results ────────────────────────────────────────────────────────

export interface ImportedResult {
  id: string; kind: ImportedKind; title: string; summary: Record<string, unknown>;
  source: { label: string; exportedBy: string | null; exportedAt: string | null; originalSource: FirstSource | null };
  importedAt: string;
  /** Always false: an imported figure is the source's, whatever this account later runs itself. */
  reproducedHere: false;
  /**
   * SHARE-02: this account's own backtest started from these settings
   * ("Reproduce here"), with its own state — independently computed here, and
   * shown beside, never instead of, the imported figures. Null: none yet.
   */
  reproduction: { backtestId: string; status: string; metrics: unknown } | null;
  /** The ordinary own run "Reproduce here" prefills (native backtests), or how to reproduce it instead. */
  reproduce: { request: Record<string, unknown> | null; reason: string | null };
}

export async function listImportedResults(userId: string): Promise<ImportedResult[]> {
  const { rows } = await query<{ id: string; kind: ImportedKind; title: string; summary: Record<string, unknown>;
    import_source: Record<string, unknown>; imported_at: Date; rb_id: string | null; rb_status: string | null; rb_metrics: unknown }>(
    `SELECT i.id, i.kind, i.title, i.summary, i.import_source, i.imported_at, b.id AS rb_id, b.status AS rb_status, b.metrics AS rb_metrics
       FROM imported_research_results i
       LEFT JOIN backtests b ON b.id = i.reproduced_backtest_id AND b.owner_user_id = i.owner_user_id
      WHERE i.owner_user_id = $1 ORDER BY i.imported_at DESC`,
    [userId]);
  return rows.map((r) => ({
    id: r.id, kind: r.kind, title: r.title, summary: r.summary,
    source: {
      label: String(r.import_source.sourceLabel ?? DEFAULT_SOURCE_LABEL),
      exportedBy: typeof r.import_source.exportedBy === "string" ? r.import_source.exportedBy : null,
      exportedAt: typeof r.import_source.exportedAt === "string" ? r.import_source.exportedAt : null,
      originalSource: isRecord(r.import_source.originalSource) ? r.import_source.originalSource as unknown as FirstSource : null,
    },
    importedAt: r.imported_at.toISOString(),
    reproducedHere: false,
    reproduction: r.rb_id ? { backtestId: r.rb_id, status: r.rb_status ?? "queued", metrics: r.rb_metrics ?? null } : null,
    reproduce: r.kind === "backtest" ? reproductionRequest(r.summary) : { request: null, reason: REPRODUCE_HOW[r.kind] },
  }));
}

/** Review L4: how an imported search, Stress analysis or recipe run is reproduced — in words, by the account itself. */
const REPRODUCE_HOW: Record<Exclude<ImportedKind, "backtest">, string> = {
  search: "To reproduce this search, run Find better settings in Optimize with the strategy, market, dates, costs and ranges shown here; it then runs as your own search.",
  stress: "To reproduce this Stress analysis, run Stress on the same strategy, market and settings with the same benchmark; its windows are chosen again from the benchmark's own prices.",
  recipe: "To reproduce this recipe run, start the same recipe from Optimize → Advanced research recipes with the same symbols and settings; it runs on your own results.",
};

/**
 * SHARE-02 — the ordinary backtest request an imported backtest result's
 * settings make (native strategies only): what "Reproduce here" prefills and
 * the account then starts itself, through the ordinary route, with every
 * limit and check of a backtest it typed in. Null with the reason when it
 * cannot be reproduced here as is.
 */
export function reproductionRequest(summary: Record<string, unknown>): { request: Record<string, unknown> | null; reason: string | null } {
  const engine = isRecord(summary.engine) ? summary.engine : {};
  if (engine.type !== "native" || typeof engine.strategyKey !== "string") {
    return { request: null, reason: "A Pine result is reproduced from the script: adopt the script, then backtest it from the Pine editor with these dates and costs." };
  }
  const market = isRecord(summary.market) ? summary.market : {};
  const a = isRecord(summary.assumptions) ? summary.assumptions : {};
  const symbol = typeof market.canonicalInstrument === "string" ? market.canonicalInstrument : market.symbol;
  return {
    request: {
      strategyKey: engine.strategyKey, symbol, timeframe: summary.timeframe,
      startTime: summary.startTime, endTime: summary.endTime, params: isRecord(summary.params) ? summary.params : {},
      initialCapital: a.initialCapital, commissionPct: a.commissionPct, slippageTicks: a.slippageTicks,
      ...(typeof a.holdoutFraction === "number" ? { holdoutFraction: a.holdoutFraction } : {}),
    },
    reason: null,
  };
}

/**
 * SHARE-02 — link the account's own backtest it started from an imported
 * backtest result. Both must be the caller's own (another account's id reads
 * as missing); an existing link is replaced only by another own backtest.
 */
export async function linkReproduction(userId: string, importedId: string, backtestId: string): Promise<boolean> {
  if (!UUID.test(importedId) || !UUID.test(backtestId)) return false;
  /*
   * Review L4: only a backtest of the SAME strategy, timeframe and dates as
   * the imported result's settings is linked as its reproduction.
   */
  const res = await query(
    `UPDATE imported_research_results i SET reproduced_backtest_id = b.id
       FROM backtests b JOIN strategies s ON s.id = b.strategy_id
      WHERE i.id = $1 AND i.owner_user_id = $3 AND i.kind = 'backtest'
        AND b.id = $2 AND b.owner_user_id = $3 AND b.optimization_run_id IS NULL AND b.stress_run_id IS NULL
        AND s.key = i.summary->'engine'->>'strategyKey' AND b.timeframe = i.summary->>'timeframe'
        AND b.start_time = (i.summary->>'startTime')::timestamptz AND b.end_time = (i.summary->>'endTime')::timestamptz`,
    [importedId, backtestId, userId]);
  return (res.rowCount ?? 0) > 0;
}

/** Only the account's own imported result; another account's id reads as missing. */
export async function deleteImportedResult(userId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const res = await query("DELETE FROM imported_research_results WHERE id = $1 AND owner_user_id = $2", [id, userId]);
  return (res.rowCount ?? 0) > 0;
}
