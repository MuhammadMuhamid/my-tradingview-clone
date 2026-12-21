/**
 * Stress-regime analysis routes.
 *
 * Two things happen here and they are deliberately separate:
 *
 *   `POST /api/stress/windows` DISCOVERS adverse windows from a benchmark's
 *   market data. It is cheap, it names no strategy, and it can be run on its
 *   own — which is the point. A user should be able to ask "when was BTC at
 *   its worst?" and get an answer that has nothing to do with any strategy,
 *   because that independence is what makes the subsequent analysis mean
 *   anything.
 *
 *   `POST /api/stress/runs` discovers the same windows and then queues ONE
 *   ORDINARY BACKTEST PER WINDOW. Stress analysis adds no execution path: the
 *   per-window runs go through the same engine, the same correction set, the
 *   same warmup and the same no-lookahead guarantees as any other backtest,
 *   claimed by the same worker. If they did not, their numbers could not be
 *   compared with the development and holdout numbers they exist to be
 *   compared against.
 *
 * OWNER17:ACCT-A: an analysis belongs to the account that started it
 * (`stress_runs.owner_user_id`, 078/083), and so does each of its window
 * backtests. Every read, the cancel and the benchmark are scoped to that
 * owner; another account's analysis is "not found", by any id. Its windows
 * count against the account's waiting-backtest cap and each has a backtest's
 * cost bounds (`routes/backtests.ts`), the same for every account.
 */
import type { FastifyInstance } from "fastify";
import * as backtests from "../../repositories/backtests";
import * as stressRepo from "../../repositories/stress";
import * as strategies from "../../repositories/strategies";
import * as symbols from "../../repositories/symbols";
import * as candleRepo from "../../repositories/candles";
import { ensureCandles } from "../../data/binanceRest";
import { measureCandleCoverage } from "../../data/candleIntegrity";
import {
  benchmarkPath, discoverStressWindows, StressDiscoveryError, stressProvenance,
  STRESS_EPISTEMIC_NOTE, validateStressConfig, type StressMethod, type StressWindowConfig,
} from "../../engine/stress";
import { targetReturn, type TargetReturn } from "../../engine/stressTarget";
import { isUuid, parseStressRunSettings } from "./stressRequest";
import { paramsProblem, sizingProblem } from "../backtestRequest";
import { backtestVisibleTo } from "../optimizationOwnership";
import { userIdOf } from "../../security/requestUser";
import { engineDefaultParams, feedNeeds } from "../../engine/backtester";
import { INTERVAL_MS, isInterval, type Candle, type Interval } from "../../types/market";
import {
  DEFAULT_COMMISSION_PCT, DEFAULT_INITIAL_CAPITAL, DEFAULT_SLIPPAGE_TICKS, activeBacktestsProblem, runCostProblem,
} from "./backtests";
import { canonicalInstrumentId } from "../../market/model";
import type { StrategyParams } from "../../types/strategy";
import { pool, type query } from "../../db/pool";
import type { ProviderRegistry } from "../../market/registry";
import { providerRegistry } from "../../market/providers";
import {
  BacktestMarketError, classifyBacktestMarket, readSpotFeed, resolveSpotMarket, type ResolvedSpotMarket,
} from "../../engine/marketSource";
import { checkBacktestMarket } from "../backtestMarket";
import { jobStates, requestCancel, sweepStaleRuns, wakeBacktestWorker, withJobState, type JobState } from "../../engine/worker";
import { isHostedControlOnly } from "../../compute/executionMode";
import { deviceRunCostProblem, noComputerCanHold } from "../../compute/deviceJobs";

const METHODS: readonly StressMethod[] = [
  "worst_return", "deepest_drawdown", "highest_volatility", "manual",
];

/**
 * The benchmarks this install can honestly offer.
 *
 * ── Why this is a list and not a free-text field ──────────────────────────
 *
 * A stress benchmark has to be a series this product actually has, at a
 * provider it can name. Anything else produces a report whose windows cannot
 * be regenerated and whose "worst week" is unverifiable.
 *
 * The owner is also interested in broad-market stress — an S&P 500 drawdown,
 * say. This install has no trustworthy historical provider for that, and the
 * honest answer is to say so rather than to scrape something and call it a
 * benchmark. So the shape here is an ABSTRACTION with one supported kind: any
 * instrument whose candles this install stores. A broad-market feed becomes a
 * second kind behind the same interface, with its own provider identity in the
 * provenance, and changes nothing about discovery — which reads candles and
 * knows nothing about where they came from.
 */
