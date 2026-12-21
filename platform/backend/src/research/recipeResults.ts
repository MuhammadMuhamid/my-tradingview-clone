/**
 * OWNER17:RES-02 — an account's own recipe results.
 *
 * A recipe run started for any account other than the installation owner is
 * created with Research `outputScope: "run"`: it writes into its own run
 * directory (`artifacts/output/…`, research `shared/output-dirs.ts`), never the
 * owner's leaderboards. This file reads what such a run wrote, through the
 * controller's existing, path-checked artifact routes (`/api/runs/:id/artifacts`
 * and `/artifact?scope=run&path=…`, 1 MB per file), and turns it into one
 * bounded summary that the Platform keeps as the account's own
 * (`research_recipe_results`, migration 088):
 *
 *   search        the best setting per symbol (best/<coin>.json): score,
 *                 metrics and the inputs to apply.
 *   walk-forward  per fold and symbol (folds/<fold>/<coin>.json): training
 *                 window and count, test window, each rule's training score,
 *                 training and out-of-sample test metrics, inputs.
 *   holdout /     per symbol (out/<coin>.jsonl): how many saved settings were
 *   replay        re-tested, and the first ten by in-sample rank with their
 *                 in-sample and re-test metrics; skipped symbols with reason.
 *
 * No absolute path, account or device identity leaves the controller: only
 * the numbers and settings listed above. Nothing here ranks across accounts.
 */

/** The parts of the controller's artifact record this file reads. */
export interface ArtifactRecord { relativeToRun?: string; relativeToTree?: string; size?: number }
export interface ArtifactPreview { format?: string; content?: unknown; truncated?: boolean }

export interface Metrics {
  netPct: number | null; ddPct: number | null; winRate: number | null; trades: number | null; profitFactor: number | null;
}
/**
 * R25: a search's best setting, with every figure the engine wrote for it.
 * `metrics` is IN-SAMPLE (the setting was chosen and scored on those dates);
 * `outOfSample` is the holdout after them (the engine's `oos_*` figures) and
 * `full` the whole window (`full_*`); null when the engine wrote none.
 */
export interface SearchBest {
  symbol: string; score: number | null; metrics: Metrics;
  outOfSample: Metrics | null; full: Metrics | null; inputs: Record<string, unknown>;
}
export interface FoldResult {
  fold: string; symbol: string; skipped: string | null;
  train: { start: string | null; end: string | null; evaluations: number | null; valid: number | null } | null;
  test: { start: string | null; end: string | null } | null;
  /** R25: the fee the engine applied for this fold's market (its `market.fee`), % per side; null when not written. */
  fee: { appliedPct: number | null; basis: string | null } | null;
  rules: { rule: string; trainScore: number | null; train: Metrics; test: Metrics | null; inputs: Record<string, unknown> }[];
}
export interface RetestResult {
  symbol: string; skipped: string | null; retested: number; truncated: boolean;
  rows: { rank: number; inSample: { score: number | null; netPct: number | null; ddPct: number | null; trades: number | null }; retest: Metrics }[];
}
export interface RecipeResults {
  kind: string;
  /** True while the run is still going: what it has written so far, not kept. */
  provisional: boolean;
  readAt: string;
  /**
   * Review L1: why this summary does not hold everything the run wrote (more
   * result files than are read, or more re-tested rows than one preview
   * holds), in words; null when it holds all of it. Never silent.
   */
  incomplete: string | null;
  /**
   * R25: why these results are partial (the run was stopped before its end,
   * e.g. "Stopped at 420 of 25,000 evaluations"), in words; null/absent when
   * the run ran to its end or is still going.
   */
  partial?: string | null;
search?: SearchBest[];
  folds?: FoldResult[];
  retests?: RetestResult[];
}

const OUT = "artifacts/output/";
/** Files read per run, at most (one per symbol, or per symbol × fold). */
export const MAX_RESULT_FILES = 400;
const ROWS_PER_SYMBOL = 10;
const MAX_INPUTS = 100;
const SYMBOL = /^[A-Za-z0-9._:-]{1,120}$/;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.length <= 64 ? v : null);

