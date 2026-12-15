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
import { NATIVE_ENGINE_VERSION, engineDefaultParams, feedBarCosts, feedNeeds, nativeEngineFingerprint, type FeedBarCost } from "../../engine/backtester";
import type { ProviderRegistry } from "../../market/registry";
import { providerRegistry } from "../../market/providers";
import { checkBacktestMarket, spotFeedsProblem } from "../backtestMarket";
import { researchMarkets } from "../researchMarkets";
import { SEARCH_WARMUP_MARGIN_FRACTION, searchWarmupFloors, type ResolvedSpotMarket } from "../../engine/marketSource";
import { DEFAULT_HOLDOUT_FRACTION, splitWindows, type WindowSplit } from "../../engine/holdout";
import { userIdOf } from "../../security/requestUser";
import { authorizeMutation } from "../../security/aiTokens";
import { ownedBy } from "../optimizationOwnership";
import { buildManifest, datasetAgreement, type InputManifest } from "../../optimizer/nativeInputs";
import { ENGINE_CHANGED_MESSAGE, requestCancel, sweepStaleRuns } from "../../engine/worker";
import { marketDataReach } from "../../data/marketDataReach";
import { INTERVAL_MS, isInterval, type Interval } from "../../types/market";
import type { StrategyParams } from "../../types/strategy";
import type { BacktestMetrics } from "../../types/backtest";
import { paramsProblem, runSettingsProblem, sizingProblem, isBacktestId } from "../backtestRequest";
import { DEFAULT_COMMISSION_PCT, DEFAULT_INITIAL_CAPITAL, DEFAULT_SLIPPAGE_TICKS } from "./backtests";
import {
  DEFAULT_BUDGET, DEFAULT_OBJECTIVE, MAX_BARS_PER_RUN, MAX_BUDGET, MAX_QUEUED_SEARCH_COMBINATIONS,
  MAX_FEED_BARS_PER_RUN, MAX_TOTAL_BARS, MAX_TOTAL_FEED_BARS, OBJECTIVE_METRICS,
  objectiveText, planCombinations, rankResults, variedProblem,
  type Objective, type Plan, type VariedParam,
} from "../../optimizer/gridSearch";


/** Above the results, always. Fable §7.6: say what was measured, never "profitable". */
export const OPTIMIZATION_CAUTION =
  "Many settings were compared, so the top one is partly luck. Ranking uses the in-sample part only. "
  + "The out-of-sample results are shown beside each row. A complete search reports the final holdout for its highest-ranked setting.";

interface Body {
  strategyKey?: unknown; symbol?: unknown; timeframe?: unknown;
  startTime?: unknown; endTime?: unknown;
  baseParams?: unknown; varied?: unknown; budget?: unknown; objective?: unknown;
  initialCapital?: unknown; commissionPct?: unknown; slippageTicks?: unknown; holdoutFraction?: unknown;
}

interface Validated {
  strategyId: number; strategyKey: string; symbol: string; timeframe: Interval;
  /** RESBT-01: the provider the search reads, and the non-Binance market when it is one. */
  providerId: string; spot: ResolvedSpotMarket | null;
  /**
   * Review F1: on a venue that keeps only recent history, the warm-up start
   * per interval that every combination loads, fixed now. Empty otherwise.
   */
  warmupFloorMs: Record<string, number>;
  startMs: number; endMs: number; requestedEndMs: number; baseParams: StrategyParams; varied: VariedParam[];
  budget: number; objective: Objective; plan: Plan;
  initialCapital: number; commissionPct: number; slippageTicks: number; holdoutFraction: number;
  barsPerRun: number;
  /** Review F1: candles loaded across every feed — the most any one combination loads, and the whole search. */
  feedBarsPerRun: number; feedBarsTotal: number; feeds: FeedBarCost[];
}

const n = (x: number) => x.toLocaleString("en-US");
const feedList = (feeds: readonly FeedBarCost[]) =>
  feeds.map((f) => `${f.symbol} ${f.interval} ${n(f.bars)}`).join(", ");

type Check = { ok: true; value: Validated } | { ok: false; code: number; error: string };