interface BenchmarkResolution {
  symbol: string;
  canonicalInstrument: string | null;
  providerId: string;
  feedId: string;
  /** RESBT-02: set for a market read through the canonical candle service (not the Binance store). */
  market?: ResolvedSpotMarket;
}

/**
 * RESBT-02: a benchmark is any market a backtest can run on — a Binance pair
 * from the store, or a Coinbase/Kraken pair, U.S. stock/ETF or OANDA FX pair
 * through the canonical candle service — never substituted. Null for a
 * Binance ticker this install does not track; a canonical market that cannot
 * be read throws `BacktestMarketError` with the reason.
 */
async function resolveBenchmark(registry: ProviderRegistry, symbol: string): Promise<BenchmarkResolution | null> {
  const classified = classifyBacktestMarket(symbol);
  if (!classified.ok) throw new BacktestMarketError(classified.error);
  if (classified.market.kind === "canonical") {
    const market = await resolveSpotMarket(registry, classified.market.canonicalId);
    return { symbol: market.canonicalId, canonicalInstrument: market.canonicalId, providerId: market.providerId,
      feedId: `${market.providerId}:public-candles`, market };
  }
  const info = await symbols.getSymbol(classified.market.ticker);
  if (!info) return null;
  return {
    symbol: info.symbol,
    canonicalInstrument: canonicalInstrumentId({
      venueId: "BINANCE", instrumentType: "spot", baseAsset: info.baseAsset,
      quoteAsset: info.quoteAsset, settlementAsset: info.quoteAsset, series: { kind: "spot" },
    }),
    providerId: "binance-spot",
    feedId: "binance-public-klines",
  };
}

/** The benchmark's closed bars over [startMs, endMs], from wherever it is read. */
async function benchmarkCandles(registry: ProviderRegistry, benchmark: BenchmarkResolution, interval: Interval,
  startMs: number, endMs: number, log: (msg: string) => void): Promise<Candle[]> {
  if (benchmark.market) {
    return (await readSpotFeed(registry, benchmark.market, { interval, fromMs: startMs, startMs, endMs })).candles;
  }
  await ensureCandles(benchmark.symbol, interval, startMs, endMs, log);
  return candleRepo.getCandles(benchmark.symbol, interval, { from: startMs, to: endMs });
}

interface DiscoveryBody {
  benchmarkSymbol?: string;
  benchmarkInterval?: string;
  startTime?: string | number;
  endTime?: string | number;
  method?: string;
  lengthBars?: number;
  topN?: number;
  minSeparationBars?: number;
  manualWindows?: { startMs?: number; endMs?: number; label?: string }[];
}

/** Everything both routes need, or the reply that says why they cannot have it. */
async function prepareDiscovery(registry: ProviderRegistry, body: DiscoveryBody): Promise<
  | { ok: false; code: number; error: string }
  | {
      ok: true;
      benchmark: BenchmarkResolution;
      interval: Interval;
      config: StressWindowConfig;
      startMs: number;
      endMs: number;
    }
