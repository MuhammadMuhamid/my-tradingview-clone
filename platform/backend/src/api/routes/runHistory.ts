/**
 * OWNER17:CMP-07 — one run history for the account, over the stores that
 * already hold each run. Nothing is copied and nothing new runs here.
 *
 * A run is named by its canonical reference `{ kind, id }`:
 *
 *   backtest  an ordinary `backtests` row (Research Backtest, the chart's
 *             Strategy Tester, an AI connection) — owner `backtests.owner_user_id`
 *   search    an `optimization_runs` row, native or Pine, with its settings as
 *             child `backtests` rows — owner `optimization_runs.owner_user_id`
 *   stress    a `stress_runs` analysis, its windows as child `backtests` rows —
 *             owner `stress_runs.owner_user_id` (migration 078)
 *   recipe    a Research-service run started through Trading Scene — owner
 *             `research_recipe_runs.owner_user_id` (078); its status is read
 *             from the service
 *
 * Every kind is filtered by the one ownership rule (`ownedBy`: the account's
 * own, OWNER17:ACCT-A — no exception for any account; pre-ownership rows were
 * given their owner by migration 083). Every account opens every kind (Stress
 * and recipes are in every account's reach since ACCT-A). Another account's
 * run, by any reference, is "not found"; so is a run with no owner.
 *
 *   GET /api/runs?limit=&before=     newest first, paged (`next` is the cursor)
 *   GET /api/runs/:kind/:id          one reference, for a reopened page
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { query } from "../../db/pool";
import { sweepStaleRuns } from "../../engine/worker";
import { userIdOf } from "../../security/requestUser";
import { ownedBy } from "../optimizationOwnership";
import { settleSearch } from "./optimizerRuns";
import * as stressRepo from "../../repositories/stress";
import { isRecipeRunId, listRecipeRuns, recordUnownedRecipeRuns } from "./researchGateway";
import { isHostedControlOnly } from "../../compute/executionMode";

export const RUN_KINDS = ["backtest", "search", "stress", "recipe"] as const;
export type RunKind = (typeof RUN_KINDS)[number];
const isRunKind = (k: string): k is RunKind => (RUN_KINDS as readonly string[]).includes(k);

/** The state in words' vocabulary, the same for every kind. */
export type RunState =
  | "waiting" | "running" | "cancelling" | "done" | "failed" | "cancelled" | "interrupted" | "stopped" | "unknown";

export const HISTORY_PAGE = 30;
export const HISTORY_PAGE_MAX = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR = /^(\d{1,20})_([A-Za-z0-9:-]{1,80})$/;

interface HistoryRow {
  kind: RunKind; id: string; created_us: string; created_at: Date; updated_at: Date;
  strategy_id: number | null; strategy_key: string | null; strategy_name: string | null;
  script_id: string | null; script_name: string | null;
  tree_id: string | null; recipe_kind: string | null; recipe_name: string | null; settings: Record<string, unknown> | null;
  symbol: string | null; symbols: string[] | null; timeframe: string | null;
  start_time: Date | null; end_time: Date | null;
  status: string; end_reason: string | null; cancel_requested: boolean; error: string | null;
  on_device: number; on_server: number; device_name: string | null;
  done: number | null; finished: number | null; active: number | null; total: number | null;
}

/**
 * The union over the four stores, each with the account filter: `$1` is the
 * `ownedBy` parameter, the account.
 */
