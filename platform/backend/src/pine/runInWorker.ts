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
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  NativeEngineChangedError, packFeeds, type NativeSimulationInput, type NativeSimulationResult, type PackedBars,
} from "../engine/nativeRun";
import type { NativeFeedRef, NativeThreadRequest, NativeWorkerRequest, NativeWorkerResponse } from "../engine/native.worker";
import { remarkSharedFeed, sharedFeedId } from "../engine/mtf";
import type { BrokerOptions } from "../engine/broker";
import type { StrategySettings } from "./strategy";
import type { Bars } from "../engine/mtf";
import type { PineError, PineMeta, SecurityFeed } from "./interpreter";
import type { PineCompileWorkerRequest, PineWorkerRequest, PineWorkerResponse } from "./runner.worker";
import { assertHeavyWorkAllowed } from "../compute/executionMode";

/**
 * A whole number from the environment, clamped into [min, max]. Unset, empty,
 * non-finite or negative is `fallback` (OWNER17:CMP-02 review L4): a typo
 * never means NaN slots or an unbounded queue.
 */
export function envInt(
  name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER, env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name];
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Simultaneous interactive Pine runs (chart, editor, `/api/pine/run`). Two keeps a spare core for the API itself. */
const MAX_CONCURRENT = envInt("PINE_MAX_CONCURRENT_RUNS", 2, 1);
/** Runs allowed to wait. Beyond this the caller is told to try again. */
const MAX_QUEUED = envInt("PINE_MAX_QUEUED_RUNS", 8, 0);
/**
 * Script checks (the declaration pass) have their OWN workers and queue, so an
 * editor's diagnostics and a Save never wait behind another user's 45-second
 * chart run or backtest (MCP review R1). A check is bounded at about two
 * seconds, so a small lane drains fast.
 */
const MAX_CONCURRENT_COMPILES = envInt("PINE_MAX_CONCURRENT_COMPILES", 2, 1);
const MAX_QUEUED_COMPILES = envInt("PINE_MAX_QUEUED_COMPILES", 8, 0);
/** Heap ceiling for one run. A script that exceeds it kills only its thread. */
const MAX_HEAP_MB = envInt("PINE_WORKER_HEAP_MB", 512, 64);
/** Grace after the interpreter's own deadline before the thread is terminated. */
const TERMINATE_GRACE_MS = 2_000;
/** The declaration pass's own cooperative deadline (`PineInterpreter.collectMeta`). */
const COMPILE_BUDGET_MS = 2_000;
/** `setTimeout`'s ceiling; a longer delay fires after 1 ms (review L1). */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Cores the backtest queue may use: all but one, which stays the API thread's. */
const QUEUE_CORES = Math.max(1, os.availableParallelism() - 1);
/**
 * OWNER17:CMP-02: backtests the queue runs at once (`engine/worker.ts`) — native
 * simulations and Pine search combinations alike, each on its own worker
 * thread from the queue's own pool, so this is ALSO the cap on Pine search
 * combinations (`PINE_MAX_CONCURRENT_RUNS` caps interactive Pine runs only).
 * Two by default; never more than the cores less one, whatever is set.
 */
export const BACKTEST_MAX_CONCURRENT = envInt("BACKTEST_MAX_CONCURRENT_RUNS", Math.min(2, QUEUE_CORES), 1, QUEUE_CORES);
/**
 * Heap ceiling for one native simulation's thread (feeds, signals and the
 * per-bar equity curve): 256–8192 MB, and the queue's lanes together never
 * more than half this machine's memory.
 */
const NATIVE_HEAP_MB = Math.min(
  envInt("NATIVE_WORKER_HEAP_MB", 2048, 256, 8192),
  Math.max(256, Math.floor(os.totalmem() / 1024 / 1024 / 2 / BACKTEST_MAX_CONCURRENT)),
);
/**
 * Wall clock for one native simulation. Generous: a standard account's run
 * is capped at 300,000 candles and simulates in seconds; this only stops a
 * runaway, by terminating its thread. 1 s up to the timer's own ceiling.
 */
