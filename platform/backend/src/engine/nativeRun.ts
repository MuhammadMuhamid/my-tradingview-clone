/**
 * OWNER17:CMP-02 — the native simulation alone: no database, no network, no
 * provider. `executeBacktest` (./backtester.ts) loads the bars and the
 * market's figures on the API thread, then hands them here; this is the part
 * that only computes, so it can run on a worker thread (`./native.worker.ts`,
 * started by `runNativeInWorker` in `../pine/runInWorker.ts`) while the API
 * keeps answering, the heartbeat keeps beating and a cancel can end it.
 *
 * The code below moved here from `executeBacktest` unchanged. The input is
 * plain data (arrays of numbers and strings) and the same object is
 * simulated whichever thread runs it, so a run's metrics, trades and windows
 * do not depend on where it ran (`tests/nativeWorker.test.ts` pins that).
 */
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { engineCodeIdentity } from "./engineIdentity";
import type { BacktestRow, EquityPoint, OpenTrade, TradeRecord, BacktestMetrics } from "../types/backtest";
import type { StrategyParams } from "../types/strategy";
import type { Interval } from "../types/market";
import { DEFAULT_MERGE_CONVENTION, FeedStore, subBarsFor, type Bars } from "./mtf";
import { oneUnitAdvice, type EntryUnit, type RejectedEntry } from "./broker";
import { computeMetrics, downsampleEquity, entryFigures, toTradeRecords } from "./metrics";
import { computeSegments } from "./segments";
import { ACTIVE_CORRECTIONS, correctionsFingerprint, describeCorrections } from "./corrections";
import type { BacktestSegments, ExecutionTruth } from "./backtester";
import { maRrV9Module } from "./strategies/ma_rr_v9";
import { srTrendV10Module } from "./strategies/srtrend_v10";
import { mtfLeanModule } from "./strategies/mtf_lean";
import { msbStModule } from "./strategies/msb_st";
import { msbSrModule } from "./strategies/msb_sr";

/*
 * BE-19: `mtf_lean` was absent from this registry, so the strategy actually
 * deployed with real money had no in-platform backtest path at all — and
 * BE-01/BE-02 therefore could not be checked through the supported route. Its
 * `warmupMs` signature was the blocker; it now matches the others.
 */
export const MODULES: Record<string, unknown> = {
  [maRrV9Module.key]: maRrV9Module,
  [srTrendV10Module.key]: srTrendV10Module,
  [mtfLeanModule.key]: mtfLeanModule,
  [msbStModule.key]: msbStModule,
  [msbSrModule.key]: msbSrModule,
};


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

/** Everything one native run computes from. Plain data, so it crosses to a worker thread unchanged. */
export interface NativeSimulationInput {
  strategyKey: string;
  /** The row's own figures; `params` is resolved here, as before. */
  row: Pick<BacktestRow, "symbol" | "timeframe" | "params" | "initialCapital" | "commissionPct"
    | "slippageTicks" | "holdoutFraction">;
  /** Every loaded feed, in the order it was loaded. */
  feeds: Bars[];
  /** The finer chart-symbol feed the bar magnifier walks (chosen by the caller), or null. */
  magnifierInterval: Interval | null;
  startMs: number;
  endMs: number;
  tickSize: number;
  qtyStep: number;
  minNotional: number;
  /** A whole-unit market's step (shares, ounces), or null. */
  entryQtyStep: number | null;
  /** OANDA's half spread per bar, or null. */
  halfSpread: { times: number[]; values: number[] } | null;
  entryUnit: EntryUnit;
  minHoldoutBars: number;
  /**
   * The engine the caller runs. A thread whose corrections, merge rule or
   * engine code differ (a different `ENGINE_CORRECTIONS` /
   * `MTF_MERGE_CONVENTION`, or engine files changed on disk since the server
   * started) refuses rather than compute a result the caller would label as
   * its own.
   */
  engine: { corrections: string; merge: string; code: string };
}

export interface NativeSimulationResult {
  metrics: BacktestMetrics;
  /** Downsampled, as stored. */
  equityCurve: EquityPoint[];
  trades: TradeRecord[];
  openTrade: OpenTrade | null;
  rejectedLegs: { bar: number; id: string; qty: number; reason: string }[];
  rejectedEntries: RejectedEntry[];
  segments: BacktestSegments;
  executionTruth: ExecutionTruth;
  /** The half spread the broker paid (FX), for the provenance. */
  spreadPaid: number;
  /** The run's own log lines, in order, for the caller to write. */
  logs: string[];
}

/** The engine generation every new native result is stamped with. */
export const NATIVE_ENGINE_VERSION = "v2-corrected";

let nativeFingerprint: string | undefined;

/**
 * Identify the shipped engine code and the runtime choices that affect a search.
 *
 * Cached per thread. OWNER17:CMP-02 review M1: every simulation runs on a
 * fresh worker thread that loads `engine/**` from disk again, so that thread
 * hashes the files it loaded and refuses when they are not the code the
 * server's own fingerprint (the one a search records and is checked against)
 * describes — a deploy or an edit while the server runs cannot put a second
 * engine's results into one ranking.
 */
export function nativeEngineFingerprint(): string {
  if (nativeFingerprint) return nativeFingerprint;
  // OWNER17:CMP-06 recheck R1: the engine's source identity, the same for a built server and a
  // computer running from source (`engineIdentity.ts`); still re-read from disk by every thread.
  const hash = createHash("sha256").update(JSON.stringify([NATIVE_ENGINE_VERSION, correctionsFingerprint(), DEFAULT_MERGE_CONVENTION]));
  hash.update("\0").update(engineCodeIdentity(__dirname, extname(__filename)));
  nativeFingerprint = `native:${hash.digest("hex")}`;
  return nativeFingerprint;
}