const UNION = `
  SELECT 'backtest'::text AS kind, b.id::text AS id, b.created_at,
         GREATEST(b.created_at, b.started_at, b.heartbeat_at, b.finished_at) AS updated_at,
         b.strategy_id, NULL::text AS script_id, NULL::text AS script_name,
         NULL::text AS tree_id, NULL::text AS recipe_kind, NULL::text AS recipe_name, NULL::jsonb AS settings,
         b.symbol, NULL::jsonb AS symbols, b.timeframe, b.start_time, b.end_time,
         b.status, b.end_reason, b.cancel_requested_at IS NOT NULL AS cancel_requested, b.error,
         (CASE WHEN b.compute_device_id IS NOT NULL OR b.result_provenance->'computedOn'->>'where' = 'device' THEN 1 ELSE 0 END) AS on_device,
         (CASE WHEN b.compute_device_id IS NULL AND COALESCE(b.result_provenance->'computedOn'->>'where', '') <> 'device'
                    AND b.status IN ('running', 'done') THEN 1 ELSE 0 END) AS on_server,
         COALESCE(d.name, b.result_provenance->'computedOn'->>'deviceName') AS device_name,
         NULL::int AS done, NULL::int AS finished, NULL::int AS active, NULL::int AS total
    FROM backtests b LEFT JOIN ai_tokens d ON d.id = b.compute_device_id
   WHERE b.optimization_run_id IS NULL AND b.stress_run_id IS NULL
     AND b.owner_user_id = $1
  UNION ALL
  SELECT 'search', r.id::text, r.created_at,
         GREATEST(r.created_at, r.finished_at, c.last_change),
         r.strategy_id, r.pine_script_id::text, r.pine_name,
         NULL, NULL, NULL, NULL,
         r.symbol, NULL, r.timeframe, r.start_time, r.end_time,
         r.status, NULL, false, r.error,
         COALESCE(c.on_device, 0), COALESCE(c.on_server, 0), c.device_name,
         COALESCE(c.done, 0), COALESCE(c.finished, 0), COALESCE(c.active, 0), r.total
    FROM optimization_runs r
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE k.status = 'done')::int AS done,
             count(*) FILTER (WHERE k.status IN ('done', 'error'))::int AS finished,
             count(*) FILTER (WHERE k.status = 'running')::int AS active,
             count(*) FILTER (WHERE (k.compute_device_id IS NOT NULL OR k.result_provenance->'computedOn'->>'where' = 'device')
                                AND k.status IN ('running', 'done'))::int AS on_device,
             count(*) FILTER (WHERE k.compute_device_id IS NULL AND COALESCE(k.result_provenance->'computedOn'->>'where', '') <> 'device'
                                AND k.status IN ('running', 'done'))::int AS on_server,
             COALESCE(min(dn.name), min(k.result_provenance->'computedOn'->>'deviceName')) AS device_name,
             max(GREATEST(k.started_at, k.heartbeat_at, k.finished_at)) AS last_change
        FROM backtests k LEFT JOIN ai_tokens dn ON dn.id = k.compute_device_id
       WHERE k.optimization_run_id = r.id) c ON true
   WHERE r.owner_user_id = $1
  UNION ALL
  SELECT 'stress', s.id::text, s.created_at,
         GREATEST(s.created_at, s.finished_at, c.last_change),
         s.strategy_id, NULL, NULL,
         NULL, NULL, NULL, NULL,
         s.symbol, NULL, s.timeframe,
         to_timestamp((s.discovery->'searched'->>'startMs')::double precision / 1000),
         to_timestamp((s.discovery->'searched'->>'endMs')::double precision / 1000),
         s.status, NULL, false, s.error,
         0, CASE WHEN COALESCE(c.done, 0) + COALESCE(c.active, 0) > 0 THEN 1 ELSE 0 END, NULL,
         COALESCE(c.done, 0), COALESCE(c.finished, 0), COALESCE(c.active, 0), jsonb_array_length(s.windows)
    FROM stress_runs s
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE k.status = 'done')::int AS done,
             count(*) FILTER (WHERE k.status IN ('done', 'error'))::int AS finished,
             count(*) FILTER (WHERE k.status = 'running')::int AS active,
             max(GREATEST(k.started_at, k.heartbeat_at, k.finished_at)) AS last_change
        FROM backtests k WHERE k.stress_run_id = s.id) c ON true
   WHERE s.owner_user_id = $1
  UNION ALL
  SELECT 'recipe', q.run_id, q.created_at, q.created_at,
         NULL, NULL, NULL,
         q.tree_id, q.kind, q.name, q.settings,
         NULL, q.symbols, NULL, NULL, NULL,
         -- OWNER17:D1: a run on one of the account's computers carries its own state here; others are read live.
         COALESCE(q.device_state, 'unknown'), NULL, q.cancel_requested_at IS NOT NULL, q.device_note,
         (q.device_state IS NOT NULL)::int, 0,
         (SELECT t.name FROM ai_tokens t WHERE t.id = q.compute_device_id AND t.user_id = q.owner_user_id),
         (q.device_progress->>'completed')::double precision, (q.device_progress->>'completed')::double precision, NULL,
         (q.device_progress->>'total')::double precision
    FROM research_recipe_runs q
   WHERE q.owner_user_id = $1`;

