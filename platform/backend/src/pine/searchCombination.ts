/**
 * PINEOPT-01: one combination of a Pine settings search, run by the ordinary
 * backtest worker (`engine/worker.ts`) on the Pine worker thread, from the
 * backtest queue's own pool (OWNER17:CMP-02; `runPineInWorker(…, "queue")`).
 *
 * Nothing here is a second engine: the script runs in `runPineInWorker` with
 * the combination's inputs as `params`, on the bars, broker and strategy
 * properties `loadPineStrategyMarket` builds for `POST /api/pine/run` — so a
 * combination equals a direct run with the same inputs — and its windows are
 * scored inside the worker thread by the native engine's `computeSegments`.
 *
 * The source is the one the search FROZE at creation (`optimization_runs.
 * pine_source`), never the script's current text: an edit while the search
 * runs cannot mix two versions in one ranking.
 *
 * A busy pool is a wait, not a failure: the combination retries until a worker
 * is free, checking for a cancel between tries.
 */
import { createHash } from "node:crypto";
import { query } from "../db/pool";
import { assertHeavyWorkAllowed } from "../compute/executionMode";
import { belowOneUnitReason, type BacktestOutput, type ExecuteOptions, type ExecutionTruth } from "../engine/backtester";
import { MIN_SESSION_HOLDOUT_BARS } from "../engine/segments";
import { DEFAULT_HOLDOUT_FRACTION } from "../engine/holdout";
import { ACTIVE_CORRECTIONS, assertCorrectedEngine, correctionsFingerprint } from "../engine/corrections";
import { BacktestMarketError, classifyBacktestMarket, entryUnitOf, EQUITY_BACKTEST_ADJUSTMENT, resolveSpotMarket } from "../engine/marketSource";
import { providerRegistry } from "../market/providers";
import { datasetFingerprint, feedFingerprint } from "../optimizer/nativeInputs";
import type { BacktestMetrics, BacktestRow, EquityPoint, TradeRecord } from "../types/backtest";
import {
  PineBusyError, compilePineInWorker, envInt, pineOutcomeFailure, runPineInWorker,
} from "./runInWorker";
import type { StrategySettings } from "./strategy";
import { loadPineStrategyMarket, pineEngineFingerprint, pineFeeBasis, type PineStrategySettings } from "./strategyRun";

/** Wall clock for one combination's run; the editor's budget unless configured. */
/* OWNER17:CMP-02 review L4: a typo is the default, never NaN (which made every combination time out at once). */
export const PINE_SEARCH_TIME_BUDGET_MS = envInt("PINE_SEARCH_TIME_BUDGET_MS", 45_000, 1_000, 2 ** 31 - 1 - 2_000);
/** How long a combination waits for a free Pine worker before it gives up. */
export const PINE_SEARCH_BUSY_LIMIT_MS = 30 * 60_000;

export const PINE_ONLY_CANONICAL =
  "Pine strategy searches run on crypto spot markets off Binance, U.S. stocks and ETFs, and OANDA FX and metals. "
  + "Choose one of those markets.";

interface Parent {
  pine_source: string | null; pine_settings: PineStrategySettings | null;
  pine_script_id: string | null; pine_revision: string | null; pine_name: string | null;
}

type Log = (msg: string) => void;

/** How often a combination still waiting for a Pine worker says so in the log (review L5). */
export const PINE_BUSY_LOG_EVERY_MS = 60_000;

/**
 * `fn`, retried every second while the Pine pool is full. `log` throws once the
 * run is cancelled, and so does an aborted `signal` (the worker aborts it on the
 * same heartbeat), so a cancel still ends the wait within a retry. The wait is
 * logged when it starts, then once a minute, not on every retry (review L5).
 */
