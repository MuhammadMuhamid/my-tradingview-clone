/**
 * Backtest orchestration: resolve params → ensure data (chart + every MTF/BTC
 * feed with warmup) → run the strategy bar loop → persist trades/metrics.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { BacktestRow } from "../types/backtest";
import type { StrategyParams } from "../types/strategy";
import * as candleRepo from "../repositories/candles";
import * as symbolRepo from "../repositories/symbols";
import { registerInstrument } from "../data/instrumentRegistration";
import * as strategyRepo from "../repositories/strategies";
import { ensureCandles, syncExchangeFilters } from "../data/binanceRest";
import { assertNoInternalCandleGaps } from "../data/candleSeries";
import { DEFAULT_MERGE_CONVENTION, FeedStore, subBarsFor, toBars, type Bars } from "./mtf";
import { oneUnitAdvice, type EntryUnit, type RejectedEntry } from "./broker";
import { computeMetrics, downsampleEquity, entryFigures, toTradeRecords } from "./metrics";
import type { WindowSplit } from "./holdout";
import { MIN_SESSION_HOLDOUT_BARS, computeSegments } from "./segments";
import { datasetFingerprint, feedFingerprint, type FeedFingerprint } from "../optimizer/nativeInputs";
import { ACTIVE_CORRECTIONS, assertCorrectedEngine, correctionsFingerprint, describeCorrections } from "./corrections";
import { maRrV9Module } from "./strategies/ma_rr_v9";
import { srTrendV10Module } from "./strategies/srtrend_v10";
import { mtfLeanModule } from "./strategies/mtf_lean";
import { msbStModule } from "./strategies/msb_st";
import { msbSrModule } from "./strategies/msb_sr";
import type { TradeRecord, BacktestMetrics, EquityPoint, OpenTrade } from "../types/backtest";
import { resolutionMs } from "../data/resolution";
import { INTERVAL_MS, type Interval } from "../types/market";
import { canonicalInstrumentId } from "../market/model";
import type { ProviderRegistry } from "../market/registry";
import { providerRegistry } from "../market/providers";
import {
  BacktestMarketError, classifyBacktestMarket, entryUnitOf, EQUITY_BACKTEST_ADJUSTMENT, feeBasis, readHalfSpreads, readSpotFeed, resolveSpotMarket, usEquityTick,
  type ResolvedSpotMarket, type SpotFeedSource, type SpreadSummary,
} from "./marketSource";
import { ProviderNetworkError, isTransientNetworkError } from "../market/retry";

/*
 * BE-19: `mtf_lean` was absent from this registry, so the strategy actually
 * deployed with real money had no in-platform backtest path at all — and
 * BE-01/BE-02 therefore could not be checked through the supported route. Its
 * `warmupMs` signature was the blocker; it now matches the others.
 */
const MODULES: Record<string, unknown> = {
  [maRrV9Module.key]: maRrV9Module,
  [srTrendV10Module.key]: srTrendV10Module,
  [mtfLeanModule.key]: mtfLeanModule,
  [msbStModule.key]: msbStModule,
  [msbSrModule.key]: msbSrModule,
};

/**
 * The parameters a registered strategy runs with when a request sends none,
 * or null for a key this engine does not run. Read by the request checks: the
 * research form sends no order size, so the strategy's default is the one a
 * run would spend.
 */
export function engineDefaultParams(key: string): StrategyParams | null {
  const module = MODULES[key] as { defaultParams?: StrategyParams } | undefined;
  return module?.defaultParams ?? null;
}

/** One feed a run loads, and how many candles that is over the range plus its warm-up. */
export interface FeedBarCost { symbol: string; interval: Interval; bars: number }

/**
 * RES-01 (review F1): what one run of `strategyKey` with `rawParams` actually
 * loads — EVERY required feed (the 1m feed of a moving-average filter
 * included), each over the range plus its own warm-up — exactly as
 * `executeBacktest` sizes it below. Null for a key this engine does not run.
 * A cap on chart bars alone let a 1d search walk millions of 1m candles.
 */
export function feedBarCosts(
  strategyKey: string, rawParams: StrategyParams, symbol: string, timeframe: Interval, startMs: number, endMs: number,
): FeedBarCost[] | null {
  const module = MODULES[strategyKey] as typeof maRrV9Module | undefined;
  if (!module) return null;
  const params = module.resolveParams(rawParams);
  return module.requiredFeeds(params, timeframe).map((need) => ({
    symbol: need.symbol ?? symbol,
    interval: need.interval,
    bars: Math.floor((endMs - startMs + module.warmupMs(need)) / INTERVAL_MS[need.interval]) + 1,
  }));
}

/**
 * OWNER17:BT-01: a market refusal on a feed the strategy's settings read says
 * which settings read it, and how far before the start, so the reader can
 * change the setting rather than guess at another date range. Only refusals
 * (BacktestMarketError) are annotated; the refusal itself is unchanged.
 */
