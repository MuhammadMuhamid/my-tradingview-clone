/**
 * Research gateway — Research → Optimize drives the EXISTING Research
 * controller (`python3 -m backtester`) from the Platform, server-side.
 *
 * ── Why a gateway and not the old link ───────────────────────────────────
 *
 * The Platform reached the optimizer through a hard-coded
 * `http://127.0.0.1:8765` link that opened a second application, worked only
 * in a browser on the Mac running it, and had no way back (P-03, Fable §7.1).
 * This is the smallest thing that removes that: four calls the controller
 * already serves (`/api/catalog`, `/api/runs`, `/api/runs/:id/start|queue|stop`,
 * `/api/runs/:id/status`), relayed from the Platform's own backend. No engine,
 * search or result file is touched here; the controller does what it did.
 *
 * A recipe ("tree") runs with what the controller already accepts for it
 * (OWNER17 CMP-01): a search its symbols and evaluation budget, under the
 * plain names Quick / Standard / Thorough; a walk-forward its folds (its own
 * budget); a holdout or replay how many saved settings to re-test per symbol.
 * Every kind may name the computer's share — the controller's own Low /
 * Balanced / Maximum worker counts, or an exact count clamped to Maximum;
 * omitted, the recipe's own worker default runs, as before. Dates, ranges and
 * costs are fixed by the recipe and are shown, not offered.
 *
 * A holdout or replay reads only Binance Spot prices already saved in this
 * server's candle store (research `contract.py`: "start never invokes a
 * backfill or exchange fetch"; the trees read `repositories/candles`). Each
 * such recipe therefore carries, per symbol, what is saved at its own
 * timeframe for its dates, and a symbol with nothing saved there is refused in
 * words before anything starts (CMP-01b), never read from elsewhere. Only that
 * timeframe is checked: other timeframes its saved settings read (e.g. 1m or
 * 60m feeds) are read when it runs; a setting that needs one that is not saved
 * fails on its own (counted in the run log) while the run carries on. The page
 * says exactly that.
 *
 * Other computers (the Compute Helper) are reported, never offered: the only
 * helper work unit is the Binance-only full3y1h replay, so every run started
 * here uses this computer, and the page says why.
 *
 * OWNER17:D1 (owner decision 2026-12-20): on a hosted-control-only server
 * (COMPUTE_EXECUTION=devices) nothing is relayed to a Research service on this
 * host. The recipes offered are the ones the account's own connected
 * computers reported; a run is validated exactly as below, always for the
 * account's own results (run scope), and queued for those computers
 * (`compute/recipeJobs.ts`); its state, Stop and kept results are read here.
 * A local install is unchanged.
 *
 * OWNER17:ACCT-A: every account reaches the recipe RUN routes (list, read,
 * stop: `security/requestUser.ts`); each recipe run is its starter's
 * (`research_recipe_runs`, 078), and another account's run is "not found". A
 * run the Research app itself started belongs to the installation owner
 * account, whose Research app it is (migration 083, `recordUnownedRecipeRuns`).
 *
 * OWNER17:RES-02 (closes ACCT-A review M1's gap): every account lists and
 * starts recipes. Where a run's results go follows who owns them, not a role:
 * the installation owner account's runs write into the tree's own results —
 * its leaderboards (`optimizer.ts`), unchanged and still the owner's only —
 * while every other account's run is created with Research
 * `outputScope: "run"` and writes only into its own run directory. Its
 * results are read back once finished and kept as that account's
 * (`research_recipe_results`, 088; `research/recipeResults.ts`), shown only to
 * it (`GET …/runs/:id/results`). A holdout or replay for such an account
 * re-tests one of ITS OWN finished searches of the recipe's source tree
 * (`fromRun`), never the owner's saved settings. The owner's custom recipe
 * definitions and leaderboard counts are not shown to other accounts. A
 * Research service too old to keep a run's results apart is refused for
 * other accounts (fail closed), never allowed to write into the owner's.
 *
 * Config (names only; both optional):
 *   RESEARCH_CONTROLLER_URL    default http://127.0.0.1:8765 (the controller
 *                              binds loopback only)
 *   RESEARCH_CONTROLLER_TOKEN  sent as `X-Backtester-Token`; must equal the
 *                              controller's BACKTESTER_SERVICE_TOKEN when that
 *                              is set
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as strategies from "../../repositories/strategies";
import { treeById } from "../../optimizer/registry";
import { countsFor } from "../../optimizer/resultsIndex";
import * as candleRepo from "../../repositories/candles";
import { knownMarketDataReach, marketDataReach, type MarketDataReach } from "../../data/marketDataReach";
import type { Interval } from "../../types/market";
import { isHostedControlOnly } from "../../compute/executionMode";
import { query } from "../../db/pool";
import { userIdOf } from "../../security/requestUser";
import { ADMIN_USER_ID, isInstallationOwner } from "../../repositories/users";
import { allResultFiles, MAX_RESULT_FILES, partialNote, summarise, type ArtifactPreview, type ArtifactRecord, type RecipeResults } from "../../research/recipeResults";
import { ControllerRefused, RESEARCH_UNAVAILABLE, Unavailable, controller, controllerUrl } from "../../research/controllerClient";
import { withoutSecretInputs } from "../../research/secretKeys";
import {
  PARENT_COMPUTER_GONE, RECIPES_OPEN_CAP, accountRecipeCatalog, cancelDeviceRecipe, listDeviceRecipes, newRecipeRunId, openDeviceRecipes, parentComputer,
  queueDeviceRecipe, type DeviceRecipeRequest,
} from "../../compute/recipeJobs";

export { RESEARCH_UNAVAILABLE, controllerUrl };

/** Effort → evaluations per symbol, the search recipe's own budget unit. Quick is the recipe default. */
export const EFFORT = { quick: 50, standard: 200, thorough: 1000 } as const;
export type Effort = keyof typeof EFFORT;

/** The controller's run kinds this page can start (research `adapters.py`). */
export const RECIPE_KINDS = ["search", "walk-forward", "holdout", "replay"] as const;
export type RecipeKind = (typeof RECIPE_KINDS)[number];
const isRecipeKind = (k: string): k is RecipeKind => (RECIPE_KINDS as readonly string[]).includes(k);
/** Kinds that run on an exact market off Binance (research `contract.py`: replays re-test Binance candidates). */
const TAKES_MARKETS: ReadonlySet<string> = new Set(["search", "walk-forward"]);

/** The controller's resource profiles (research `contract.py` `catalog()`). */
export const PROFILES = ["low", "balanced", "maximum"] as const;
export type Profile = (typeof PROFILES)[number];

/** OWNER17:RES-02: a Research service that cannot keep a run's results apart (before `outputScope`). */
export const RESULTS_NOT_SEPARATE =
  "This Research service is older than this site and would write your results into this installation's shared results, "
  + "so the recipe was not started. Update the Research service, then run it again.";

/** OWNER17:RES-02: a holdout or replay for an account re-tests the account's own search. */
export function retestOwnSearchMessage(kind: string, source: string): string {
  return `A ${kind} re-tests settings found by a search. Choose one of your own finished ${source} searches to re-test; `
    + "run that search recipe first if you have none.";
}

/**
 * OWNER17:D1 (supersedes CMP-06's "a hosted server does not start a recipe"):
 * on a hosted-control-only server a recipe is queued for one of the account's
 * own computers and runs on that computer's own Research service
 * (`compute/recipeJobs.ts`). These are the sentences the page shows.
 */
export const NO_RESEARCH_COMPUTER =
  "Recipes run on the Research service of one of your own connected computers, and none has reported one yet. "
  + "On your computer, start the Research service (python3 -m backtester) and the compute runner (npm run compute-device "
  + "in platform/backend); its recipes then appear here. Backtests, settings searches and Stress run on your computers without it.";
