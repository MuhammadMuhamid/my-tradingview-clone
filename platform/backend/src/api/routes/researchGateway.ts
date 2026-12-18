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
 * Other computers (the Compute Helper) are reported, never offered: the only
 * helper work unit is the Binance-only full3y1h replay, so every run started
 * here uses this computer, and the page says why.
 *
 * Admin only: `/api/research/*` is not in `security/requestUser.ts`'s list of
 * routes an ordinary account may reach, so the session gate refuses it before
 * this code runs.
 *
 * Config (names only; both optional):
 *   RESEARCH_CONTROLLER_URL    default http://127.0.0.1:8765 (the controller
 *                              binds loopback only)
 *   RESEARCH_CONTROLLER_TOKEN  sent as `X-Backtester-Token`; must equal the
 *                              controller's BACKTESTER_SERVICE_TOKEN when that
 *                              is set
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import * as strategies from "../../repositories/strategies";
import { treeById } from "../../optimizer/registry";
import { countsFor } from "../../optimizer/resultsIndex";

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
  configuredDateWindow?: { range?: { start?: string; split?: string; end?: string } };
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
  /** Recipe dates; `end` may be "now", meaning the day it runs. */
  dates: { start: string | null; split: string | null; end: string | null };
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
}

const BUDGET_UNIT: Record<RecipeKind, string> = {
  search: "settings tested per symbol",
  "walk-forward": "settings tested per symbol per fold",
  holdout: "saved settings re-tested per symbol",
  replay: "saved settings re-tested per symbol",
};
const positive = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null);

function toRecipe(t: CatalogTree & { kind: RecipeKind }): Recipe {
  const range = t.configuredDateWindow?.range ?? {};
  // The Platform's leaderboard counts search results only.
  const registered = t.kind === "search" ? treeById(t.id) : null;
  const counted = registered ? countsFor(registered) : null;
  return {
    treeId: t.id, strategy: t.strategy, timeframe: t.timeframe, label: t.label, status: t.status,
    kind: t.kind, origin: t.origin === "custom" ? "custom" : "built-in",
    note: t.note ?? null, symbols: [...(t.universe ?? [])],
    dates: { start: range.start ?? null, split: range.split ?? null, end: range.end ?? null },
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

export async function researchGatewayRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Every Platform strategy, each with the search recipes that exist for it.
   * A strategy with none carries the sentence that says so. When the Research
   * service is not running this is a 503 with the sentence the page shows.
   */
  app.get("/api/research/optimize/recipes", async (_req, reply) => {
    let catalog: Catalog;
    try {
      catalog = await controller<Catalog>("/api/catalog", { timeoutMs: 15_000 });
    } catch (error) { return fail(reply, error); }
    const recipes = catalog.trees
      .filter((t): t is CatalogTree & { kind: RecipeKind } => isRecipeKind(t.kind))
      .map(toRecipe);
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
  app.get("/api/research/optimize/runs", async (_req, reply) => {
    try {
      const { runs } = await controller<{ runs: ControllerRun[] }>("/api/runs");
      return { runs: runs.filter((r) => isRecipeKind(r.kind)).slice(0, 20).map(toRun) };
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
