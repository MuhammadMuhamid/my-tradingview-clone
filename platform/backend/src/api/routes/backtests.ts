import type { FastifyInstance, FastifyRequest } from "fastify";
import * as backtests from "../../repositories/backtests";
import { pool, query } from "../../db/pool";
import * as strategies from "../../repositories/strategies";
import { INTERVAL_MS, isInterval, type Interval } from "../../types/market";
import { calendarRefusal } from "../../data/resolution";
import type { StrategyParams } from "../../types/strategy";
import type { BacktestRequest } from "../../types/backtest";
import * as deploymentRepo from "../../repositories/deployments";
import * as users from "../../repositories/users";
import * as alertRepo from "../../repositories/alerts";
import { compareParity, type ParitySignal } from "../../engine/parityReport";
import { isBacktestId, paramsProblem, runSettingsProblem, sizingProblem, unknownParamsProblem } from "../backtestRequest";
import { engineDefaultParams, feedBarCosts, feedNeeds } from "../../engine/backtester";
import type { ProviderRegistry } from "../../market/registry";
import { providerRegistry } from "../../market/providers";
import { checkBacktestMarket } from "../backtestMarket";
import { correctionsFingerprint } from "../../engine/corrections";
import { deleteRefusal, withReadTruth } from "../backtestReadTruth";
import { jobStates, requestCancel, sweepStaleRuns, wakeBacktestWorker, withJobState } from "../../engine/worker";
import { isHostedControlOnly } from "../../compute/executionMode";
import { deviceRunCostProblem, noComputerCanHold } from "../../compute/deviceJobs";
import { backtestVisibleTo, ownedBy } from "../optimizationOwnership";
import { userIdOf } from "../../security/requestUser";
import { ACTIVE_BACKTESTS, ACTIVE_BACKTESTS_ENV, CANDLES_PER_BACKTEST, CANDLES_PER_BACKTEST_ENV } from "../../optimizer/searchLimits";

/**
 * Cost model applied when the caller does not state one.
 *
 * `X-09` / `OPT-03`: this defaulted to 0.05 % commission — half of the 0.1 %
 * per side that EVERY optimizer tree runs — so a backtest run through the app
 * was not comparable with the leaderboard row it was meant to reproduce, with
 * nothing on screen to say so. 0.1 % per side is 0.2 % round trip, which is
 * Binance spot taker. Existing runs are unaffected: each row stores the cost
 * model it actually ran under.
 */
export const DEFAULT_COMMISSION_PCT = 0.1;
export const DEFAULT_SLIPPAGE_TICKS = 2;
export const DEFAULT_INITIAL_CAPITAL = 1000;

/**
 * RESFIN-01, made one rule for every account by OWNER17:ACCT-A: what an
 * account's own backtests may cost. There is no administrator exemption.
 *
 * Review H1: one backtest (or one Stress window) is charged its own candle
 * limit, `SEARCH_MAX_CANDLES_PER_BACKTEST` (every feed, warm-up included; by
 * default this machine's heap-and-lanes ceiling, ~1.46M on the owner's Mac —
 * `optimizer/searchLimits.ts` says why), not a search
 * setting's: the owner's long default ma_rr_v9 runs (BT-02: ~985k candles)
 * ran before ACCT-A and run again, now for every account. The chart bars are
 * among those candles. The worker claims ordinary backtests BEFORE search
 * combinations, the accounts in turn, each account's Stress windows before
 * its other runs (`repositories/backtests.claimNextQueued`). So the number
 * waiting is capped: per account, a full several-markets batch (20, Stress
 * windows included); on a server that runs research itself, three such
 * batches across every account. Over either cap is a 429 with the sentence;
 * nothing is queued. OWNER17:CMP-04 review LOW-2: its own setting,
 * `SEARCH_MAX_ACTIVE_BACKTESTS` (default 20), not tied to the batch size.
 *
 * OWNER17:CMP-06 review M1 / recheck R2: on a hosted-control-only server
 * (COMPUTE_EXECUTION=devices) the shared cap is dropped. There runs wait for
 * THEIR account's own computer, so a few accounts whose computers are off
 * would fill a shared cap and refuse every other account while this server
 * computes nothing; each account keeps its own 20.
 */