export const RECIPES_ON_COMPUTERS =
  "Recipes run on the Research service of one of your own connected computers, with that computer's own saved prices; "
  + "this site only queues them, follows them and keeps their results as yours.";
const NOT_ON_YOUR_COMPUTERS =
  "None of your connected computers offers that recipe. Choose one listed here, or start the Research service on the computer that has it.";

export const HELPERS_NOT_HERE =
  "Every run started here uses this computer only. Other computers can help only with the Binance-only "
  + "full3y1h replay at one saved setting per symbol, and starting that from Trading Scene is not available yet.";

const RUN_ID = /^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;
const TREE_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/;

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof Unavailable) {
    return reply.code(503).send({ error: error.message, code: "research_unavailable" });
  }
  if (error instanceof ControllerRefused) {
    return reply.code(error.status === 404 ? 404 : error.status >= 500 ? 502 : 409).send({ error: error.message });
  }
  throw error;
}

// ── The controller's shapes, as far as this file reads them ─────────────────

interface CatalogTree {
  id: string; strategy: string; timeframe: string; kind: string; status: string; label: string;
  note?: string; universe?: string[]; defaultEvaluationBudget?: number | null;
  origin?: string; defaultWorkers?: number | null;
  algorithmOptions?: { folds?: string[]; topN?: number | null };
  /** Search: `range`; walk-forward: `feedRange`; holdout/replay: `holdoutStart`/`holdoutEnd`/`splitDate` (research `_date_window`). */
  configuredDateWindow?: {
    range?: { start?: string; split?: string; end?: string };
    feedRange?: { start?: string; end?: string };
    holdoutStart?: string; holdoutEnd?: string; splitDate?: string;
  };
  lockedConfig?: { initialCapital?: number; commissionPct?: number; slippageTicks?: number };
  /** RES-02: the search a holdout/replay re-tests, and whether this service keeps a run's results apart. */
  sourceTree?: string; outputScopes?: string[];
}
interface Catalog {
  trees: CatalogTree[]; cpuCount?: number; resourceProfiles?: Partial<Record<Profile, number>>;
}
interface ControllerStatus {
  runId?: string; state: string; createdAt?: string; startedAt?: string | null; endedAt?: string | null;
  stopReason?: string | null; exitCode?: number | null;
  progress?: { completed?: number | null; total?: number | null };
  current?: { stage?: string | null; symbol?: string | null; fold?: string | null };
}
interface ControllerRun {
  id: string; name?: string | null; createdAt: string; kind: string; tree: { id?: string } | string;
  status: ControllerStatus; symbolCount?: number; workers?: number | null;
  /** RES-02 review L2: "run" = another account's run (never the installation owner's). Absent from older services. */
  outputScope?: string;
}
/** The parts of the controller's `/api/distributed` this file reads; peer identities stay there. */
interface ControllerDistributed {
  readAt?: string;
  peers?: { online?: boolean | null; activeAssignments?: number }[];
  eligibility?: { remoteProductionWorkTypes?: string[] };
}

export interface Recipe {
  treeId: string;
  strategy: string;
  timeframe: string;
  label: string;
  kind: RecipeKind;
  /** A built-in preset, or a custom definition saved in the Research app. */
  origin: "built-in" | "custom";
  /** current | historical | not-comparable — as the recipe states it. */
  status: string;
  note: string | null;
  symbols: string[];
  /**
   * Recipe dates; `end` may be "now", meaning the day it runs. `split` (search)
   * starts the out-of-sample check. `selectedFrom` (holdout/replay) is the
   * reverse: from that date on is the period the saved settings were chosen on
   * (in-sample), so only the part before it is out-of-sample (research
   * full3y1h / lean3y15m `config.json` `_important`).
   */
  dates: { start: string | null; split: string | null; end: string | null; selectedFrom?: string | null };
  costs: { initialCapital: number | null; commissionPct: number | null; slippageTicks: number | null };
  effort: Record<Effort, number>;
  budgetUnit: string;
  /** Walk-forward: its own settings per symbol per fold. Null for other kinds (search uses `effort`). */
  ownBudget: number | null;
  /** Walk-forward: the recipe's folds, all run unless fewer are chosen. */
  folds: string[];
  /** Holdout/replay: saved settings re-tested per symbol, the recipe's own number and the most allowed. */
  topN: number | null;
  /** Workers the recipe runs with when no computer share is chosen. */
  defaultWorkers: number | null;
  /** Whether a market off Binance may be added (search and walk-forward). */
  takesMarkets: boolean;
  /** Evaluations already recorded for this recipe on this server, when the Platform can count them. */
  earlierSettings: number | null;
  /**
   * Holdout/replay only: the saved prices it would read here, per symbol
   * (CMP-01b). Null for other kinds, or when this server could not check.
   */
  history?: SavedHistory | null;
  /**
   * OWNER17:RES-02 — where this account's run of the recipe writes: "tree" (the
   * installation owner's leaderboards) or "run" (the account's own results).
   */
  resultsScope?: "tree" | "run";
  /**
   * Holdout/replay run for an account's own results: the source search tree and
   * the account's own finished searches of it that can be re-tested.
   */
  retestsOwn?: { sourceTree: string; runs: OwnSearchRun[] } | null;
}

/** One of the account's own finished run-scope searches (RES-02). */
export interface OwnSearchRun { id: string; name: string | null; createdAt: string; symbols: string[] }

/** What a holdout or replay would read on this server: saved Binance prices, never a download. */
export interface SavedHistory {
  /** The plain provenance sentence. */
  source: string;
  interval: string;
  /** The window checked: the recipe's own dates (null: not stated by the recipe, so all saved bars count). */
  window: { start: string | null; end: string | null };
  checkedAt: string;
  symbols: { symbol: string; bars: number; first: string | null; last: string | null }[];
  /** The refusal sentence for the symbols with nothing saved, or null when every symbol has saved prices. */
  missing: string | null;
}

const BUDGET_UNIT: Record<RecipeKind, string> = {
  search: "settings tested per symbol",
  "walk-forward": "settings tested per symbol per fold",
  holdout: "saved settings re-tested per symbol",
  replay: "saved settings re-tested per symbol",
};
const positive = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null);

/** Kinds that re-test saved settings on saved prices only (research trees full3y1h, holdout1h, lean3y15m). */
const RETESTS: ReadonlySet<string> = new Set(["holdout", "replay"]);

/** The recipe's own dates, whichever way its kind states them (CMP-01b F2: a replay's are `holdoutStart`/`holdoutEnd`). */
function datesOf(t: CatalogTree): Recipe["dates"] {
  const w = t.configuredDateWindow ?? {};
  const r: { start?: string; split?: string; end?: string } = w.range ?? w.feedRange ?? {};
  const dates = { start: r.start ?? w.holdoutStart ?? null, split: r.split ?? null, end: r.end ?? w.holdoutEnd ?? null };
  // A replay's splitDate is NOT a search split: after it is in-sample (review CMP-01b HIGH).
  return RETESTS.has(t.kind) ? { ...dates, selectedFrom: w.splitDate ?? null } : dates;
}

/**
 * The sentence for symbols a holdout or replay cannot read here. One
 * sentence, plain; when Binance refuses this computer it says so too.
 */
export function missingHistoryMessage(kind: string, timeframe: string, missing: readonly string[], binance: MarketDataReach | null): string {
  return `This server has no saved Binance ${timeframe} prices for ${missing.join(", ")} in this recipe's dates, `
    + `and a ${kind} reads saved prices only, it never downloads them`
    + (binance?.state === "refused_here"
      ? "; Binance does not serve this computer's location, so those prices cannot be loaded here."
      : ".");
}

