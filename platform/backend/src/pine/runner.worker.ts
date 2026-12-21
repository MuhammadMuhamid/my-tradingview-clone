/**
 * Pine execution worker.
 *
 * `BE-23`: `/api/pine/run` executed a user-supplied script on the API's own
 * event loop with a 45-second budget. A single heavy script therefore stalled
 * every other request on that process — including the live alert runner's
 * database work and the webhook dispatcher — for as long as it ran.
 *
 * The interpreter is unchanged. It simply runs here instead, on a worker thread
 * with its own heap, so the only thing a runaway script can starve is itself.
 * The parent enforces the wall clock by terminating this thread; the
 * interpreter's own deadline is the cooperative first line of defence.
 */
import { parentPort, workerData } from "node:worker_threads";
import { Broker, type BrokerOptions } from "../engine/broker";
import { assertCorrectedEngine } from "../engine/corrections";
import { computeMetrics, downsampleEquity, toTradeRecords } from "../engine/metrics";
import { computeSegments } from "../engine/segments";
import { PineInterpreter, PineRuntimeError, type PineError, type PineMeta, type SecurityFeed } from "./interpreter";
import { PineSyntaxError } from "./lexer";
import type { StrategySettings } from "./strategy";
import type { Bars } from "../engine/mtf";

export interface PineWorkerRequest {
  source: string;
  bars: Bars;
  startIdx: number;
  endIdx: number;
  params?: Record<string, number | string | boolean>;
  broker: BrokerOptions | null;
  timeBudgetMs: number;
  /** Extra feeds for cross-timeframe `request.security`, keyed by timeframe. */
  htf?: Record<string, Bars>;
  /** PINEXS-01: other symbols' feeds for `request.security`, keyed by `securityFeedKey`. */
  symbolFeeds?: Record<string, SecurityFeed>;
  /** The symbol's price tick, for `syminfo.mintick` / `format.mintick` (RunOptions.tickSize). */
  tickSize?: number;
  /** The exchange's IANA timezone (RunOptions.timezone); UTC when absent. */
  timezone?: string;
  /**
   * Strategy properties the USER set explicitly (a Properties panel, an
   * optimizer axis). They win over the script's strategy() declaration, which
   * in turn wins over the platform defaults in `broker` (RunOptions).
   */
  strategyOverrides?: Partial<StrategySettings>;
  /**
   * PINEOPT-01, a settings-search combination: score the in-sample,
   * out-of-sample and holdout windows HERE, from the closed legs and the full
   * per-bar equity curve, with the native engine's own `computeSegments`. The
   * parent only ever sees the downsampled curve and trade records.
   */
  segments?: { holdoutFraction: number; minHoldoutBars: number };
}

/**
 * The declaration pass alone (`PineInterpreter.compile`). It executes the
 * script's first bar, so it is untrusted work too and runs here, under the same
 * heap and wall-clock bounds as a run, never on the API thread (MCP review F1).
 */
export interface PineCompileWorkerRequest {
  mode: "compile";
  source: string;
  params?: Record<string, number | string | boolean>;
}

export type PineWorkerResponse =
  | { kind: "ok"; run: Record<string, unknown> }
  | { kind: "compiled"; meta: PineMeta; errors: PineError[] }
  | { kind: "script-error"; errors: { line: number; col: number; message: string }[] }
  | { kind: "crash"; message: string };

/** Script-level failures are results, not thread failures. */
function scriptErrors(err: unknown): { line: number; col: number; message: string }[] | null {
  if (err instanceof PineSyntaxError) return [{ line: err.line, col: err.col, message: err.message }];
  if (err instanceof PineRuntimeError) return [{ line: err.line, col: 1, message: err.message }];
  // A pathological script can exhaust the JS stack before the parser's own
  // depth guard trips. Report it as a script error, not a crash.
  if (err instanceof RangeError) {
    return [{ line: 1, col: 1, message: "script is too complex to compile (call stack exhausted)" }];
  }
  return null;
}