export const ACCOUNT_MAX_ACTIVE_BACKTESTS = ACTIVE_BACKTESTS;
export const SERVER_MAX_ACTIVE_BACKTESTS = 3 * ACCOUNT_MAX_ACTIVE_BACKTESTS;

/**
 * Inside the caller's transaction: take the queue lock, then the refusal
 * sentence when `adding` more runs would put the account over its cap (or,
 * on a server that runs research, every account over the shared one), else
 * null. The Backtest and Stress routes both queue through it.
 */
export async function activeBacktestsProblem(runQuery: typeof query, owner: string, adding = 1): Promise<string | null> {
  // Hosted control only: the account's own lock and cap; a server that runs research: one shared lock too.
  const shared = !isHostedControlOnly();
  if (shared) await runQuery("SELECT pg_advisory_xact_lock(hashtext('user_backtests_queue'))");
  else await runQuery("SELECT pg_advisory_xact_lock(hashtext('account_backtests_queue'), hashtext($1::text))", [owner]);
  const { rows: [active] } = await runQuery<{ mine: number; all: number }>(
    `SELECT count(*) FILTER (WHERE b.owner_user_id = $1)::int AS mine, count(*)::int AS all
       FROM backtests b
      WHERE b.optimization_run_id IS NULL AND b.status IN ('queued', 'running') AND b.owner_user_id IS NOT NULL
        ${shared ? "" : "AND b.owner_user_id = $1"}`,
    [owner]);
  const mine = active?.mine ?? 0;
  if (mine + adding > ACCOUNT_MAX_ACTIVE_BACKTESTS) {
    return `This account already has ${mine} backtests waiting or running (at most ${ACCOUNT_MAX_ACTIVE_BACKTESTS}`
      + `${adding > 1 ? `, and this adds ${adding}` : ""}, the limit ${ACTIVE_BACKTESTS_ENV} set on this server). `
      + "Wait for one to finish, or cancel one, and try again.";
  }
  if (shared && (active?.all ?? 0) + adding > SERVER_MAX_ACTIVE_BACKTESTS) return "The server is busy with other accounts' backtests. Try again shortly.";
  return null;
}

/**
 * The Backtest list: every run except the combinations of an optimization.
 *
 * RES-01: a search of 200 settings queues 200 ordinary backtest rows, and
 * listing them here would bury every run the reader started by hand. They are
 * read through their search (`/api/optimizer/runs/:id`), which ranks them.
 * Stress windows stay listed, marked, as before.
 *
 * RESFIN-01: only the reader's own runs (a Stress window is its analysis's
 * owner's, ACCT-A) — the same rule as searches.
 */
/**
 * R25 perf: every column of `backtests` but the equity curve, for the list's
 * summary view. Measured on the preview: 17 runs listed as 1.49 MB of JSON, of
 * which 1.38 MB were equity curves no list draws, and the Research page
 * re-reads the list every 2.5 s while a run is pending. Read from the catalogue
 * once, so a column a later migration adds is listed too.
 */