export async function validate(body: Body, nowMs = Date.now(), registry: ProviderRegistry = providerRegistry): Promise<Check> {
  const bad = (error: string, code = 400): Check => ({ ok: false, code, error });
  if (typeof body.strategyKey !== "string" || !body.strategyKey) return bad("Choose a strategy.");
  const settings = runSettingsProblem(body as Parameters<typeof runSettingsProblem>[0], nowMs);
  if (settings) return bad(settings);
  const strategy = await strategies.getStrategyByKey(body.strategyKey);
  if (!strategy) return bad("strategy not found", 404);
  if (typeof body.symbol !== "string" || !body.symbol) return bad("Choose a symbol.");
  if (typeof body.timeframe !== "string" || !isInterval(body.timeframe)) return bad(`invalid timeframe: ${String(body.timeframe)}`);
  const timeframe = body.timeframe;
  const startMs = new Date(body.startTime as string).getTime();
  /*
   * RESBT-01: a Binance pair, or any other crypto spot market read through the
   * canonical candle service. Stocks, FX, futures and perpetuals are refused
   * here, before any read. The commission defaults to the venue's own taker fee.
   */
  const market = await checkBacktestMarket(registry, {
    symbol: body.symbol, timeframe, startMs, nowMs,
    commissionPct: body.commissionPct as number | undefined, binanceDefault: DEFAULT_COMMISSION_PCT,
    marginFraction: SEARCH_WARMUP_MARGIN_FRACTION,
  });
  if (!market.ok) return bad(market.error, market.code);
  const symbol = market.symbol;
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
  if (endMs - startMs < 3) return bad("The period has no time to split across closed bars. Choose an earlier start date.");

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
  let feedBarsPerRun = 0;
  let feedBarsTotal = 0;
  let feeds: FeedBarCost[] = [];
  const spotIntervals = new Set<Interval>([timeframe]);
  for (const combination of plan.combinations) {
    const params = { ...baseParams, ...combination };
    const problem = paramsProblem(params) ?? sizingProblem(params, initialCapital, defaults);
    if (problem) return bad(`One combination would be refused: ${problem}`);
    if (market.spot) {
      // Every combination's feeds: a BTC filter or a timeframe the venue cannot build is refused before queueing.
      let needs: ReturnType<typeof feedNeeds> = null;
      try { needs = feedNeeds(strategy.key, params, timeframe); } catch { /* answered by the cost check below */ }
      // Review F2: every feed's history too, inside the search's warm-up margin.
      const feedProblem = needs ? spotFeedsProblem(registry, market.spot, timeframe, needs,
        { startMs, nowMs, marginFraction: SEARCH_WARMUP_MARGIN_FRACTION }) : null;
      if (feedProblem) return bad(feedProblem, 422);
      for (const need of needs ?? []) spotIntervals.add(need.interval);
    }
    // Review F1: what the engine will load for THIS combination, every feed.
    let costs: FeedBarCost[];
    try {
      costs = feedBarCosts(strategy.key, params, symbol, timeframe, startMs, endMs) ?? [];
    } catch {
      return bad("One combination has settings this strategy cannot use. Check the values in the search.");
    }
    const bars = costs.reduce((sum, f) => sum + f.bars, 0);
    if (!Number.isFinite(bars) || bars <= 0) return bad("One combination requires an invalid amount of price history.");
    feedBarsTotal += bars;
    if (bars > feedBarsPerRun) { feedBarsPerRun = bars; feeds = costs; }
  }
  if (feedBarsPerRun > MAX_FEED_BARS_PER_RUN) {
    return bad(`The largest setting would load ${n(feedBarsPerRun)} candles across the timeframes this strategy reads `
      + `(${feedList(feeds)}), warm-up included. A search allows at most ${n(MAX_FEED_BARS_PER_RUN)} per setting. `
      + "Choose a shorter period or settings that use coarser timeframes.");
  }
  if (feedBarsTotal > MAX_TOTAL_FEED_BARS) {
    const fits = Math.max(1, Math.floor(MAX_TOTAL_FEED_BARS / feedBarsPerRun));
    return bad(`${plan.total} settings would load ${n(feedBarsTotal)} candles in all (up to ${n(feedBarsPerRun)} each: `
      + `${feedList(feeds)}), more than this server allows in one search (${n(MAX_TOTAL_FEED_BARS)}). `
      + `Try ${fits} settings or shorten the period.`);
  }
  return {
    ok: true,
    value: {
      strategyId: strategy.id, strategyKey: strategy.key, symbol, timeframe, startMs, endMs, requestedEndMs,
      providerId: market.spot ? market.spot.providerId : "binance-spot", spot: market.spot,
      warmupFloorMs: market.spot ? searchWarmupFloors(registry, market.spot, [...spotIntervals], nowMs) : {},
      baseParams, varied, budget, objective, plan, initialCapital,
      commissionPct: market.commissionPct,
      slippageTicks: (body.slippageTicks as number | undefined) ?? DEFAULT_SLIPPAGE_TICKS,
      holdoutFraction: (body.holdoutFraction as number | undefined) ?? DEFAULT_HOLDOUT_FRACTION,
      barsPerRun, feedBarsPerRun, feedBarsTotal, feeds,
    },
  };
}

