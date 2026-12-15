/**
 * Research → Optimize: "Find better settings" on the native engine.
 *
 *   GET  /api/optimizer/runs/strategies  the strategies a search can run (id, key, name)
 *   GET  /api/optimizer/runs/data-source can this server download the prices (Binance) right now
 *   POST /api/optimizer/runs/preview   exact count of what a request would test
 *   POST /api/optimizer/runs           queue it (parent + one backtest per combination)
 *   GET  /api/optimizer/runs           this account's recent runs with progress
 *   GET  /api/optimizer/runs/:id       one run: progress, inputs and the ranked results
 *   POST /api/optimizer/runs/:id/cancel  stop what has not finished; finished results are kept
 *
 * The search, the budget and the ranking are in `optimizer/gridSearch.ts`;
 * what a run records about its inputs is in `optimizer/nativeInputs.ts`. The
 * simulation is the existing worker running ordinary backtest rows; this route
 * only validates, queues, and reads back.
 *
 * RES-01: an ordinary account may run a search (`security/requestUser.ts`
 * lists `/api/optimizer/runs`; every other `/api/optimizer` route stays
 * admin-only). A run belongs to the account that started it: every read and
 * the cancel are scoped to `owner_user_id`, and another account's run is a
 * 404 — the same answer as an id that does not exist. One running search per
 * account, at most `MAX_BUDGET` combinations each.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool, query } from "../../db/pool";
import * as backtests from "../../repositories/backtests";
import * as strategies from "../../repositories/strategies";
import * as symbols from "../../repositories/symbols";
import { NATIVE_ENGINE_VERSION, engineDefaultParams } from "../../engine/backtester";
import { correctionsFingerprint } from "../../engine/corrections";
import { DEFAULT_HOLDOUT_FRACTION, splitWindows } from "../../engine/holdout";
import { userIdOf } from "../../security/requestUser";
import { ownedBy } from "../optimizationOwnership";
import { buildManifest, datasetAgreement, type InputManifest } from "../../optimizer/nativeInputs";
import { requestCancel, sweepStaleRuns } from "../../engine/worker";
import { marketDataReach } from "../../data/marketDataReach";
import { INTERVAL_MS, isInterval, type Interval } from "../../types/market";
import type { StrategyParams } from "../../types/strategy";
import type { BacktestMetrics } from "../../types/backtest";
import { paramsProblem, runSettingsProblem, sizingProblem, isBacktestId } from "../backtestRequest";
import { DEFAULT_COMMISSION_PCT, DEFAULT_INITIAL_CAPITAL, DEFAULT_SLIPPAGE_TICKS } from "./backtests";
import {
  DEFAULT_BUDGET, DEFAULT_OBJECTIVE, MAX_BARS_PER_RUN, MAX_BUDGET, MAX_TOTAL_BARS, OBJECTIVE_METRICS,
  objectiveText, planCombinations, rankResults, variedProblem,
  type Objective, type Plan, type VariedParam,
} from "../../optimizer/gridSearch";


/** Above the results, always. Fable §7.6: say what was measured, never "profitable". */
export const OPTIMIZATION_CAUTION =
  "Many settings were compared, so the top one is partly luck. Ranking uses the in-sample part only. "
  + "The later part was not used to rank; it is a fair check only if you do not choose a row because of it.";

interface Body {
  strategyKey?: unknown; symbol?: unknown; timeframe?: unknown;
  startTime?: unknown; endTime?: unknown;
  baseParams?: unknown; varied?: unknown; budget?: unknown; objective?: unknown;
  initialCapital?: unknown; commissionPct?: unknown; slippageTicks?: unknown; holdoutFraction?: unknown;
}

interface Validated {
  strategyId: number; strategyKey: string; symbol: string; timeframe: Interval;
  startMs: number; endMs: number; requestedEndMs: number; baseParams: StrategyParams; varied: VariedParam[];
  budget: number; objective: Objective; plan: Plan;
  initialCapital: number; commissionPct: number; slippageTicks: number; holdoutFraction: number;
  barsPerRun: number;
}

type Check = { ok: true; value: Validated } | { ok: false; code: number; error: string };

