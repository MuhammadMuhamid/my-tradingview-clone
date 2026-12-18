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
 * OWNER17:ACCT-A: every account reaches the recipe RUN routes (list, read,
 * stop: `security/requestUser.ts`); each recipe run is its starter's
 * (`research_recipe_runs`, 078), and another account's run is "not found". A
 * run the Research app itself started belongs to the installation owner
 * account, whose Research app it is (migration 083, `recordUnownedRecipeRuns`).
 *
 * Review M1 (deferred gap): the recipe catalog and STARTING a recipe stay the
 * installation owner account's (`users.isInstallationOwner`), because a
 * recipe writes into — and holdout/replay re-test — the owner's Research
 * results, which have no account (the leaderboards, `optimizer.ts`). Ownership
 * of those artifacts, not a role: until recipe outputs are per account, any
 * other account is told so in plain words (`RECIPES_OWNER_ONLY`).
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

export const RESEARCH_UNAVAILABLE =
  "Optimization needs the Research service, which is not running. Backtest and Stress work without it.";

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

/** OWNER17:ACCT-A review M1: what another account is told about the owner's recipes. */
export const RECIPES_OWNER_ONLY =
  "Research recipes write to the installation owner's research results; they are not available to other accounts yet. "
  + "Find better settings above works for every account.";

/** OWNER17:CMP-06: why a hosted-control-only server does not start a recipe. */
export const RECIPES_NOT_HOSTED =
  "Recipes run on the Research service of the computer this server runs on, and this server is hosted control only "
  + "(COMPUTE_EXECUTION=devices): it does not run research. Start recipes from Trading Scene on your own computer. "
  + "Backtests, settings searches (built-in and Pine) and Stress analyses still run here on your connected computers.";

export const HELPERS_NOT_HERE =
  "Every run started here uses this computer only. Other computers can help only with the Binance-only "
  + "full3y1h replay at one saved setting per symbol, and starting that from Trading Scene is not available yet.";

const RUN_ID = /^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;
const TREE_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export function controllerUrl(): string {
  return (process.env.RESEARCH_CONTROLLER_URL?.trim() || "http://127.0.0.1:8765").replace(/\/+$/, "");
}

class Unavailable extends Error {}
class ControllerRefused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** One call to the controller. Unreachable → `Unavailable`; a refusal → `ControllerRefused` with its words. */
async function controller<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const token = process.env.RESEARCH_CONTROLLER_TOKEN?.trim();
  let res: Response;
  try {
    res = await fetch(`${controllerUrl()}${path}`, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { "x-backtester-token": token } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 5_000),
    });
  } catch {
    throw new Unavailable(RESEARCH_UNAVAILABLE);
  }
  let payload: unknown = null;
  try { payload = await res.json(); } catch { payload = null; }
  if (res.status === 401) {
    throw new Unavailable(
      "The Research service is running but refused this server's token. Set the same value in "
      + "RESEARCH_CONTROLLER_TOKEN here and BACKTESTER_SERVICE_TOKEN on the Research service.");
  }
  if (!res.ok) {
    const p = payload as { error?: string; errors?: string[] } | null;
    throw new ControllerRefused(res.status, p?.errors?.join("; ") || p?.error || `Research refused the request (${res.status})`);
  }
  return payload as T;
}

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
}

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