type CoverageRows = { at: number; rows: Promise<SavedHistory["symbols"]> };
/** Recipes reads only: one minute, so opening the page does not re-count every symbol each time. A run always re-counts. */
const coverageCache = new Map<string, CoverageRows>();
const COVERAGE_TTL_MS = 60_000;

/**
 * What the saved candle store holds for `symbols` at the recipe's timeframe
 * in its dates (`repositories/candles.coverage`, one aggregate per symbol).
 * The Research service reads the same store: it runs with the Platform
 * backend's environment (research `data_readiness.py`).
 */
async function savedHistory(
  t: CatalogTree, symbols: readonly string[], binance: () => Promise<MarketDataReach | null>, cached = false,
): Promise<SavedHistory> {
  const dates = datesOf(t);
  const at = (v: string | null, fallback: number) => {
    const ms = v && v !== "now" ? Date.parse(v) : NaN;
    return Number.isFinite(ms) ? ms : fallback;
  };
  const from = at(dates.start, 0);
  const to = at(dates.end, Date.now());
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const key = JSON.stringify([t.timeframe, from, dates.end ?? null, symbols]);
  const hit = cached ? coverageCache.get(key) : undefined;
  const now = Date.now();
  const entry: CoverageRows = hit && now - hit.at < COVERAGE_TTL_MS ? hit : {
    at: now,
    rows: Promise.all(symbols.map(async (symbol) => {
      const c = await candleRepo.coverage(symbol, t.timeframe as Interval, from, to);
      return { symbol, bars: Number(c.rows) || 0, first: iso(c.firstOpenTime), last: iso(c.lastOpenTime) };
    })),
  };
  if (cached && entry !== hit) {
    coverageCache.set(key, entry);
    entry.rows.catch(() => coverageCache.delete(key));
  }
  const rows = await entry.rows;
  const missing = rows.filter((r) => r.bars === 0).map((r) => r.symbol);
  return {
    source: `A ${t.kind} re-tests on Binance Spot ${t.timeframe} prices already saved on this server: saved history, not live, `
      + `and nothing is downloaded when it runs. Only ${t.timeframe} prices are checked here; other timeframes its saved settings `
      + "use are read when it runs, and a setting that needs one that is not saved fails on its own while the run carries on (its log counts the failed settings).",
    interval: t.timeframe,
    window: { start: dates.start, end: dates.end },
    checkedAt: new Date(entry.at).toISOString(),
    symbols: rows,
    missing: missing.length > 0 ? missingHistoryMessage(t.kind, t.timeframe, missing, await binance()) : null,
  };
}

/** Binance's state as last measured; probed (cached) only when a refusal needs it and nothing is known yet. */
const binanceState = async (): Promise<MarketDataReach | null> =>
  knownMarketDataReach() ?? await marketDataReach().catch(() => null);

function toRecipe(t: CatalogTree & { kind: RecipeKind }, owner = true): Recipe {
  // The Platform's leaderboard counts search results only; they are the owner's (RES-02).
  const registered = t.kind === "search" && owner ? treeById(t.id) : null;
  const counted = registered ? countsFor(registered) : null;
  return {
    treeId: t.id, strategy: t.strategy, timeframe: t.timeframe, label: t.label, status: t.status,
    kind: t.kind, origin: t.origin === "custom" ? "custom" : "built-in",
    note: t.note ?? null, symbols: [...(t.universe ?? [])],
    dates: datesOf(t),
    costs: {
      initialCapital: t.lockedConfig?.initialCapital ?? null,
      commissionPct: t.lockedConfig?.commissionPct ?? null,
      slippageTicks: t.lockedConfig?.slippageTicks ?? null,
    },
    effort: { ...EFFORT },
    budgetUnit: BUDGET_UNIT[t.kind],
    ownBudget: t.kind === "walk-forward" ? positive(t.defaultEvaluationBudget) : null,
    folds: t.kind === "walk-forward" ? (t.algorithmOptions?.folds ?? []).filter((f) => typeof f === "string") : [],
    topN: t.kind === "holdout" || t.kind === "replay" ? positive(t.algorithmOptions?.topN) : null,
    defaultWorkers: positive(t.defaultWorkers),
    takesMarkets: TAKES_MARKETS.has(t.kind),
    earlierSettings: counted?.state === "ready" ? counted.total : null,
  };
}

/**
 * The controller's Low / Balanced / Maximum worker counts for this computer,
 * or null when it does not report them (an older service): then no share can
 * be chosen and the recipe's own default runs.
 */
export function resourcesOf(catalog: Catalog): { cpuCount: number; profiles: Record<Profile, number> } | null {
  const p = catalog.resourceProfiles ?? {};
  const profiles = { low: positive(p.low), balanced: positive(p.balanced), maximum: positive(p.maximum) };
  const cpuCount = positive(catalog.cpuCount);
  if (cpuCount === null || profiles.low === null || profiles.balanced === null || profiles.maximum === null) return null;
  return { cpuCount, profiles: profiles as Record<Profile, number> };
}

/**
 * Other computers, as counts only (no device identity leaves the controller).
 * `usableHere` is always false: see `HELPERS_NOT_HERE`.
 */
function helpersOf(d: ControllerDistributed) {
  const peers = Array.isArray(d.peers) ? d.peers : [];
  return {
    usableHere: false as const,
    reason: HELPERS_NOT_HERE,
    paired: peers.length,
    online: peers.filter((p) => p.online === true).length,
    working: peers.filter((p) => (p.activeAssignments ?? 0) > 0).length,
    workTypes: (d.eligibility?.remoteProductionWorkTypes ?? []).filter((w) => typeof w === "string"),
    readAt: d.readAt ?? null,
  };
}

/** Planned/completed work and the current unit, as the controller measured them. */
function progressOf(s: ControllerStatus) {
  const completed = typeof s.progress?.completed === "number" ? s.progress.completed : null;
  const total = typeof s.progress?.total === "number" ? s.progress.total : null;
  return {
    progress: { completed, total },
    current: { symbol: s.current?.symbol ?? null, fold: s.current?.fold ?? null },
  };
}

function toRun(r: ControllerRun) {
  return {
    id: r.id,
    name: r.name ?? null,
    treeId: typeof r.tree === "string" ? r.tree : r.tree?.id ?? null,
    createdAt: r.createdAt,
    state: r.status.state,
    startedAt: r.status.startedAt ?? null,
    endedAt: r.status.endedAt ?? null,
    stopReason: r.status.stopReason ?? null,
    symbolCount: r.symbolCount ?? null,
    kind: r.kind,
    workers: positive(r.workers),
    outputScope: r.outputScope === "run" ? "run" as const : "tree" as const,
    ...progressOf(r.status),
  };
}

/**
 * The sentence for a strategy with no search recipe. Recipes are the advanced
 * path; "Find better settings" (`optimizerRuns.ts`) works for every strategy
 * the native engine runs, so the sentence points there rather than saying
 * optimization is impossible.
 */
export function noRecipeMessage(name: string): string {
  return `Research recipes are not available for ${name} yet: no recipe exists. `
    + "Find better settings above works for every strategy, and you can still backtest it.";
}

/**
 * RESFIN-01: an exact Platform market id a recipe may run on — the Research
 * service's own pattern (research `backtester/platform_market.py` MARKET_ID),
 * not a Binance one (a Binance pair is named by its ticker).
 */
function recipeMarketId(s: string): boolean {
  return /^instrument:v1:[A-Z][A-Z0-9_]{1,23}:[a-z_]+(?::[A-Za-z0-9._-]{1,40}){4}$/.test(s)
    && !/^instrument:v1:BINANCE:/.test(s);
}

/**
 * OWNER17:CMP-07 — who started each recipe run (migration 078,
 * `research_recipe_runs`). The Research service keeps no account, so the
 * Platform records the starter here; status and results stay in the service.
 */
