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
 * Only a search recipe ("tree") can be run, and only with what the recipe
 * allows today: its symbols and its evaluation budget, under the plain names
 * Quick / Standard / Thorough. Dates, ranges and costs are fixed by the recipe
 * and are shown, not offered.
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
  configuredDateWindow?: { range?: { start?: string; split?: string; end?: string } };
  lockedConfig?: { initialCapital?: number; commissionPct?: number; slippageTicks?: number };
}
interface ControllerStatus {
  runId?: string; state: string; createdAt?: string; startedAt?: string | null; endedAt?: string | null;
  stopReason?: string | null; exitCode?: number | null;
}
interface ControllerRun {
  id: string; name?: string | null; createdAt: string; kind: string; tree: { id?: string } | string;
  status: ControllerStatus; symbolCount?: number;
}

export interface Recipe {
  treeId: string;
  strategy: string;
  timeframe: string;
  label: string;
  /** current | historical | not-comparable — as the recipe states it. */
  status: string;
  note: string | null;
  symbols: string[];
  /** Recipe dates; `end` may be "now", meaning the day it runs. */
  dates: { start: string | null; split: string | null; end: string | null };
  costs: { initialCapital: number | null; commissionPct: number | null; slippageTicks: number | null };
  effort: Record<Effort, number>;
  budgetUnit: "settings tested per symbol";
  /** Evaluations already recorded for this recipe on this server, when the Platform can count them. */
  earlierSettings: number | null;
}

function toRecipe(t: CatalogTree): Recipe {
  const range = t.configuredDateWindow?.range ?? {};
  const registered = treeById(t.id);
  const counted = registered ? countsFor(registered) : null;
  return {
    treeId: t.id, strategy: t.strategy, timeframe: t.timeframe, label: t.label, status: t.status,
    note: t.note ?? null, symbols: [...(t.universe ?? [])],
    dates: { start: range.start ?? null, split: range.split ?? null, end: range.end ?? null },
    costs: {
      initialCapital: t.lockedConfig?.initialCapital ?? null,
      commissionPct: t.lockedConfig?.commissionPct ?? null,
      slippageTicks: t.lockedConfig?.slippageTicks ?? null,
    },
    effort: { ...EFFORT },
    budgetUnit: "settings tested per symbol",
    earlierSettings: counted?.state === "ready" ? counted.total : null,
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
    let catalog: { trees: CatalogTree[] };
    try {
      catalog = await controller<{ trees: CatalogTree[] }>("/api/catalog", { timeoutMs: 15_000 });
    } catch (error) { return fail(reply, error); }
    const recipes = catalog.trees.filter((t) => t.kind === "search").map(toRecipe);
    const registered = await strategies.listStrategies();
    return {
      controller: controllerUrl(),
      strategies: registered.map((s) => {
        const own = recipes.filter((r) => r.strategy === s.key);
        return {
          key: s.key, name: s.name, recipes: own,
          ...(own.length === 0 ? { unavailable: noRecipeMessage(s.name) } : {}),
        };
      }),
    };
  });

  /** Recent optimization runs (search recipes only), newest first. */
  app.get("/api/research/optimize/runs", async (_req, reply) => {
    try {
      const { runs } = await controller<{ runs: ControllerRun[] }>("/api/runs");
      return { runs: runs.filter((r) => r.kind === "search").slice(0, 20).map(toRun) };
    } catch (error) { return fail(reply, error); }
  });

  /**
   * Run one recipe. Body: `{ treeId, symbols, effort }`.
   *
   * Created, then started; when the controller is already running another
   * run it says so, and this run joins its queue instead (`queued: true`).
   */
  app.post("/api/research/optimize/runs", async (req, reply) => {
    const body = (req.body ?? {}) as { treeId?: unknown; symbols?: unknown; effort?: unknown };
    if (typeof body.treeId !== "string" || !TREE_ID.test(body.treeId)) {
      return reply.code(400).send({ error: "Choose a recipe to run." });
    }
    if (typeof body.effort !== "string" || !(body.effort in EFFORT)) {
      return reply.code(400).send({ error: "Effort must be Quick, Standard or Thorough." });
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
    const evaluationBudget = EFFORT[body.effort as Effort];
    try {
      const { trees } = await controller<{ trees: CatalogTree[] }>("/api/catalog", { timeoutMs: 15_000 });
      const tree = trees.find((t) => t.id === body.treeId);
      if (!tree || tree.kind !== "search") {
        return reply.code(422).send({ error: "That recipe cannot be run from here: only search recipes can." });
      }
      const outside = symbols.filter((s) => !recipeMarketId(s) && !(tree.universe ?? []).includes(s));
      if (outside.length > 0) {
        return reply.code(422).send({ error: `Not in this recipe's symbol list: ${outside.join(", ")}.` });
      }
      const created = await controller<{ manifest: { id: string } }>("/api/runs", {
        method: "POST", timeoutMs: 60_000,
        body: {
          name: `Optimize ${tree.strategy} ${tree.timeframe} · ${body.effort}`,
          tree: tree.id, symbols, evaluationBudget,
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
        run: { id, treeId: tree.id, state: status.state, startedAt: status.startedAt ?? null, createdAt: status.createdAt ?? null },
        queued, evaluationBudget, symbols,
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
        endedAt: status.endedAt ?? null, stopReason: status.stopReason ?? null,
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
