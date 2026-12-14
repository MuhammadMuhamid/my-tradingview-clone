/**
 * Research → Optimize: "Find better settings" on the native engine.
 *
 *   POST /api/optimizer/runs/preview   exact count of what a request would test
 *   POST /api/optimizer/runs           queue it (parent + one backtest per combination)
 *   GET  /api/optimizer/runs           recent runs with progress
 *   GET  /api/optimizer/runs/:id       one run: progress and the ranked results
 *   POST /api/optimizer/runs/:id/cancel  stop what has not finished; finished results are kept
 *
 * The search, the budget and the ranking are in `optimizer/gridSearch.ts`.
 * The simulation is the existing worker running ordinary backtest rows; this
 * route only validates, queues, and reads back. Admin only, like every
 * research route (`security/requestUser.ts` does not list `/api/optimizer`).
 */
import type { FastifyInstance } from "fastify";
import { pool, query } from "../../db/pool";
import * as backtests from "../../repositories/backtests";
import * as strategies from "../../repositories/strategies";
import * as symbols from "../../repositories/symbols";
import { engineDefaultParams } from "../../engine/backtester";
import { requestCancel, sweepStaleRuns } from "../../engine/worker";
import { INTERVAL_MS, isInterval, type Interval } from "../../types/market";
import type { StrategyParams } from "../../types/strategy";
import type { BacktestMetrics } from "../../types/backtest";
import { paramsProblem, runSettingsProblem, sizingProblem, isBacktestId } from "../backtestRequest";
import { DEFAULT_COMMISSION_PCT, DEFAULT_INITIAL_CAPITAL, DEFAULT_SLIPPAGE_TICKS } from "./backtests";
import {
  DEFAULT_BUDGET, DEFAULT_OBJECTIVE, MAX_BARS_PER_RUN, MAX_BUDGET, MAX_TOTAL_BARS,
  objectiveText, planCombinations, rankResults, variedProblem,
  type Objective, type Plan, type VariedParam,
} from "../../optimizer/gridSearch";

const DEFAULT_HOLDOUT_FRACTION = 0.2;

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
  startMs: number; endMs: number; baseParams: StrategyParams; varied: VariedParam[];
  budget: number; objective: Objective; plan: Plan;
  initialCapital: number; commissionPct: number; slippageTicks: number; holdoutFraction: number;
  barsPerRun: number;
}

type Check = { ok: true; value: Validated } | { ok: false; code: number; error: string };

async function validate(body: Body): Promise<Check> {
  const bad = (error: string, code = 400): Check => ({ ok: false, code, error });
  if (typeof body.strategyKey !== "string" || !body.strategyKey) return bad("Choose a strategy.");
  const settings = runSettingsProblem(body as Parameters<typeof runSettingsProblem>[0], Date.now());
  if (settings) return bad(settings);
  const strategy = await strategies.getStrategyByKey(body.strategyKey);
  if (!strategy) return bad("strategy not found", 404);
  if (typeof body.symbol !== "string" || !body.symbol) return bad("Choose a symbol.");
  const symbol = body.symbol.toUpperCase();
  if (!(await symbols.getSymbol(symbol))) return bad(`unknown symbol: ${symbol}`, 404);
  if (typeof body.timeframe !== "string" || !isInterval(body.timeframe)) return bad(`invalid timeframe: ${String(body.timeframe)}`);
  const timeframe = body.timeframe;
  const startMs = new Date(body.startTime as string).getTime();
  const endMs = new Date(body.endTime as string).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
    return bad("Choose a start date before the end date.");
  }

  const defaults = engineDefaultParams(strategy.key);
  const variedRefusal = variedProblem(body.varied, defaults, strategy.name);
  if (variedRefusal) return bad(variedRefusal);
  const varied = (body.varied as VariedParam[]).map((v) => ({ key: v.key, values: [...v.values] }));

  const baseProblem = paramsProblem(body.baseParams ?? {});
  if (baseProblem) return bad(baseProblem);
  const baseParams = { ...((body.baseParams ?? {}) as StrategyParams) };
  for (const v of varied) delete baseParams[v.key];

  const budget = body.budget === undefined ? DEFAULT_BUDGET : body.budget;
  if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1 || budget > MAX_BUDGET) {
    return bad(`The budget must be a whole number of settings from 1 to ${MAX_BUDGET}.`);
  }
  const o = (body.objective ?? {}) as Partial<Objective>;
  const objective: Objective = {
    minTrades: o.minTrades ?? DEFAULT_OBJECTIVE.minTrades,
    ddWeight: o.ddWeight ?? DEFAULT_OBJECTIVE.ddWeight,
  };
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
      strategyId: strategy.id, strategyKey: strategy.key, symbol, timeframe, startMs, endMs,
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
}
interface DbChild {
  id: string; params: StrategyParams; status: "queued" | "running" | "done" | "error";
  end_reason: string | null; metrics: BacktestMetrics | null; segments: unknown;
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
    /** Finished one way or another: the "N of M" figure. */
    finished: done + failed + cancelled + interrupted,
  };
}