/** The runs of one page, or of one reference. */
async function readHistory(req: FastifyRequest, opts: {
  limit: number; before?: { us: string; id: string }; ref?: { kind: RunKind; id: string };
}): Promise<HistoryRow[]> {
  const own = ownedBy(req, 1);
  const params: unknown[] = [...own.params];
  const where: string[] = [];
  if (opts.before) {
    params.push(opts.before.us, opts.before.id);
    where.push(`(h.created_us, h.id) < ($${params.length - 1}::bigint, $${params.length}::text)`);
  }
  if (opts.ref) {
    params.push(opts.ref.kind, opts.ref.id);
    where.push(`h.kind = $${params.length - 1} AND h.id = $${params.length}`);
  }
  params.push(opts.limit);
  const { rows } = await query<HistoryRow>(
    `SELECT h.*, st.key AS strategy_key, st.name AS strategy_name
       FROM (SELECT u.*, floor(extract(epoch FROM u.created_at) * 1000000)::bigint AS created_us
               FROM (${UNION}) u) h
       LEFT JOIN strategies st ON st.id = h.strategy_id
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY h.created_us DESC, h.id DESC
      LIMIT $${params.length}`,
    params);
  return rows;
}

type RecipeLive = Awaited<ReturnType<typeof listRecipeRuns>>[number];

/** A controller state, in the shared vocabulary (research `lifecycle.py` / `supervisor.py`). */
export function recipeState(state: string | null | undefined): RunState {
  switch (state) {
    case "created": return "waiting";
    case "launching": case "starting": case "running": return "running";
    case "stop_requested": case "force_stopping": return "cancelling";
    case "completed": return "done";
    case "stopped": return "stopped";
    case "failed": return "failed";
    default: return "unknown";
  }
}

function stateOf(r: HistoryRow, live: RecipeLive | undefined): RunState {
  if (r.kind === "recipe" && r.status !== "unknown") {
    // OWNER17:D1: on one of the account's computers (`compute/recipeJobs.ts`).
    if (r.status === "queued") return "waiting";
    if (r.status === "running") return r.cancel_requested ? "cancelling" : "running";
    return r.status === "completed" ? "done" : r.status === "stopped" ? "stopped" : "failed";
  }
  if (r.kind === "recipe") return recipeState(live?.state);
  if (r.kind === "backtest") {
    if (r.status === "queued") return r.cancel_requested ? "cancelling" : "waiting";
    if (r.status === "running") return r.cancel_requested ? "cancelling" : "running";
    if (r.status === "done") return "done";
    return r.end_reason === "cancelled" ? "cancelled" : r.end_reason === "interrupted" ? "interrupted" : "failed";
  }
  // A search or a stress analysis: its own status, and "waiting" until a setting or window has started.
  if (r.status === "running") return (r.active ?? 0) === 0 && (r.finished ?? 0) === 0 ? "waiting" : "running";
  if (r.status === "done") return "done";
  if (r.status === "cancelled") return "cancelled";
  return "failed";
}