export const NATIVE_TIME_BUDGET_MS = envInt("NATIVE_RUN_TIME_BUDGET_MS", 30 * 60_000, 1_000,
  MAX_TIMER_MS - TERMINATE_GRACE_MS);

/**
 * Every worker thread this process may run at once, and the most heap they
 * may hold together — logged once when the backtest worker starts (review M2).
 */
export function workerBudget(): {
  backtestLanes: number; nativeHeapMb: number; nativeTimeBudgetMs: number;
  pineInteractiveRuns: number; pineCompiles: number; pineHeapMb: number;
  maxThreads: number; maxWorkerHeapMb: number;
} {
  return {
    backtestLanes: BACKTEST_MAX_CONCURRENT, nativeHeapMb: NATIVE_HEAP_MB, nativeTimeBudgetMs: NATIVE_TIME_BUDGET_MS,
    pineInteractiveRuns: MAX_CONCURRENT, pineCompiles: MAX_CONCURRENT_COMPILES, pineHeapMb: MAX_HEAP_MB,
    maxThreads: MAX_CONCURRENT + MAX_CONCURRENT_COMPILES + BACKTEST_MAX_CONCURRENT,
    maxWorkerHeapMb: (MAX_CONCURRENT + MAX_CONCURRENT_COMPILES) * MAX_HEAP_MB
      + BACKTEST_MAX_CONCURRENT * Math.max(NATIVE_HEAP_MB, MAX_HEAP_MB),
  };
}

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
  /** OWNER17:CMP-10 test seam: slots ever taken (a hosted server's research pools must stay at 0). */
  private acquired = 0;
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
      this.acquired += 1;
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
    if (admitted) { this.running += 1; this.acquired += 1; }
    return admitted;
  }

  release(): void {
    this.running -= 1;
    this.waiting.shift()?.();
  }

  state(): { running: number; queued: number; max: number; acquired: number } {
    return { running: this.running, queued: this.waiting.length, max: this.max, acquired: this.acquired };
  }
}

const runPool = new WorkerPool(MAX_CONCURRENT, MAX_QUEUED,
  "too many Pine runs are already queued; try again in a moment");
const compilePool = new WorkerPool(MAX_CONCURRENT_COMPILES, MAX_QUEUED_COMPILES,
  "too many script checks are waiting; try again in a moment");
/**
 * OWNER17:CMP-10 review F3: script checks that research makes (a Pine search
 * setting's declaration pass, prepared here for this server's queue or for a
 * computer's claim) take at most ONE of the compile pool's slots at a time,
 * so the editor's diagnostics and a Save always have the others. A research
 * check waits here (its caller retries while it is busy) before it queues
 * for the compile pool.
 */
const researchCompileGate = new WorkerPool(1, MAX_QUEUED_COMPILES,
  "too many research script checks are waiting; try again in a moment");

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
  // OWNER17:CMP-06: a search setting is research; a hosted-control-only server never runs one.
  if (lane === "queue") assertHeavyWorkAllowed("a Pine search setting");
  const outcome = await inWorker(req, req.timeBudgetMs, signal, lane === "queue" ? backtestPool : runPool);
  // A run request is never answered with a compile or native result.
  return outcome.kind === "compiled" || outcome.kind === "native" || outcome.kind === "native-error"
    ? { kind: "crash", message: "the Pine execution worker failed" } : outcome;
}

/**
 * PINEOPT-01 / OWNER17:CMP-10: why a search setting's Pine run did not give a
 * result, in the words the setting ends with — null for a result (or an
 * abort, which the caller handles). The same words on this server and on one
 * of the account's computers.
 */