/** One feed's columns as `Float64Array`s, so they cross to a worker thread by transfer, not by copy. */
export interface PackedBars {
  symbol: string;
  interval: Bars["interval"];
  length: number;
  columns: Record<(typeof BAR_COLUMNS)[number], Float64Array>;
}

const BAR_COLUMNS = ["time", "open", "high", "low", "close", "volume", "closeTime"] as const;

/**
 * The feeds as transferable columns. Structured-cloning plain arrays copies
 * them element by element ON THE SENDING THREAD — about half a second for a
 * few million 1m bars, the very stall this change removes. A Float64Array
 * holds the same doubles exactly (NaN and -0 included) and moves for free.
 */
export function packFeeds(feeds: readonly Bars[]): { packed: PackedBars[]; transfer: ArrayBuffer[] } {
  const transfer: ArrayBuffer[] = [];
  const packed = feeds.map((bars) => {
    const columns = Object.fromEntries(BAR_COLUMNS.map((name) => {
      const column = Float64Array.from(bars[name]);
      transfer.push(column.buffer as ArrayBuffer);
      return [name, column];
    })) as PackedBars["columns"];
    return { symbol: bars.symbol, interval: bars.interval, length: bars.length, columns };
  });
  return { packed, transfer };
}

/**
 * A column back as the plain array the strategies read, value for value.
 * R26 perf: a counted loop into `new Array(n)` — the same shape `toBars`
 * builds on the API thread — instead of `Array.from`, which copied a typed
 * array about 8× slower (≈1.1 s for 7 columns of 1.5M bars).
 */
function unpackColumn(column: Float64Array): number[] {
  const n = column.length;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = column[i]!;
  return out;
}

/** One feed back to the plain arrays the strategies read, value for value. */
export function unpackFeed(p: PackedBars): Bars {
  return {
    symbol: p.symbol, interval: p.interval, length: p.length,
    ...Object.fromEntries(BAR_COLUMNS.map((name) => [name, unpackColumn(p.columns[name])])),
  } as Bars;
}

/** Back to the plain arrays the strategies read, value for value. */
export function unpackFeeds(packed: readonly PackedBars[]): Bars[] {
  return packed.map(unpackFeed);
}


/** The engine identity this thread runs, as `NativeSimulationInput.engine` states it. */
export function nativeEngineIdentity(): NativeSimulationInput["engine"] {
  return {
    corrections: correctionsFingerprint(ACTIVE_CORRECTIONS), merge: DEFAULT_MERGE_CONVENTION,
    code: nativeEngineFingerprint(),
  };
}

/** The thread that would run a simulation is not the engine the server describes (review M1). */
export class NativeEngineChangedError extends Error {
  constructor() {
    super("Not run: the engine code or settings this backtest would run on are not the ones this server started "
      + "with (it was updated while running). Restart the server and run it again.");
  }
}

export function simulateNative(input: NativeSimulationInput): NativeSimulationResult {
  const here = nativeEngineIdentity();
  if (here.corrections !== input.engine.corrections || here.merge !== input.engine.merge
    || here.code !== input.engine.code) {
    throw new NativeEngineChangedError();
  }
  const module = MODULES[input.strategyKey] as typeof maRrV9Module | undefined;
  if (!module) throw new Error(`no engine module registered for strategy '${input.strategyKey}'`);
  const { row, startMs, endMs, tickSize, qtyStep, minNotional } = input;
  const params = module.resolveParams(row.params);
  const feeds = new FeedStore();
  for (const bars of input.feeds) feeds.set(bars);
  const magnifierFeed = input.magnifierInterval ? feeds.get(row.symbol, input.magnifierInterval) : null;
  const logs: string[] = [];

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
    ...(input.entryQtyStep !== null ? { entryQtyStep: input.entryQtyStep } : {}),
    ...(input.halfSpread ? { halfSpread: input.halfSpread } : {}),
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
  const belowOneUnit = belowOneUnitTruth(rejectedEntries, input.entryUnit);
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
    input.minHoldoutBars,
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
    logs.push(`open position: ${broker.positionQty} @ ${broker.avgPrice} ` +
      `(unrealized ${openTrade.unrealizedPnlPct.toFixed(2)}%)`);
  }

  logs.push(`done: ${metrics.totalTrades} trades, net ${metrics.netProfitPct.toFixed(2)}%`);
  const rejectedLegs = (result.broker as { rejectedLegs?: NativeSimulationResult["rejectedLegs"] })
    .rejectedLegs ?? [];
  if (rejectedLegs.length > 0) {
    logs.push(
      `${rejectedLegs.length} exit leg(s) refused by the exchange filters — ` +
      "the position stayed open on those bars (BE-07)"
    );
  }
  if (rejectedEntries.length > 0) {
    logs.push(
      `${rejectedEntries.length} entr${rejectedEntries.length === 1 ? "y" : "ies"} skipped — ` +
      "each would have spent more than the account held (affordableEntries)"
    );
  }
  logs.push(describeCorrections(ACTIVE_CORRECTIONS));

  return {
    metrics,
    equityCurve: downsampleEquity(result.equityCurve),
    trades,
    openTrade,
    rejectedLegs,
    rejectedEntries,
    segments,
    executionTruth,
    spreadPaid: result.broker.spreadPaid,
    logs,
  };
}
