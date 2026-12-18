/**
 * Parent side of the Pine execution worker (`BE-23`).
 *
 * Three bounds, all enforced here rather than inside the script's own code:
 *   - **time**: the thread is terminated when the budget expires, so a script
 *     that ignores the interpreter's cooperative deadline still ends;
 *   - **memory**: the worker gets its own small heap, so an allocating script
 *     hits its own OOM instead of the API process's;
 *   - **concurrency**: a fixed number of workers may run at once and the queue
 *     is bounded, so N users cannot start N heavy runs and starve the box.
 *
 * The API process keeps its event loop free throughout: live alert evaluation
 * and webhook dispatch are no longer queued behind an editor run.
 */
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { packFeeds, type NativeSimulationInput, type NativeSimulationResult } from "../engine/nativeRun";
import type { NativeWorkerRequest, NativeWorkerResponse } from "../engine/native.worker";
import type { BrokerOptions } from "../engine/broker";
import type { StrategySettings } from "./strategy";
import type { Bars } from "../engine/mtf";
import type { PineError, PineMeta, SecurityFeed } from "./interpreter";
import type { PineCompileWorkerRequest, PineWorkerRequest, PineWorkerResponse } from "./runner.worker";

/** Simultaneous Pine runs. Two keeps a spare core for the API itself. */
const MAX_CONCURRENT = Math.max(1, Number(process.env.PINE_MAX_CONCURRENT_RUNS ?? 2));
/** Runs allowed to wait. Beyond this the caller is told to try again. */
const MAX_QUEUED = Math.max(0, Number(process.env.PINE_MAX_QUEUED_RUNS ?? 8));
/**
 * Script checks (the declaration pass) have their OWN workers and queue, so an
 * editor's diagnostics and a Save never wait behind another user's 45-second
 * chart run or backtest (MCP review R1). A check is bounded at about two
 * seconds, so a small lane drains fast.
 */
const MAX_CONCURRENT_COMPILES = Math.max(1, Number(process.env.PINE_MAX_CONCURRENT_COMPILES ?? 2));
const MAX_QUEUED_COMPILES = Math.max(0, Number(process.env.PINE_MAX_QUEUED_COMPILES ?? 8));
/** Heap ceiling for one run. A script that exceeds it kills only its thread. */
const MAX_HEAP_MB = Math.max(64, Number(process.env.PINE_WORKER_HEAP_MB ?? 512));
/** Grace after the interpreter's own deadline before the thread is terminated. */
const TERMINATE_GRACE_MS = 2_000;
/** The declaration pass's own cooperative deadline (`PineInterpreter.collectMeta`). */
const COMPILE_BUDGET_MS = 2_000;

/** A positive whole number from the environment, or `fallback` (a typo never means NaN slots). */
function envCount(name: string, fallback: number): number {
  const n = Math.floor(Number(process.env[name]));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/**
 * OWNER17:CMP-02: backtests the queue runs at once (`engine/worker.ts`): native
 * simulations and Pine search combinations alike, each on its own worker
 * thread. Two by default, and never more than the cores less one, so the API
 * thread keeps a core of its own.
 */
export const BACKTEST_MAX_CONCURRENT = envCount("BACKTEST_MAX_CONCURRENT_RUNS",
  Math.max(1, Math.min(2, os.availableParallelism() - 1)));
/** Heap ceiling for one native simulation's thread (feeds, signals and the per-bar equity curve). */
const NATIVE_HEAP_MB = Math.max(256, envCount("NATIVE_WORKER_HEAP_MB", 2048));
/**
 * Wall clock for one native simulation. Generous: a standard account's run
 * is capped at 300,000 candles and simulates in seconds; this only stops a
 * runaway, by terminating its thread.
 */
export const NATIVE_TIME_BUDGET_MS = envCount("NATIVE_RUN_TIME_BUDGET_MS", 30 * 60_000);

export class PineBusyError extends Error {
  constructor(message = "too many Pine runs are already queued; try again in a moment") {
    super(message);
  }
}

export interface PineRunRequest {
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
  /** PINEOPT-01: score a search combination's windows in the worker thread (`PineWorkerRequest.segments`). */
  segments?: { holdoutFraction: number; minHoldoutBars: number };
}

export type PineRunOutcome =
  | { kind: "ok"; run: Record<string, unknown> }
  | { kind: "script-error"; errors: { line: number; col: number; message: string }[] }
  | { kind: "timeout"; budgetMs: number }
  /** `outOfMemory`: the thread hit its own heap ceiling (said in the caller's words). */
  | { kind: "crash"; message: string; outOfMemory?: true }
  /** The caller went away first; nobody is waiting for an answer (W2D-01). */
  | { kind: "aborted" };

/** A fixed number of worker slots and a bounded queue of callers waiting for one. */
class WorkerPool {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(readonly max: number, private readonly maxQueued: number, private readonly busyMessage: string) {}

  /**
   * A slot in the pool, or `false` if `signal` fired while waiting for one.
   *
   * W2D-01: a chart switches interval or symbol and starts a fresh run of every
   * applied study, and the browser now cancels the run it superseded. Before
   * this, a cancelled request still held its place in the queue and then a
   * worker: five quick switches put five full runs ahead of the one the chart
   * was waiting for, which then outlived the Next proxy's 30-second ceiling and
   * came back as a 500. A waiter whose caller has gone leaves the queue without
   * ever taking a slot.
   */
  async acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.running < this.max) {
      this.running += 1;
      return true;
    }
    if (this.waiting.length >= this.maxQueued) throw new PineBusyError(this.busyMessage);
    const admitted = await new Promise<boolean>((resolve) => {
      const admit = (): void => {
        signal?.removeEventListener("abort", leave);
        resolve(true);
      };
      const leave = (): void => {
        const at = this.waiting.indexOf(admit);
        if (at >= 0) this.waiting.splice(at, 1);
        resolve(false);
      };
      this.waiting.push(admit);
      signal?.addEventListener("abort", leave, { once: true });
    });
    if (admitted) this.running += 1;
    return admitted;
  }

  release(): void {
    this.running -= 1;
    this.waiting.shift()?.();
  }

  state(): { running: number; queued: number; max: number } {
    return { running: this.running, queued: this.waiting.length, max: this.max };
  }
}