export const isRecipeRunId = (id: string): boolean => RUN_ID.test(id);

/** The controller's runs of the kinds this page starts, newest first (throws when it cannot be read). */
export async function listRecipeRuns(timeoutMs = 5_000): Promise<ReturnType<typeof toRun>[]> {
  const { runs } = await controller<{ runs: ControllerRun[] }>("/api/runs", { timeoutMs });
  return runs.filter((r) => isRecipeKind(r.kind) && RUN_ID.test(r.id)).map(toRun);
}

/**
 * A run the service has that Trading Scene did not record (started in the
 * Research app itself, or before 078) is recorded as the installation owner
 * account's (OWNER17:ACCT-A: the Research app is the owner's; before, it was
 * recorded unowned and read as "the administrator's"), with
 * started_in_platform = false. An existing record is never changed.
 */
export async function recordUnownedRecipeRuns(runs: readonly ReturnType<typeof toRun>[]): Promise<void> {
  if (runs.length === 0) return;
  /*
   * RES-02 review L2: a run-scope run was started for another account; one
   * nobody recorded (its record failed) is NOBODY's — owner NULL and
   * started_in_platform true, hidden from every account — never the owner's.
   */
  await query(
    `INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, output_scope, tree_id, kind, name, created_at)
     SELECT r.id, CASE WHEN r.scope = 'run' THEN NULL ELSE (SELECT id FROM users WHERE id = $2) END, r.scope = 'run',
            CASE WHEN r.scope = 'run' THEN 'run' ELSE 'tree' END, COALESCE(r.tree, ''), r.kind, r.name, COALESCE(r.created_at, now())
       FROM jsonb_to_recordset($1::jsonb) AS r(id text, tree text, kind text, name text, created_at timestamptz, scope text)
     ON CONFLICT (run_id) DO NOTHING`,
    [JSON.stringify(runs.map((r) => ({ id: r.id, tree: r.treeId, kind: r.kind, name: r.name, scope: r.outputScope,
      created_at: Number.isFinite(Date.parse(r.createdAt)) ? r.createdAt : null }))), ADMIN_USER_ID]);
}

/**
 * Recipe run ids that are not this request's account's, read as "not found":
 * recorded to another account; started here by an account since deleted
 * (owner NULL: nobody's — never adopted, mission §8.1); or not recorded at all
 * and the caller is not the installation owner account (an unrecorded run is
 * the Research app's, i.e. the owner's, until a list records it — review L3:
 * the same owner rule as the leaderboards, `users.isInstallationOwner`).
 */
async function othersRecipeRuns(req: FastifyRequest, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const me = userIdOf(req);
  const owner = await isInstallationOwner(me);
  const { rows } = await query<{ run_id: string; owner_user_id: string | null }>(
    "SELECT run_id, owner_user_id FROM research_recipe_runs WHERE run_id = ANY($1::text[])", [ids]);
  const owners = new Map(rows.map((r) => [r.run_id, r.owner_user_id]));
  return new Set(ids.filter((id) => (owners.has(id) ? owners.get(id) !== me : !owner)));
}

/** RES-02: the account's own finished run-scope searches of `tree`, with results kept here. */
async function ownSearchRuns(userId: string, tree: string): Promise<OwnSearchRun[]> {
  const { rows } = await query<{ run_id: string; name: string | null; created_at: Date; symbols: unknown }>(
    `SELECT q.run_id, q.name, q.created_at, q.symbols
       FROM research_recipe_runs q JOIN research_recipe_results r ON r.run_id = q.run_id
      WHERE q.owner_user_id = $1 AND r.owner_user_id = $1 AND q.kind = 'search' AND q.output_scope = 'run'
        AND q.tree_id = $2 AND r.state IN ('completed', 'stopped')
      ORDER BY q.created_at DESC LIMIT 20`, [userId, tree]);
  return rows.map((r) => ({
    id: r.run_id, name: r.name, createdAt: r.created_at.toISOString(),
    symbols: Array.isArray(r.symbols) ? (r.symbols as unknown[]).filter((x): x is string => typeof x === "string" && /^[A-Z0-9]{2,30}$/.test(x)) : [],
  }));
}

/** Final states: what a run wrote then is what it has. */
const FINISHED = new Set(["completed", "stopped", "failed"]);

/**
 * OWNER17:RES-02 — read a run-scope run's own output through the controller's
 * path-checked artifact routes and summarise it (`research/recipeResults.ts`).
 * A finished run's summary is kept as its starter's; a running one's is
 * returned as provisional and not kept.
 */
async function readOwnResults(runId: string, ownerId: string, kind: string, state: string,
  progress?: ControllerStatus["progress"]): Promise<RecipeResults> {
  const { artifacts } = await controller<{ artifacts: ArtifactRecord[] }>(`/api/runs/${runId}/artifacts`, { timeoutMs: 15_000 });
  const every = allResultFiles(kind, Array.isArray(artifacts) ? artifacts : []);
  const files = every.slice(0, MAX_RESULT_FILES);
  const previews = new Map<string, ArtifactPreview | null>();
  let unread = 0;
  for (const path of files) {
    previews.set(path, await controller<ArtifactPreview>(
      `/api/runs/${runId}/artifact?scope=run&path=${encodeURIComponent(path)}`, { timeoutMs: 15_000 },
    ).catch((error) => { if (error instanceof Unavailable) throw error; unread += 1; return null; }));
  }
  /*
   * Review L1: a summary is kept only when every file it reads was read. A
   * file that could not be read leaves it provisional (not kept), so the next
   * read tries again; what is beyond the bound is said in `incomplete`.
   */
  const finished = FINISHED.has(state) && unread === 0;
  // R25: a stopped run's results are partial, and say how far it got (the controller's own progress).
  const results = summarise(kind, !finished, files, (p) => previews.get(p) ?? null, every.length, partialNote(kind, state, progress));
  if (unread > 0) {
    results.incomplete = [results.incomplete, `${unread} result file(s) could not be read yet; they are read again next time.`]
      .filter(Boolean).join(" ");
  }
  if (finished) {
    await query(
      `INSERT INTO research_recipe_results (run_id, owner_user_id, kind, state, results)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (run_id) DO NOTHING`,
      [runId, ownerId, kind, state, JSON.stringify(results)]);
  }
  return results;
}

/** The kept summary of an account's own run, or null when none is kept yet. */
async function keptResults(runId: string, ownerId: string): Promise<{ state: string; results: RecipeResults } | null> {
  const { rows: [row] } = await query<{ state: string; results: RecipeResults }>(
    "SELECT state, results FROM research_recipe_results WHERE run_id = $1 AND owner_user_id = $2", [runId, ownerId]);
  return row ?? null;
}

/**
 * RES-02: keep the results of the account's own finished run-scope runs
 * listed here (the page polls the list, so a run's results are kept soon
 * after it ends). A failure to read is logged and retried on a later list.
 */
async function keepFinishedResults(req: FastifyRequest, runs: readonly ControllerRun[]): Promise<void> {
  const ended = runs.filter((r) => FINISHED.has(r.status.state));
  if (ended.length === 0) return;
  const { rows } = await query<{ run_id: string; kind: string }>(
    `SELECT q.run_id, q.kind FROM research_recipe_runs q
      WHERE q.run_id = ANY($1::text[]) AND q.owner_user_id = $2 AND q.output_scope = 'run'
        AND NOT EXISTS (SELECT 1 FROM research_recipe_results r WHERE r.run_id = q.run_id)
      LIMIT 3`, [ended.map((r) => r.id), userIdOf(req)]);
  for (const row of rows) {
    const { state, progress } = ended.find((r) => r.id === row.run_id)!.status;
    await readOwnResults(row.run_id, userIdOf(req), row.kind, state, progress)
      .catch((error: Error) => req.log.warn({ runId: row.run_id, err: error.message }, "recipe results not kept yet"));
  }
}