function whereOf(r: HistoryRow): "server" | "device" | "both" | null {
  if (r.on_device > 0 && r.on_server > 0) return "both";
  if (r.on_device > 0) return "device";
  if (r.on_server > 0) return "server";
  return null;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function view(r: HistoryRow, live: Map<string, RecipeLive> | null) {
  const recipe = r.kind === "recipe" ? live?.get(r.id) : undefined;
  return {
    ref: { kind: r.kind, id: r.id },
    kind: r.kind,
    id: r.id,
    createdAt: r.created_at.toISOString(),
    updatedAt: iso(recipe?.endedAt ? new Date(recipe.endedAt) : recipe?.startedAt ? new Date(recipe.startedAt) : r.updated_at),
    strategy: r.strategy_id !== null ? { id: r.strategy_id, key: r.strategy_key, name: r.strategy_name } : null,
    script: r.script_id !== null || r.script_name !== null ? { id: r.script_id, name: r.script_name } : null,
    recipe: r.kind === "recipe" ? { treeId: r.tree_id, kind: r.recipe_kind, name: r.recipe_name, settings: r.settings ?? {} } : null,
    symbol: r.symbol,
    symbols: r.symbols,
    timeframe: r.timeframe,
    startTime: iso(r.start_time),
    endTime: iso(r.end_time),
    state: stateOf(r, recipe),
    /** Why it ended, in the run's own words (bounded): an error, or a recipe's stop reason. */
    reason: r.kind === "recipe" && r.status === "unknown" ? recipe?.stopReason ?? null : r.error ? r.error.slice(0, 300) : null,
    /**
     * Where it ran: this server, one of the account's computers, or both (a search's settings). Null before it
     * started, and for a recipe run, whose computers are not reported here yet (CMP-08; review L1).
     */
    where: whereOf(r),
    device: r.device_name,
    progress: r.total !== null ? { done: r.done ?? 0, finished: r.finished ?? 0, total: r.total }
      : recipe && (recipe.progress.completed !== null || recipe.progress.total !== null)
        ? { done: recipe.progress.completed, finished: recipe.progress.completed, total: recipe.progress.total } : null,
  };
}

export type RunHistoryItem = ReturnType<typeof view>;

/**
 * The live state of the account's recipe runs, read once per request from
 * the Research service. A service that cannot be read leaves them "unknown"
 * (with the sentence), never hidden. Runs the service has that were not
 * recorded are recorded unowned first, so the list does not lose them.
 */
async function recipeLive(log: FastifyRequest["log"]): Promise<{ live: Map<string, RecipeLive> | null; note: string | null }> {
  let runs: RecipeLive[];
  try {
    runs = await listRecipeRuns(3_000);
  } catch {
    return { live: null, note: "The Research service could not be read, so the state of its recipe runs is not known right now." };
  }
  // Review L2: failing to record a run here is this server's problem, not the service's; the states read stand.
  await recordUnownedRecipeRuns(runs).catch((error: Error) =>
    log.error({ err: error.message }, "recipe runs started outside Trading Scene not recorded"));
  return { live: new Map(runs.map((r) => [r.id, r])), note: null };
}

/** Search and Stress parents settle from their children at read time (as their own routes do). */
async function settleOpenParents(req: FastifyRequest, stress = true): Promise<void> {
  await sweepStaleRuns();
  const own = ownedBy(req, 1);
  const { rows: searches } = await query<{ id: string }>(
    `SELECT id FROM optimization_runs WHERE status = 'running' AND ${own.sql}`, own.params);
  for (const s of searches) await settleSearch(s.id);
  if (!stress) return;
  const { rows: analyses } = await query<{ id: string }>(
    `SELECT id FROM stress_runs WHERE status = 'running' AND ${own.sql} LIMIT 50`, own.params);
  for (const a of analyses) {
    const run = await stressRepo.getStressRun(a.id);
    if (run) await stressRepo.settleStressRun(run);
  }
}

export async function runHistoryRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/runs", async (req, reply) => {
    userIdOf(req); // an authenticated account, always
    const q = req.query as { limit?: string; before?: string };
    const limit = q.limit === undefined ? HISTORY_PAGE : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_MAX) {
      return reply.code(400).send({ error: `limit must be a whole number from 1 to ${HISTORY_PAGE_MAX}.` });
    }
    let before: { us: string; id: string } | undefined;
    if (q.before !== undefined) {
      const m = CURSOR.exec(q.before);
      if (!m) return reply.code(400).send({ error: "This page link is not valid. Reload the history." });
      before = { us: m[1]!, id: m[2]! };
    }
    await settleOpenParents(req);
    // OWNER17:D1: a hosted server has no Research service of its own; its recipe runs' state is in its database.
    const read = isHostedControlOnly() ? { live: null, note: null } : await recipeLive(req.log);
    const rows = await readHistory(req, { limit: limit + 1, before });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      runs: page.map((r) => view(r, read.live)),
      next: rows.length > limit && last ? `${last.created_us}_${last.id}` : null,
      // Said only beside recipe runs it is about (a hosted server has no Research service to read).
      recipesNote: page.some((r) => r.kind === "recipe") ? read.note : null,
    };
  });

  app.get("/api/runs/:kind/:id", async (req, reply) => {
    userIdOf(req);
    const { kind, id } = req.params as { kind: string; id: string };
    const notFound = () => reply.code(404).send({ error: "run not found" });
    if (!isRunKind(kind)) return notFound();
    if (kind === "recipe" ? !isRecipeRunId(id) : !UUID.test(id)) return notFound();
    await settleOpenParents(req, kind === "stress");
    // Review L3: the service is read (and an unlisted run recorded) before the reference is looked up.
    const read = kind === "recipe" && !isHostedControlOnly() ? await recipeLive(req.log) : { live: null, note: null };
    const [row] = await readHistory(req, { limit: 1, ref: { kind, id: kind === "recipe" ? id : id.toLowerCase() } });
    if (!row) return notFound();
    return { run: view(row, read.live), recipesNote: read.note };
  });
}