const runPool = new WorkerPool(MAX_CONCURRENT, MAX_QUEUED,
  "too many Pine runs are already queued; try again in a moment");
const compilePool = new WorkerPool(MAX_CONCURRENT_COMPILES, MAX_QUEUED_COMPILES,
  "too many script checks are waiting; try again in a moment");
/**
 * OWNER17:CMP-02: the backtest queue's own workers, apart from the run pool,
 * as the compile pool is: a chart's or the editor's Pine run never waits
 * behind a search's combinations, which now run several at once. The queue
 * runs at most `BACKTEST_MAX_CONCURRENT` jobs, so nothing it starts waits here.
 */
const backtestPool = new WorkerPool(BACKTEST_MAX_CONCURRENT, MAX_QUEUED,
  "too many backtests are already running; try again in a moment");

/** Extensions that mean this module is running from TypeScript source. */
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);

/**
 * Where the worker thread starts.
 *
 * Compiled, that is `runner.worker.js` beside this file and no loader is
 * involved. From source it is a plain-CommonJS bootstrap that installs the
 * TypeScript require hook itself, because a worker thread does **not**
 * reliably inherit the parent's: on Node 22 the hooks tsx registers through
 * `module.register()` do not apply inside a worker, so a `.ts` entry was read
 * by Node's own type stripping and died on its first relative import. The
 * bootstrap makes the entry independent of whatever the parent was started
 * with, which is the property `pineWorkerEntry` exists to let a test pin.
 */
export function pineWorkerEntry(): string {
  const ext = path.extname(__filename);
  if (SOURCE_EXTENSIONS.has(ext)) return path.join(__dirname, "runner.worker.bootstrap.cjs");
  return path.join(__dirname, `runner.worker${ext}`);
}

/**
 * OWNER17:CMP-02: the native engine's thread (`engine/native.worker`). From
 * source it starts through the same bootstrap, which picks the native entry
 * from the request's `mode`.
 */
export function nativeWorkerEntry(): string {
  const ext = path.extname(__filename);
  if (SOURCE_EXTENSIONS.has(ext)) return path.join(__dirname, "runner.worker.bootstrap.cjs");
  return path.join(__dirname, "..", "engine", `native.worker${ext}`);
}

/**
 * Node's own loader and worker-startup failures, which surface on the worker's
 * `error` event before the script has run at all. The interpreter's own
 * failures never reach that event — `executePine` catches them and answers with
 * a message — so an `error` here is an infrastructure fault, not a script one.
 */
const STARTUP_ERROR_CODES = new Set([
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_WORKER_UNSUPPORTED_EXTENSION",
  "ERR_WORKER_INIT_FAILED",
  "ERR_WORKER_PATH",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_REQUIRE_ESM",
  "ERR_INVALID_MODULE_SPECIFIER",
  "ERR_UNSUPPORTED_ESM_URL_SCHEME",
]);