export function pineOutcomeFailure(outcome: PineRunOutcome): string | null {
  switch (outcome.kind) {
    case "ok": case "aborted": return null;
    case "timeout":
      return `The script did not finish within ${Math.round(outcome.budgetMs / 1000)}s on this setting and was stopped.`;
    case "script-error": {
      const e = outcome.errors[0];
      return e ? `The script stopped at line ${e.line}: ${e.message}` : "The script stopped with an error.";
    }
    case "crash": return outcome.message;
  }
}

/**
 * OWNER17:CMP-10: the fields of a Pine run that a search setting's result is
 * built from (`pine/searchCombination.assemblePineOutput`); a computer sends
 * back only these, not the chart's plots and drawings.
 */
export const PINE_SETTING_FIELDS = ["metrics", "trades", "equityCurve", "strategySettings", "segments", "covered",
  "barsProcessed", "belowOneUnit"] as const;
export function pineSettingFields(run: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PINE_SETTING_FIELDS) if (Object.prototype.hasOwnProperty.call(run, key)) out[key] = run[key];
  return out;
}

export interface PineCompileResult { meta: PineMeta; errors: PineError[] }

/*
 * R25 perf: every Pine run — each study on a chart, again on every symbol or
 * timeframe switch, and each Strategy Tester run — first compiles its script on
 * a fresh worker thread (about 70–240 ms measured for the owner's scripts).
 * The declaration pass is a pure function of the source and the inputs: it
 * reads no market data, clock or randomness. So the last COMPILED_KEEP clean
 * results are kept, by a digest of source and inputs, and handed out as copies.
 * A result with any error is never kept: a declaration pass stopped by its
 * time budget on a busy server must not be remembered as the script's answer.
 */
const COMPILED_KEEP = 64;
const compiledKept = new Map<string, PineCompileResult>();
function compileKey(source: string, params?: Record<string, number | string | boolean>): string {
  return createHash("sha256").update(source).update("\0").update(JSON.stringify(params ?? null)).digest("hex");
}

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
  /** CMP-10 review F3: "research" — a search setting's check; at most one compile slot at a time. */
  lane: "editor" | "research" = "editor",
): Promise<PineCompileResult | null> {
  if (signal?.aborted) return null; // nobody is waiting, kept or not
  const key = compileKey(source, params);
  const kept = compiledKept.get(key);
  if (kept) {
    compiledKept.delete(key);
    compiledKept.set(key, kept);
    return structuredClone(kept);
  }
  const payload: PineCompileWorkerRequest = { mode: "compile", source, ...(params ? { params } : {}) };
  if (lane === "research" && !(await researchCompileGate.acquire(signal))) return null;
  let outcome: WorkerOutcome;
  try {
    outcome = await inWorker(payload, COMPILE_BUDGET_MS, signal, compilePool);
  } finally {
    if (lane === "research") researchCompileGate.release();
  }
  if (outcome.kind === "compiled") {
    const result = { meta: outcome.meta, errors: outcome.errors };
    if (result.errors.length === 0) {
      compiledKept.set(key, structuredClone(result));
      if (compiledKept.size > COMPILED_KEEP) compiledKept.delete(compiledKept.keys().next().value!);
    }
    return result;
  }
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
  let releaseWhenGone: Promise<void> | null = null;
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
       * modules can take the whole process down (Node 26: FATAL ERROR
       * v8::ToLocalChecked in `cjs_lexer::Parse`). Every thread — native, Pine
       * run and Pine compile (R25: the Pine ones were not guarded, and a chart
       * aborting its studies on a symbol switch killed the preview backend) —
       * says when its modules are loaded, and is terminated only from then on;
       * the caller is answered at once either way, and the pool place is kept
       * until the thread has really gone.
       */
      let loaded = false;
      let killWhenLoaded = false;
      let exited = false;
      const kill = (): void => {
        if (loaded || exited) void worker.terminate();
        else {
          killWhenLoaded = true;
          // Review L2: the slot stays taken until that thread has really gone.
          releaseWhenGone = new Promise<void>((done) => worker.once("exit", () => done()));
        }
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
        Math.min(budgetMs + TERMINATE_GRACE_MS, MAX_TIMER_MS)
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
        exited = true;
        // An exit with no message means the thread died: terminated for the
        // wall clock, or killed by its own heap limit. A thread that already
        // reported an error exits here too, and has been answered already.
        if (failed) finish({ kind: "crash", message: "the Pine execution worker failed" });
        else if (code === 1) finish({ kind: "crash", message: "the script exhausted its memory limit", outOfMemory: true });
        else finish({ kind: "timeout", budgetMs });
      });
    });
  } finally {
    if (releaseWhenGone) void (releaseWhenGone as Promise<void>).then(() => pool.release());
    else pool.release();
  }
}