export async function validate(body: Body, nowMs = Date.now()): Promise<Check> {
  const bad = (error: string, code = 400): Check => ({ ok: false, code, error });
  if (typeof body.strategyKey !== "string" || !body.strategyKey) return bad("Choose a strategy.");
  const settings = runSettingsProblem(body as Parameters<typeof runSettingsProblem>[0], nowMs);
  if (settings) return bad(settings);
  const strategy = await strategies.getStrategyByKey(body.strategyKey);
  if (!strategy) return bad("strategy not found", 404);
  if (typeof body.symbol !== "string" || !body.symbol) return bad("Choose a symbol.");
  const symbol = body.symbol.toUpperCase();
  if (!(await symbols.getSymbol(symbol))) return bad(`unknown symbol: ${symbol}`, 404);
  if (typeof body.timeframe !== "string" || !isInterval(body.timeframe)) return bad(`invalid timeframe: ${String(body.timeframe)}`);
  const timeframe = body.timeframe;
  const startMs = new Date(body.startTime as string).getTime();
  const requestedEndMs = new Date(body.endTime as string).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(requestedEndMs) || startMs >= requestedEndMs) {
    return bad("Choose a start date before the end date.");
  }
  /*
   * Every combination must simulate the same bars. A range "to today" would
   * otherwise grow while the search runs (a combination tested an hour later
   * sees an hour more history), so the end is fixed here at the close of the
   * last bar that had closed when the search was created, and recorded.
   */
  const step = INTERVAL_MS[timeframe];
  const endMs = Math.min(requestedEndMs, Math.floor(nowMs / step) * step - 1);
  if (endMs <= startMs) return bad("The period has no closed bar yet. Choose an earlier start date.");

  const defaults = engineDefaultParams(strategy.key);
  const variedRefusal = variedProblem(body.varied, defaults, strategy.name);
  if (variedRefusal) return bad(variedRefusal);
  const varied = (body.varied as VariedParam[]).map((v) => ({ key: v.key, values: [...v.values] }));

  const baseProblem = paramsProblem(body.baseParams ?? {});
  if (baseProblem) return bad(baseProblem);
  // Resolved in full: the engine's defaults, then the form's values. Stored
  // like this, a later change to an engine default (or a form default that
  // differs from it) cannot change what a recorded search ran.
  const baseParams = { ...(defaults ?? {}), ...((body.baseParams ?? {}) as StrategyParams) };
  for (const v of varied) delete baseParams[v.key];

  const budget = body.budget === undefined ? DEFAULT_BUDGET : body.budget;
  if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1 || budget > MAX_BUDGET) {
    return bad(`The budget must be a whole number of settings from 1 to ${MAX_BUDGET}.`);
  }
  const o = (body.objective ?? {}) as Partial<Objective>;
  const objective: Objective = {
    metric: o.metric ?? DEFAULT_OBJECTIVE.metric!,
    minTrades: o.minTrades ?? DEFAULT_OBJECTIVE.minTrades,
    ddWeight: o.ddWeight ?? DEFAULT_OBJECTIVE.ddWeight,
    maxDrawdownPct: o.maxDrawdownPct ?? null,
  };
  if (!(OBJECTIVE_METRICS as readonly unknown[]).includes(objective.metric)) {
    return bad("Rank by one of: overall score, net result, profit factor.");
  }
  if (objective.maxDrawdownPct !== null
    && (typeof objective.maxDrawdownPct !== "number" || !(objective.maxDrawdownPct > 0 && objective.maxDrawdownPct <= 100))) {
    return bad("The worst-drop limit must be a percentage above 0 and at most 100, or empty for no limit.");
  }
  if (!Number.isInteger(objective.minTrades) || objective.minTrades < 0 || objective.minTrades > 1000) {
    return bad("Minimum trades must be a whole number from 0 to 1000.");
  }
  if (typeof objective.ddWeight !== "number" || !(objective.ddWeight >= 0 && objective.ddWeight <= 10)) {
    return bad("The drop penalty weight must be from 0 to 10.");
  }

  const initialCapital = (body.initialCapital as number | undefined) ?? DEFAULT_INITIAL_CAPITAL;
  const pct = Number(baseParams.qty_pct_equity ?? defaults?.qty_pct_equity ?? 0);
  if (pct > 0) {
    return bad("A search needs a fixed cash amount per trade, so each part of the period can be scored on its own. "
      + "Set the order size to cash.");
  }

  const barsPerRun = Math.ceil((endMs - startMs) / INTERVAL_MS[timeframe]);
  if (barsPerRun > MAX_BARS_PER_RUN) {
    return bad(`This period is ${barsPerRun.toLocaleString("en-US")} ${timeframe} bars; a search allows at most `
      + `${MAX_BARS_PER_RUN.toLocaleString("en-US")} per setting. Shorten the period or use a longer timeframe.`);
  }
  const plan = planCombinations(varied, budget);
  if (plan.total * barsPerRun > MAX_TOTAL_BARS) {
    const most = Math.max(1, Math.floor(MAX_TOTAL_BARS / barsPerRun));
    return bad(`${plan.total} settings × ${barsPerRun.toLocaleString("en-US")} bars is more than this server allows `
      + `in one search (${MAX_TOTAL_BARS.toLocaleString("en-US")} bars). Test at most ${most} settings, or shorten the period.`);
  }
  for (const combination of plan.combinations) {
    const params = { ...baseParams, ...combination };
    const problem = paramsProblem(params) ?? sizingProblem(params, initialCapital, defaults);
    if (problem) return bad(`One combination would be refused: ${problem}`);
  }
  return {
    ok: true,
    value: {
      strategyId: strategy.id, strategyKey: strategy.key, symbol, timeframe, startMs, endMs, requestedEndMs,
      baseParams, varied, budget, objective, plan, initialCapital,
      commissionPct: (body.commissionPct as number | undefined) ?? DEFAULT_COMMISSION_PCT,
      slippageTicks: (body.slippageTicks as number | undefined) ?? DEFAULT_SLIPPAGE_TICKS,
      holdoutFraction: (body.holdoutFraction as number | undefined) ?? DEFAULT_HOLDOUT_FRACTION,
      barsPerRun,
    },
  };
}