export function withFeedUses(e: unknown, need: { interval: Interval; warmupBars: number; uses?: string[] },
  chartTimeframe: Interval): unknown {
  if (!(e instanceof BacktestMarketError)) return e;
  const said = feedUsesSentence(need, chartTimeframe);
  return said === "" ? e : new BacktestMarketError(`${e.message}${said}`, e.statusCode);
}

/** " These 1h bars are the strategy's input for MA 3, with 415 bars of warm-up before the start. …" or "". */
export function feedUsesSentence(need: { interval: Interval; warmupBars: number; uses?: string[] },
  chartTimeframe: Interval): string {
  if (!need.uses || need.uses.length === 0) return "";
  const settings = need.uses.filter((u) => u !== "the chart");
  // The chart's own bars are read whatever the settings say; only a feed no
  // more than settings read can be avoided by changing them (review LOW).
  const chartToo = need.uses.includes("the chart") || need.interval === chartTimeframe;
  const readers = [chartToo ? "the chart itself" : "", settings.length > 0 ? settings.join(", ") : ""]
    .filter(Boolean).join(" and ");
  const hint = chartToo || settings.length === 0 ? ""
    : ` Changing the timeframe of ${settings.length === 1 ? "that setting" : "those settings"}, or turning ${settings.length === 1 ? "it" : "them"} off, avoids this read.`;
  return ` These ${need.interval} bars are read for ${readers}, `
    + `with ${need.warmupBars.toLocaleString("en-US")} bars of warm-up before the start.${hint}`;
}

/**
 * RESBT-01: the feeds one run of `strategyKey` reads, `symbol` null for the
 * chart's own market — so a request on a non-Binance market can be refused,
 * before it is queued, when a setting names a second (Binance) market or a
 * timeframe the venue cannot build. Null for a key this engine does not run.
 */
export function feedNeeds(
  strategyKey: string, rawParams: StrategyParams, timeframe: Interval,
): { symbol: string | null; interval: Interval }[] | null {
  const module = MODULES[strategyKey] as typeof maRrV9Module | undefined;
  if (!module) return null;
  return module.requiredFeeds(module.resolveParams(rawParams), timeframe)
    .map((need) => ({ symbol: need.symbol, interval: need.interval }));
}

/** The engine generation every new native result is stamped with. */
export const NATIVE_ENGINE_VERSION = "v2-corrected";

let nativeFingerprint: string | undefined;