/** "45 seconds" or "30 minutes" (review L3: never "0 minutes"). */
function durationWords(ms: number): string {
  if (ms < 120_000) {
    const s = Math.max(1, Math.round(ms / 1000));
    return `${s} second${s === 1 ? "" : "s"}`;
  }
  return `${Math.round(ms / 60_000)} minutes`;
}

/*
 * ── R26 perf: native threads kept between runs ─────────────────────────────
 *
 * Every native run used to start a thread of its own and load the engine's
 * modules in it: 0.2–2 s per run from TypeScript source (tsx compiles every
 * module again in each thread), tens of ms from the build — for a settings
 * search, a cost paid per combination that was often larger than the
 * simulation itself. A finished thread now waits, idle, for the next run of
 * the backtest pool (`engine/native.worker.ts`, `persistent`); a run takes
 * one if there is one and starts one otherwise. Each run still holds one slot
 * of `backtestPool`, so no more threads compute at once than before.
 *
 * Everything that bounded a run still does, per run: the wall clock and a
 * cancel TERMINATE the thread (it is never handed another run), and so does
 * any failure of the thread; the heap ceiling is the thread's. To keep a
 * thread's own history from counting against a later run, it retires — is
 * not kept — after `NATIVE_THREAD_MAX_RUNS` runs or once its heap after a run
 * exceeds half the ceiling (kept feeds are at most a quarter of it), and an idle thread ends after
 * `NATIVE_THREAD_IDLE_MS`. `NATIVE_KEEP_THREADS=0` restores one thread per run.
 *
 * Feeds: a run whose caller names a reuse scope (one search, one Stress
 * analysis: each belongs to one account) sends only the feeds the thread does
 * not hold already, and only feeds marked shared (`mtf.ts` `markSharedFeed`:
 * the prepared-feed cache's entries, which every run reads as the same,
 * unchanged object) are kept. What a thread keeps is decided here, within
 * `NATIVE_THREAD_KEEP_MB` (LRU), and the thread is told what to drop, so the
 * two sides agree. A run in another scope, or with none, starts from nothing
 * on the thread. Within a scope the thread also reuses a strategy's signal
 * arrays when their inputs are the same (`engine/signalMemo.ts`). The result
 * is the same either way: the feeds a run reads are value-for-value the ones
 * it would have been sent, and reused signals are a copy of what the same
 * computation returned (`tests/nativeKeptThreads.test.ts`).
 */
const NATIVE_KEEP_THREADS = envInt("NATIVE_KEEP_THREADS", 1, 0, 1) === 1;
const NATIVE_THREAD_MAX_RUNS = envInt("NATIVE_THREAD_MAX_RUNS", 500, 1);
const NATIVE_THREAD_IDLE_MS = envInt("NATIVE_THREAD_IDLE_MS", 60_000, 0, MAX_TIMER_MS);
const NATIVE_THREAD_KEEP_BYTES = Math.min(envInt("NATIVE_THREAD_KEEP_MB", 512, 0), Math.floor(NATIVE_HEAP_MB / 4))
  * 1024 * 1024;