/** The venue and feed a search reads, for the preview and the form. */
function dataSourceOf(v: Pick<Validated, "spot" | "symbol">) {
  return v.spot
    ? { venueId: v.spot.venueId, venueLabel: v.spot.venueLabel, providerId: v.spot.providerId,
      providerLabel: v.spot.providerLabel, providerSymbol: v.spot.providerSymbol }
    : { venueId: "BINANCE", venueLabel: "Binance", providerId: "binance-spot", providerLabel: "Binance Spot",
      providerSymbol: v.symbol };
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
  /** Per feed, the candles inside the range only (review F4). */
  window_feeds: Record<string, string> | null;
  engine_fingerprint: string | null;
  covered: { startMs: number; endMs: number } | null;
  error: string | null;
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
            result_provenance->'dataset'->'windowFeeds' AS window_feeds,
            COALESCE(result_provenance->>'nativeEngineFingerprint', engine_fingerprint) AS engine_fingerprint,
            execution_truth->'covered' AS covered, error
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
export function noResultReason(kids: readonly { status: string; end_reason: string | null; error?: string | null }[]): string {
  if (kids.some((c) => c.error === ENGINE_CHANGED_MESSAGE)
    && kids.every((c) => c.error === ENGINE_CHANGED_MESSAGE || c.end_reason === "cancelled" || c.end_reason === "interrupted")) {
    return "Not run: this server's engine changed after the search started, so nothing was ranked on mixed engines. "
      + "Start the search again.";
  }
  const interrupted = kids.filter((c) => c.end_reason === "interrupted").length;
  if (interrupted > 0 && kids.every((c) => c.end_reason === "interrupted" || c.end_reason === "cancelled")) {
    return "Interrupted: the server or its worker stopped before any setting finished, so there is nothing to rank. "
      + "Nothing was saved. Start the search again with the same inputs.";
  }
  // JOURNEYS-A: every failed setting failed for the same reason — Binance
  // refusing this server's location — and the reader was told only that
  // nothing finished. Say why, in the words the form's notice already uses.
  const failed = kids.filter((c) => c.status === "error" && c.end_reason !== "cancelled" && c.end_reason !== "interrupted");
  if (failed.length > 0 && failed.every((c) => RESTRICTED_LOCATION.test(c.error ?? ""))) {
    return "Nothing could be tested: Binance refuses market-data requests from this server's location, "
      + "so the prices for these dates could not be downloaded.";
  }
  return "No combination finished, so there is nothing to rank.";
}

/** A child backtest that failed because Binance answered 451 (restricted location). */
const RESTRICTED_LOCATION = /\b451\b|restricted location|not available from this location/i;

// ── ownership ───────────────────────────────────────────────────────────────

async function findOwnedRun(req: FastifyRequest, id: string): Promise<DbRun | null> {
  const own = ownedBy(req, 2);
  const { rows } = await query<DbRun>(`SELECT * FROM optimization_runs WHERE id = $1 AND ${own.sql}`, [id, ...own.params]);
  return rows[0] ?? null;
}

const NOT_FOUND = { error: "optimization run not found" };
const ALREADY_RUNNING = "You already have a search running. Wait for it to finish or cancel it, then start the next one.";

/** The routes over an injected provider registry (tests read recorded fixtures). */
export function optimizerRunRoutesFor(registry: ProviderRegistry): (app: FastifyInstance) => Promise<void> {
  return (app) => registerOptimizerRunRoutes(app, registry);
}

export async function optimizerRunRoutes(app: FastifyInstance): Promise<void> {
  return registerOptimizerRunRoutes(app, providerRegistry);
}

async function registerOptimizerRunRoutes(app: FastifyInstance, registry: ProviderRegistry): Promise<void> {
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

  /**
   * RESBT-01: the markets the Backtest and Optimize forms offer, the default
   * one for THIS server (a reachable venue when Binance answers 451), and
   * each venue's default taker fee with its source. See `api/researchMarkets.ts`.
   */
  app.get("/api/optimizer/runs/markets", async () => researchMarkets(registry));

  app.post("/api/optimizer/runs/preview", async (req, reply) => {
    const checked = await validate((req.body ?? {}) as Body, Date.now(), registry);
    if (!checked.ok) return reply.code(checked.code).send({ error: checked.error });
    const v = checked.value;
    return {
      gridSize: v.plan.gridSize, total: v.plan.total, sampled: v.plan.sampled, seed: v.plan.seed,
      barsPerRun: v.barsPerRun, budget: v.budget, maxBudget: MAX_BUDGET,
      // Review F1: what the search really loads, every feed included.
      feedBarsPerRun: v.feedBarsPerRun, feedBarsTotal: v.feedBarsTotal,
      feeds: v.feeds,
      objectiveText: objectiveText(v.objective),
      startTime: new Date(v.startMs).toISOString(), endTime: new Date(v.endMs).toISOString(),
      // RESBT-01: where the prices come from and the commission every setting is charged.
      symbol: v.symbol, commissionPct: v.commissionPct, dataSource: dataSourceOf(v),
    };
  });

  app.post("/api/optimizer/runs", async (req, reply) => {
    const owner = userIdOf(req);
    const checked = await validate((req.body ?? {}) as Body, Date.now(), registry);
    if (!checked.ok) return reply.code(checked.code).send({ error: checked.error });
    const v = checked.value;

    // A search whose combinations have all ended but that nobody has read since
    // is still `running` until settled; settle this owner's before the check.
    const { rows: active } = await query<DbRun>(
      "SELECT * FROM optimization_runs WHERE owner_user_id = $1 AND status = 'running'", [owner]);
    for (const r of active) await settle(r, await children(r.id));

    const split = splitWindows({ startMs: v.startMs, endMs: v.endMs }, { holdoutFraction: v.holdoutFraction });
    const manifest = buildManifest({
      engine: { version: NATIVE_ENGINE_VERSION, fingerprint: nativeEngineFingerprint() },
      dataset: {
        provider: v.providerId, symbol: v.symbol, timeframe: v.timeframe,
        requested: { startMs: v.startMs, endMs: v.requestedEndMs },
        startMs: v.startMs, endMs: v.endMs, holdoutFraction: v.holdoutFraction,
        inSample: split.inSample, outOfSample: { startMs: split.outOfSample.startMs, endMs: split.holdout.endMs },
        ...(Object.keys(v.warmupFloorMs).length > 0 ? { warmupFloorMs: v.warmupFloorMs } : {}),
      },
      config: {
        strategyKey: v.strategyKey, baseParams: v.baseParams, varied: v.varied, objective: v.objective,
        budget: v.budget, gridSize: v.plan.gridSize, total: v.plan.total, sampled: v.plan.sampled, seed: v.plan.seed,
        initialCapital: v.initialCapital, commissionPct: v.commissionPct, slippageTicks: v.slippageTicks,
      },
    });

    /*
     * The parent and every child together: until COMMIT the worker cannot
     * claim a child, and a reader cannot see a half-queued run. Returns the
     * parent, or the queue's state when there is no room (nothing written).
     * MCP-03: an AI connection's request runs this inside `authorizeMutation`,
     * so the same transaction also re-checks that the connection is still
     * alive and allowed to start research at commit.
     */
    const queueRun = async (runQuery: typeof query): Promise<DbRun | { waiting: number; room: number }> => {
      // Review F2: a server-wide bound on queued search work. Serialised, so two
      // searches created at once cannot both slip under it.
      await runQuery("SELECT pg_advisory_xact_lock(hashtext('optimizer_runs_queue'))");
      const { rows: queue } = await runQuery<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM backtests
          WHERE optimization_run_id IS NOT NULL AND status IN ('queued', 'running')`);
      const waiting = queue[0]?.waiting ?? 0;
      const room = MAX_QUEUED_SEARCH_COMBINATIONS - waiting;
      if (v.plan.total > room) return { waiting, room };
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
      return parent!;
    };
    const busy = (q: { waiting: number; room: number }) => reply.code(429).send({ error: q.room <= 0
      ? `The server is busy with other searches (${n(q.waiting)} settings waiting). Try again later.`
      : `The server is busy with other searches (${n(q.waiting)} settings waiting). `
        + `Test at most ${q.room} settings now, or try again later.` });
    const created = (parent: DbRun) =>
      reply.code(201).send({ run: runView(parent), progress: progressOf([], v.plan.total), inputs: manifest });
    // The one-running-search-per-account index (migration 063).
    const alreadyRunning = (error: unknown) => (error as { code?: string }).code === "23505";

    if (req.aiToken) {
      try {
        const result = await authorizeMutation(req, reply, queueRun);
        if ("denied" in result) return result.denied;
        return "room" in result.value ? busy(result.value) : created(result.value);
      } catch (error) {
        if (alreadyRunning(error)) return reply.code(409).send({ error: ALREADY_RUNNING });
        throw error;
      }
    }

    const client = await pool.connect();
    const runQuery: typeof query = (text, values) => client.query(text, values);
    try {
      await client.query("BEGIN");
      const queued = await queueRun(runQuery);
      if ("room" in queued) {
        await client.query("ROLLBACK");
        return busy(queued);
      }
      await client.query("COMMIT");
      return created(queued);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (alreadyRunning(error)) return reply.code(409).send({ error: ALREADY_RUNNING });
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
    const progress = progressOf(kids, run.total);
    const finished = kids.filter((c) => c.status === "done");
    const dataset = datasetAgreement(finished.map((c) => c.window_feeds), `${run.symbol} ${run.timeframe}`);
    // Review F3: every finished combination against the engine recorded at creation.
    const recordedEngine = run.input_manifest?.engine.fingerprint ?? null;
    const engines = new Set(finished.map((c) => c.engine_fingerprint));
    const refusedForEngine = kids.filter((c) => c.error === ENGINE_CHANGED_MESSAGE).length;
    const engineConsistent = (recordedEngine === null || [...engines].every((f) => f === recordedEngine))
      && refusedForEngine === 0;
    // Review F6: the range the engine actually covered and the split it applied,
    // from the first finished combination (all simulate the same chart feed).
    const first = finished[0];
    const seg = first?.segments as { available?: boolean; split?: WindowSplit } | null | undefined;
    const ranked = rankResults(kids.map((c) => ({
      backtestId: c.id, params: c.params, status: c.status, endReason: c.end_reason,
      metrics: c.metrics, segments: c.segments, error: c.error,
    })), run.varied, run.objective);
    const best = ranked[0];
    const holdout = run.status === "done" && progress.done === run.total
      && engineConsistent && dataset.consistent && best?.rank === 1 && best.holdout.netPct !== null
      ? { backtestId: best.backtestId, ...best.holdout } : null;
    return {
      run: runView(run),
      progress,
      caution: OPTIMIZATION_CAUTION,
      /** What it ran on: recorded at creation, plus the candles each combination actually simulated. */
      inputs: run.input_manifest,
      dataset: {
        ...dataset,
        warning: dataset.consistent ? null
          : "The stored prices changed while this search ran, so its combinations were not all tested on the same candles. "
            + "Compare rows with care, or run the search again.",
      },
      engine: {
        recorded: recordedEngine,
        consistent: engineConsistent,
        refused: refusedForEngine,
        warning: engineConsistent ? null
          : refusedForEngine > 0
            ? `The engine changed while this search ran (the server was updated), so ${refusedForEngine} setting`
              + `${refusedForEngine === 1 ? " was" : "s were"} not run rather than ranked against a different engine. `
              + "Run the search again to test them all on one engine."
            : "The engine changed while this search ran (the server was updated), so its rows were not all computed the same way. "
              + "Compare rows with care, or run the search again.",
      },
      applied: first && dataset.consistent ? { covered: first.covered ?? null, split: seg?.available ? seg.split ?? null : null } : null,
      holdout,
      rows: ranked.map(({ holdout: _holdout, ...row }) => row),
    };
  });

  app.post("/api/optimizer/runs/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isBacktestId(id)) return reply.code(404).send(NOT_FOUND);
    const own = ownedBy(req, 2);
    // MCP-03: for an AI connection the decision to cancel commits only while
    // the connection is alive and allowed; stopping the combinations follows it.
    const marked = await authorizeMutation(req, reply, (sql) => sql<DbRun>(
      `UPDATE optimization_runs SET status = 'cancelled', finished_at = now()
        WHERE id = $1 AND status = 'running' AND ${own.sql} RETURNING *`, [id, ...own.params]));
    if ("denied" in marked) return marked.denied;
    const found = marked.value.rows[0];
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