let summaryColumns: Promise<string> | null = null;
function summarySelect(): Promise<string> {
  summaryColumns ??= query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'backtests' AND column_name <> 'equity_curve'
      ORDER BY ordinal_position`,
  ).then(({ rows }) => {
    if (rows.length === 0) throw new Error("backtests has no columns");
    return `${rows.map((c) => `"${c.column_name.replace(/"/g, '""')}"`).join(", ")}, NULL::jsonb AS equity_curve`;
  }).catch((error: unknown) => { summaryColumns = null; throw error; });
  return summaryColumns;
}

async function listOrdinaryBacktests(req: FastifyRequest, symbol?: string, limit = 50, summary = false) {
  const own = ownedBy(req, 1);
  const params: unknown[] = [...own.params];
  let where = `WHERE optimization_run_id IS NULL AND ${own.sql}`;
  if (symbol) { params.push(symbol); where += ` AND symbol = $${params.length}`; }
  params.push(limit);
  const columns = summary ? await summarySelect() : "*";
  const { rows } = await query<backtests.DbBacktest>(
    `SELECT ${columns} FROM backtests ${where} ORDER BY created_at DESC LIMIT $${params.length}`, params);
  return rows.map(backtests.toBacktestRow);
}

/**
 * RESFIN-01 / review H1: a run over the single-backtest candle limit (every
 * account's), as the sentence that refuses it, or null: every feed the engine
 * will load with its warm-up (`feedBarCosts`, the search's own arithmetic).
 */
export function runCostProblem(
  strategyKey: string, params: StrategyParams, symbol: string, timeframe: Interval,
  startMs: number, endMs: number,
): string | null {
  const n = (v: number) => v.toLocaleString("en-US");
  let feeds: ReturnType<typeof feedBarCosts>;
  try { feeds = feedBarCosts(strategyKey, params, symbol, timeframe, startMs, endMs); } catch {
    return "These settings cannot be used by this strategy. Check the values on the form.";
  }
  // No feed plan known: the chart's own bars are what it loads.
  const loaded = feeds ? feeds.reduce((sum, f) => sum + f.bars, 0) : Math.ceil((endMs - startMs) / INTERVAL_MS[timeframe]);
  if (!Number.isFinite(loaded)) return "These settings require an invalid amount of price history.";
  if (loaded > CANDLES_PER_BACKTEST) {
    return `This run would load ${n(loaded)} candles across the timeframes this strategy reads, warm-up included; `
      + `a backtest from your account allows at most ${n(CANDLES_PER_BACKTEST)} (the limit ${CANDLES_PER_BACKTEST_ENV} set on this server). `
      + "Choose a shorter period or settings that use coarser timeframes.";
  }
  return null;
}

/** Bar times only; an empty list must not collapse the window to NaN. */
const earliest = (s: readonly ParitySignal[]): number =>
  s.length === 0 ? -Infinity : Math.min(...s.map((x) => x.barTime));
const latest = (s: readonly ParitySignal[]): number =>
  s.length === 0 ? Infinity : Math.max(...s.map((x) => x.barTime));

/** The routes over an injected provider registry (tests read recorded fixtures). */
export function backtestRoutesFor(registry: ProviderRegistry): (app: FastifyInstance) => Promise<void> {
  return (app) => registerBacktestRoutes(app, registry);
}

export async function backtestRoutes(app: FastifyInstance): Promise<void> {
  return registerBacktestRoutes(app, providerRegistry);
}

async function registerBacktestRoutes(app: FastifyInstance, registry: ProviderRegistry): Promise<void> {
  /**
   * Queue a backtest. If configId is given, its params/timeframe/symbol are
   * used as the base and body fields override them; the merged params are
   * snapshotted onto the run. The Stage 2 worker picks up queued rows.
   */
  app.post("/api/backtests", async (req, reply) => {
    const body = req.body as {
      strategyKey?: string;
      configId?: string;
      symbol?: string;
      timeframe?: string;
      startTime?: string | number;
      endTime?: string | number;
      params?: StrategyParams;
      initialCapital?: number;
      commissionPct?: number;
      slippageTicks?: number;
      holdoutFraction?: number;
    };

    if (!body?.strategyKey) {
      return reply.code(400).send({ error: "strategyKey is required" });
    }
    const owner = userIdOf(req);
    /*
     * The numbers and the dates first, before any lookup: they need no
     * database to judge, and a refusal for a negative capital should not wait
     * on — or depend on — the strategy table answering. See
     * `api/backtestRequest.ts` for what each bound is and why.
     */
    const settingsProblem = runSettingsProblem(body, Date.now());
    if (settingsProblem) return reply.code(400).send({ error: settingsProblem });
    const bodyParamsProblem = paramsProblem(body.params);
    if (bodyParamsProblem) return reply.code(400).send({ error: bodyParamsProblem });
    /*
     * C-01: an order size the account cannot pay for. Without a config the
     * parameters are fully known now — the body's over the engine's own
     * defaults — so this is judged before any lookup too; a config's stored
     * size is judged once it is merged, below.
     */
    const initialCapital = body.initialCapital ?? DEFAULT_INITIAL_CAPITAL;
    const defaults = engineDefaultParams(body.strategyKey);
    if (!body.configId) {
      const sized = sizingProblem(body.params ?? {}, initialCapital, defaults);
      if (sized) return reply.code(400).send({ error: sized });
    }

    // R26 verify: a setting this strategy does not have is refused, not silently ignored —
    // judged from the engine's own defaults, before any lookup. Only what the request
    // sends: a saved config's stored keys are not re-judged here.
    const unknownProblem = unknownParamsProblem(body.params, defaults, `The ${body.strategyKey} strategy`);
    if (unknownProblem) return reply.code(400).send({ error: unknownProblem });

    const strategy = await strategies.getStrategyByKey(body.strategyKey);
    if (!strategy) return reply.code(404).send({ error: "strategy not found" });

    let baseParams: StrategyParams = {};
    // RESBT-01: a canonical id keeps its exact spelling; a ticker is
    // upper-cased by the market check below.
    let symbol = body.symbol;
    let timeframe = body.timeframe;
    if (body.configId) {
      // ACCT-A: the caller's own saved config only; another account's reads as missing.
      const config = await strategies.getConfig(body.configId, owner);
      if (!config) return reply.code(404).send({ error: "config not found" });
      baseParams = config.params;
      symbol = symbol ?? config.symbol ?? undefined;
      timeframe = timeframe ?? config.timeframe;
    }

    if (!symbol) return reply.code(400).send({ error: "symbol is required" });
    if (!timeframe || !isInterval(timeframe)) {
      return reply.code(400).send({ error: calendarRefusal(timeframe, "backtests") ?? `invalid timeframe: ${timeframe}` });
    }

    // The holdout fraction and the dates were checked above, with the costs.
    const startTime = new Date(body.startTime ?? NaN).getTime();
    const endTime = new Date(body.endTime ?? NaN).getTime();
    // A config's stored parameters are merged under the body's, and a config
    // saved before these bounds existed must not smuggle a bad value past them.
    const params = { ...baseParams, ...(body.params ?? {}) };

    /*
     * RESBT-01: Binance pair, another crypto spot market, or a refusal — a
     * stock, FX pair, future or perpetual is refused here before any read.
     * The commission defaults to the venue's published taker fee, never
     * Binance's on another venue. See `api/backtestMarket.ts`.
     */
    let feeds: ReturnType<typeof feedNeeds> = null;
    try { feeds = feedNeeds(strategy.key, params, timeframe); } catch { /* the params checks below answer */ }
    const market = await checkBacktestMarket(registry, {
      symbol, timeframe, startMs: startTime, commissionPct: body.commissionPct,
      binanceDefault: DEFAULT_COMMISSION_PCT, feeds: feeds ?? undefined,
    });
    if (!market.ok) return reply.code(market.code).send({ error: market.error });
    symbol = market.symbol;
    const mergedProblem = paramsProblem(params);
    if (mergedProblem) return reply.code(400).send({ error: mergedProblem });
    const mergedSizing = sizingProblem(params, initialCapital, defaults);
    if (mergedSizing) return reply.code(400).send({ error: mergedSizing });
    const costProblem = runCostProblem(strategy.key, params, symbol, timeframe, startTime, endTime);
    if (costProblem) return reply.code(400).send({ error: costProblem });
    // Recheck N2: on a hosted-control-only server the run goes to the account's computer; refuse now what a claim would.
    const deviceProblem = isHostedControlOnly()
      ? deviceRunCostProblem(strategy.key, params, symbol, timeframe, startTime, endTime)
        // CMP-10: and none of the account's computers that said what it holds can hold it.
        ?? await noComputerCanHold(userIdOf(req), strategy.key, params, symbol, timeframe, startTime, endTime)
      : null;
    if (deviceProblem) return reply.code(400).send({ error: deviceProblem });

    const request: BacktestRequest = {
      strategyId: strategy.id,
      configId: body.configId,
      symbol,
      timeframe,
      startTime,
      endTime,
      params,
      initialCapital,
      commissionPct: market.commissionPct,
      slippageTicks: body.slippageTicks ?? DEFAULT_SLIPPAGE_TICKS,
      holdoutFraction: body.holdoutFraction,
    };
    /*
     * The row, its owner and the queue caps in one transaction: the worker
     * cannot claim it before its owner is written, and two requests at once
     * cannot both slip under a cap.
     */
    // Review L1: a run left `running` by a dead worker must not hold a place under the caps.
    await sweepStaleRuns();
    const client = await pool.connect();
    const runQuery: typeof query = (text, values) => client.query(text, values);
    try {
      await client.query("BEGIN");
      const busy = await activeBacktestsProblem(runQuery, owner);
      if (busy) {
        await client.query("ROLLBACK");
        return reply.code(429).header("retry-after", "30").send({ error: busy });
      }
      const created = await backtests.createBacktest(request, runQuery);
      await runQuery("UPDATE backtests SET owner_user_id = $2 WHERE id = $1", [created.id, owner]);
      await client.query("COMMIT");
      wakeBacktestWorker();
      return reply.code(201).send(created);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  });

  /*
   * C-02 / C-07: every read carries what the stored row means TODAY — whether
   * the engine that produced it is the one this server runs, and whether this
   * server would accept its settings as a new request. See
   * `api/backtestReadTruth.ts`; nothing is written back.
   *
   * `?view=summary` (R25 perf): the same rows with `equityCurve: null`, for
   * lists that never draw it; one run's curve is `GET /api/backtests/:id`.
   */
  app.get("/api/backtests", async (req) => {
    const q = req.query as { symbol?: string; limit?: string; view?: string };
    // X-11: a dead worker cannot sweep its own runs, so every read does.
    await sweepStaleRuns();
    const [rows, registered] = await Promise.all([
      listOrdinaryBacktests(req, q.symbol && /^instrument:v1:/i.test(q.symbol) ? q.symbol : q.symbol?.toUpperCase(),
        q.limit !== undefined ? Number(q.limit) : undefined, q.view === "summary"),
      strategies.listStrategies(),
    ]);
    const keyOf = new Map(registered.map((s) => [s.id, s.key]));
    const nowMs = Date.now();
    const activeFingerprint = correctionsFingerprint();
    const states = await jobStates(rows.map((r) => r.id));
    return rows.map((row) => withJobState(
      withReadTruth(row, (row.strategyId === null ? undefined : keyOf.get(row.strategyId)) ?? null, { nowMs, activeFingerprint }), states));
  });

  app.get("/api/backtests/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send({ error: "backtest not found" });
    // RES-01: another account's search combination reads as "not found".
    if (!(await backtestVisibleTo(req, id))) return reply.code(404).send({ error: "backtest not found" });
    await sweepStaleRuns();
    const row = await backtests.getBacktest(id);
    if (!row) return reply.code(404).send({ error: "backtest not found" });
    // PINEOPT-01: a Pine search combination has no native strategy.
    const strategy = row.strategyId === null ? null : await strategies.getStrategyById(row.strategyId);
    return withJobState(withReadTruth(row, strategy?.key ?? null), await jobStates([id]));
  });

  /**
   * X-11: stop a queued or running backtest.
   *
   * A queued run ends at once (200, the ended row). A running run is flagged
   * and the worker stops it at its next check, saving nothing (202, the row
   * still running with `cancelRequested: true`). A run that already ended is
   * a 409 with the sentence; nothing to cancel is not an error to hide.
   */
  app.post("/api/backtests/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send({ error: "backtest not found" });
    if (!(await backtestVisibleTo(req, id))) return reply.code(404).send({ error: "backtest not found" });
    const result = await requestCancel(id);
    if (result.outcome === "not_found") return reply.code(404).send({ error: "backtest not found" });
    if (result.outcome === "finished") {
      return reply.code(409).send({ error: "This run has already ended, so there is nothing to cancel." });
    }
    const row = (await backtests.getBacktest(id))!;
    // PINEOPT-01: a Pine search combination has no native strategy.
    const strategy = row.strategyId === null ? null : await strategies.getStrategyById(row.strategyId);
    return reply.code(result.outcome === "cancelled" ? 200 : 202)
      .send(withJobState(withReadTruth(row, strategy?.key ?? null), await jobStates([id])));
  });

  /**
   * HVBO-4: delete one run.
   *
   * 204 when it is gone; 404 for no such run; 409, with the sentence, for a
   * run that is running (the worker would write its result to nothing) or
   * one window of a stress analysis (the analysis reads it). The delete and
   * the refusal are one statement — see `repositories/backtests.deleteBacktest`.
   */
  app.delete("/api/backtests/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send({ error: "backtest not found" });
    // RESFIN-01: another account's run reads as "not found", here as on every read.
    if (!(await backtestVisibleTo(req, id))) return reply.code(404).send({ error: "backtest not found" });
    const deleted = await backtests.deleteBacktest(id);
    if (deleted !== null) return reply.code(204).send();
    const refusal = deleteRefusal(await backtests.getBacktest(id));
    if (refusal) return reply.code(refusal.code).send({ error: refusal.error });
    // Neither deleted nor refusable: the row changed under us (a queued run
    // the worker claimed). Say so rather than claim a delete that did not happen.
    return reply.code(409).send({ error: "This run changed state while it was being deleted. Try again." });
  });

  app.get("/api/backtests/:id/trades", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send({ error: "backtest not found" });
    if (!(await backtestVisibleTo(req, id))) return reply.code(404).send({ error: "backtest not found" });
    const row = await backtests.getBacktest(id);
    if (!row) return reply.code(404).send({ error: "backtest not found" });
    return backtests.getBacktestTrades(id);
  });
  /**
   * Backtest-versus-live parity for one deployment.
   *
   * `BE-01`, `BE-03` and `BE-15` each changed WHICH TRADES ARE TAKEN, and none
   * of them would show up in a metric — the two sides simply take different
   * trades and each looks internally consistent. What catches it is comparing
   * the two signal lists bar by bar, which is what this returns.
   *
   *   GET /api/backtests/:id/parity?deploymentId=<uuid>
   *
   * Signals are compared, not fills. The live payload carries no price and the
   * receiver places a market order (`BE-02`), so comparing prices would be
   * comparing a decision against an outcome.
   */
  app.get("/api/backtests/:id/parity", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { deploymentId?: string };
    if (!isBacktestId(id) || !(await backtestVisibleTo(req, id))) return reply.code(404).send({ error: "backtest not found" });
    if (!q.deploymentId) {
      return reply.code(400).send({ error: "deploymentId is required" });
    }
    const run = await backtests.getBacktest(id);
    if (!run) return reply.code(404).send({ error: "backtest not found" });
    // OWNER17:LANE-D review M1: the deployment (and its live signals) must be the caller's own too —
    // an operator account is no exception. Another account's id reads as a missing one.
    const me = userIdOf(req);
    const deployment = await deploymentRepo.getDeployment(q.deploymentId);
    if (!deployment || !deploymentRepo.deploymentVisibleTo(deployment, me, await users.isInstallationOwner(me))) {
      return reply.code(404).send({ error: "deployment not found" });
    }

    if (deployment.symbol !== run.symbol || deployment.timeframe !== run.timeframe) {
      return reply.code(409).send({
        error:
          `the backtest is ${run.symbol} ${run.timeframe} and the deployment is ` +
          `${deployment.symbol} ${deployment.timeframe}. Comparing different markets ` +
          "would report every signal as a divergence.",
      });
    }

    const trades = await backtests.getBacktestTrades(id);
    // A backtest trade is an entry and an exit; parity compares SIGNALS, so
    // each trade becomes two.
    const backtestSignals: ParitySignal[] = trades.flatMap((t) => [
      { barTime: t.entryTime, action: "buy" as const, reason: "entry", price: t.entryPrice },
      // A trade still open at the end of the window has no exit signal to
      // compare; omitting it is correct, and counting it would report a
      // divergence against a trade that has not finished.
      ...(t.exitTime === null
        ? []
        : [{ barTime: t.exitTime, action: "sell" as const, reason: t.exitReason, price: t.exitPrice }]),
    ]);

    const alerts = await alertRepo.listAlerts({ deploymentId: q.deploymentId, limit: 2000 });
    const liveSignals: ParitySignal[] = alerts.map((a) => ({
      barTime: new Date(a.barTime).getTime(),
      action: a.action,
      reason: a.reason,
      price: a.triggerPrice,
    }));

    const report = compareParity(backtestSignals, liveSignals, {
      window: {
        startMs: Math.max(new Date(run.startTime).getTime(), earliest(liveSignals)),
        endMs: Math.min(new Date(run.endTime).getTime(), latest(liveSignals)),
      },
    });
    return {
      backtestId: id,
      deploymentId: q.deploymentId,
      symbol: run.symbol,
      timeframe: run.timeframe,
      ...report,
      window: report.window && {
        startMs: report.window.startMs,
        endMs: report.window.endMs,
        start: new Date(report.window.startMs).toISOString(),
        end: new Date(report.window.endMs).toISOString(),
      },
      caveat:
        "Signals are compared, not fills: the live payload carries no price and the receiver "
        + "places a market order (BE-02). A divergence in the stated reason means the two sides "
        + "exited on different rules, which changes the win/loss flag and therefore the "
        + "circuit-breaker schedule (BE-03, BE-15).",
    };
  });

}