const NATIVE_THREAD_RETIRE_HEAP = NATIVE_HEAP_MB * 1024 * 1024 / 2;

interface KeptThread {
  worker: Worker;
  runs: number;
  /** The scope the thread's kept feeds belong to. */
  scope: string | null;
  /** Kept feed id → its bytes and the content hash of what was sent, least recently used first. */
  kept: Map<number, { bytes: number; hash: string }>;
  keptBytes: number;
  idleTimer: NodeJS.Timeout | null;
  exited: boolean;
}

const idleNativeThreads: KeptThread[] = [];
let nativeThreadsStarted = 0;
let feedsSent = 0;
let feedsReused = 0;
let signalHits = 0;
let signalMisses = 0;
let nativeOomRetries = 0;

/** Test seam (R26 review F2/F5): called just before a run is sent to its kept thread. */
let beforeNativePost: ((worker: Worker) => void) | null = null;
export function setBeforeNativePost(hook: ((worker: Worker) => void) | null): void {
  beforeNativePost = hook;
}

/**
 * Test seam: kept native threads started so far and idle now; feeds sent to them and reused there;
 * strategy signal computations reused there (hits) and computed (misses, scoped runs only).
 */
export function nativeThreadState(): {
  started: number; idle: number; feedsSent: number; feedsReused: number; signalHits: number; signalMisses: number;
  oomRetries: number; staleFeedsRefused: number;
} {
  return { started: nativeThreadsStarted, idle: idleNativeThreads.length, feedsSent, feedsReused, signalHits,
    signalMisses, oomRetries: nativeOomRetries, staleFeedsRefused };
}

/** Test seam: end every idle kept thread (its next run starts a fresh one). */
export async function endIdleNativeThreads(): Promise<void> {
  const gone = idleNativeThreads.splice(0).map((t) => {
    if (t.idleTimer) clearTimeout(t.idleTimer);
    return t.worker.terminate();
  });
  await Promise.all(gone);
}

function startKeptThread(): { thread: KeptThread; loaded: Promise<boolean> } {
  nativeThreadsStarted += 1;
  const worker = new Worker(nativeWorkerEntry(), {
    workerData: { mode: "native", persistent: true },
    resourceLimits: { maxOldGenerationSizeMb: NATIVE_HEAP_MB, maxYoungGenerationSizeMb: 64 },
  });
  const thread: KeptThread = { worker, runs: 0, scope: null, kept: new Map(), keptBytes: 0, idleTimer: null,
    exited: false };
  // An idle thread that fails is simply not used again (a busy one's run reports it, below).
  worker.on("error", (err) => { if (!thread.exited) console.error("[native] kept engine thread failed:", err.message); });
  worker.once("exit", () => {
    thread.exited = true;
    const at = idleNativeThreads.indexOf(thread);
    if (at >= 0) idleNativeThreads.splice(at, 1);
  });
  const loaded = new Promise<boolean>((resolve) => {
    const onMessage = (msg: { kind?: string }): void => {
      if (msg?.kind !== "loaded") return;
      worker.off("message", onMessage);
      resolve(true);
    };
    worker.on("message", onMessage);
    worker.once("exit", () => resolve(false));
    worker.once("error", () => resolve(false));
  });
  return { thread, loaded };
}

function parkKeptThread(thread: KeptThread): void {
  if (thread.exited) return;
  thread.worker.unref();
  if (NATIVE_THREAD_IDLE_MS > 0) {
    thread.idleTimer = setTimeout(() => {
      const at = idleNativeThreads.indexOf(thread);
      if (at >= 0) idleNativeThreads.splice(at, 1);
      void thread.worker.terminate();
    }, NATIVE_THREAD_IDLE_MS);
    thread.idleTimer.unref?.();
  }
  idleNativeThreads.push(thread);
}