/**
 * Turn a worker failure into something an operator can act on without leaking
 * anything. The caller's Pine source, the request and the environment are never
 * touched; only the error's own class and code reach the response, and the full
 * diagnostic — paths and stack, no script text — goes to the server log.
 */
function crashOutcome(err: Error, entry: string): PineRunOutcome {
  const code = (err as NodeJS.ErrnoException).code;
  const label = code ?? err.name ?? "unknown error";
  console.error(
    `[pine] worker thread failed to start or died outside the interpreter: ` +
      `entry=${entry} code=${label} message=${err.message}`,
    err.stack
  );
  // The thread's own heap ceiling: the script's fault, and only its thread died.
  if (code === "ERR_WORKER_OUT_OF_MEMORY") {
    return { kind: "crash", message: "the script exhausted its memory limit", outOfMemory: true };
  }
  if (code !== undefined && STARTUP_ERROR_CODES.has(code)) {
    return {
      kind: "crash",
      message:
        `the Pine execution worker could not be started (${label}); ` +
        "this is a server fault, not a fault in the script",
    };
  }
  return {
    kind: "crash",
    message: `the Pine execution worker failed (${label}); the script did not complete`,
  };
}

export async function runPineInWorker(
  req: PineRunRequest,
  /**
   * Fired when the caller no longer wants the answer — the route wires it to
   * the client's connection closing. A queued run leaves the queue; a running
   * one has its thread terminated, so the slot goes to the next waiter now
   * rather than when a result nobody will read is finished.
   */
  signal?: AbortSignal,
  /**
   * OWNER17:CMP-02: "queue" for a search combination the backtest queue runs —
   * on the queue's own workers, so interactive runs never wait behind it.
   */
  lane: "interactive" | "queue" = "interactive",
): Promise<PineRunOutcome> {
  const outcome = await inWorker(req, req.timeBudgetMs, signal, lane === "queue" ? backtestPool : runPool);
  // A run request is never answered with a compile or native result.
  return outcome.kind === "compiled" || outcome.kind === "native" || outcome.kind === "native-error"
    ? { kind: "crash", message: "the Pine execution worker failed" } : outcome;
}

export interface PineCompileResult { meta: PineMeta; errors: PineError[] }

const EMPTY_META: PineMeta = {
  kind: "indicator", title: "", shortTitle: "", overlay: false,
  format: "inherit", precision: null, inputs: [], warnings: [], securityTimeframes: [],
};

/**
 * `PineInterpreter.compile` on a worker of its own pool: the same heap ceiling
 * and wall clock as a run, so a script whose declaration pass allocates or
 * loops hard costs only its own thread (MCP review F1), and a separate queue,
 * so it never waits behind runs (R1). A failure of the thread is reported as a
 * script error the editor can show. Null when `signal` fired first (nobody is
 * waiting). Throws `PineBusyError` when the compile queue is full.
 */
export async function compilePineInWorker(
  source: string,
  params?: Record<string, number | string | boolean>,
  signal?: AbortSignal,
): Promise<PineCompileResult | null> {
  const payload: PineCompileWorkerRequest = { mode: "compile", source, ...(params ? { params } : {}) };
  const outcome = await inWorker(payload, COMPILE_BUDGET_MS, signal, compilePool);
  if (outcome.kind === "compiled") return { meta: outcome.meta, errors: outcome.errors };
  if (outcome.kind === "aborted") return null;
  const message = outcome.kind === "timeout"
    ? `checking the script took longer than ${Math.round(outcome.budgetMs / 1000)}s and was stopped`
    : outcome.kind === "crash" ? outcome.message
      : outcome.kind === "script-error" ? outcome.errors[0]?.message ?? "the script could not be checked"
        : "the script could not be checked";
  return { meta: { ...EMPTY_META, inputs: [], warnings: [], securityTimeframes: [] }, errors: [{ line: 1, col: 1, message }] };
}

type WorkerOutcome = PineRunOutcome | Extract<PineWorkerResponse, { kind: "compiled" }> | NativeWorkerResponse;