> {
  const raw = (body.benchmarkSymbol ?? "").trim();
  // A Binance ticker is upper-cased as before; a canonical id is matched as the catalog spells it.
  const benchmarkSymbol = /^instrument:v1:/i.test(raw) ? raw : raw.toUpperCase();
  if (!benchmarkSymbol) return { ok: false, code: 400, error: "benchmarkSymbol is required" };
  let benchmark: BenchmarkResolution | null;
  try {
    benchmark = await resolveBenchmark(registry, benchmarkSymbol);
  } catch (error) {
    if (error instanceof BacktestMarketError) return { ok: false, code: error.statusCode, error: error.message };
    throw error;
  }
  if (!benchmark) {
    return {
      ok: false, code: 404,
      error: `this install has no market data for ${benchmarkSymbol}, so it cannot say when `
        + "that market was at its worst. Choose an instrument the product tracks.",
    };
  }
  const interval = body.benchmarkInterval ?? "";
  if (!isInterval(interval)) {
    return { ok: false, code: 400, error: `invalid benchmarkInterval: ${interval}` };
  }
  const method = body.method ?? "";
  if (!METHODS.includes(method as StressMethod)) {
    return {
      ok: false, code: 400,
      error: `method must be one of ${METHODS.join(", ")}`,
    };
  }
  const startMs = new Date(body.startTime ?? NaN).getTime();
  const endMs = new Date(body.endTime ?? NaN).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
    return {
      ok: false, code: 400,
      error: "startTime and endTime must be valid dates with startTime < endTime",
    };
  }

  if (!Array.isArray(body.manualWindows ?? [])) {
    return { ok: false, code: 400, error: "manualWindows must be a list" };
  }
  const manualWindows = (body.manualWindows ?? []).map((w) => ({
    startMs: Number(w.startMs), endMs: Number(w.endMs),
    ...(w.label === undefined ? {} : { label: String(w.label) }),
  }));
  const config: StressWindowConfig = {
    method: method as StressMethod,
    lengthBars: Number(body.lengthBars),
    topN: Number(body.topN),
    ...(body.minSeparationBars === undefined
      ? {} : { minSeparationBars: Number(body.minSeparationBars) }),
    ...(manualWindows.length === 0 ? {} : { manualWindows }),
  };
  /*
   * Refused HERE, before `ensureCandles`, and not only inside discovery: an
   * oversized request used to download and read every minute bar of the
   * period first and only then learn it could not be answered. The number of
   * positions is estimated from the period, which is what the search would
   * read if the store held every bar.
   */
  try {
    validateStressConfig(config,
      Math.max(0, Math.floor((endMs - startMs) / INTERVAL_MS[interval]) - config.lengthBars + 1));
  } catch (error) {
    if (error instanceof StressDiscoveryError) return { ok: false, code: 400, error: error.message };
    throw error;
  }
  return { ok: true, benchmark, interval, startMs, endMs, config };
}

export async function stressRoutes(app: FastifyInstance): Promise<void> {
  return stressRoutesFor(providerRegistry)(app);
}

/** RESBT-02: the routes over an injectable registry, so tests read fixtures, never a network. */
export function stressRoutesFor(registry: ProviderRegistry): (app: FastifyInstance) => Promise<void> {
  return (app) => registerStressRoutes(app, registry);
}