async function children(id: string): Promise<DbChild[]> {
  const { rows } = await query<DbChild>(
    `SELECT id, params, status, end_reason, metrics, segments FROM backtests
      WHERE optimization_run_id = $1 ORDER BY created_at, id`, [id]);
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
    [run.id, anyDone ? "done" : "error", anyDone ? null : "No combination finished, so there is nothing to rank."],
  );
  return rows[0] ?? run;
}

export async function optimizerRunRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/optimizer/runs/preview", async (req, reply) => {
    const checked = await validate((req.body ?? {}) as Body);
    if (!checked.ok) return reply.code(checked.code).send({ error: checked.error });
    const v = checked.value;
    return {
      gridSize: v.plan.gridSize, total: v.plan.total, sampled: v.plan.sampled, seed: v.plan.seed,
      barsPerRun: v.barsPerRun, budget: v.budget, maxBudget: MAX_BUDGET,
      objectiveText: objectiveText(v.objective),
    };
  });

  app.post("/api/optimizer/runs", async (req, reply) => {
    const checked = await validate((req.body ?? {}) as Body);
    if (!checked.ok) return reply.code(checked.code).send({ error: checked.error });
    const v = checked.value;
    // The parent and every child together: until COMMIT the worker cannot
    // claim a child, and a reader cannot see a half-queued run.
    const client = await pool.connect();
    const runQuery: typeof query = (text, values) => client.query(text, values);
    try {
      await client.query("BEGIN");
      const { rows: [parent] } = await runQuery<DbRun>(
        `INSERT INTO optimization_runs
           (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied, objective,
            budget, grid_size, total, sampled, seed, initial_capital, commission_pct, slippage_ticks, holdout_fraction)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
        [v.strategyId, v.symbol, v.timeframe, new Date(v.startMs), new Date(v.endMs),
          JSON.stringify(v.baseParams), JSON.stringify(v.varied), JSON.stringify(v.objective),
          v.budget, v.plan.gridSize, v.plan.total, v.plan.sampled, v.plan.seed,
          v.initialCapital, v.commissionPct, v.slippageTicks, v.holdoutFraction],
      );
      const ids: string[] = [];
      for (const combination of v.plan.combinations) {
        const child = await backtests.createBacktest({
          strategyId: v.strategyId, symbol: v.symbol, timeframe: v.timeframe,
          startTime: v.startMs, endTime: v.endMs, params: { ...v.baseParams, ...combination },
          initialCapital: v.initialCapital, commissionPct: v.commissionPct, slippageTicks: v.slippageTicks,
          holdoutFraction: v.holdoutFraction,
        }, runQuery);
        ids.push(child.id);
      }
      await runQuery("UPDATE backtests SET optimization_run_id = $1 WHERE id = ANY($2::uuid[])", [parent!.id, ids]);
      await client.query("COMMIT");
      return reply.code(201).send({ run: runView(parent!), progress: progressOf([], v.plan.total) });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  });

  app.get("/api/optimizer/runs", async () => {
    await sweepStaleRuns();
    const { rows } = await query<DbRun>("SELECT * FROM optimization_runs ORDER BY created_at DESC LIMIT 20");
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
    if (!isBacktestId(id)) return reply.code(404).send({ error: "optimization run not found" });
    await sweepStaleRuns();
    const { rows: [found] } = await query<DbRun>("SELECT * FROM optimization_runs WHERE id = $1", [id]);
    if (!found) return reply.code(404).send({ error: "optimization run not found" });
    const kids = await children(id);
    const run = await settle(found, kids);
    return {
      run: runView(run),
      progress: progressOf(kids, run.total),
      caution: OPTIMIZATION_CAUTION,
      rows: rankResults(kids.map((c) => ({
        backtestId: c.id, params: c.params, status: c.status, endReason: c.end_reason,
        metrics: c.metrics, segments: c.segments,
      })), run.varied, run.objective),
    };
  });

  app.post("/api/optimizer/runs/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send({ error: "optimization run not found" });
    const { rows: [found] } = await query<DbRun>(
      `UPDATE optimization_runs SET status = 'cancelled', finished_at = now()
        WHERE id = $1 AND status = 'running' RETURNING *`, [id]);
    if (!found) {
      const { rows } = await query<{ id: string }>("SELECT id FROM optimization_runs WHERE id = $1", [id]);
      return rows.length === 0
        ? reply.code(404).send({ error: "optimization run not found" })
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