/*
 * R26 review F3: a kept feed is never silently stale. "Shared feeds are never
 * changed" is a contract (`mtf.ts` markSharedFeed), not something the language
 * enforces — freezing the columns makes every later read and pack 10–100×
 * slower. So every scoped run hashes each shared feed's full content (every
 * value of every column, bit for bit: two FNV-1a lanes over the low and high
 * 32-bit words; each step is a bijection, so any single changed value always
 * changes the hash) and reuses the thread's copy only when the hash is the one
 * sent. A feed whose content changed in place is given a new id, sent again,
 * and reported as the defect it is. ≈3 ns per value on this thread, about what
 * packing the feed cost on every run before.
 */
const hashScratch = new Float64Array(1);
const hashWords = new Uint32Array(hashScratch.buffer);
const HASH_COLUMNS = ["time", "open", "high", "low", "close", "volume", "closeTime"] as const;
export function feedContentHash(bars: Bars): string {
  let lo = 0x811c9dc5 ^ bars.length;
  let hi = 0x811c9dc5;
  for (const name of HASH_COLUMNS) {
    const column = bars[name];
    lo = Math.imul(lo ^ column.length, 0x01000193);
    for (let i = 0; i < column.length; i++) {
      hashScratch[0] = column[i]!;
      lo = Math.imul(lo ^ hashWords[0]!, 0x01000193);
      hi = Math.imul(hi ^ hashWords[1]!, 0x01000193);
    }
  }
  return `${bars.length}:${(lo >>> 0).toString(16)}:${(hi >>> 0).toString(16)}`;
}
let changedFeedsWarned = 0;
let staleFeedsRefused = 0;

/** The feeds of one run as the kept thread is sent them, and what it must drop first. */
function feedRefs(thread: KeptThread, feeds: readonly Bars[], scope: string | null):
  { refs: NativeFeedRef[]; transfer: ArrayBuffer[]; evict: number[] } {
  if (scope === null || scope !== thread.scope) {
    thread.kept.clear();
    thread.keptBytes = 0;
    thread.scope = scope;
  }
  const refs: NativeFeedRef[] = [];
  const transfer: ArrayBuffer[] = [];
  const keep: { id: number; bytes: number; hash: string }[] = [];
  const used = new Set<number>();
  const evict: number[] = [];
  for (const bars of feeds) {
    let id = scope === null ? null : sharedFeedId(bars);
    const hash = id === null ? "" : feedContentHash(bars);
    if (id !== null && thread.kept.has(id)) {
      const held = thread.kept.get(id)!;
      thread.kept.delete(id);
      if (held.hash === hash) {
        thread.kept.set(id, held);
        used.add(id);
        refs.push({ resident: id });
        feedsReused += 1;
        continue;
      }
      // Changed in place after it was shared: drop the thread's copy, never use the old id again, send it anew.
      thread.keptBytes -= held.bytes;
      evict.push(id);
      staleFeedsRefused += 1;
      if (changedFeedsWarned++ < 5) {
        console.error(`[native] a shared feed (${bars.symbol} ${bars.interval}) changed after it was shared; `
          + "it was sent again, its kept copy was not used. This is a defect in whatever wrote to it.");
      }
      id = remarkSharedFeed(bars);
    }
    const one = packFeeds([bars]);
    transfer.push(...one.transfer);
    feedsSent += 1;
    const bytes = bars.length * 7 * 8;
    const keepIt = id !== null && !used.has(id) && bytes <= NATIVE_THREAD_KEEP_BYTES;
    if (keepIt) { keep.push({ id: id!, bytes, hash }); used.add(id!); }
    refs.push({ packed: one.packed[0] as PackedBars, keep: keepIt ? id : null });
  }
  // Room for what this run keeps, least recently used out first; never a feed this run reads.
  let bytes = thread.keptBytes + keep.reduce((sum, k) => sum + k.bytes, 0);
  for (const [id, held] of thread.kept) {
    if (bytes <= NATIVE_THREAD_KEEP_BYTES) break;
    if (used.has(id)) continue;
    thread.kept.delete(id);
    evict.push(id);
    bytes -= held.bytes;
  }
  for (const k of keep) thread.kept.set(k.id, { bytes: k.bytes, hash: k.hash });
  thread.keptBytes = bytes;
  if (bytes > NATIVE_THREAD_KEEP_BYTES) {
    // Over budget with only this run's own feeds left: keep nothing of it (rare: a huge single run).
    for (const k of keep) { thread.kept.delete(k.id); evict.push(k.id); thread.keptBytes -= k.bytes; }
    for (const r of refs) if ("packed" in r && r.keep !== null) r.keep = null;
    // `evict` names feeds the thread will not hold yet; dropping them there is a no-op.
  }
  return { refs, transfer, evict };
}