async function registerStressRoutes(app: FastifyInstance, registry: ProviderRegistry): Promise<void> {
  /** The benchmark's worst windows. No strategy is named, or can be. */
  app.post("/api/stress/windows", async (req, reply) => {
    const prepared = await prepareDiscovery(registry, req.body as DiscoveryBody);
    if (!prepared.ok) return reply.code(prepared.code).send({ error: prepared.error });
    const { benchmark, interval, config, startMs, endMs } = prepared;

    let candles: Candle[];
    try {
      candles = await benchmarkCandles(registry, benchmark, interval, startMs, endMs,
        (msg) => req.log.info({ benchmark: benchmark.symbol }, msg));
    } catch (error) {
      if (error instanceof BacktestMarketError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }

    try {
      const windows = discoverStressWindows(candles, config, Boolean(benchmark.market && benchmark.market.kind !== "crypto"));
      return {
        windows,
        discovery: stressProvenance(
          benchmarkRecord(benchmark, interval), candles, config, benchmarkCoverage(candles, interval, startMs, endMs, benchmark)),
        // The searched period to draw the windows over; the candles are in hand.
        path: benchmarkPath(candles),
        epistemicNote: STRESS_EPISTEMIC_NOTE,
      };
    } catch (error) {
      if (error instanceof StressDiscoveryError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  /**
   * Run a strategy through the benchmark's worst windows.
   *
   * The windows are discovered first and the strategy is queued second, in
   * that order, with no path between them: nothing about the strategy is
   * available while the windows are being chosen. That ordering is the whole
   * scientific content of the feature.
   */
  app.post("/api/stress/runs", async (req, reply) => {
    /*
     * OWNER17:CMP-10: on a hosted-control-only server the windows are queued
     * like the account's backtests and run on its own computers (a window is
     * its analysis's owner's: ACCT-A). Only the benchmark's window search —
     * bounded, no strategy — runs here, as the window preview does.
     */
    const body = (req.body ?? {}) as DiscoveryBody & Record<string, unknown>;

    const prepared = await prepareDiscovery(registry, body);
    if (!prepared.ok) return reply.code(prepared.code).send({ error: prepared.error });
    const { benchmark, interval, config, startMs, endMs } = prepared;

    /*
     * The run's own settings — a finished backtest's parameters, capital and
     * costs when the page was opened from one — are checked here, as the
     * request's shape. They cannot reach discovery: `discoverStressWindows`
     * has already been handed everything it will ever see, by `prepared`.
     */
    const parsed = parseStressRunSettings(body);
    if (!parsed.ok) return reply.code(parsed.code).send({ error: parsed.error });
    const settings = parsed.value;

    const owner = userIdOf(req);
    const strategy = await strategies.getStrategyByKey(settings.strategyKey);
    if (!strategy) return reply.code(404).send({ error: "strategy not found" });
    /*
     * C-06: the run whose settings these are, recorded so the result can say
     * so. It must name a run that exists — a dangling id would be a foreign-key
     * 500 at the insert — and it is provenance only: `prepared` already holds
     * everything discovery will see.
     */
    if (settings.sourceBacktestId && (!(await backtestVisibleTo(req, settings.sourceBacktestId))
      || !(await backtests.getBacktest(settings.sourceBacktestId)))) {
      return reply.code(404).send({ error: "source backtest not found" });
    }

    let baseParams: StrategyParams = {};
    let symbol = settings.symbol;
    let timeframe = settings.timeframe;
    if (settings.configId) {
      const config_ = await strategies.getConfig(settings.configId, owner);
      if (!config_) return reply.code(404).send({ error: "config not found" });
      baseParams = config_.params;
      symbol = symbol ?? config_.symbol ?? undefined;
      timeframe = timeframe ?? config_.timeframe;
    }
    if (!symbol) return reply.code(400).send({ error: "symbol is required" });
    if (!timeframe || !isInterval(timeframe)) {
      return reply.code(400).send({ error: `invalid timeframe: ${timeframe}` });
    }
    /*
     * C-01: an order size the account cannot pay for, refused once rather
     * than queued as up to ten runs that each skip every entry. Judged on the
     * strategy's settings alone — discovery has already been handed all it
     * will ever see.
     */
    const params = { ...baseParams, ...settings.params };
    const mergedProblem = paramsProblem(params);
    if (mergedProblem) return reply.code(400).send({ error: mergedProblem });
    const sized = sizingProblem(
      params,
      settings.initialCapital ?? DEFAULT_INITIAL_CAPITAL,
      engineDefaultParams(settings.strategyKey));
    if (sized) return reply.code(400).send({ error: sized });

    /*
     * RESBT-02: the traded market is checked as a backtest's is — a Binance
     * pair, or any market a backtest runs on, on its exact id — and its
     * commission defaults to that venue's fee, not Binance's.
     */
    const market = await checkBacktestMarket(registry, {
      symbol, timeframe, startMs, commissionPct: settings.commissionPct, binanceDefault: DEFAULT_COMMISSION_PCT,
      feeds: feedNeeds(settings.strategyKey, params, timeframe) ?? [],
    });
    if (!market.ok) return reply.code(market.code).send({ error: market.error });
    symbol = market.symbol;

    let candles: Candle[];
    try {
      candles = await benchmarkCandles(registry, benchmark, interval, startMs, endMs,
        (msg) => req.log.info({ benchmark: benchmark.symbol }, msg));
    } catch (error) {
      if (error instanceof BacktestMarketError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }

    let discovered;
    try {
      discovered = discoverStressWindows(candles, config, Boolean(benchmark.market && benchmark.market.kind !== "crypto"));
    } catch (error) {
      if (error instanceof StressDiscoveryError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
    if (discovered.length === 0) {
      return reply.code(400).send({
        error: "no stress window was found in this benchmark period. Widen the period, "
          + "shorten the window, or reduce the separation.",
      });
    }

    // ACCT-A: each window is one backtest, with a backtest's cost bounds, for every account.
    for (const window of discovered) {
      const cost = runCostProblem(settings.strategyKey, params, symbol, timeframe, window.startMs, window.endMs)
        // CMP-10: what a computer's claim would refuse, refused now (as a backtest is, recheck N2).
        ?? (isHostedControlOnly()
          ? deviceRunCostProblem(settings.strategyKey, params, symbol, timeframe, window.startMs, window.endMs)
            ?? await noComputerCanHold(owner, settings.strategyKey, params, symbol, timeframe, window.startMs, window.endMs)
          : null);
      if (cost) return reply.code(400).send({ error: `A stress window: ${cost}` });
    }

    const initialCapital = settings.initialCapital ?? DEFAULT_INITIAL_CAPITAL;
    const commissionPct = market.commissionPct;
    const slippageTicks = settings.slippageTicks ?? DEFAULT_SLIPPAGE_TICKS;
    /*
     * The coordinator row is created FIRST, empty, so each child can carry its
     * id. Without it a stress window's run is indistinguishable from an
     * ordinary backtest, and the result page rendered its frozen-holdout split
     * over a slice of a hand-picked crash — the exact conflation the top of
     * `engine/stress.ts` forbids.
     */
    // Publish the coordinator and every child together. Until COMMIT, a
    // polling reader cannot settle an empty coordinator and the worker
    // cannot claim a child whose window linkage is not yet durable.
    const client = await pool.connect();
    const runQuery: typeof query = (text, values) => client.query(text, values);
    try {
      await client.query("BEGIN");
      // ACCT-A: its windows wait like the account's own backtests, under the same caps.
      const busy = await activeBacktestsProblem(runQuery, owner, discovered.length);
      if (busy) {
        await client.query("ROLLBACK");
        return reply.code(429).header("retry-after", "30").send({ error: busy });
      }
      const coordinator = await stressRepo.createStressRun({
        strategyId: strategy.id,
        configId: settings.configId ?? null,
        sourceBacktestId: settings.sourceBacktestId ?? null,
        symbol, timeframe, params,
        initialCapital, commissionPct, slippageTicks,
        benchmarkSymbol: benchmark.symbol,
        benchmarkInterval: interval,
        discovery: stressProvenance(benchmarkRecord(benchmark, interval), candles, config,
          benchmarkCoverage(candles, interval, startMs, endMs, benchmark)),
        windows: [],
        // OWNER17:CMP-07 / ACCT-A: the analysis's owner; every route below is scoped to it.
        ownerUserId: owner,
      }, runQuery);
      const windows: stressRepo.StressRunWindow[] = [];
      for (const window of discovered) {
        const run = await backtests.createBacktest({
          stressRunId: coordinator.id,
          strategyId: strategy.id,
          configId: settings.configId,
          symbol, timeframe,
          startTime: window.startMs,
          endTime: window.endMs,
          params,
          initialCapital, commissionPct, slippageTicks,
        }, runQuery);
        // ACCT-A: a window inherits its analysis's owner, written before COMMIT so no worker sees it unowned.
        await runQuery("UPDATE backtests SET owner_user_id = $2 WHERE id = $1", [run.id, owner]);
        // The window's measured `integrity` (span, missing bars, status) is
        // stored with it, so the result can say which windows crossed a gap.
        windows.push({ ...window, backtestId: run.id });
      }
      const created = await stressRepo.attachStressWindows(coordinator.id, windows, runQuery);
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
   * Previous runs, SETTLED. A coordinator's status is only ever moved by
   * `settleStressRun`, and only `GET /:id` called it — so the list kept
   * saying "Running" about runs whose every window had finished, until
   * someone happened to open each one.
   */
  app.get("/api/stress/runs", async (req) => {
    // X-11: an interrupted window settles its analysis instead of holding it open.
    await sweepStaleRuns();
    const rows = await stressRepo.listStressRuns(userIdOf(req));
    const settled = await Promise.all(rows.map((row) => stressRepo.settleStressRun(row)));
    const states = await jobStates(settled.flatMap((r) => r.windows.map((w) => w.backtestId)));
    return settled.map((run) => explainEnding(run, states));
  });

  /** A stress run, its windows, and whatever the worker has made of them. */
  app.get("/api/stress/runs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    // Not a uuid cannot name a row; asking Postgres anyway was a 500.
    if (!isUuid(id)) return reply.code(404).send({ error: "stress run not found" });
    await sweepStaleRuns();
    const found = await stressRepo.getOwnedStressRun(id, userIdOf(req));
    if (!found) return reply.code(404).send({ error: "stress run not found" });
    const run = await stressRepo.settleStressRun(found);
    const children = await stressRepo.stressRunBacktests(run);
    const states = await jobStates(run.windows.map((w) => w.backtestId));
    const targets = await Promise.all(
      run.windows.map((window) => tradedBuyAndHold(registry, run.symbol, run.timeframe, window)));
    return {
      ...explainEnding(run, states),
      results: run.windows.map((window, i) => {
        const child = children.get(window.backtestId);
        return {
          window,
          backtest: child ? withJobState(child, states) : null,
          target: targets[i] ?? null,
        };
      }),
      epistemicNote: STRESS_EPISTEMIC_NOTE,
    };
  });

  /**
   * The benchmark over the period discovery searched, thinned for a chart.
   *
   * Its own route rather than a field on `GET /:id`, which the page polls
   * while windows run: this is read once per opened run.
   */
  /**
   * X-11: stop every window of a stress analysis that has not finished.
   *
   * Queued windows end at once; running ones stop at the worker's next check.
   * Finished windows keep their results. The analysis settles from its
   * windows as before, so a partly finished one stays a partial report.
   */
  app.post("/api/stress/runs/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(404).send({ error: "stress run not found" });
    const found = await stressRepo.getOwnedStressRun(id, userIdOf(req));
    if (!found) return reply.code(404).send({ error: "stress run not found" });
    if (found.status !== "running") {
      return reply.code(409).send({ error: "This stress analysis has already ended, so there is nothing to cancel." });
    }
    let stopping = 0;
    for (const w of found.windows) {
      const outcome = await requestCancel(w.backtestId);
      if (outcome.outcome === "cancelled" || outcome.outcome === "cancelling") stopping += 1;
    }
    const run = await stressRepo.settleStressRun(found);
    const states = await jobStates(run.windows.map((w) => w.backtestId));
    return reply.code(run.status === "running" ? 202 : 200).send({ ...explainEnding(run, states), stopping });
  });

  /**
   * R20-03: delete one's own stress analysis once it has ended, with its
   * windows — as deleting a backtest (HVBO-4): 204 when gone; 404 for no such
   * analysis or another account's; 409, with the sentence, while it is still
   * waiting or running (cancel it first). A window is never deleted on its own.
   */
  app.delete("/api/stress/runs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(404).send({ error: "stress run not found" });
    await sweepStaleRuns();
    const found = await stressRepo.getOwnedStressRun(id, userIdOf(req));
    if (!found) return reply.code(404).send({ error: "stress run not found" });
    // Settle first, as a read does: an analysis whose windows have all ended is no longer running.
    const run = await stressRepo.settleStressRun(found);
    if (run.status === "running") {
      return reply.code(409).send({ error: "This stress analysis is still running. Cancel it first; it can be deleted once it has ended." });
    }
    if (await stressRepo.deleteOwnedStressRun(id, userIdOf(req))) return reply.code(204).send();
    return reply.code(409).send({ error: "This stress analysis is still finishing (a window has not stopped yet). Try again in a moment, once it shows as ended." });
  });

  app.get("/api/stress/runs/:id/benchmark", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(404).send({ error: "stress run not found" });
    const run = await stressRepo.getOwnedStressRun(id, userIdOf(req));
    if (!run) return reply.code(404).send({ error: "stress run not found" });
    const { benchmark, searched } = run.discovery;
    let candles: Candle[] = [];
    try {
      const resolved = /^instrument:v1:/i.test(benchmark.symbol) ? await resolveBenchmark(registry, benchmark.symbol) : null;
      candles = resolved?.market
        ? await benchmarkCandles(registry, resolved, benchmark.interval as Interval, searched.startMs, searched.endMs, () => {})
        : await candleRepo.getCandles(benchmark.symbol, benchmark.interval as Interval, { from: searched.startMs, to: searched.endMs });
    } catch (error) {
      if (!(error instanceof BacktestMarketError)) throw error;
      // The path is a drawing aid; a market that cannot be read now draws none.
    }
    return { symbol: benchmark.symbol, interval: benchmark.interval, path: benchmarkPath(candles) };
  });
}

/**
 * The analysis's ending in words, when its windows say more than its status.
 *
 * The coordinator settles to `error` with "Every stress window failed to run"
 * when no window produced a result. When the reason is that they were
 * cancelled or interrupted, that sentence is wrong; this says what happened.
 * Nothing is written back.
 */
function explainEnding<T extends stressRepo.StressRunRow>(run: T, states: Map<string, JobState>): T {
  if (run.status !== "error" || run.windows.length === 0) return run;
  const reasons = run.windows.map((w) => states.get(w.backtestId)?.endReason ?? null);
  if (reasons.every((r) => r === "cancelled")) {
    return { ...run, error: "Cancelled. No window had finished, so there is no result." };
  }
  if (reasons.every((r) => r === "cancelled" || r === "interrupted")) {
    return { ...run, error: "Interrupted: the worker stopped before any window finished. Run the analysis again." };
  }
  return run;
}

/**
 * Measured from the rows discovery actually searched, not from the store's
 * fetch decision: `ensureCandles` accepts a range with a 1 % interior hole,
 * and the provenance must say so.
 */
function benchmarkCoverage(
  candles: readonly Candle[], interval: Interval, startMs: number, endMs: number, benchmark?: BenchmarkResolution,
) {
  const measured = measureCandleCoverage((function* () { for (const c of candles) yield c.openTime; })(),
    interval, startMs, endMs, Date.now());
  /*
   * RESBT-02: a stock or FX benchmark closes; its bars were refused if one was
   * missing while the market traded, so the grid's "missing" slots are closed
   * nights, weekends and holidays, never gaps.
   */
  if (benchmark?.market && benchmark.market.kind !== "crypto") {
    return { ...measured, expectedBars: candles.length, presentBars: candles.length, leadingMissingBars: 0,
      interiorGaps: 0, interiorMissingBars: 0, firstGap: null, trailingMissingBars: 0, complete: candles.length > 0 };
  }
  return measured;
}

/** What discovery records about the benchmark (the resolved market itself stays out of the stored record). */
function benchmarkRecord(benchmark: BenchmarkResolution, interval: Interval) {
  const { market: _market, ...rest } = benchmark;
  return { ...rest, interval };
}

/**
 * The traded symbol's own buy-and-hold over one window.
 *
 * Two indexed reads — the first bar opening in the window and the last bar
 * CLOSING in it — rather than the window's every bar, because the page polls
 * this route while the windows run. Read from the store the window's
 * backtest loads from; it names no strategy and reads no result. Null until
 * the store holds the traded symbol's bars for the window.
 */
async function tradedBuyAndHold(
  registry: ProviderRegistry, symbol: string, timeframe: Interval, window: { startMs: number; endMs: number },
): Promise<TargetReturn | null> {
  const barMs = INTERVAL_MS[timeframe];
  /*
   * RESBT-02: a canonical market's bars come from the canonical candle
   * service (cached for crypto; remembered briefly for stocks), not the
   * Binance store. Null until it can be read.
   */
  if (/^instrument:v1:/i.test(symbol)) {
    try {
      const market = await resolveSpotMarket(registry, symbol);
      const { candles } = await readSpotFeed(registry, market,
        { interval: timeframe, fromMs: window.startMs, startMs: window.startMs, endMs: window.endMs });
      const first = candles.find((c) => c.openTime >= window.startMs);
      const last = [...candles].reverse().find((c) => c.closeTime <= window.endMs);
      return targetReturn(first, last, window, barMs);
    } catch (error) {
      if (error instanceof BacktestMarketError) return null;
      throw error;
    }
  }
  const [first] = await candleRepo.getCandles(symbol, timeframe,
    { from: window.startMs, to: window.endMs, limit: 1 });
  const [last] = await candleRepo.getCandles(symbol, timeframe,
    { to: window.endMs - barMs + 1, limit: 1 });
  return targetReturn(first, last, window, barMs);
}