interface DbRun {
  id: string; strategy_id: number; symbol: string; timeframe: Interval; start_time: Date; end_time: Date;
  base_params: StrategyParams; varied: VariedParam[]; objective: Objective; budget: number;
  grid_size: string; total: number; sampled: boolean; seed: number | null;
  initial_capital: string; commission_pct: string; slippage_ticks: string; holdout_fraction: string;
  status: "running" | "done" | "cancelled" | "error"; error: string | null; created_at: Date; finished_at: Date | null;
  owner_user_id: string | null; input_manifest: InputManifest | null;
}
interface DbChild {
  id: string; params: StrategyParams; status: "queued" | "running" | "done" | "error";
  end_reason: string | null; metrics: BacktestMetrics | null; segments: unknown;
  dataset_fingerprint: string | null;
}

function runView(r: DbRun) {
  return {
    id: r.id, strategyId: r.strategy_id, symbol: r.symbol, timeframe: r.timeframe,
    startTime: r.start_time.toISOString(), endTime: r.end_time.toISOString(),
    baseParams: r.base_params, varied: r.varied, objective: r.objective, objectiveText: objectiveText(r.objective),
    budget: r.budget, gridSize: Number(r.grid_size), total: r.total, sampled: r.sampled, seed: r.seed,
    initialCapital: Number(r.initial_capital), commissionPct: Number(r.commission_pct),
    slippageTicks: Number(r.slippage_ticks), holdoutFraction: Number(r.holdout_fraction),
    status: r.status, error: r.error, createdAt: r.created_at.toISOString(),
    finishedAt: r.finished_at ? r.finished_at.toISOString() : null,
  };
}

function progressOf(children: readonly DbChild[], total: number) {
  const count = (f: (c: DbChild) => boolean) => children.filter(f).length;
  const done = count((c) => c.status === "done");
  const cancelled = count((c) => c.status === "error" && c.end_reason === "cancelled");
  const interrupted = count((c) => c.status === "error" && c.end_reason === "interrupted");
  const failed = count((c) => c.status === "error" && c.end_reason === null);
  return {
    total, done, failed, cancelled, interrupted,
    running: count((c) => c.status === "running"),
    waiting: count((c) => c.status === "queued"),
    /** Finished one way or another: the "N of M" figure. No time estimate is given. */
    finished: done + failed + cancelled + interrupted,
  };
}

/** In plan order: the worker's order, and every ranking tie's order. */
async function children(id: string): Promise<DbChild[]> {
  const { rows } = await query<DbChild>(
    `SELECT id, params, status, end_reason, metrics, segments,
            result_provenance->'dataset'->>'fingerprint' AS dataset_fingerprint
       FROM backtests
      WHERE optimization_run_id = $1 ORDER BY optimization_ordinal ASC NULLS LAST, created_at, id`, [id]);
  return rows;
}

/** Settle a running parent once every child has ended. Read-time, like Stress. */
async function settle(run: DbRun, kids: readonly DbChild[]): Promise<DbRun> {
  if (run.status !== "running" || kids.length === 0) return run;
  if (kids.some((c) => c.status === "queued" || c.status === "running")) return run;
  const anyDone = kids.some((c) => c.status === "done");
  const { rows } = await query<DbRun>(
    `UPDATE optimization_runs SET status = $2, error = $3, finished_at = now()
      WHERE id = $1 AND status = 'running' RETURNING *`,
    [run.id, anyDone ? "done" : "error", anyDone ? null : noResultReason(kids)],
  );
  return rows[0] ?? run;
}