/**
 * One native run on a kept thread (see above), holding one `backtestPool`
 * slot from start to end. Outcomes are those of `inWorker`.
 */
async function inKeptNativeThread(
  input: NativeSimulationInput, budgetMs: number, signal: AbortSignal | undefined, scope: string | null,
  fresh: boolean,
): Promise<{ outcome: WorkerOutcome; reused: boolean }> {
  if (!(await backtestPool.acquire(signal))) return { outcome: { kind: "aborted" }, reused: false };
  let releaseWhenGone: Promise<void> | null = null;
  try {
    // R26 review F4: an idle thread already holding this scope first, so two searches on two lanes do not
    // keep clearing each other's kept feeds and signals; otherwise the most recently parked one.
    let thread: KeptThread | null = null;
    if (!fresh) {
      const mine = scope === null ? -1 : idleNativeThreads.findIndex((t) => t.scope === scope);
      thread = (mine >= 0 ? idleNativeThreads.splice(mine, 1)[0] : idleNativeThreads.pop()) ?? null;
    }
    const reused = thread !== null && thread.runs > 0;
    let loaded: Promise<boolean>;
    if (thread) {
      if (thread.idleTimer) { clearTimeout(thread.idleTimer); thread.idleTimer = null; }
      loaded = Promise.resolve(true);
    } else {
      ({ thread, loaded } = startKeptThread());
    }
    const t = thread;
    t.worker.ref();
    const outcome = await new Promise<WorkerOutcome>((resolve) => {
      let settled = false;
      let failed = false;
      let isLoaded = false;
      let keepThread = false;
      const kill = (): void => {
        if (t.exited) return;
        if (isLoaded) { void t.worker.terminate(); return; }
        // Terminated only once loaded (CMP-02: a thread killed mid-load can take the process down);
        // until then the slot stays taken, released when the thread has really gone (review L2).
        releaseWhenGone = new Promise<void>((done) => t.worker.once("exit", () => done()));
        void loaded.then(() => t.worker.terminate());
      };
      const finish = (outcome: WorkerOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killer);
        signal?.removeEventListener("abort", onAbort);
        t.worker.off("message", onMessage);
        t.worker.off("error", onError);
        t.worker.off("exit", onExit);
        if (keepThread && !t.exited) parkKeptThread(t);
        else kill();
        resolve(outcome);
      };
      const onAbort = (): void => finish({ kind: "aborted" });
      const killer = setTimeout(
        () => finish({ kind: "timeout", budgetMs }),
        Math.min(budgetMs + TERMINATE_GRACE_MS, MAX_TIMER_MS),
      );
      killer.unref?.();
      const onMessage = (msg: NativeWorkerResponse | { kind: "loaded" }): void => {
        if (msg.kind === "loaded") return;
        t.runs += 1;
        const heap = msg.heapUsed ?? Infinity;
        signalHits += msg.signalHits ?? 0;
        signalMisses += msg.signalMisses ?? 0;
        delete msg.heapUsed;
        delete msg.signalHits;
        delete msg.signalMisses;
        // A refusal for a changed engine means this thread is stale: never kept.
        keepThread = !(msg.kind === "native-error" && msg.engineChanged)
          && t.runs < NATIVE_THREAD_MAX_RUNS && heap <= NATIVE_THREAD_RETIRE_HEAP;
        finish(msg);
      };
      const onError = (err: Error): void => {
        failed = true;
        finish(crashOutcome(err, nativeWorkerEntry()));
      };
      const onExit = (code: number): void => {
        if (failed) finish({ kind: "crash", message: "the Pine execution worker failed" });
        else if (code === 1) finish({ kind: "crash", message: "the script exhausted its memory limit", outOfMemory: true });
        else finish({ kind: "timeout", budgetMs });
      };
      t.worker.on("message", onMessage);
      t.worker.on("error", onError);
      t.worker.on("exit", onExit);
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      void loaded.then((ok) => {
        isLoaded = ok;
        if (settled || !ok) return;
        // R26 review F2: a throw here (packing, a clone error, an allocation) ends the run as a failed thread,
        // never as an unhandled rejection or a run left waiting for its wall clock.
        try {
          const { refs, transfer, evict } = feedRefs(t, input.feeds, scope);
          const request: NativeThreadRequest = { kind: "run", scope, evict, input: { ...input, feeds: refs } };
          beforeNativePost?.(t.worker);
          t.worker.postMessage(request, transfer);
        } catch (err) {
          console.error("[native] could not send a run to its engine thread:", (err as Error)?.message);
          failed = true;
          finish({ kind: "crash", message: "the native engine thread could not be sent its run" });
        }
      });
    });
    return { outcome, reused };
  } finally {
    if (releaseWhenGone) void (releaseWhenGone as Promise<void>).then(() => backtestPool.release());
    else backtestPool.release();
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
  reuse?: { scope: string },
): Promise<NativeSimulationResult> {
  // OWNER17:CMP-06: never on a hosted-control-only server; the device runner may.
  assertHeavyWorkAllowed("a native backtest");
  if (signal?.aborted) throw new NativeRunAborted();
  let outcome: WorkerOutcome;
  if (NATIVE_KEEP_THREADS) {
    const first = await inKeptNativeThread(input, budgetMs, signal, reuse?.scope ?? null, false);
    outcome = first.outcome;
    // R26 review F5: a kept thread that had run before also held that history (kept feeds, signals); a run that
    // exhausted ITS heap gets one more try on a fresh thread, so the run is judged by its own memory alone.
    if (outcome.kind === "crash" && outcome.outOfMemory && first.reused && !signal?.aborted) {
      nativeOomRetries += 1;
      outcome = (await inKeptNativeThread(input, budgetMs, signal, reuse?.scope ?? null, true)).outcome;
    }
  } else {
    const { packed, transfer } = packFeeds(input.feeds);
    outcome = await inWorker({ mode: "native", input: { ...input, feeds: packed } }, budgetMs, signal,
      backtestPool, NATIVE_HEAP_MB, transfer);
  }
  switch (outcome.kind) {
    case "native": return outcome.result;
    case "native-error": throw outcome.engineChanged ? new NativeEngineChangedError() : new Error(outcome.message);
    case "aborted": throw new NativeRunAborted();
    case "timeout":
      throw new Error(`Stopped: this backtest's simulation ran longer than ${durationWords(budgetMs)}, `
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
export function backtestPoolState(): { running: number; queued: number; max: number; acquired: number } {
  return backtestPool.state();
}

/** Test seam: current run-pool occupancy. */
export function poolState(): { running: number; queued: number; max: number; acquired: number } {
  return runPool.state();
}

/** Test seam: research script checks holding (or waiting for) their one compile slot (CMP-10 review F3). */
export function researchCompileState(): { running: number; queued: number; max: number; acquired: number } {
  return researchCompileGate.state();
}

/** Test seam: current compile-pool occupancy. */
export function compilePoolState(): { running: number; queued: number; max: number; acquired: number } {
  return compilePool.state();
}