export function executePine(req: PineWorkerRequest): PineWorkerResponse {
  try {
    // Interactive strategy metrics are new results too. Pure Broker legacy
    // reproductions remain available, but production workers share quarantine.
    if (req.broker) assertCorrectedEngine();
    const broker = req.broker ? new Broker(req.broker) : undefined;
    const interp = new PineInterpreter(req.source);
    const out = interp.run({
      bars: req.bars,
      startIdx: req.startIdx,
      endIdx: req.endIdx,
      params: req.params,
      broker,
      timeBudgetMs: req.timeBudgetMs,
      htf: req.htf,
      symbolFeeds: req.symbolFeeds,
      tickSize: req.tickSize,
      timezone: req.timezone,
      strategyOverrides: req.strategyOverrides,
    });
    return {
      kind: "ok",
      run: {
        meta: out.meta,
        times: out.times,
        plots: out.plots,
        hlines: out.hlines,
        fills: out.fills,
        backgrounds: out.backgrounds,
        barColors: out.barColors,
        ohlcPlots: out.ohlcPlots,
        shapes: out.shapes,
        drawings: out.drawings,
        ...(out.strategy
          ? {
              // Pine order emulator results (./strategy.ts); the capital is
              // the script's declared initial_capital when it sets one.
              trades: toTradeRecords(out.strategy.closed),
              metrics: computeMetrics(
                out.strategy.closed, out.equityCurve,
                out.strategy.settings.initialCapital, out.strategy.commissionPaid
              ),
              equityCurve: downsampleEquity(out.equityCurve),
              strategySettings: out.strategy.settings,
              ...(out.strategy.belowOneUnit ? { belowOneUnit: out.strategy.belowOneUnit } : {}),
              ...(req.segments ? searchFigures(req.segments, out.equityCurve, out.strategy) : {}),
            }
          : {}),
      },
    };
  } catch (err) {
    const errors = scriptErrors(err);
    if (errors) return { kind: "script-error", errors };
    return { kind: "crash", message: (err as Error).message };
  }
}

/** A search combination's windows, its covered range and bars processed (PINEOPT-01). */
function searchFigures(
  opts: NonNullable<PineWorkerRequest["segments"]>,
  equityCurve: { t: number; equity: number; drawdownPct: number }[],
  strategy: { settings: StrategySettings; closed: Parameters<typeof computeSegments>[1]; fixedSizedFills: number },
): Record<string, unknown> {
  const covered = equityCurve.length > 0
    ? { startMs: equityCurve[0]!.t, endMs: equityCurve[equityCurve.length - 1]!.t } : null;
  /*
   * PINEXS-01: a percent-of-equity order size compounds, so each window is
   * scaled to the starting capital rather than shifted to it. Every entry is
   * the same percentage of the equity at its fill, so a window scaled that
   * way is the window started fresh with the starting capital.
   */
  const s = strategy.settings;
  const pct = s.qtyType === "percent_of_equity" ? s.qtyValue : 0;
  /*
   * Review MED-2 / LOW-3: that equivalence holds only when every amount scales
   * with equity — every buy sized by the default percentage (none with an
   * explicit qty=) and a commission that is a percentage (or nothing). A cash
   * fee per order or per contract, or a stated quantity, does not scale, so
   * such a run's windows are not scored (as before this change), in words.
   */
  if (pct > 0) {
    const cashFee = s.commissionType !== "percent" && s.commissionValue !== 0;
    if (strategy.fixedSizedFills > 0 || cashFee) {
      return {
        covered, barsProcessed: equityCurve.length,
        segments: { available: false, reason: "This run sizes by a percentage of equity, but "
          + (strategy.fixedSizedFills > 0
            ? `${strategy.fixedSizedFills} of its orders stated their own quantity (qty=)`
            : `it pays a cash commission (${s.commissionType === "cash_per_order" ? "per order" : "per contract"})`)
          + ", which does not scale with the account. Its in-sample, out-of-sample and holdout parts cannot be "
          + "scored as if each started with the starting balance, so they are not scored. Use a percent commission "
          + "and the default order size, or a fixed cash order size, to score them." },
      };
    }
  }
  return {
    covered, barsProcessed: equityCurve.length,
    segments: computeSegments(covered, strategy.closed, equityCurve, s.initialCapital, pct,
      opts.holdoutFraction, opts.minHoldoutBars, "proportional"),
  };
}

export function compilePine(req: PineCompileWorkerRequest): PineWorkerResponse {
  try {
    return { kind: "compiled", ...PineInterpreter.compile(req.source, req.params) };
  } catch (err) {
    return { kind: "crash", message: (err as Error).message };
  }
}

if (parentPort) {
  // R25 reliability: every module is loaded by now, so from here the parent may terminate this thread
  // safely (runInWorker.ts). Terminated while still loading, Node 26 can end the WHOLE process
  // (FATAL v8::ToLocalChecked in cjs_lexer::Parse) — reproduced by scripts/repro_worker_abort.ts.
  parentPort.postMessage({ kind: "loaded" });
  const data = workerData as PineWorkerRequest | PineCompileWorkerRequest;
  parentPort.postMessage("mode" in data && data.mode === "compile" ? compilePine(data) : executePine(data as PineWorkerRequest));
}