export async function whenPineWorkerFree<T>(fn: () => Promise<T>, log: Log,
  opts: { retryMs?: number; limitMs?: number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal;
    now?: () => number } = {}): Promise<T> {
  const now = opts.now ?? Date.now;
  const started = now();
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let loggedAt: number | null = null;
  for (;;) {
    try {
      const value = await fn();
      if (loggedAt !== null) log("a Pine worker is free; running");
      return value;
    } catch (err) {
      if (!(err instanceof PineBusyError)) throw err;
      const waited = now() - started;
      if (waited > (opts.limitMs ?? PINE_SEARCH_BUSY_LIMIT_MS)) {
        throw new Error("The Pine workers stayed busy for 30 minutes, so this setting was not run. Run the search again later.");
      }
      if (loggedAt === null) {
        log("waiting for a free Pine worker");
        loggedAt = now();
      } else if (now() - loggedAt >= PINE_BUSY_LOG_EVERY_MS) {
        log(`still waiting for a free Pine worker (${Math.round(waited / 60_000)} min)`);
        loggedAt = now();
      }
      if (opts.signal?.aborted) throw new Error("Cancelled while waiting for a free Pine worker.");
      await sleep(opts.retryMs ?? 1_000);
    }
  }
}

/**
 * OWNER17:CMP-10 — what a setting's result carries besides the Pine run's own
 * figures: the market, the script and the data it read. Plain JSON, so it can
 * wait on the row (`compute_envelope`) while one of the account's computers
 * runs the setting.
 */
export interface PineEnvelope {
  kind: "pine";
  symbol: string; timeframe: string; startMs: number; endMs: number;
  commissionPct: number; commissionStated: boolean;
  scriptId: string | null; revision: string | null; name: string | null; sourceSha256: string;
  pineEngineFingerprint: string;
  meta: Pick<import("./interpreter").PineMeta, "strategy">;
  market: {
    kind: string; canonicalId: string; assetClass: string; quoteAsset: string; sizing: unknown;
    providerId: string; venueId: string; venueLabel: string; providerLabel: string; providerSymbol: string;
    sessionMode: string; entryUnit: ReturnType<typeof entryUnitOf>;
  };
  chartSource: unknown;
  tickSize: number | undefined;
  spreadSummary: unknown;
  dataset: ReturnType<typeof datasetFingerprint>;
}

/** The Pine run request for one setting, as `runPineInWorker` takes it. */
export type PineSettingRequest = Parameters<typeof runPineInWorker>[0];

/**
 * OWNER17:CMP-10 — the database and provider half of a Pine search setting
 * (the CMP-02 seam, as `prepareNativeRun` is for a native run): the search's
 * frozen source, the market, the script's declaration pass with this
 * setting's inputs (the 2-second check the editor runs on save, on the
 * compile pool) and the bars. The strategy run itself is not done here.
 */