function toRecipe(t: CatalogTree & { kind: RecipeKind }): Recipe {
  // The Platform's leaderboard counts search results only.
  const registered = t.kind === "search" ? treeById(t.id) : null;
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
  await query(
    `INSERT INTO research_recipe_runs (run_id, owner_user_id, tree_id, kind, name, created_at)
     SELECT r.id, (SELECT id FROM users WHERE id = $2), COALESCE(r.tree, ''), r.kind, r.name, COALESCE(r.created_at, now())
       FROM jsonb_to_recordset($1::jsonb) AS r(id text, tree text, kind text, name text, created_at timestamptz)
     ON CONFLICT (run_id) DO NOTHING`,
    [JSON.stringify(runs.map((r) => ({ id: r.id, tree: r.treeId, kind: r.kind, name: r.name,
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

export async function researchGatewayRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Every Platform strategy, each with the search recipes that exist for it.
   * A strategy with none carries the sentence that says so. When the Research
   * service is not running this is a 503 with the sentence the page shows.
   */
  app.get("/api/research/optimize/recipes", async (req, reply) => {
    if (!(await isInstallationOwner(userIdOf(req)))) return reply.code(403).send({ code: "owner_research", error: RECIPES_OWNER_ONLY });
    let catalog: Catalog;
    try {
      catalog = await controller<Catalog>("/api/catalog", { timeoutMs: 15_000 });
    } catch (error) { return fail(reply, error); }
    const recipes = await Promise.all(catalog.trees
      .filter((t): t is CatalogTree & { kind: RecipeKind } => isRecipeKind(t.kind))
      .map(async (t) => {
        const recipe = toRecipe(t);
        if (!RETESTS.has(t.kind)) return recipe;
        // A store that cannot be read is said as such (null), never as "nothing saved".
        const history = await savedHistory(t, recipe.symbols, binanceState, true).catch(() => null);
        return { ...recipe, history };
      }));
    // Other computers are reported when the controller can say; a failure here never hides the recipes.
    const helpers = await controller<ControllerDistributed>("/api/distributed", { timeoutMs: 5_000 })
      .then(helpersOf, () => null);
    const registered = await strategies.listStrategies();
    return {
      controller: controllerUrl(),
      resources: resourcesOf(catalog),
      helpers,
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
    try {
      const { runs } = await controller<{ runs: ControllerRun[] }>("/api/runs");
      // OWNER17:CMP-07: a run another account started is not listed.
      const recipes = runs.filter((r) => isRecipeKind(r.kind));
      const hidden = await othersRecipeRuns(req, recipes.map((r) => r.id));
      return { runs: recipes.filter((r) => !hidden.has(r.id)).slice(0, 20).map(toRun) };
    } catch (error) { return fail(reply, error); }
  });

  /**
   * Run one recipe. Body: `{ treeId, symbols, effort?, workers?, folds?, topN? }`
   * — `effort` for a search (required), `folds` for a walk-forward, `topN` for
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
    if (isHostedControlOnly()) return reply.code(409).send({ code: "hosted_control_only", error: RECIPES_NOT_HOSTED });
    // Review M1: a recipe writes into the owner's Research results; refused before anything is read or sent.
    if (!(await isInstallationOwner(userIdOf(req)))) return reply.code(403).send({ code: "owner_research", error: RECIPES_OWNER_ONLY });
    const body = (req.body ?? {}) as {
      treeId?: unknown; symbols?: unknown; effort?: unknown; workers?: unknown; folds?: unknown; topN?: unknown;
    };
    if (typeof body.treeId !== "string" || !TREE_ID.test(body.treeId)) {
      return reply.code(400).send({ error: "Choose a recipe to run." });
    }
    if (body.effort !== undefined && (typeof body.effort !== "string" || !Object.hasOwn(EFFORT, body.effort))) {
      return reply.code(400).send({ error: "Effort must be Quick, Standard or Thorough." });
    }
    if (body.workers !== undefined && !(PROFILES as readonly unknown[]).includes(body.workers)
      && !(typeof body.workers === "number" && Number.isInteger(body.workers) && body.workers >= 1)) {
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
      const catalog = await controller<Catalog>("/api/catalog", { timeoutMs: 15_000 });
      const tree = catalog.trees.find((t) => t.id === body.treeId);
      if (!tree || !isRecipeKind(tree.kind)) {
        return reply.code(422).send({ error: "That recipe cannot be run from here: only search, walk-forward, holdout and replay recipes can." });
      }
      const kind: RecipeKind = tree.kind;
      const outside = symbols.filter((s) => !(recipeMarketId(s) && TAKES_MARKETS.has(kind)) && !(tree.universe ?? []).includes(s));
      if (outside.length > 0) {
        return reply.code(422).send({ error: TAKES_MARKETS.has(kind) || !outside.some(recipeMarketId)
          ? `Not in this recipe's symbol list: ${outside.join(", ")}.`
          : `A ${kind} re-tests settings found on Binance pairs; choose a search or walk-forward recipe to run on ${outside.join(", ")}.` });
      }

      const control: { evaluationBudget?: number; algorithmOptions?: { folds?: string[]; topN?: number } } = {};
      if (kind === "search") {
        if (body.effort === undefined) return reply.code(400).send({ error: "Effort must be Quick, Standard or Thorough." });
        control.evaluationBudget = EFFORT[body.effort as Effort];
      } else if (body.effort !== undefined) {
        return reply.code(422).send({ error: `Effort applies to a search; a ${kind} runs with its own budget.` });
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
      if (RETESTS.has(kind)) {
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
      if (body.workers !== undefined) {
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
        : `${kind[0]!.toUpperCase()}${kind.slice(1)} ${tree.strategy} ${tree.timeframe}`;
      const created = await controller<{ manifest: { id: string } }>("/api/runs", {
        method: "POST", timeoutMs: 60_000,
        body: {
          name, tree: tree.id, symbols,
          ...(control.evaluationBudget !== undefined ? { evaluationBudget: control.evaluationBudget } : {}),
          ...(workers ? { workers: workers.effective } : {}),
          ...(control.algorithmOptions ? { algorithmOptions: control.algorithmOptions } : {}),
        },
      });
      const id = created.manifest.id;
      /*
       * OWNER17:CMP-07: who started it and what was asked, for the account's
       * run history. A record a concurrent history read made first
       * (`recordUnownedRecipeRuns`: started_in_platform = false) gets its real
       * starter here. Recording never stops a run the service already
       * created; the run is then unrecorded, i.e. the owner account's.
       */
      await query(
        `INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, tree_id, kind, name, symbols, settings)
         VALUES ($1, $2, true, $3, $4, $5, $6, $7)
         ON CONFLICT (run_id) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id, started_in_platform = true,
           symbols = EXCLUDED.symbols, settings = EXCLUDED.settings
         WHERE NOT research_recipe_runs.started_in_platform`,
        [id, userIdOf(req), tree.id, kind, name, JSON.stringify(symbols), JSON.stringify({
          ...(body.effort !== undefined ? { effort: body.effort } : {}),
          ...(workers ? { workers: workers.effective } : {}),
          ...(control.algorithmOptions ?? {}),
        })],
      ).catch((error: Error) => req.log.error({ runId: id, err: error.message }, "recipe run owner not recorded"));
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
        ...(control.algorithmOptions ? { algorithmOptions: control.algorithmOptions } : {}),
      });
    } catch (error) { return fail(reply, error); }
  });

  app.get("/api/research/optimize/runs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!RUN_ID.test(id)) return reply.code(404).send({ error: "optimization run not found" });
    if ((await othersRecipeRuns(req, [id])).size > 0) return reply.code(404).send({ error: "optimization run not found" });
    try {
      const status = await controller<ControllerStatus>(`/api/runs/${id}/status`);
      return {
        id, state: status.state, createdAt: status.createdAt ?? null, startedAt: status.startedAt ?? null,
        endedAt: status.endedAt ?? null, stopReason: status.stopReason ?? null, ...progressOf(status),
      };
    } catch (error) { return fail(reply, error); }
  });

  /** The controller's existing graceful stop. What the recipe already wrote is kept. */
  app.post("/api/research/optimize/runs/:id/stop", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!RUN_ID.test(id)) return reply.code(404).send({ error: "optimization run not found" });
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