async function inWorker(
  payload: PineWorkerRequest | PineCompileWorkerRequest | NativeWorkerRequest,
  budgetMs: number,
  signal: AbortSignal | undefined,
  pool: WorkerPool,
  heapMb = MAX_HEAP_MB,
  transferList: ArrayBuffer[] = [],
): Promise<WorkerOutcome> {
  if (!(await pool.acquire(signal))) return { kind: "aborted" };
  try {
    return await new Promise<WorkerOutcome>((resolve) => {
      const entry = "mode" in payload && payload.mode === "native" ? nativeWorkerEntry() : pineWorkerEntry();
      const worker = new Worker(entry, {
        workerData: payload,
        transferList,
        resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: 64 },
      });
      let settled = false;
      let failed = false;
      /*
       * OWNER17:CMP-02: a thread terminated while it is still loading its
       * modules can take the whole process down (seen once on Node 26 under
       * the tsx loader: FATAL ERROR in `cjs_lexer::Parse`). The native thread
       * says when its modules are loaded, and is terminated only from then
       * on; the caller is answered at once either way. The Pine thread does
       * not announce, and is terminated as before.
       */
      let loaded = !("mode" in payload && payload.mode === "native");
      let killWhenLoaded = false;
      const kill = (): void => {
        if (loaded) void worker.terminate();
        else killWhenLoaded = true;
      };
      const onAbort = (): void => finish({ kind: "aborted" });
      const finish = (outcome: WorkerOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killer);
        signal?.removeEventListener("abort", onAbort);
        kill();
        resolve(outcome);
      };
      const killer = setTimeout(
        () => finish({ kind: "timeout", budgetMs }),
        budgetMs + TERMINATE_GRACE_MS
      );
      // Do not hold the process open for a run nobody is waiting on.
      killer.unref?.();
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      worker.on("message", (msg: PineWorkerResponse | NativeWorkerResponse | { kind: "loaded" }) => {
        if (msg.kind !== "loaded") return finish(msg);
        loaded = true;
        if (killWhenLoaded) void worker.terminate();
      });
      worker.on("error", (err) => {
        failed = true;
        finish(crashOutcome(err, entry));
      });
      worker.on("exit", (code) => {
        // An exit with no message means the thread died: terminated for the
        // wall clock, or killed by its own heap limit. A thread that already
        // reported an error exits here too, and has been answered already.
        if (failed) finish({ kind: "crash", message: "the Pine execution worker failed" });
        else if (code === 1) finish({ kind: "crash", message: "the script exhausted its memory limit", outOfMemory: true });
        else finish({ kind: "timeout", budgetMs });
      });
    });
  } finally {
    pool.release();
  }
}

/** Thrown when a native run was stopped because its caller cancelled it; nothing is returned. */
export class NativeRunAborted extends Error {
  constructor() { super("The backtest was cancelled while it was running. Nothing was saved."); }
}

/**
 * OWNER17:CMP-02: one native simulation on a worker thread of the backtest
 * queue's pool, with the same three bounds as a Pine run: a wall clock
 * enforced by terminating the thread, a heap of its own, and a fixed number
 * at once. `signal` (the queue's cancel) terminates a running thread or takes
 * a waiting run out of the queue. The result is exactly what
 * `simulateNative` returns on the calling thread; a failure is thrown in words.
 */
export async function runNativeInWorker(
  input: NativeSimulationInput, signal?: AbortSignal, budgetMs = NATIVE_TIME_BUDGET_MS,
): Promise<NativeSimulationResult> {
  if (signal?.aborted) throw new NativeRunAborted();
  const { packed, transfer } = packFeeds(input.feeds);
  const outcome = await inWorker({ mode: "native", input: { ...input, feeds: packed } }, budgetMs, signal,
    backtestPool, NATIVE_HEAP_MB, transfer);
  switch (outcome.kind) {
    case "native": return outcome.result;
    case "native-error": throw new Error(outcome.message);
    case "aborted": throw new NativeRunAborted();
    case "timeout":
      throw new Error(`Stopped: this backtest's simulation ran longer than ${Math.round(budgetMs / 60_000)} minutes, `
        + "the limit for one run. Nothing was saved. Try a shorter date range.");
    case "crash":
      throw new Error(outcome.outOfMemory
        ? `Stopped: this backtest needed more than ${NATIVE_HEAP_MB} MB of memory, the limit for one run. `
          + "Nothing was saved. Try a shorter date range or a coarser timeframe."
        : "The backtest's worker thread failed, so this run was not computed. Nothing was saved. Run it again.");
    default:
      throw new Error("The backtest's worker thread answered with something else, so this run was not computed.");
  }
}

/** Test seam: the backtest queue's pool occupancy. */
export function backtestPoolState(): { running: number; queued: number; max: number } {
  return backtestPool.state();
}

/** Test seam: current run-pool occupancy. */
export function poolState(): { running: number; queued: number; max: number } {
  return runPool.state();
}

/** Test seam: current compile-pool occupancy. */
export function compilePoolState(): { running: number; queued: number; max: number } {
  return compilePool.state();
}