function metricsOf(raw: unknown, prefix = ""): Metrics {
  const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    netPct: num(m[`${prefix}net_pct`]), ddPct: num(m[`${prefix}dd_pct`]), winRate: num(m[`${prefix}win_rate`]),
    trades: num(m[`${prefix}trades`]), profitFactor: num(m[`${prefix}profit_factor`]),
  };
}

/** R25: the `oos_*` / `full_*` figures of a search's metrics, or null when the engine wrote none of them. */
function prefixedMetricsOf(raw: unknown, prefix: "oos_" | "full_"): Metrics | null {
  const m = metricsOf(raw, prefix);
  return Object.values(m).some((v) => v !== null) ? m : null;
}

/** How a run's progress is counted, by kind (the controller's `progress` units). */
const UNIT: Record<string, string> = { search: "evaluations", "walk-forward": "evaluations" };

/**
 * R25: a stopped run's results are what it wrote before it was stopped: say
 * so, with how far it got when the controller says (never estimated).
 */
export function partialNote(kind: string, state: string, progress?: { completed?: number | null; total?: number | null } | null): string | null {
  if (state !== "stopped") return null;
  const done = num(progress?.completed);
  const total = num(progress?.total);
  const unit = UNIT[kind] ?? "steps";
  if (done !== null && total !== null && total > 0) {
    return `Stopped at ${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${unit}: these are partial results, from the work done before the stop.`;
  }
  return "Stopped before its end: these are partial results, from the work done before the stop.";
}

/** A setting's inputs: plain values only, bounded. */
function inputsOf(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_INPUTS)) {
    if (k.length > 80) continue;
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "string" && v.length <= 80) out[k] = v;
  }
  return out;
}

/** The files of the run's own output this summary reads, by kind. */
export function resultFiles(kind: string, records: readonly ArtifactRecord[]): string[] {
  return allResultFiles(kind, records).slice(0, MAX_RESULT_FILES);
}

/** Every result file of the run's own output of its kind (sorted), before the bound. */
export function allResultFiles(kind: string, records: readonly ArtifactRecord[]): string[] {
  const own = records
    .map((r) => r.relativeToRun)
    .filter((p): p is string => typeof p === "string" && p.startsWith(OUT) && !p.split("/").includes(".."));
  const pick = (re: RegExp) => own.filter((p) => re.test(p.slice(OUT.length)));
  const files = kind === "search" ? pick(/^best\/[^/]+\.json$/)
    : kind === "walk-forward" ? pick(/^folds\/[^/]+\/[^/]+\.json$/)
      : kind === "holdout" || kind === "replay" ? pick(/^out\/[^/]+\.(jsonl|skipped\.json)$/)
        : [];
  return files.sort();
}

/**
 * Build the summary from the previews read. `read` maps a run-relative path
 * to its preview (or null when it could not be read: left out, never guessed).
 */