/**
 * RES-02 review L3 — an account's live recipe runs of its own results
 * (run scope), read BEFORE the account is deleted: deletion leaves their
 * records nobody's, so nobody could see or stop them afterwards.
 */
export async function accountRecipeRunIds(userId: string): Promise<string[]> {
  const { rows } = await query<{ run_id: string }>(
    "SELECT run_id FROM research_recipe_runs WHERE owner_user_id = $1 AND output_scope = 'run'", [userId]);
  return rows.map((r) => r.run_id);
}

/**
 * Stop each of these runs that is still waiting or running (the controller's
 * own dequeue / graceful stop). Best effort: a run already ended, or a
 * Research service that cannot be reached, is logged and skipped. Returns the
 * ids it asked to stop.
 */
export async function stopRecipeRuns(ids: readonly string[], log?: { warn: (o: object, m: string) => void }): Promise<string[]> {
  const stopped: string[] = [];
  for (const id of ids) {
    if (!RUN_ID.test(id)) continue;
    try {
      const { state } = await controller<ControllerStatus>(`/api/runs/${id}/status`);
      if (state === "created") {
        await controller(`/api/runs/${id}/dequeue`, { method: "POST", body: {}, timeoutMs: 15_000 });
      } else if (["launching", "starting", "running"].includes(state)) {
        await controller(`/api/runs/${id}/stop`, { method: "POST", body: { reason: "account-deleted" }, timeoutMs: 15_000 });
      } else continue;
      stopped.push(id);
    } catch (error) {
      log?.warn({ runId: id, err: (error as Error).message }, "recipe run of a deleted account not stopped");
    }
  }
  return stopped;
}