/** Identify the shipped engine code and the runtime choices that affect a search. */
export function nativeEngineFingerprint(): string {
  if (nativeFingerprint) return nativeFingerprint;
  const hash = createHash("sha256").update(JSON.stringify([NATIVE_ENGINE_VERSION, correctionsFingerprint(), DEFAULT_MERGE_CONVENTION]));
  const extension = extname(__filename);
  function addEngineFiles(dir: string): void {
    for (const entry of readdirSync(join(__dirname, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const relativePath = join(dir, entry.name);
      if (entry.isDirectory()) addEngineFiles(relativePath);
      else if (entry.isFile() && extname(entry.name) === extension && !entry.name.endsWith(".d.ts")) {
        hash.update(relativePath).update("\0").update(readFileSync(join(__dirname, relativePath))).update("\0");
      }
    }
  }
  addEngineFiles("");
  nativeFingerprint = `native:${hash.digest("hex")}`;
  return nativeFingerprint;
}

export interface BacktestOutput {
  metrics: BacktestMetrics;
  equityCurve: EquityPoint[];
  trades: TradeRecord[];
  /** Position still running when the window ended, or null. */
  openTrade: OpenTrade | null;
  /**
   * Which engine produced this result.
   *
   * A stored number that does not say which engine produced it is exactly how
   * the cost-model confusion in `X-09` became unresolvable, so every result
   * carries its correction set.
   */
  engine: string;
  /** Full market/data/methodology meaning for every new corrected result. */
  provenance: Record<string, unknown>;
  /** Exit legs the exchange filters refused, when `exchangeFilters` is on. */
  rejectedLegs: { bar: number; id: string; qty: number; reason: string }[];
  /** Entries the account could not pay for, when `affordableEntries` is on. */
  rejectedEntries: RejectedEntry[];
  /** IS / OOS / frozen-holdout scores, or why this run cannot honestly split. */
  segments: BacktestSegments;
  /** What actually ran, as against what was asked for. */
  executionTruth: ExecutionTruth;
}

/**
 * The three windows of one run, scored separately.
 *
 * `splitWindows` and `computeSegmentMetrics` have been in this engine, tested,
 * since the holdout work — with no production caller, so no surface could show
 * a user where their development data ended and their validation data began. A
 * run is one contiguous simulation either way; what this adds is the honest
 * division of it, and the refusal to pretend to one where it would mean
 * nothing.
 *
 * The holdout is FROZEN: it is reported and never selected on. That is a
 * property of how it is used, not of this record, and it is why the record
 * names it rather than calling it a second out-of-sample.
 */
export type BacktestSegments =
  | {
      available: true;
      /** The window each segment covers, so the dates are never inferred. */
      split: WindowSplit;
      inSample: BacktestMetrics;
      outOfSample: BacktestMetrics;
      holdout: BacktestMetrics;
      holdoutFraction: number;
      /**
       * Review L3: bars simulated in each window. The split is by calendar
       * time, and on a market that closes a window's share of the bars can be
       * much smaller than its share of the dates.
       */
      bars?: { inSample: number; outOfSample: number; holdout: number };
      /**
       * PINEXS-01: "proportional" when a percent-of-equity run's windows were
       * each scaled to the starting capital (every amount × capital ÷ the
       * equity the window opened with). Absent: the windows were rebased by
       * subtraction, which is right for a fixed cash order size.
       */
      rebase?: "proportional";
    }
  | { available: false; reason: string };

/** What actually ran — the answer to "is this number about the window I asked for?" */
export interface ExecutionTruth {
  requested: { startMs: number; endMs: number };
  /** The window the simulated bars actually spanned, which may be narrower. */
  covered: { startMs: number; endMs: number } | null;
  barsProcessed: number;
  /**
   * Fixed cash, or a percentage of equity that compounds. The two are not
   * comparable and two product surfaces defaulted to different ones.
   */
  sizing: { mode: "fixed_cash" | "percent_of_equity" | "fixed_quantity"; value: number };
  /**
   * When an entry fills. `next_bar_open` is the default; `signal_bar_close` is
   * TradingView's `process_orders_on_close` and assumes zero latency — one
   * shipped strategy defaults to each, which made cross-strategy comparison on
   * one chart quietly not like-for-like.
   */
  fillTiming: "next_bar_open" | "signal_bar_close";
  /**
   * Why this configuration could take no trade, when that is a property of the
   * configuration rather than of the market.
   *
   * A run reporting "0 trades" is ambiguous in the worst way: a strategy whose
   * entry conditions can never be met looks exactly like one that was given a
   * fair chance and declined. Only set when the strategy itself can say so, and
   * only when the run did in fact take nothing.
   */
  noEntryReason?: string;
  /**
   * Entries the broker skipped because each would have spent more than the
   * account held (`affordableEntries`). Absent when none was.
   *
   * Without it a run that ran out of money reads like a strategy that grew
   * quieter: the count of entries the market offered and the account could
   * not pay for is the difference, and it is this run's to state.
   */
  skippedEntries?: {
    count: number;
    /** Quote the first skipped entry would have spent. */
    cash: number;
    /** What the account held at the first skipped entry. */
    equity: number;
    /** When the first one would have filled. */
    firstMs: number;
  };
  /**
   * UNITSKIP-01: entries skipped because the order size bought less than one
   * whole share / ounce / unit of a whole-unit market (`entryQtyStep`) — the
   * account could pay for the order, the order could not buy one step. Kept
   * apart from `skippedEntries`, whose reason ("the account held less") is a
   * different one. Absent when none was.
   */
  belowOneUnit?: {
    count: number;
    unit: EntryUnit;
    /** The first skipped entry's fill price. */
    price: number;
    /** One step at that price, fees included: the smallest order that buys one. */
    unitCost: number;
    /** The order's cash at the first one. */
    orderCash: number;
    /** What the account held then. */
    equity: number;
    firstMs: number;
  };
}

/** A quote amount for a sentence: whole units from 100 up, cents below. */
function fmtCash(n: number): string {
  return Math.abs(n) >= 100 ? Math.round(n).toLocaleString("en-US") : n.toFixed(2);
}

/** The broker's unaffordable entries as the run records them, or null when none was. */
export function skippedEntriesTruth(
  rejected: readonly RejectedEntry[],
): ExecutionTruth["skippedEntries"] | null {
  const unaffordable = rejected.filter((r) => !r.belowOneUnit);
  const first = unaffordable[0];
  if (!first) return null;
  return { count: unaffordable.length, cash: first.cash, equity: first.equity, firstMs: first.time };
}

/** UNITSKIP-01: the entries that bought less than one whole step, or null when none did. */
export function belowOneUnitTruth(
  rejected: readonly RejectedEntry[], unit: EntryUnit,
): ExecutionTruth["belowOneUnit"] | null {
  const below = rejected.filter((r) => r.belowOneUnit);
  const first = below[0];
  if (!first?.belowOneUnit) return null;
  return {
    count: below.length, unit, price: first.belowOneUnit.price, unitCost: first.cash,
    orderCash: first.belowOneUnit.orderCash, equity: first.equity, firstMs: first.time,
  };
}

/**
 * Why a run whose every entry was unaffordable took no trade, as a sentence.
 * `sole` false: other entries were skipped for another reason, so not "all".
 */
export function allEntriesSkippedReason(s: NonNullable<ExecutionTruth["skippedEntries"]>, sole = true): string {
  return `${sole ? "Every entry" : `${s.count} ${s.count === 1 ? "entry" : "entries"}`} would have spent ${fmtCash(s.cash)} while the account held `
    + `${fmtCash(s.equity)}. A spot account has no margin, so ${sole ? "all " : ""}${s.count} `
    + `${s.count === 1 ? "entry was" : "entries were"} skipped.`;
}

/**
 * UNITSKIP-01: why entries below one whole step were skipped, as sentences —
 * the order size, not the account, was too small — and the order size that
 * would buy one. `sole` false: other entries were skipped for another reason.
 */
export function belowOneUnitReason(b: NonNullable<ExecutionTruth["belowOneUnit"]>, sole = true): string {
  const n = `${sole && b.count > 1 ? "all " : ""}${b.count} ${b.count === 1 ? "entry was" : "entries were"}`;
  return `An order of ${fmtCash(b.orderCash)} buys less than one whole ${b.unit} at ${fmtCash(b.price)}, and this `
    + `market trades in whole ${b.unit}s only, so ${n} skipped. ${oneUnitAdvice(b.unit, b.unitCost, b.equity)}`;
}

/** A loaded feed's bars as candles (for the price-dependent equity tick). */
function candlesOf(bars: Bars): { low: number }[] {
  return bars.low.map((low) => ({ low }));
}

/** The finest already-loaded feed strictly below `chartTf`, or null. */
function finestLoadedFeedBelow(
  feeds: FeedStore,
  symbol: string,
  chartTf: Interval,
  needs: readonly { symbol: string | null; interval: Interval }[]
): Bars | null {
  const chartMs = INTERVAL_MS[chartTf];
  let best: Bars | null = null;
  for (const need of needs) {
    if (need.symbol !== null && need.symbol !== symbol) continue;
    if (INTERVAL_MS[need.interval] >= chartMs) continue;
    if (!feeds.has(symbol, need.interval)) continue;
    const bars = feeds.get(symbol, need.interval);
    if (best === null || INTERVAL_MS[need.interval] < resolutionMs(best.interval)) best = bars;
  }
  return best;
}

/**
 * `signal` (RESBT-01) aborts an in-flight provider download when the run is
 * cancelled; `registry` is injectable so tests read recorded fixtures through
 * the real adapter, registry and candle cache.
 */
export interface ExecuteOptions {
  signal?: AbortSignal; registry?: ProviderRegistry; nowMs?: number;
  /** A search combination's warm-up start per interval, fixed at search creation (review F1). */
  warmupFloorMs?: Record<string, number>;
}

export async function executeBacktest(
  row: BacktestRow,
  log: (msg: string) => void = () => {},
  options: ExecuteOptions = {},
): Promise<BacktestOutput> {
  // Legacy and partially corrected variants remain reproducible in focused
  // pure tests, but production backtests/optimizers may only create corrected
  // results. Existing rows retain their original fingerprint unchanged.
  assertCorrectedEngine(ACTIVE_CORRECTIONS);
  // A Pine search combination runs on the Pine pool (`pine/searchCombination.ts`), never here.
  if (row.strategyId === null) throw new Error("This row is a Pine search combination; the native engine does not run it.");
  const strategy = await strategyRepo.getStrategyById(row.strategyId);
  if (!strategy) throw new Error(`strategy id ${row.strategyId} not found`);
  // Strategy modules share the same runtime contract but have distinct resolved
  // parameter types; keep dispatch dynamic at this registry boundary.
  const module = MODULES[strategy.key] as typeof maRrV9Module;
  if (!module) throw new Error(`no engine module registered for strategy '${strategy.key}'`);

  const params = module.resolveParams(row.params);
  const startMs = new Date(row.startTime).getTime();
  const endMs = new Date(row.endTime).getTime();

  /*
   * RESBT-01: a Binance Spot ticker keeps the store path below, unchanged.
   * Any other crypto spot market is read through the canonical candle
   * service (`engine/marketSource.ts`); anything else is refused here too,
   * before a read, in case a row reached the queue without the route checks.
   */
  const classified = classifyBacktestMarket(row.symbol);
  if (!classified.ok) throw new BacktestMarketError(classified.error);
  const registry = options.registry ?? providerRegistry;
  const spot: ResolvedSpotMarket | null = classified.market.kind === "canonical"
    ? await resolveSpotMarket(registry, row.symbol)
    : null;
  const feedSources: SpotFeedSource[] = [];

  // Tick size (Pine syminfo.mintick) — required for slippage.
  let tickSize: number;
  let qtyStep: number;
  let minNotional: number;
  let binanceInfo: { baseAsset: string; quoteAsset: string } | null = null;
  if (spot) {
    // The venue's own published tick, lot and minimum — never Binance's.
    ({ tickSize, qtyStep, minNotional } = spot);
  } else {
    let symbolInfo = await symbolRepo.getSymbol(row.symbol);
    if (!symbolInfo) throw new Error(`unknown symbol ${row.symbol}`);
    if (!symbolInfo.priceTick) {
      log(`syncing exchange filters for ${row.symbol}`);
      await syncExchangeFilters([row.symbol]);
      symbolInfo = await symbolRepo.getSymbol(row.symbol);
    }
    const tick = symbolInfo?.priceTick;
    if (!tick || tick <= 0) {
      throw new Error(`no tick size available for ${row.symbol}`);
    }
    if (!symbolInfo) throw new Error(`symbol ${row.symbol} disappeared while syncing filters`);
    tickSize = tick;
    qtyStep = symbolInfo.qtyStep ?? 0;
    minNotional = symbolInfo.minNotional ?? 0;
    binanceInfo = symbolInfo;
  }

  // Data: every required (symbol, interval) feed, warmup included.
  const needs = module.requiredFeeds(params, row.timeframe);
  if (spot) {
    const other = needs.find((need) => need.symbol !== null && need.symbol !== row.symbol);
    if (other) {
      // Never substituted: the setting names another market (ma_rr_v9's BTC
      // filter reads Binance BTCUSDT). Reading Coinbase BTC-USD in its place
      // would be a different strategy; reading Binance is what fails here.
      throw new BacktestMarketError(`These settings also read ${other.symbol} on Binance (the BTC filter). `
        + `On ${spot.venueLabel} markets, turn the BTC filter off or run on a Binance pair.`);
    }
  }
  // BE-19: `mtf_lean` sizes its warmup per feed like the others now, so this
  // loop is uniform across the registry.
  const feeds = new FeedStore();
  // RES-01: a fingerprint of exactly the closed candles simulated, per feed,
  // so a stored result says which data it was computed on.
  const datasetFeeds: Record<string, FeedFingerprint> = {};
  // Review F4: the same per feed, over the simulated range only. Warm-up
  // depends on the settings (a longer MA loads more history before the
  // start), so it must not make two combinations look like different data.
  const windowFeeds: Record<string, FeedFingerprint> = {};
  for (const need of needs) {
    const symbol = need.symbol ?? row.symbol;
    if (need.symbol) {
      // e.g. BTCUSDT for the BTC filter on a coin that isn't tracked yet. The
      // assets come from the venue's own metadata; a pair with no row cannot
      // be registered while the directory is unreachable (503, nothing
      // guessed), while an already-registered one keeps working. See
      // `data/instrumentRegistration`.
      await registerInstrument(need.symbol, log);
    }
    const from = startMs - module.warmupMs(need);
    let candles;
    if (spot) {
      // Checked before every feed, so a cancel stops between downloads too.
      log(`reading ${spot.venueLabel} ${spot.providerSymbol} ${need.interval} through the canonical candle service`);
      const read = await readSpotFeed(registry, spot, {
        interval: need.interval, fromMs: from, startMs, endMs, signal: options.signal, nowMs: options.nowMs,
        warmupFloorMs: options.warmupFloorMs?.[need.interval],
        // Review H1: stocks and FX count the warm-up in bars, not calendar time.
        warmupBars: need.warmupBars,
      }).catch((e: unknown) => {
        // OWNER17:BT-02: a provider that stopped answering is said in words,
        // not as undici's bare "fetch failed"; nothing about the settings is wrong.
        if (!options.signal?.aborted && (e instanceof ProviderNetworkError || isTransientNetworkError(e))) {
          throw new Error(`${spot.providerLabel} stopped answering while this run read ${spot.providerSymbol} `
            + `${need.interval} history (${e instanceof ProviderNetworkError ? e.message : "network error"}). `
            + `Nothing was wrong with the settings; run it again.${feedUsesSentence(need, row.timeframe)}`);
        }
        throw withFeedUses(e, need, row.timeframe);
      });
      candles = read.candles;
      feedSources.push(read.source);
      if (read.source.warmupShortened) log(read.source.warmupShortened.reason);
      if (read.source.droppedLeadingBucket) log(read.source.droppedLeadingBucket.reason);
      if (read.source.noTradeBars) log(read.source.noTradeBars.note);
      if (candles.length === 0) {
        throw new BacktestMarketError(`${spot.venueLabel} returned no ${need.interval} bars for ${spot.providerSymbol} in this range.`);
      }
    } else {
      await ensureCandles(symbol, need.interval, from, endMs, log);
      candles = await candleRepo.getCandles(symbol, need.interval, { from, to: endMs });
      if (candles.length === 0) throw new Error(`no ${need.interval} data for ${symbol}`);
    }
    // Boundaries may be partial because a pair was newly listed or the cache
    // begins inside the requested warmup. A hole between two present candles
    // is never partial coverage: toBars would compress it into one bar step.
    // RESBT-02: stocks and FX close; `readSpotFeed` has already refused a
    // missing bar while their market was open, and a closed night is no gap.
    if (!spot || spot.kind === "crypto") assertNoInternalCandleGaps(candles, need.interval, `${symbol} ${need.interval}`);
    datasetFeeds[`${symbol} ${need.interval}`] = feedFingerprint(candles);
    if (row.optimizationRunId) {
      windowFeeds[`${symbol} ${need.interval}`] = feedFingerprint(candles.filter((c) => c.openTime >= startMs));
    }
    feeds.set(toBars(candles));
  }

  /*
   * RESBT-02: a U.S. stock's tick follows its price ($0.0001 below $1), and
   * OANDA's bars are mids, so each fill is charged half the spread OANDA
   * published at that bar.
   */
  if (spot?.tickFromPrice) tickSize = usEquityTick(feeds.has(row.symbol, row.timeframe)
    ? candlesOf(feeds.get(row.symbol, row.timeframe)) : []);
  let spread: { table: { times: number[]; values: number[] }; summary: SpreadSummary } | null = null;
  if (spot?.kind === "fx") {
    log(`reading ${spot.venueLabel} ${spot.providerSymbol} bid and ask for the spread`);
    spread = await readHalfSpreads(registry, spot, {
      interval: row.timeframe, startMs, endMs, nowMs: options.nowMs, signal: options.signal,
    });
  }

  log(`running ${strategy.key} on ${row.symbol} ${row.timeframe}`);
  /**
   * The finest loaded feed below the chart timeframe, if any. Chosen rather
   * than fetched: adding a feed the strategy did not ask for would change what
   * `ensureCandles` downloads, and a magnifier is a refinement of an existing
   * run, not a new data dependency.
   */
  const magnifierFeed = ACTIVE_CORRECTIONS.barMagnifier
    ? finestLoadedFeedBelow(feeds, row.symbol, row.timeframe, needs)
    : null;
  if (ACTIVE_CORRECTIONS.barMagnifier) {
    log(magnifierFeed
      ? `bar magnifier: resolving intrabar order with the ${magnifierFeed.interval} feed`
      : "bar magnifier is ON but no feed finer than the chart is loaded — "
        + "intrabar order falls back to the open/close heuristic");
  }

  const result = module.runBars(feeds, row.symbol, row.timeframe, params, {
    initialCapital: row.initialCapital,
    commissionPct: row.commissionPct,
    slippageTicks: row.slippageTicks,
    tickSize,
    qtyCash: Number(params.qty_cash),
    qtyPctEquity: Number(params.qty_pct_equity ?? 0),
    // BE-07: the exchange filters are already stored on the symbol row and were
    // read by nothing. They apply only when `exchangeFilters` is on.
    qtyStep,
    minNotional,
    fillOnBarClose: Boolean(params.fill_bar_close ?? false),
    ...(spot && spot.sizing.entryQtyStep > 0 ? { entryQtyStep: spot.sizing.entryQtyStep } : {}),
    ...(spread ? { halfSpread: spread.table } : {}),
    /*
     * Bar magnifier: when the correction is on AND a finer feed than the chart
     * happens to be loaded (several strategies already request a 1m or 5m
     * feed), the broker walks the actual sub-bar path instead of guessing
     * which of a stop and a target filled first. With no finer feed this is
     * undefined and the behaviour is unchanged.
     */
    ...(magnifierFeed
      ? { magnifier: (chartBars: Bars, i: number) => subBarsFor(chartBars, magnifierFeed, i) }
      : {}),
  }, { startMs, endMs });

  const metrics = computeMetrics(
    result.broker.closed,
    result.equityCurve,
    row.initialCapital,
    result.broker.commissionPaid,
    ACTIVE_CORRECTIONS
  );
  /*
   * The headline's trade figures per ENTRY, beside the leg-based ones.
   *
   * The windows below have always been scored per entry and the headline per
   * exit leg, so a result page set 242 "trades" at a leg win rate above
   * windows of 60 / 128 / 20 entries. `winRatePct` keeps its leg meaning —
   * selection reads it — and the entry population is added under its own
   * names, so the page can show one denominator everywhere and say which.
   */
  Object.assign(metrics, entryFigures(result.broker.closed));
  const trades = toTradeRecords(result.broker.closed);

  /*
   * ── What actually ran, and how it divides ────────────────────────────────
   *
   * Boundary coverage is legitimately partial — `ensureCandles` above permits
   * a window that begins inside the requested one because the pair was listed
   * later or the cache starts further in — and `barsProcessed` was computed by
   * every strategy and thrown away here. So a result could report a confident
   * figure over a window a third of which had no data, printed against the
   * REQUESTED dates. It reports the covered window now, beside the requested
   * one, and never instead of it.
   */
  const qtyPctEquity = Number(params.qty_pct_equity ?? 0);
  const coveredCurve = result.equityCurve;
  const covered = coveredCurve.length > 0
    ? { startMs: coveredCurve[0]!.t, endMs: coveredCurve[coveredCurve.length - 1]!.t }
    : null;
  const executionTruth: ExecutionTruth = {
    requested: { startMs, endMs },
    covered,
    barsProcessed: result.barsProcessed,
    sizing: qtyPctEquity > 0
      ? { mode: "percent_of_equity", value: qtyPctEquity }
      : { mode: "fixed_cash", value: Number(params.qty_cash) },
    fillTiming: params.fill_bar_close ? "signal_bar_close" : "next_bar_open",
  };
  /*
   * Asked only when the run took nothing, so a strategy that traded is never
   * second-guessed, and only of a module that can answer — the others simply
   * do not implement it and say nothing rather than guessing.
   */
  const rejectedEntries = (result.broker as { rejectedEntries?: RejectedEntry[] })
    .rejectedEntries ?? [];
  const skipped = skippedEntriesTruth(rejectedEntries);
  if (skipped) executionTruth.skippedEntries = skipped;
  const belowOneUnit = belowOneUnitTruth(rejectedEntries, spot ? entryUnitOf(spot) : "unit");
  if (belowOneUnit) executionTruth.belowOneUnit = belowOneUnit;
  if (metrics.totalTrades === 0) {
    const explain = (module as { explainNoEntries?: (p: StrategyParams) => string | null })
      .explainNoEntries;
    const reason = explain ? explain(row.params) : null;
    if (reason) executionTruth.noEntryReason = reason;
    // C-01: an account too small for its own order size is a structural zero
    // as much as an entry condition that can never be met — the strategy
    // signalled and the account could not pay. Said in the same place, so the
    // stress table and the result page both carry it.
    // UNITSKIP-01: an order below one whole share / ounce / unit is the order
    // size's fault, not the account's, and is said as such.
    else if (skipped || belowOneUnit) {
      executionTruth.noEntryReason = [
        belowOneUnit ? belowOneUnitReason(belowOneUnit, !skipped) : null,
        skipped ? allEntriesSkippedReason(skipped, !belowOneUnit) : null,
      ].filter(Boolean).join(" ");
    }
  }

  /*
   * The split is taken over the window that was SIMULATED, not the one that
   * was asked for: carving a holdout out of dates the run never reached would
   * hand back three windows two of which are empty.
   *
   * It is refused rather than approximated when the run compounds.
   * `computeSegmentMetrics` throws on that by design — under
   * percent-of-equity sizing a later segment's outcomes depend on how the
   * earlier one performed, so rebasing each segment to the initial capital
   * produces a number with no interpretation. Saying so is the honest result;
   * a plausible-looking number would be the dishonest one.
   */
  const segments = computeSegments(
    covered, result.broker.closed, result.equityCurve,
    row.initialCapital, qtyPctEquity, row.holdoutFraction,
    spot && spot.kind !== "crypto" ? MIN_SESSION_HOLDOUT_BARS : 0,
  );

  // A position still open at the end of the window: report it as a running
  // trade rather than dropping it. Metrics stay closed-trades-only.
  const broker = result.broker;
  let openTrade: OpenTrade | null = null;
  if (broker.positionQty > 0) {
    const chart = feeds.get(row.symbol, row.timeframe);
    let last = chart.length - 1;
    while (last > 0 && chart.time[last]! > endMs) last--;
    const lastPrice = chart.close[last] ?? broker.avgPrice;
    const lastTime = chart.time[last] ?? broker.entryTime;
    // Working legs are the OCO pair the strategy last issued for this position.
    const leg = broker.workingLegs[0];
    const unrealizedPnl = (lastPrice - broker.avgPrice) * broker.positionQty;
    openTrade = {
      entryTime: broker.entryTime,
      entryPrice: broker.avgPrice,
      qty: broker.positionQty,
      stop: leg && Number.isFinite(leg.stop) ? leg.stop : null,
      target: leg && Number.isFinite(leg.limit) ? leg.limit : null,
      lastPrice,
      lastTime,
      unrealizedPnl,
      unrealizedPnlPct: broker.avgPrice !== 0
        ? ((lastPrice - broker.avgPrice) / broker.avgPrice) * 100 : 0,
      barsHeld: Math.max(0, last - broker.entryBar),
    };
    metrics.openTrade = openTrade;
    // Surfaced in the trade list as the final row, exit fields left null.
    trades.push({
      tradeNo: trades.length + 1,
      direction: "long",
      entryTime: broker.entryTime,
      entryPrice: broker.avgPrice,
      exitTime: null,
      exitPrice: null,
      qty: broker.positionQty,
      pnl: null,
      pnlPct: null,
      exitReason: null,
      runUpPct: null,
      drawdownPct: null,
      cumProfit: null,
    });
    log(`open position: ${broker.positionQty} @ ${broker.avgPrice} ` +
      `(unrealized ${openTrade.unrealizedPnlPct.toFixed(2)}%)`);
  }

  log(`done: ${metrics.totalTrades} trades, net ${metrics.netProfitPct.toFixed(2)}%`);
  const rejectedLegs = (result.broker as { rejectedLegs?: BacktestOutput["rejectedLegs"] })
    .rejectedLegs ?? [];
  if (rejectedLegs.length > 0) {
    log(
      `${rejectedLegs.length} exit leg(s) refused by the exchange filters — ` +
      "the position stayed open on those bars (BE-07)"
    );
  }
  if (rejectedEntries.length > 0) {
    log(
      `${rejectedEntries.length} entr${rejectedEntries.length === 1 ? "y" : "ies"} skipped — ` +
      "each would have spent more than the account held (affordableEntries)"
    );
  }
  log(describeCorrections(ACTIVE_CORRECTIONS));

  return {
    metrics,
    equityCurve: downsampleEquity(result.equityCurve),
    trades,
    openTrade,
    engine: correctionsFingerprint(ACTIVE_CORRECTIONS),
    provenance: {
      schemaVersion: "backtest-provenance.v1",
      engineVersion: NATIVE_ENGINE_VERSION,
      engineFingerprint: correctionsFingerprint(ACTIVE_CORRECTIONS),
      canonicalInstrument: spot ? spot.canonicalId : canonicalInstrumentId({
        venueId: "BINANCE", instrumentType: "spot", baseAsset: binanceInfo!.baseAsset,
        quoteAsset: binanceInfo!.quoteAsset, settlementAsset: binanceInfo!.quoteAsset, series: { kind: "spot" },
      }),
      assetClass: spot ? spot.instrument.identity.assetClass : "crypto",
      /* RESBT-02: every amount of the run — capital, order size, profit — is in this currency. */
      accountCurrency: spot ? spot.quoteAsset : binanceInfo!.quoteAsset,
      sizing: spot ? spot.sizing : { unit: "coins", entryQtyStep: 0, note: "Order size ÷ price, in fractions of a coin." },
      providerId: spot ? spot.providerId : "binance-spot",
      feedId: spot ? `${spot.providerId}:public-candles` : "binance-public-klines",
      /*
       * RESBT-01: where the bars came from, per run, in words a result page
       * can show — the venue, the provider feed and the provider's own symbol,
       * and per feed the native interval it was built from.
       */
      dataSource: spot
        ? {
          venueId: spot.venueId, venueLabel: spot.venueLabel, providerId: spot.providerId,
          providerLabel: spot.providerLabel, providerSymbol: spot.providerSymbol,
          feed: `${spot.providerLabel} public candles, through the platform candle cache`,
          feeds: feedSources,
        }
        : {
          venueId: "BINANCE", venueLabel: "Binance", providerId: "binance-spot", providerLabel: "Binance Spot",
          providerSymbol: row.symbol, feed: "Binance Spot public klines, from the platform candle store",
        },
      priceBasis: spot?.kind === "fx"
        ? { execution: "mid ± half the bid/ask spread", valuation: "mid" }
        : { execution: "last", valuation: "last" },
      sessionMode: spot ? spot.session.mode : "continuous-24x7",
      adjustmentMode: spot?.kind === "equity" ? EQUITY_BACKTEST_ADJUSTMENT : "not_applicable",
      costs: {
        commissionPct: row.commissionPct, slippageTicks: row.slippageTicks, tickSize,
        fee: feeBasis(spot ? spot.venueId : "BINANCE", row.commissionPct),
        ...(spot?.tickFromPrice ? { tickRule: "U.S. equities: $0.01 at or above $1, $0.0001 below (Reg NMS Rule 612)" } : {}),
        ...(spread ? { spread: { ...spread.summary, paid: result.broker.spreadPaid } } : {}),
      },
      fundingMethodology: "not_applicable",
      rolloverMethodology: "not_applicable",
      rollMethodology: "not_applicable",
      margin: { model: "cash", leverage: 1, position: "long_only" },
      dataCompleteness: !spot
        ? "internal_gaps_rejected; incomplete_live_bars_not_persisted"
        : spot.kind === "crypto"
          ? "internal_gaps_rejected; short_folded_buckets_rejected; forming_bars_excluded"
          : "bars_missing_while_market_open_rejected; closed_sessions_not_gaps; forming_bars_excluded",
      ...(row.optimizationRunId ? { nativeEngineFingerprint: nativeEngineFingerprint() } : {}),
      dataset: datasetFingerprint(datasetFeeds, row.optimizationRunId ? windowFeeds : undefined),
    },
    rejectedLegs,
    rejectedEntries,
    segments,
    executionTruth,
  };
}

/*
 * PINEOPT-01: the three-window division moved to `./segments.ts` (no database
 * imports), so the Pine worker thread scores a search combination with the
 * same function. Re-exported here for existing callers.
 */
export { MIN_SESSION_HOLDOUT_BARS, computeSegments } from "./segments";