export async function preparePineCombination(
  row: BacktestRow, log: Log = () => {}, options: ExecuteOptions = {},
): Promise<{ request: PineSettingRequest; envelope: PineEnvelope }> {
  assertCorrectedEngine(ACTIVE_CORRECTIONS);
  if (!row.optimizationRunId || row.pineRevision == null) throw new Error("This row is not a Pine search combination.");
  const { rows } = await query<Parent>(
    `SELECT pine_source, pine_settings, pine_script_id, pine_revision::text AS pine_revision, pine_name
       FROM optimization_runs WHERE id = $1`, [row.optimizationRunId]);
  const parent = rows[0];
  if (!parent?.pine_source) throw new Error("This search no longer has its script's source. Start the search again.");
  const source = parent.pine_source;
  const settings = parent.pine_settings ?? {};
  const params = row.params as Record<string, number | string | boolean>;
  const startMs = new Date(row.startTime).getTime();
  const endMs = new Date(row.endTime).getTime();
  const signal = options.signal;

  const classified = classifyBacktestMarket(row.symbol);
  if (!classified.ok) throw new BacktestMarketError(classified.error);
  if (classified.market.kind !== "canonical") throw new BacktestMarketError(PINE_ONLY_CANONICAL);
  const registry = options.registry ?? providerRegistry;
  const market = await resolveSpotMarket(registry, row.symbol);

  // The declaration pass with THIS combination's inputs: `request.security` timeframes can depend on one.
  // CMP-10 review F3: on the research lane (one compile slot), so the editor's checks are never starved.
  const compiled = await whenPineWorkerFree(() => compilePineInWorker(source, params, signal, "research"), log, { signal });
  if (!compiled) throw new Error("cancelled");
  const first = compiled.errors[0];
  if (first) throw new Error(`The script stopped at line ${first.line}: ${first.message}`);
  if (compiled.meta.kind !== "strategy") throw new Error("This script has no trading rules (strategy()).");

  log(`reading ${market.venueLabel} ${market.providerSymbol} ${row.timeframe} through the canonical candle service`);
  const loaded = await loadPineStrategyMarket(registry, market, {
    interval: row.timeframe, startMs, endMs, securityTimeframes: compiled.meta.securityTimeframes,
    securitySymbols: compiled.meta.securitySymbols,
    settings, commissionPct: row.commissionPct, warmupFloorMs: options.warmupFloorMs, signal, nowMs: options.nowMs,
  });
  if (loaded.chartSource.warmupShortened) log(loaded.chartSource.warmupShortened.reason);
  for (const feed of new Set(Object.values(loaded.symbolFeeds))) if (feed.warmupNote) log(feed.warmupNote);
  const chartKey = `${row.symbol} ${row.timeframe}`;
  const request: PineSettingRequest = {
    source, bars: loaded.bars, startIdx: loaded.startIdx, endIdx: loaded.bars.length - 1, params,
    broker: loaded.broker, htf: loaded.htf, symbolFeeds: loaded.symbolFeeds, tickSize: loaded.tickSize, timezone: loaded.timezone,
    strategyOverrides: loaded.strategyOverrides, timeBudgetMs: PINE_SEARCH_TIME_BUDGET_MS,
    segments: {
      holdoutFraction: row.holdoutFraction ?? DEFAULT_HOLDOUT_FRACTION,
      minHoldoutBars: market.kind !== "crypto" ? MIN_SESSION_HOLDOUT_BARS : 0,
    },
  };
  const envelope: PineEnvelope = {
    kind: "pine", symbol: row.symbol, timeframe: row.timeframe, startMs, endMs,
    commissionPct: row.commissionPct, commissionStated: settings.commissionPct !== undefined,
    scriptId: parent.pine_script_id, revision: parent.pine_revision, name: parent.pine_name,
    sourceSha256: createHash("sha256").update(source).digest("hex"),
    pineEngineFingerprint: pineEngineFingerprint(),
    meta: { strategy: compiled.meta.strategy },
    market: {
      kind: market.kind, canonicalId: market.canonicalId, assetClass: market.instrument.identity.assetClass,
      quoteAsset: market.quoteAsset, sizing: market.sizing, providerId: market.providerId, venueId: market.venueId,
      venueLabel: market.venueLabel, providerLabel: market.providerLabel, providerSymbol: market.providerSymbol,
      sessionMode: market.session.mode, entryUnit: entryUnitOf(market),
    },
    chartSource: loaded.chartSource,
    tickSize: loaded.tickSize,
    spreadSummary: loaded.spread ? loaded.spread.summary : null,
    dataset: datasetFingerprint(
      { [chartKey]: feedFingerprint(loaded.candles) },
      { [chartKey]: feedFingerprint(loaded.candles.filter((c) => c.openTime >= startMs)) },
    ),
  };
  return { request, envelope };
}

/**
 * The setting's stored result from its envelope and the Pine run's figures —
 * the same for a run on this server and on one of the account's computers.
 */