/**
 * Why a search that ranked nothing ended, in words. Combinations that were
 * interrupted (the server or its worker stopped) are not "failed": saying the
 * engine could not run them would send the reader to the wrong cause.
 */
export function noResultReason(kids: readonly { status: string; end_reason: string | null }[]): string {
  const interrupted = kids.filter((c) => c.end_reason === "interrupted").length;
  if (interrupted > 0 && kids.every((c) => c.end_reason === "interrupted" || c.end_reason === "cancelled")) {
    return "Interrupted: the server or its worker stopped before any setting finished, so there is nothing to rank. "
      + "Nothing was saved. Start the search again with the same inputs.";
  }
  return "No combination finished, so there is nothing to rank.";
}

// ── ownership ───────────────────────────────────────────────────────────────

async function findOwnedRun(req: FastifyRequest, id: string): Promise<DbRun | null> {
  const own = ownedBy(req, 2);
  const { rows } = await query<DbRun>(`SELECT * FROM optimization_runs WHERE id = $1 AND ${own.sql}`, [id, ...own.params]);
  return rows[0] ?? null;
}

const NOT_FOUND = { error: "optimization run not found" };
const ALREADY_RUNNING = "You already have a search running. Wait for it to finish or cancel it, then start the next one.";

export async function optimizerRunRoutes(app: FastifyInstance): Promise<void> {
  /** The strategies an ordinary account may search: those with an engine on this server. */
  app.get("/api/optimizer/runs/strategies", async () => ({
    strategies: (await strategies.listStrategies())
      .filter((s) => engineDefaultParams(s.key) !== null)
      .map((s) => ({ id: s.id, key: s.key, name: s.name })),
  }));

  /**
   * Whether the native engine's price source answers this server. Here, not
   * under `/api/backtests`, because an ordinary account reaches this prefix;
   * the Backtest form (administrator) reads it too. Nothing in it is private.
   */
  app.get("/api/optimizer/runs/data-source", async () => marketDataReach());

  app.post("/api/optimizer/runs/preview", async (req, reply) => {
    const checked = await validate((req.body ?? {}) as Body);
    if (!checked.ok) return reply.code(checked.code).send({ error: checked.error });
    const v = checked.value;
    return {
      gridSize: v.plan.gridSize, total: v.plan.total, sampled: v.plan.sampled, seed: v.plan.seed,
      barsPerRun: v.barsPerRun, budget: v.budget, maxBudget: MAX_BUDGET,
      objectiveText: objectiveText(v.objective),
      startTime: new Date(v.startMs).toISOString(), endTime: new Date(v.endMs).toISOString(),
    };
  });

  app.post("/api/optimizer/runs", async (req, reply) => {
    const owner = userIdOf(req);
    const checked = await validate((req.body ?? {}) as Body);
    if (!checked.ok) return reply.code(checked.code).send({ error: checked.error });
    const v = checked.value;

    // A search whose combinations have all ended but that nobody has read since
    // is still `running` until settled; settle this owner's before the check.
    const { rows: active } = await query<DbRun>(
      "SELECT * FROM optimization_runs WHERE owner_user_id = $1 AND status = 'running'", [owner]);
    for (const r of active) await settle(r, await children(r.id));

    const split = splitWindows({ startMs: v.startMs, endMs: v.endMs }, { holdoutFraction: v.holdoutFraction });
    const manifest = buildManifest({
      engine: { version: NATIVE_ENGINE_VERSION, fingerprint: correctionsFingerprint() },
      dataset: {
        provider: "binance-spot", symbol: v.symbol, timeframe: v.timeframe,
        requested: { startMs: v.startMs, endMs: v.requestedEndMs },
        startMs: v.startMs, endMs: v.endMs, holdoutFraction: v.holdoutFraction,
        inSample: split.inSample, outOfSample: { startMs: split.outOfSample.startMs, endMs: split.holdout.endMs },
      },
      config: {
        strategyKey: v.strategyKey, baseParams: v.baseParams, varied: v.varied, objective: v.objective,
        budget: v.budget, gridSize: v.plan.gridSize, total: v.plan.total, sampled: v.plan.sampled, seed: v.plan.seed,
        initialCapital: v.initialCapital, commissionPct: v.commissionPct, slippageTicks: v.slippageTicks,
      },
    });

    // The parent and every child together: until COMMIT the worker cannot
    // claim a child, and a reader cannot see a half-queued run.
    const client = await pool.connect();
    const runQuery: typeof query = (text, values) => client.query(text, values);
    try {
      await client.query("BEGIN");
      const { rows: [parent] } = await runQuery<DbRun>(
        `INSERT INTO optimization_runs
           (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied, objective,
            budget, grid_size, total, sampled, seed, initial_capital, commission_pct, slippage_ticks, holdout_fraction,
            owner_user_id, input_manifest)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
        [v.strategyId, v.symbol, v.timeframe, new Date(v.startMs), new Date(v.endMs),
          JSON.stringify(v.baseParams), JSON.stringify(v.varied), JSON.stringify(v.objective),
          v.budget, v.plan.gridSize, v.plan.total, v.plan.sampled, v.plan.seed,
          v.initialCapital, v.commissionPct, v.slippageTicks, v.holdoutFraction, owner, JSON.stringify(manifest)],
      );
      for (const [ordinal, combination] of v.plan.combinations.entries()) {
        await backtests.createBacktest({
          strategyId: v.strategyId, symbol: v.symbol, timeframe: v.timeframe,
          startTime: v.startMs, endTime: v.endMs, params: { ...v.baseParams, ...combination },
          initialCapital: v.initialCapital, commissionPct: v.commissionPct, slippageTicks: v.slippageTicks,
          holdoutFraction: v.holdoutFraction, optimizationRunId: parent!.id, optimizationOrdinal: ordinal,
        }, runQuery);
      }
      await client.query("COMMIT");
      return reply.code(201).send({ run: runView(parent!), progress: progressOf([], v.plan.total), inputs: manifest });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      // The one-running-search-per-account index (migration 063).
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: ALREADY_RUNNING });
      throw error;
    } finally {
      client.release();
    }
  });

  app.get("/api/optimizer/runs", async (req) => {
    await sweepStaleRuns();
    const own = ownedBy(req, 1);
    const { rows } = await query<DbRun>(
      `SELECT * FROM optimization_runs WHERE ${own.sql} ORDER BY created_at DESC LIMIT 20`, own.params);
    return {
      runs: await Promise.all(rows.map(async (r) => {
        const kids = await children(r.id);
        const run = await settle(r, kids);
        return { ...runView(run), progress: progressOf(kids, run.total) };
      })),
    };
  });

  app.get("/api/optimizer/runs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send(NOT_FOUND);
    await sweepStaleRuns();
    const found = await findOwnedRun(req, id);
    if (!found) return reply.code(404).send(NOT_FOUND);
    const kids = await children(id);
    const run = await settle(found, kids);
    const dataset = datasetAgreement(kids.filter((c) => c.status === "done").map((c) => c.dataset_fingerprint));
    return {
      run: runView(run),
      progress: progressOf(kids, run.total),
      caution: OPTIMIZATION_CAUTION,
      /** What it ran on: recorded at creation, plus the candles each combination actually simulated. */
      inputs: run.input_manifest,
      dataset: {
        ...dataset,
        warning: dataset.consistent ? null
          : "The stored prices changed while this search ran, so its combinations were not all tested on the same candles. "
            + "Compare rows with care, or run the search again.",
      },
      rows: rankResults(kids.map((c) => ({
        backtestId: c.id, params: c.params, status: c.status, endReason: c.end_reason,
        metrics: c.metrics, segments: c.segments,
      })), run.varied, run.objective),
    };
  });

  app.post("/api/optimizer/runs/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send(NOT_FOUND);
    const own = ownedBy(req, 2);
    const { rows: [found] } = await query<DbRun>(
      `UPDATE optimization_runs SET status = 'cancelled', finished_at = now()
        WHERE id = $1 AND status = 'running' AND ${own.sql} RETURNING *`, [id, ...own.params]);
    if (!found) {
      return (await findOwnedRun(req, id)) === null
        ? reply.code(404).send(NOT_FOUND)
        : reply.code(409).send({ error: "This search has already ended, so there is nothing to cancel." });
    }
    let stopping = 0;
    for (const c of await children(id)) {
      if (c.status !== "queued" && c.status !== "running") continue;
      const outcome = await requestCancel(c.id);
      if (outcome.outcome === "cancelled" || outcome.outcome === "cancelling") stopping += 1;
    }
    const kids = await children(id);
    return { run: runView(found), progress: progressOf(kids, found.total), stopping };
  });
}