export function summarise(kind: string, provisional: boolean, files: readonly string[],
  read: (path: string) => ArtifactPreview | null, totalFiles = files.length, partial: string | null = null): RecipeResults {
  const out: RecipeResults = { kind, provisional, readAt: new Date().toISOString(), incomplete: null, partial };
  const gaps: string[] = [];
  if (totalFiles > files.length) gaps.push(`${files.length} of its ${totalFiles} result files are shown`);
  if (kind === "search") {
    out.search = [];
    for (const path of files) {
      const symbol = path.slice(`${OUT}best/`.length, -".json".length);
      const rec = read(path)?.content as Record<string, unknown> | undefined;
      if (!SYMBOL.test(symbol) || !rec || typeof rec !== "object") continue;
      out.search.push({
        symbol, score: num(rec.score), metrics: metricsOf(rec.metrics),
        outOfSample: prefixedMetricsOf(rec.metrics, "oos_"), full: prefixedMetricsOf(rec.metrics, "full_"),
        inputs: inputsOf(rec.inputs_to_apply ?? rec.params),
      });
    }
    out.search.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.symbol.localeCompare(b.symbol));
  } else if (kind === "walk-forward") {
    out.folds = [];
    for (const path of files) {
      const [fold, file] = path.slice(`${OUT}folds/`.length).split("/") as [string, string];
      const symbol = file.slice(0, -".json".length);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
      const rec = read(path)?.content as Record<string, any> | undefined;
      if (!SYMBOL.test(symbol) || !rec || typeof rec !== "object") continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
      const rules = rec.rules && typeof rec.rules === "object" ? Object.entries(rec.rules as Record<string, any>) : [];
      out.folds.push({
        fold: str(rec.fold) ?? fold, symbol, skipped: str(rec.skipped),
        train: rec.train ? { start: str(rec.train.start), end: str(rec.train.end), evaluations: num(rec.train.evals), valid: num(rec.train.valid) } : null,
        test: rec.test ? { start: str(rec.test.start), end: str(rec.test.end) } : null,
        fee: rec.market?.fee && typeof rec.market.fee === "object"
          ? { appliedPct: num(rec.market.fee.appliedPct), basis: str(rec.market.fee.basis) } : null,
        rules: rules.slice(0, 10).map(([rule, r]) => ({
          rule: rule.slice(0, 40), trainScore: num(r?.train_score), train: metricsOf(r?.train_metrics),
          test: r?.test_metrics ? metricsOf(r.test_metrics) : null, inputs: inputsOf(r?.inputs_to_apply),
        })),
      });
    }
  } else {
    const bySymbol = new Map<string, RetestResult>();
    const entry = (symbol: string) => {
      let e = bySymbol.get(symbol);
      if (!e) { e = { symbol, skipped: null, retested: 0, truncated: false, rows: [] }; bySymbol.set(symbol, e); }
      return e;
    };
    for (const path of files) {
      const name = path.slice(`${OUT}out/`.length);
      const skipped = name.endsWith(".skipped.json");
      const symbol = skipped ? name.slice(0, -".skipped.json".length) : name.slice(0, -".jsonl".length);
      if (!SYMBOL.test(symbol)) continue;
      const preview = read(path);
      if (!preview) continue;
      if (skipped) {
        const rec = preview.content as Record<string, unknown> | undefined;
        entry(symbol).skipped = str(rec?.reason) ?? "skipped";
        continue;
      }
      const e = entry(symbol);
      e.truncated = preview.truncated === true;
      /*
       * Review H1: the Research service returns a .jsonl preview as a LIST of
       * parsed rows (research `storage.artifact_preview`, at most 500); a
       * string (older/other source) is read line by line, and a truncated
       * string's last line may be cut, so only whole lines count.
       */
      let rows: unknown[];
      if (Array.isArray(preview.content)) rows = preview.content;
      else {
        const lines = typeof preview.content === "string" ? preview.content.split("\n") : [];
        if (e.truncated) lines.pop();
        rows = lines.filter((l) => l.trim()).map((l) => { try { return JSON.parse(l) as unknown; } catch { return null; } });
      }
      if (e.truncated) gaps.push(`${symbol}: only the first ${rows.length} re-tested settings could be read`);
      for (const raw of rows) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
        const row = raw as Record<string, any>;
        e.retested += 1;
        const rank = num(row.rank);
        if (rank === null) continue;
        e.rows.push({
          rank,
          inSample: { score: num(row.in_sample?.score), netPct: num(row.in_sample?.net), ddPct: num(row.in_sample?.dd), trades: num(row.in_sample?.trades) },
          retest: metricsOf(row.holdout),
        });
      }
      e.rows.sort((a, b) => a.rank - b.rank);
      e.rows = e.rows.slice(0, ROWS_PER_SYMBOL);
    }
    out.retests = [...bySymbol.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
  }
  out.incomplete = gaps.length > 0 ? `Not everything this run wrote is here: ${gaps.join("; ")}.` : null;
  return out;
}