export async function researchGatewayRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Every Platform strategy, each with the search recipes that exist for it.
   * A strategy with none carries the sentence that says so. When the Research
   * service is not running this is a 503 with the sentence the page shows.
   */
  app.get("/api/research/optimize/recipes", async (req, reply) => {
    const me = userIdOf(req);
    // OWNER17:D1: hosted, the recipes are the ones the account's own computers' Research services offer; always its own results.
    const hosted = isHostedControlOnly();
    const owner = hosted ? false : await isInstallationOwner(me);
    let catalog: Catalog;
    let computers: { name: string; reportedAt: string }[] | null = null;
    if (hosted) {
      const reported = await accountRecipeCatalog(me);
      if (reported.trees.length === 0) return reply.code(409).send({ code: "no_research_computer", error: NO_RESEARCH_COMPUTER });
      catalog = { trees: reported.trees as unknown as CatalogTree[] };
      computers = reported.computers;
    } else {
      try {
        catalog = await controller<Catalog>("/api/catalog", { timeoutMs: 15_000 });
      } catch (error) { return fail(reply, error); }
    }
    const recipes = await Promise.all(catalog.trees
      .filter((t): t is CatalogTree & { kind: RecipeKind } => isRecipeKind(t.kind))
      // RES-02: a custom recipe is a definition the owner saved in the Research app: the owner's.
      .filter((t) => owner || t.origin !== "custom")
      .map(async (t) => {
        const recipe: Recipe = { ...toRecipe(t, owner), resultsScope: owner ? "tree" : "run" };
        if (!RETESTS.has(t.kind)) return recipe;
        if (!owner) {
          recipe.retestsOwn = t.sourceTree ? { sourceTree: t.sourceTree, runs: await ownSearchRuns(me, t.sourceTree) } : null;
          recipe.topN = recipe.topN === null ? null : Math.min(recipe.topN, 1000);
        }
        // D1: hosted, the prices are the computer's own (its Research service reads them); this server's store is not asked.
        if (hosted) return { ...recipe, history: null };
        // A store that cannot be read is said as such (null), never as "nothing saved".
        const history = await savedHistory(t, recipe.symbols, binanceState, true).catch(() => null);
        return { ...recipe, history };
      }));
    // Other computers are reported when the controller can say; a failure here never hides the recipes.
    const helpers = hosted ? null : await controller<ControllerDistributed>("/api/distributed", { timeoutMs: 5_000 })
      .then(helpersOf, () => null);
    const registered = await strategies.listStrategies();
    return {
      controller: hosted ? null : controllerUrl(),
      resources: hosted ? null : resourcesOf(catalog),
      helpers,
      ...(hosted ? { runsOn: { sentence: RECIPES_ON_COMPUTERS, computers } } : {}),
      strategies: registered.map((s) => {
        const own = recipes.filter((r) => r.strategy === s.key);
        return {
          key: s.key, name: s.name, recipes: own,
          ...(own.length === 0 ? { unavailable: noRecipeMessage(s.name) } : {}),
        };
      }),
    };
  });

  /** Recent recipe runs (the kinds this page can start), newest first, with measured progress. */
  app.get("/api/research/optimize/runs", async (req, reply) => {
    // OWNER17:D1: hosted, the account's recipe runs are the ones queued for its own computers (no Research service here).
    if (isHostedControlOnly()) return { runs: await listDeviceRecipes(userIdOf(req)) };
    try {
      const { runs } = await controller<{ runs: ControllerRun[] }>("/api/runs");
      // OWNER17:CMP-07: a run another account started is not listed.
      const recipes = runs.filter((r) => isRecipeKind(r.kind));
      const hidden = await othersRecipeRuns(req, recipes.map((r) => r.id));
      // Review L2: an unrecorded run-scope run is nobody's, never the owner's.
      const { rows: known } = await query<{ run_id: string }>(
        "SELECT run_id FROM research_recipe_runs WHERE run_id = ANY($1::text[])", [recipes.map((r) => r.id)]);
      const recorded = new Set(known.map((r) => r.run_id));
      for (const r of recipes) if (r.outputScope === "run" && !recorded.has(r.id)) hidden.add(r.id);
      const own = recipes.filter((r) => !hidden.has(r.id)).slice(0, 20);
      await keepFinishedResults(req, own);
      const { rows: scopes } = await query<{ run_id: string; output_scope: string }>(
        "SELECT run_id, output_scope FROM research_recipe_runs WHERE run_id = ANY($1::text[])", [own.map((r) => r.id)]);
      const scopeOf = new Map(scopes.map((r) => [r.run_id, r.output_scope]));
      return { runs: own.map((r) => ({ ...toRun(r), resultsScope: scopeOf.get(r.id) === "run" ? "run" : "tree" })) };
    } catch (error) { return fail(reply, error); }
  });

  /**
   * R26-D6 (D-8 where support is real): this account's KEPT recipe results only — the summaries
   * RES-02 already stored for its own finished run-scope runs. Reads one table pair, writes nothing,
   * never asks the Research controller and has no installation-owner branch, so a connection key
   * (research:read) sees exactly what is its own. Newest first; `limit` (≤ 50) bounds the list, which
   * reads only counts and notes from each kept summary, never the whole of it (review F3).
   */
  app.get("/api/research/optimize/kept", async (req) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(50, Math.max(1, Number.parseInt(q.limit ?? "20", 10) || 20));
    const { rows } = await query<{ run_id: string; kind: string; name: string | null; tree_id: string; symbols: unknown;
      state: string; read_at: Date; partial: string | null; incomplete: string | null; on_device: boolean;
      search: number; folds: number; retests: number }>(
      `SELECT q.run_id, q.kind, q.name, q.tree_id, q.symbols, r.state, r.read_at,
              r.results->>'partial' AS partial, r.results->>'incomplete' AS incomplete,
              (r.results->'computedOn') IS NOT NULL AND jsonb_typeof(r.results->'computedOn') = 'object' AS on_device,
              CASE WHEN jsonb_typeof(r.results->'search') = 'array' THEN jsonb_array_length(r.results->'search') ELSE 0 END AS search,
              CASE WHEN jsonb_typeof(r.results->'folds') = 'array' THEN jsonb_array_length(r.results->'folds') ELSE 0 END AS folds,
              CASE WHEN jsonb_typeof(r.results->'retests') = 'array' THEN jsonb_array_length(r.results->'retests') ELSE 0 END AS retests
         FROM research_recipe_results r JOIN research_recipe_runs q ON q.run_id = r.run_id AND q.owner_user_id = r.owner_user_id
        WHERE r.owner_user_id = $1 ORDER BY r.read_at DESC, r.run_id LIMIT $2`, [userIdOf(req), limit]);
    return { runs: rows.map((r) => ({ id: r.run_id, kind: r.kind, name: r.name, treeId: r.tree_id,
      symbols: Array.isArray(r.symbols) ? r.symbols : [], state: r.state, keptAt: r.read_at.toISOString(),
      partial: r.partial, incomplete: r.incomplete, computedOnDevice: r.on_device,
      counts: { search: r.search, folds: r.folds, retests: r.retests } })) };
  });

  app.get("/api/research/optimize/kept/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!RUN_ID.test(id)) return reply.code(404).send({ error: "optimization run not found" });
    const { rows: [run] } = await query<{ kind: string; name: string | null; tree_id: string; symbols: unknown; parent_run_id: string | null }>(
      "SELECT kind, name, tree_id, symbols, parent_run_id FROM research_recipe_runs WHERE run_id = $1 AND owner_user_id = $2", [id, userIdOf(req)]);
    const kept = run ? await keptResults(id, userIdOf(req)) : null;
    if (!run || !kept) return reply.code(404).send({ error: "no kept results for this run on this account" });
    return { id, kind: run.kind, name: run.name, treeId: run.tree_id, fromRun: run.parent_run_id,
      symbols: Array.isArray(run.symbols) ? run.symbols : [], state: kept.state,
      // Review F4(b): credential-named settings are left out here too, not only in the MCP tool.
      results: withoutSecretInputs(kept.results) };
  });

  /**
   * Run one recipe. Body: `{ treeId, symbols, effort?, workers?, folds?, topN? }`
   * — `effort` for a search (required) or a walk-forward (optional: a smaller training budget), `folds` for a walk-forward, `topN` for
   * a holdout or replay, and `workers` for any: "low" | "balanced" |
   * "maximum" (the controller's own counts) or an exact count, clamped to
   * Maximum. Omitted, the recipe's own default applies.
   *
   * Created, then started; when the controller is already running another
   * run it says so, and this run joins its queue instead (`queued: true`).
   */
  app.post("/api/research/optimize/runs", async (req, reply) => {
    /*
     * OWNER17:CMP-06: the controller this relays to runs on the same host as
     * this server. A hosted-control-only server must not start it: refused
     * before anything is read or sent. Reads and Stop stay available.
     */
    /*
     * OWNER17:D1: a hosted-control-only server never relays to a Research
     * service on its own host; it validates exactly as below against the
     * recipes the account's own computers reported, then queues the run for
     * them, always for the account's own results (run scope).
     */
    const hosted = isHostedControlOnly();
    // RES-02: whose results the run writes — the owner's leaderboards, or this account's own.
    const me = userIdOf(req);
    const owner = hosted ? false : await isInstallationOwner(me);
    const body = (req.body ?? {}) as {
      treeId?: unknown; symbols?: unknown; effort?: unknown; workers?: unknown; folds?: unknown; topN?: unknown; fromRun?: unknown;
    };
    if (body.fromRun !== undefined && (typeof body.fromRun !== "string" || !RUN_ID.test(body.fromRun))) {
      return reply.code(400).send({ error: "Choose one of your own finished searches to re-test." });
    }
    // Another account's run (or nobody's) is not found, before anything is read or sent.
    if (body.fromRun !== undefined && (await query(
      "SELECT 1 FROM research_recipe_runs WHERE run_id = $1 AND owner_user_id = $2", [body.fromRun, me])).rowCount === 0) {
      return reply.code(404).send({ error: "That search was not found among your own finished searches of this recipe." });
    }
    if (typeof body.treeId !== "string" || !TREE_ID.test(body.treeId)) {
      return reply.code(400).send({ error: "Choose a recipe to run." });
    }
    if (body.effort !== undefined && (typeof body.effort !== "string" || !Object.hasOwn(EFFORT, body.effort))) {
      return reply.code(400).send({ error: "Effort must be Quick, Standard or Thorough." });
    }
    if (body.workers !== undefined && !(PROFILES as readonly unknown[]).includes(body.workers)
      && !(typeof body.workers === "number" && Number.isInteger(body.workers) && body.workers >= 1 && body.workers <= 1024)) {
      return reply.code(400).send({ error: "Computer use must be Low, Balanced, Maximum or a whole number of workers from 1." });
    }
    if (body.folds !== undefined && (!Array.isArray(body.folds) || body.folds.length === 0
      || !body.folds.every((f) => typeof f === "string" && f.length > 0 && f.length <= 80))) {
      return reply.code(400).send({ error: "Choose at least one fold." });
    }
    if (body.topN !== undefined && !(typeof body.topN === "number" && Number.isInteger(body.topN) && body.topN >= 1)) {
      return reply.code(400).send({ error: "Saved settings to re-test must be a whole number from 1." });
    }
    /*
     * RESFIN-01: a search recipe also runs on an exact Platform market id off
     * Binance (Coinbase, Kraken, U.S. stocks/ETFs, OANDA FX): RESPY-01 made the
     * Research service read those through the Platform's own market data, and
     * it checks each id itself. A Binance pair is listed by its ticker, from
     * the recipe's list, as before.
     */
    if (!Array.isArray(body.symbols) || body.symbols.length === 0
      || body.symbols.filter((s) => typeof s === "string" && recipeMarketId(s)).length > 20
      || !body.symbols.every((s) => typeof s === "string" && (/^[A-Z0-9]{2,30}$/.test(s) || recipeMarketId(s)))) {
      return reply.code(400).send({ error: "Choose at least one symbol from the recipe's list, or a market off Binance." });
    }
    const symbols = [...new Set(body.symbols as string[])];
    try {
      if (hosted && await openDeviceRecipes(me) >= RECIPES_OPEN_CAP) {
        return reply.code(429).send({ code: "too_many_recipes",
          error: `You already have ${RECIPES_OPEN_CAP} recipe runs waiting or running on your computers. Wait for one to finish or stop one.` });
      }
      const catalog: Catalog = hosted
        ? { trees: (await accountRecipeCatalog(me)).trees as unknown as CatalogTree[] }
        : await controller<Catalog>("/api/catalog", { timeoutMs: 15_000 });
      const tree = catalog.trees.find((t) => t.id === body.treeId);
      if (hosted && !tree) return reply.code(422).send({ error: NOT_ON_YOUR_COMPUTERS });
      if (!tree || !isRecipeKind(tree.kind)) {
        return reply.code(422).send({ error: "That recipe cannot be run from here: only search, walk-forward, holdout and replay recipes can." });
      }
      const kind: RecipeKind = tree.kind;
      if (!owner && (tree.origin === "custom" || !(tree.outputScopes ?? []).includes("run"))) {
        return tree.origin === "custom"
          ? reply.code(422).send({ error: "That recipe cannot be run from here: only search, walk-forward, holdout and replay recipes can." })
          : reply.code(409).send({ code: "results_not_separate", error: RESULTS_NOT_SEPARATE });
      }
      // RES-02: another account's holdout/replay re-tests one of its own finished searches of the source tree.
      let universe = tree.universe ?? [];
      let fromRun: string | null = null;
      if (RETESTS.has(kind) && !owner) {
        const source = tree.sourceTree ?? "";
        const mine = body.fromRun === undefined ? [] : (await ownSearchRuns(me, source)).filter((r) => r.id === body.fromRun);
        if (mine.length === 0) {
          return reply.code(body.fromRun === undefined ? 422 : 404).send({
            error: body.fromRun === undefined ? retestOwnSearchMessage(kind, source) : "That search was not found among your own finished searches of this recipe.",
          });
        }
        fromRun = mine[0]!.id;
        universe = mine[0]!.symbols;
      } else if (body.fromRun !== undefined) {
        return reply.code(422).send({ error: owner && RETESTS.has(kind)
          ? `This ${kind} re-tests the saved settings of your leaderboards.`
          : `Only a holdout or replay re-tests a search.` });
      }
      const outside = symbols.filter((s) => !(recipeMarketId(s) && TAKES_MARKETS.has(kind)) && !universe.includes(s));
      if (outside.length > 0) {
        return reply.code(422).send({ error: TAKES_MARKETS.has(kind) || !outside.some(recipeMarketId)
          ? `Not in this recipe's symbol list: ${outside.join(", ")}.`
          : `A ${kind} re-tests settings found on Binance pairs; choose a search or walk-forward recipe to run on ${outside.join(", ")}.` });
      }

      const control: { evaluationBudget?: number; algorithmOptions?: { folds?: string[]; topN?: number } } = {};
      if (kind === "search") {
        if (body.effort === undefined) return reply.code(400).send({ error: "Effort must be Quick, Standard or Thorough." });
        control.evaluationBudget = EFFORT[body.effort as Effort];
      } else if (kind === "walk-forward" && body.effort !== undefined) {
        /*
         * R25: a SMALLER training budget per symbol per fold (research
         * contract.py: a walk-forward's evaluationBudget replaces its
         * evalsPerCoinPerFold). Bounded by the recipe's own budget: never more.
         */
        const own = positive(tree.defaultEvaluationBudget);
        const wanted = EFFORT[body.effort as Effort];
        if (own === null) {
          return reply.code(422).send({ error: "This walk-forward does not state its own budget, so it runs with it; leave Training budget on the recipe's own." });
        }
        if (wanted >= own) {
          return reply.code(422).send({ error: `A smaller training budget must be under the recipe's own ${own.toLocaleString("en-US")} settings per symbol per fold.` });
        }
        control.evaluationBudget = wanted;
      } else if (body.effort !== undefined) {
        return reply.code(422).send({ error: `Effort applies to a search or a walk-forward; a ${kind} runs with its own budget.` });
      }
      if (body.folds !== undefined) {
        const known = kind === "walk-forward" ? tree.algorithmOptions?.folds ?? [] : null;
        if (known === null) return reply.code(422).send({ error: `Folds apply to a walk-forward, not a ${kind}.` });
        const unknown = (body.folds as string[]).filter((f) => !known.includes(f));
        if (unknown.length > 0) return reply.code(422).send({ error: `Not one of this recipe's folds: ${unknown.join(", ")}.` });
        control.algorithmOptions = { folds: [...new Set(body.folds as string[])] };
      }
      if (body.topN !== undefined) {
        if (kind !== "holdout" && kind !== "replay") {
          return reply.code(422).send({ error: `Saved settings to re-test apply to a holdout or replay, not a ${kind}.` });
        }
        const own = positive(tree.algorithmOptions?.topN);
        if (own !== null && (body.topN as number) > own) {
          return reply.code(422).send({ error: `This recipe re-tests at most ${own} saved settings per symbol.` });
        }
        control.algorithmOptions = { topN: body.topN as number };
      }

      // CMP-01b: a holdout or replay reads saved prices only; refuse a symbol with none before anything starts.
      // D1: hosted, the prices are the computer's own; its Research service reads only what it saved.
      if (RETESTS.has(kind) && !hosted) {
        let history: SavedHistory;
        try {
          history = await savedHistory(tree, symbols, binanceState);
        } catch {
          return reply.code(503).send({ error: `This server could not read its saved prices, so the ${kind} was not started. Try again shortly.` });
        }
        if (history.missing) return reply.code(422).send({ error: history.missing, history });
      }

      // The computer's share: never above the controller's own Maximum for this computer.
      let workers: { requested: Profile | number; effective: number; clamped: boolean } | null = null;
      if (body.workers !== undefined && !hosted) {
        const resources = resourcesOf(catalog);
        if (!resources) {
          return reply.code(409).send({ error: "This Research service does not report its computer limits, so it runs each recipe with the recipe's own worker count. Leave computer use on the recipe default." });
        }
        const requested = body.workers as Profile | number;
        const wanted = typeof requested === "number" ? requested : resources.profiles[requested];
        const effective = Math.min(wanted, resources.profiles.maximum);
        workers = { requested, effective, clamped: effective !== wanted };
      }

      const name = kind === "search"
        ? `Optimize ${tree.strategy} ${tree.timeframe} · ${body.effort as string}`
        : `${kind[0]!.toUpperCase()}${kind.slice(1)} ${tree.strategy} ${tree.timeframe}${body.effort !== undefined ? ` · ${body.effort as string}` : ""}`;

      if (hosted) {
        // D1: only what was validated above; a worker share is resolved (and capped) by the computer's own Research service.
        const request: DeviceRecipeRequest = {
          name, tree: tree.id, symbols, outputScope: "run",
          ...(control.evaluationBudget !== undefined ? { evaluationBudget: control.evaluationBudget } : {}),
          ...(body.workers !== undefined ? { workers: body.workers as Profile | number } : {}),
          ...(control.algorithmOptions ? { algorithmOptions: control.algorithmOptions } : {}),
          ...(fromRun ? { parentRunId: fromRun } : {}),
        };
        // A holdout/replay re-tests a search held by the computer that ran it: it runs there, or not at all.
        const computer = fromRun ? await parentComputer(me, fromRun) : null;
        if (fromRun && !computer) return reply.code(409).send({ code: "parent_computer_gone", error: PARENT_COMPUTER_GONE });
        const id = newRecipeRunId();
        await queueDeviceRecipe({
          runId: id, ownerId: me, treeId: tree.id, kind, name, symbols, parentRunId: fromRun, request,
          settings: { ...(body.effort !== undefined ? { effort: body.effort } : {}),
            ...(body.workers !== undefined ? { workers: body.workers } : {}), ...(control.algorithmOptions ?? {}) },
          computer,
        });
        const [view] = await listDeviceRecipes(me, id);
        return reply.code(201).send({
          run: { id, treeId: tree.id, kind, state: "created", startedAt: null, createdAt: view?.createdAt ?? null },
          queued: true, evaluationBudget: control.evaluationBudget ?? null, symbols, workers: null,
          resultsScope: "run", waiting: view?.waiting ?? null, ...(fromRun ? { fromRun } : {}),
          ...(control.algorithmOptions ? { algorithmOptions: control.algorithmOptions } : {}),
        });
      }
      const created = await controller<{ manifest: { id: string } }>("/api/runs", {
        method: "POST", timeoutMs: 60_000,
        body: {
          name, tree: tree.id, symbols,
          ...(control.evaluationBudget !== undefined ? { evaluationBudget: control.evaluationBudget } : {}),
          ...(workers ? { workers: workers.effective } : {}),
          ...(control.algorithmOptions ? { algorithmOptions: control.algorithmOptions } : {}),
          ...(owner ? {} : { outputScope: "run" }),
          ...(fromRun ? { parentRunId: fromRun } : {}),
        },
      });
      const id = created.manifest.id;
      /*
       * OWNER17:CMP-07: who started it and what was asked, for the account's
       * run history. A record a concurrent history read made first
       * (`recordUnownedRecipeRuns`: started_in_platform = false) gets its real
       * starter here. Recording never stops a run the service already
       * created; the run is then unrecorded, i.e. the owner account's.
       * RES-02 recheck M1: a concurrent backfill records another account's
       * still-unrecorded run-scope run as nobody's (owner NULL,
       * started_in_platform true); `id` was created by the controller in THIS
       * request, so such a row can only be that backfill and is taken over
       * here. Recorded means exactly one row now names this account.
       */
      const recorded = await query(
        `INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, tree_id, kind, name, symbols, settings, output_scope, parent_run_id)
         VALUES ($1, $2, true, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (run_id) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id, started_in_platform = true,
           symbols = EXCLUDED.symbols, settings = EXCLUDED.settings, output_scope = EXCLUDED.output_scope,
           parent_run_id = EXCLUDED.parent_run_id
         WHERE NOT research_recipe_runs.started_in_platform OR research_recipe_runs.owner_user_id IS NULL`,
        [id, me, tree.id, kind, name, JSON.stringify(symbols), JSON.stringify({
          ...(body.effort !== undefined ? { effort: body.effort } : {}),
          ...(workers ? { workers: workers.effective } : {}),
          ...(control.algorithmOptions ?? {}),
        }), owner ? "tree" : "run", fromRun],
      ).then((r) => {
        if (r.rowCount === 1) return true;
        req.log.error({ runId: id }, "recipe run owner not recorded (an existing record names someone else)");
        return false;
      }, (error: Error) => { req.log.error({ runId: id, err: error.message }, "recipe run owner not recorded"); return false; });
      /*
       * Review L2: another account's run that could not be recorded as its own
       * is not started: it stays "created" in the Research service, read as
       * nobody's (run scope), never the owner's and never running.
       */
      if (!recorded && !owner) {
        return reply.code(503).send({ error: "This run could not be recorded as yours, so it was not started. Try again shortly." });
      }
      let queued = false;
      try {
        await controller(`/api/runs/${id}/start`, { method: "POST", body: {}, timeoutMs: 60_000 });
      } catch (error) {
        if (!(error instanceof ControllerRefused) || !/already owned by run/.test(error.message)) throw error;
        await controller(`/api/runs/${id}/queue`, { method: "POST", body: {}, timeoutMs: 15_000 });
        queued = true;
      }
      const status = await controller<ControllerStatus>(`/api/runs/${id}/status`);
      return reply.code(201).send({
        run: { id, treeId: tree.id, kind, state: status.state, startedAt: status.startedAt ?? null, createdAt: status.createdAt ?? null },
        queued, evaluationBudget: control.evaluationBudget ?? null, symbols, workers,
        resultsScope: owner ? "tree" : "run", ...(fromRun ? { fromRun } : {}),
        ...(control.algorithmOptions ? { algorithmOptions: control.algorithmOptions } : {}),
      });
    } catch (error) { return fail(reply, error); }
  });

  app.get("/api/research/optimize/runs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!RUN_ID.test(id)) return reply.code(404).send({ error: "optimization run not found" });
    if (isHostedControlOnly()) {
      const [run] = await listDeviceRecipes(userIdOf(req), id);
      if (!run) return reply.code(404).send({ error: "optimization run not found" });
      return { id, state: run.state, createdAt: run.createdAt, startedAt: run.startedAt, endedAt: run.endedAt,
        stopReason: run.stopReason, progress: run.progress, current: run.current, computer: run.computer, computerLastSeenAt: run.computerLastSeenAt, waiting: run.waiting, note: run.note };
    }
    if ((await othersRecipeRuns(req, [id])).size > 0) return reply.code(404).send({ error: "optimization run not found" });
    try {
      const status = await controller<ControllerStatus>(`/api/runs/${id}/status`);
      return {
        id, state: status.state, createdAt: status.createdAt ?? null, startedAt: status.startedAt ?? null,
        endedAt: status.endedAt ?? null, stopReason: status.stopReason ?? null, ...progressOf(status),
      };
    } catch (error) { return fail(reply, error); }
  });

  /**
   * OWNER17:RES-02 — the account's own results of one of its recipe runs.
   * A run that wrote into the owner's leaderboards says so (`scope: "tree"`).
   * A finished run's results are kept here and served even when the Research
   * service is not running; a running one's are read live, marked provisional.
   */
  app.get("/api/research/optimize/runs/:id/results", async (req, reply) => {
    const { id } = req.params as { id: string };
    const me = userIdOf(req);
    if (!RUN_ID.test(id)) return reply.code(404).send({ error: "optimization run not found" });
    const { rows: [run] } = await query<{ kind: string; output_scope: string; parent_run_id: string | null; tree_id: string; symbols: unknown; name: string | null; device_state: string | null }>(
      "SELECT kind, output_scope, parent_run_id, tree_id, symbols, name, device_state FROM research_recipe_runs WHERE run_id = $1 AND owner_user_id = $2", [id, me]);
    // Not recorded to this account (another account's, nobody's, or the Research app's): not found.
    if (!run) {
      if (await isInstallationOwner(me) && !(await othersRecipeRuns(req, [id])).has(id)) {
        return { id, scope: "tree", state: null, results: null };
      }
      return reply.code(404).send({ error: "optimization run not found" });
    }
    const about = { id, kind: run.kind, treeId: run.tree_id, name: run.name, fromRun: run.parent_run_id,
      symbols: Array.isArray(run.symbols) ? run.symbols : [] };
    if (run.output_scope !== "run") return { ...about, scope: "tree", state: null, results: null };
    const kept = await keptResults(id, me);
    if (kept) return { ...about, scope: "run", state: kept.state, results: kept.results };
    // D1: a run on one of the account's computers: its results are kept here once that computer sends them.
    if (run.device_state !== null) {
      const [live] = await listDeviceRecipes(me, id);
      return { ...about, scope: "run", state: live?.state ?? run.device_state, results: null };
    }
    try {
      const status = await controller<ControllerStatus>(`/api/runs/${id}/status`);
      if (status.state === "created") return { ...about, scope: "run", state: status.state, results: null };
      const results = await readOwnResults(id, me, run.kind, status.state, status.progress);
      return { ...about, scope: "run", state: status.state, results };
    } catch (error) { return fail(reply, error); }
  });

  /** The controller's existing graceful stop. What the recipe already wrote is kept. */
  app.post("/api/research/optimize/runs/:id/stop", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!RUN_ID.test(id)) return reply.code(404).send({ error: "optimization run not found" });
    // OWNER17:D1: a run on the account's own computers is stopped here; that computer stops it at its next report.
    const onComputer = await cancelDeviceRecipe(userIdOf(req), id);
    if (onComputer) return { id, ...onComputer };
    if (isHostedControlOnly()) return reply.code(404).send({ error: "optimization run not found" });
    // OWNER17:CMP-07: another account's run is not this account's to stop.
    if ((await othersRecipeRuns(req, [id])).size > 0) return reply.code(404).send({ error: "optimization run not found" });
    try {
      const current = await controller<ControllerStatus>(`/api/runs/${id}/status`);
      if (current.state === "created") {
        // Still waiting in the queue: leaving the queue is how it stops.
        await controller(`/api/runs/${id}/dequeue`, { method: "POST", body: {}, timeoutMs: 15_000 });
        return { id, state: "created", stopReason: "removed-from-queue" };
      }
      const status = await controller<ControllerStatus>(`/api/runs/${id}/stop`, {
        method: "POST", body: { reason: "stopped-from-platform" }, timeoutMs: 15_000,
      });
      return { id, state: status.state, stopReason: status.stopReason ?? null };
    } catch (error) { return fail(reply, error); }
  });
}