export function assemblePineOutput(envelope: PineEnvelope, runFigures: Record<string, unknown>, log: Log = () => {}): BacktestOutput {
  const run = runFigures as {
    metrics?: BacktestMetrics; trades?: TradeRecord[]; equityCurve?: EquityPoint[];
    strategySettings?: StrategySettings; segments?: BacktestOutput["segments"];
    covered?: { startMs: number; endMs: number } | null; barsProcessed?: number;
    belowOneUnit?: { count: number; time: number; price: number; qty: number; unitCost: number; cashFree: number };
  };
  if (!run.metrics || !run.strategySettings || !run.segments) throw new Error("The Pine run returned no strategy result.");
  const applied = run.strategySettings;
  log(`done: ${run.metrics.totalTrades} trades, net ${run.metrics.netProfitPct.toFixed(2)}%`);
  const { market, startMs, endMs } = envelope;

  const executionTruth: ExecutionTruth = {
    requested: { startMs, endMs },
    covered: run.covered ?? null,
    barsProcessed: run.barsProcessed ?? 0,
    sizing: applied.qtyType === "percent_of_equity" ? { mode: "percent_of_equity", value: applied.qtyValue }
      : applied.qtyType === "fixed" ? { mode: "fixed_quantity", value: applied.qtyValue }
        : { mode: "fixed_cash", value: applied.qtyValue },
    fillTiming: applied.processOrdersOnClose ? "signal_bar_close" : "next_bar_open",
  };
  // UNITSKIP-01: entries whose order bought less than one whole share / ounce /
  // unit, on this setting's own result — and, when it took nothing, why.
  const below = run.belowOneUnit;
  if (below) {
    executionTruth.belowOneUnit = {
      count: below.count, unit: market.entryUnit, price: below.price, unitCost: below.unitCost,
      orderCash: below.price * below.qty, equity: below.cashFree, firstMs: below.time,
    };
    if (run.metrics.totalTrades === 0) executionTruth.noEntryReason = belowOneUnitReason(executionTruth.belowOneUnit);
  }
  return {
    metrics: run.metrics,
    equityCurve: run.equityCurve ?? [],
    trades: run.trades ?? [],
    openTrade: null,
    engine: correctionsFingerprint(ACTIVE_CORRECTIONS),
    provenance: {
      schemaVersion: "backtest-provenance.v1",
      engineVersion: "pine",
      engineFingerprint: correctionsFingerprint(ACTIVE_CORRECTIONS),
      pineEngineFingerprint: envelope.pineEngineFingerprint,
      pine: {
        scriptId: envelope.scriptId, revision: envelope.revision, name: envelope.name,
        sourceSha256: envelope.sourceSha256,
        /** The properties the run used: the user's, else the script's strategy(), else the platform's. */
        strategySettings: applied,
      },
      canonicalInstrument: market.canonicalId,
      assetClass: market.assetClass,
      accountCurrency: market.quoteAsset,
      sizing: market.sizing,
      providerId: market.providerId,
      feedId: `${market.providerId}:public-candles`,
      dataSource: {
        venueId: market.venueId, venueLabel: market.venueLabel, providerId: market.providerId,
        providerLabel: market.providerLabel, providerSymbol: market.providerSymbol,
        feed: `${market.providerLabel} public candles, through the platform candle cache`,
        feeds: [envelope.chartSource],
      },
      priceBasis: market.kind === "fx"
        ? { execution: "mid ± half the bid/ask spread", valuation: "mid" }
        : { execution: "last", valuation: "last" },
      sessionMode: market.sessionMode,
      adjustmentMode: market.kind === "equity" ? EQUITY_BACKTEST_ADJUSTMENT : "not_applicable",
      costs: {
        fee: pineFeeBasis(market.venueId, envelope.commissionPct, envelope.commissionStated, envelope.meta, applied),
        slippageTicks: applied.slippageTicks, tickSize: envelope.tickSize,
        ...(envelope.spreadSummary ? { spread: envelope.spreadSummary } : {}),
      },
      margin: { model: "cash", leverage: 1, position: "long_only" },
      dataCompleteness: market.kind === "crypto"
        ? "internal_gaps_rejected; short_folded_buckets_rejected; forming_bars_excluded"
        : "bars_missing_while_market_open_rejected; closed_sessions_not_gaps; forming_bars_excluded",
      dataset: envelope.dataset,
    } as BacktestOutput["provenance"],
    rejectedLegs: [],
    rejectedEntries: [],
    segments: run.segments,
    executionTruth,
  };
}

export async function executePineCombination(
  row: BacktestRow, log: Log = () => {}, options: ExecuteOptions = {},
): Promise<BacktestOutput> {
  // OWNER17:CMP-06: research; never on a hosted-control-only server.
  assertHeavyWorkAllowed("a Pine search setting");
  const { request, envelope } = await preparePineCombination(row, log, options);
  const signal = options.signal;
  log(`running the Pine strategy on ${row.symbol} ${row.timeframe}`);
  // OWNER17:CMP-02: on the backtest queue's own workers, never ahead of a chart's or the editor's run.
  const outcome = await whenPineWorkerFree(() => runPineInWorker(request, signal, "queue"), log, { signal });
  if (outcome.kind === "aborted") throw new Error("cancelled");
  const failure = pineOutcomeFailure(outcome);
  if (failure !== null || outcome.kind !== "ok") throw new Error(failure ?? "The script stopped with an error.");
  return assemblePineOutput(envelope, outcome.run, log);
}
