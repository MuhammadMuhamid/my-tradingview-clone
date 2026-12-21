/**
 * Backtest worker — polls the queue and runs up to `BACKTEST_MAX_CONCURRENT`
 * backtests at once (OWNER17:CMP-02; two by default, `BACKTEST_MAX_CONCURRENT_RUNS`).
 * Claiming uses FOR UPDATE SKIP LOCKED, so several lanes, and several
 * processes, never claim the same row.
 *
 * The concurrency is real: this thread only reads and writes the database and
 * the providers; each simulation runs on a worker thread of its own — a
 * native run through `runNativeInWorker`, a Pine search combination through
 * `runPineInWorker` — from one pool sized to the lanes. A search's ranking
 * does not depend on which combination finished first: its rows are read in
 * plan order (`optimization_ordinal`) and a tie keeps that order.
 *
 * ── X-11: no run sits "running" for ever ───────────────────────────────────
 *
 * A process killed mid-run used to leave its row `running` permanently: no
 * terminal state was ever written, the delete refuses a running row, and every
 * page polled it indefinitely (P-10). Two things fix that, both here:
 *
 *   - While the worker owns a run it writes `heartbeat_at` every
 *     `HEARTBEAT_MS`. A running row whose heartbeat is older than
 *     `STALE_AFTER_MS` is marked interrupted by `sweepStaleRuns`, which this
 *     loop calls on every tick and the read routes call on every read — so a
 *     dead worker cannot hide its own runs, because it is not the one asked.
 *   - Cancel is cooperative. `requestCancel` ends a queued run at once and
 *     flags a running one; the heartbeat reads the flag back, and the engine's
 *     progress callback stops the run at its next step. A run whose flag is
 *     seen only after the simulation returns is still not saved.
 *
 * The bound is generous on purpose. The simulation used to be synchronous on
 * this thread, so the heartbeat could not tick while a long run was inside it;
 * it runs on a worker thread now (OWNER17:CMP-02), so the heartbeat beats and a
 * cancel terminates the thread at once. A run marked interrupted that does
 * finish afterwards still keeps its real result (the interrupted reason is
 * cleared when it is written).
 *
 * Interrupted and cancelled runs are `status = 'error'` with `end_reason` set
 * (migration 063): every reader that knows only queued|running|done|error
 * keeps working, and the ones that know more can say which kind of ending it
 * was.
 */
import type { FastifyBaseLogger } from "fastify";
import { pool, query } from "../db/pool";
import * as backtestRepo from "../repositories/backtests";
import type { BacktestRow } from "../types/backtest";
import { executeBacktest, nativeEngineFingerprint, type ExecuteOptions } from "./backtester";
import { executePineCombination } from "../pine/searchCombination";
import { pineEngineFingerprint } from "../pine/strategyRun";
import { BACKTEST_MAX_CONCURRENT, workerBudget } from "../pine/runInWorker";
import { NativeEngineChangedError } from "./nativeRun";
import { feedCacheStats } from "./feedCache";
import { WAITING_FOR_COMPUTER, assertHeavyWorkAllowed, isHostedControlOnly } from "../compute/executionMode";

const POLL_MS = 3000;

/*
 * R25 perf: a run queued by this process used to wait for the next poll
 * (up to POLL_MS, 1.5 s on average) before a free lane claimed it. The routes
 * that queue runs call `wakeBacktestWorker()` after their COMMIT, which runs
 * the same tick at once. Claiming is unchanged (FOR UPDATE SKIP LOCKED, at most
 * `lanes` at a time); another process still finds the row on its own poll.
 */
let wake: (() => void) | null = null;
export function wakeBacktestWorker(): void {
  wake?.();
}
export const HEARTBEAT_MS = 5_000;
export const STALE_AFTER_MS = 10 * 60_000;

export type EndReason = "cancelled" | "interrupted";

export const INTERRUPTED_MESSAGE =
  "Interrupted: the worker running this backtest stopped reporting for more than 10 minutes, "
  + "usually because the server or the worker was restarted. Nothing was saved. "
  + "Run it again with the same settings.";
export const CANCELLED_QUEUED_MESSAGE = "Cancelled before it started. Nothing was run.";
export const CANCELLED_RUNNING_MESSAGE = "Cancelled while it was running. Nothing was saved.";

/** Thrown from the engine's progress callback once a cancel has been seen. */
class RunCancelled extends Error {
  constructor() { super(CANCELLED_RUNNING_MESSAGE); }
}

/**
 * Mark every running backtest whose worker has gone quiet as interrupted.
 *
 * A row from before migration 063 has no heartbeat; its start time stands in,
 * so a run left `running` by an older build is recovered too. Returns the ids
 * it changed.
 */
export async function sweepStaleRuns(staleAfterMs = STALE_AFTER_MS, message = INTERRUPTED_MESSAGE): Promise<string[]> {
  // OWNER17:CMP-06: a run on one of the account's computers is judged by its own lease, below.
  const { rows } = await query<{ id: string }>(
    `UPDATE backtests
        SET status = 'error', end_reason = 'interrupted', error = $2, finished_at = now()
      WHERE status = 'running' AND compute_attempt_id IS NULL
        AND COALESCE(heartbeat_at, started_at, created_at) < now() - make_interval(secs => $1)
      RETURNING id`,
    [staleAfterMs / 1000, message],
  );
  const lost = await sweepLostDeviceAttempts();
  return [...rows.map((r) => r.id), ...lost.interrupted];
}

/**
 * OWNER17:CMP-06 — a computer's hold on a run (its lease) lasts while it
 * beats. A computer silent for `DEVICE_LEASE_MS` (killed, asleep, offline,
 * revoked) loses the run: it goes back to the queue for one of the account's
 * computers, never to this server, and its attempt id is dropped so a late
 * result from it is refused. After `MAX_DEVICE_ATTEMPTS` such losses the run
 * is Interrupted in words rather than retried for ever.
 */
export const DEVICE_LEASE_MS = 60_000;
export const MAX_DEVICE_ATTEMPTS = 3;
export const DEVICE_LOST_MESSAGE =
  `Interrupted: the computers that took this run stopped reporting ${MAX_DEVICE_ATTEMPTS} times, so it was not tried again. `
  + "Nothing was saved. Check that your computer stays awake and connected, then run it again.";
export const DEVICE_REQUEUED_NOTE =
  "The computer running this stopped reporting, so it is waiting for one of your computers again.";

/** The columns that tie a row to one computer's attempt, cleared together. */
export const RELEASE_DEVICE_COLUMNS = `status = 'queued', started_at = NULL, heartbeat_at = NULL,
  compute_device_id = NULL, compute_attempt_id = NULL, compute_envelope = NULL, compute_input_sha256 = NULL`;

export async function sweepLostDeviceAttempts(
  leaseMs = DEVICE_LEASE_MS,
): Promise<{ requeued: string[]; interrupted: string[] }> {
  const requeued = await query<{ id: string }>(
    `UPDATE backtests SET ${RELEASE_DEVICE_COLUMNS}, compute_stage = $3
      WHERE status = 'running' AND compute_attempt_id IS NOT NULL
        AND COALESCE(heartbeat_at, started_at) < now() - make_interval(secs => $1)
        AND compute_attempts < $2
      RETURNING id`,
    [leaseMs / 1000, MAX_DEVICE_ATTEMPTS, DEVICE_REQUEUED_NOTE],
  );
  const interrupted = await query<{ id: string }>(
    `UPDATE backtests SET status = 'error', end_reason = 'interrupted', error = $2, finished_at = now(),
            compute_attempt_id = NULL, compute_envelope = NULL
      WHERE status = 'running' AND compute_attempt_id IS NOT NULL
        AND COALESCE(heartbeat_at, started_at) < now() - make_interval(secs => $1)
      RETURNING id`,
    [leaseMs / 1000, DEVICE_LOST_MESSAGE],
  );
  return { requeued: requeued.rows.map((r) => r.id), interrupted: interrupted.rows.map((r) => r.id) };
}

/** At start-up a run is presumed orphaned once it has missed this many beats. */
export const STARTUP_STALE_AFTER_MS = 3 * HEARTBEAT_MS;
export const RESTART_INTERRUPTED_MESSAGE =
  "Interrupted: the server restarted while this backtest was running. Nothing was saved. "
  + "Run it again with the same settings.";

/**
 * RES-01: when this process starts, a run still `running` from before is not
 * left looking alive for the ten-minute bound. Any run whose heartbeat is
 * older than a few beats is marked interrupted at once — a restarted server
 * owns nothing yet, so the only runs with a fresh heartbeat are another live
 * worker's. Such a run is not lost: its worker keeps beating (the simulation
 * runs on a worker thread, OWNER17:CMP-02), and a run that was swept and does
 * finish keeps its real result (see `processNextBacktest`).
 *
 * Queued combinations of a search are untouched and run after the restart;
 * the search's progress shows the interrupted ones.
 */
export async function sweepAtStartup(): Promise<string[]> {
  return sweepStaleRuns(STARTUP_STALE_AFTER_MS, RESTART_INTERRUPTED_MESSAGE);
}

export type CancelOutcome =
  | { outcome: "cancelled" }   // was queued: ended now, nothing ran
  | { outcome: "cancelling" }  // is running: the worker stops at its next check
  | { outcome: "finished" }    // already ended; nothing to cancel
  | { outcome: "not_found" };

/**
 * Ask a run to stop. A queued run ends immediately; a running one is flagged
 * and the worker that owns it ends it. A running run whose worker is already
 * gone is swept to interrupted first, so the answer is never "cancelling" for
 * a run nobody will ever stop.
 */
export async function requestCancel(id: string): Promise<CancelOutcome> {
  const queued = await query<{ id: string }>(
    `UPDATE backtests
        SET status = 'error', end_reason = 'cancelled', error = $2,
            cancel_requested_at = now(), finished_at = now()
      WHERE id = $1 AND status = 'queued'
      RETURNING id`,
    [id, CANCELLED_QUEUED_MESSAGE],
  );
  if (queued.rows.length > 0) return { outcome: "cancelled" };
  /*
   * OWNER17:CMP-06: a run held by one of the account's computers ends here and
   * now — this server owns its state. The computer is told on its next beat
   * and stops; a result it sends afterwards is refused.
   */
  const onDevice = await query<{ id: string }>(
    `UPDATE backtests
        SET status = 'error', end_reason = 'cancelled', error = $2, cancel_requested_at = now(), finished_at = now(),
            compute_attempt_id = NULL, compute_envelope = NULL
      WHERE id = $1 AND status = 'running' AND compute_attempt_id IS NOT NULL
      RETURNING id`,
    [id, CANCELLED_RUNNING_MESSAGE],
  );
  if (onDevice.rows.length > 0) return { outcome: "cancelled" };
  await sweepStaleRuns();
  const running = await query<{ id: string }>(
    `UPDATE backtests SET cancel_requested_at = COALESCE(cancel_requested_at, now())
      WHERE id = $1 AND status = 'running'
      RETURNING id`,
    [id],
  );
  if (running.rows.length > 0) {
    // R25 perf: a run on THIS process's lane stops now, not at its next heartbeat (up to HEARTBEAT_MS later).
    // The flag is already stored; this only does at once what that heartbeat would do on reading it.
    runningHere.get(id)?.();
    return { outcome: "cancelling" };
  }
  const { rows } = await query<{ id: string }>("SELECT id FROM backtests WHERE id = $1", [id]);
  return rows.length > 0 ? { outcome: "finished" } : { outcome: "not_found" };
}

/** What the read routes add to a backtest row (the repository does not map these columns). */
export interface JobState {
  endReason: EndReason | null;
  cancelRequested: boolean;
  heartbeatAt: string | null;
  /** OWNER17:CMP-06: the name of the account's computer running it, or null (this server, or not running). */
  computeDevice: string | null;
  /** OWNER17:CMP-06: why a queued run has not started, when it is waiting for one of the account's computers. */
  computeWaiting: string | null;
  /**
   * OWNER17:CMP-08: what the computer holding a running run last reported
   * (`preparing` = this server is reading its history, `sent`, `simulating`,
   * `uploading`), or null when no computer holds it.
   */
  computeStage: string | null;
  /** OWNER17:CMP-08: how many times one of the account's computers has taken it (more than 1 = retried). */
  computeAttempts: number;
}

/** OWNER17:CMP-06: what a queued run waits for on a hosted-control-only server, or null. */
export function computeWaitingSentence(r: { status: string; strategy_id: number | null; owner_known: boolean;
  compute_stage: string | null }): string | null {
  if (r.status !== "queued" || !isHostedControlOnly()) return null;
  if (!r.owner_known) {
    return "Waiting: this run has no owning account, so none of "
      + "your computers may take it, and this server does not run research.";
  }
  // A queued row's stage is only ever this server's note on why it waits again
  // (lost lease, disconnected or stopped computer: CMP-06/08); say it first.
  return r.compute_stage ? `${r.compute_stage} ${WAITING_FOR_COMPUTER}` : WAITING_FOR_COMPUTER;
}

export async function jobStates(ids: readonly string[]): Promise<Map<string, JobState>> {
  if (ids.length === 0) return new Map();
  const { rows } = await query<{
    id: string; end_reason: EndReason | null; cancel_requested_at: Date | null; heartbeat_at: Date | null;
    status: string; strategy_id: number | null; owner_known: boolean; compute_stage: string | null;
    device_name: string | null; compute_attempts: number; held: boolean;
  }>(
    `SELECT b.id, b.end_reason, b.cancel_requested_at, b.heartbeat_at, b.status, b.strategy_id, b.compute_stage,
            b.compute_attempts, (b.status = 'running' AND b.compute_attempt_id IS NOT NULL) AS held,
            (CASE WHEN b.optimization_run_id IS NULL THEN b.owner_user_id ELSE r.owner_user_id END) IS NOT NULL AS owner_known,
            CASE WHEN b.status = 'running' AND b.compute_attempt_id IS NOT NULL THEN d.name END AS device_name
       FROM backtests b
       LEFT JOIN optimization_runs r ON r.id = b.optimization_run_id
       LEFT JOIN ai_tokens d ON d.id = b.compute_device_id
      WHERE b.id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, {
    endReason: r.end_reason,
    cancelRequested: r.cancel_requested_at !== null,
    heartbeatAt: r.heartbeat_at ? r.heartbeat_at.toISOString() : null,
    computeDevice: r.device_name,
    computeWaiting: computeWaitingSentence(r),
    computeStage: r.held ? r.compute_stage : null,
    computeAttempts: r.compute_attempts,
  }]));
}

/** The row with its job state attached, for a response. Unknown ids get the neutral state. */
export function withJobState<T extends { id: string }>(row: T, states: Map<string, JobState>): T & JobState {
  return { ...row, ...(states.get(row.id) ?? { endReason: null, cancelRequested: false, heartbeatAt: null,
    computeDevice: null, computeWaiting: null, computeStage: null, computeAttempts: 0 }) };
}

/**
 * Beat once; report whether a cancel has been asked for.
 *
 * A row that is no longer `running` was swept as interrupted while the event
 * loop was inside a long simulation. That is not a reason to stop: the run is
 * alive after all, and its result is written (and the interrupted reason
 * cleared) when it finishes.
 */
/** In-process lanes' running jobs: what their heartbeat does on reading a cancel flag (see `requestCancel`). */
const runningHere = new Map<string, () => void>();

async function beat(id: string): Promise<boolean> {
  const { rows } = await query<{ cancel_requested_at: Date | null }>(
    // OWNER17:CMP-07: never a row one of the account's computers holds (its lease is its own beat).
    `UPDATE backtests SET heartbeat_at = now()
      WHERE id = $1 AND status IN ('running', 'error') AND compute_attempt_id IS NULL
      RETURNING cancel_requested_at`,
    [id],
  );
  return rows[0]?.cancel_requested_at != null;
}

/**
 * OWNER17:CMP-07 — the rows an in-process lane may still write its ending to.
 *
 * A lane claims a queued row (SKIP LOCKED) and is its only in-process writer.
 * It may end the row while the row is still `running`, or after a sweep marked
 * it interrupted (the run was alive after all: its real result is kept). It
 * may NOT write over a row that ended another way since — finished, cancelled
 * or failed — nor over a row one of the account's computers holds or ran
 * (`compute_device_id`: kept after a computer's result, cleared only when a
 * lost computer's row goes back to the queue). A refused write changes
 * nothing: the newer state stands.
 */
export const IN_PROCESS_OWNS = `compute_attempt_id IS NULL AND compute_device_id IS NULL
  AND (status = 'running' OR (status = 'error' AND end_reason = 'interrupted'))`;

async function endCancelled(id: string): Promise<boolean> {
  const { rows } = await query(
    `UPDATE backtests SET status = 'error', end_reason = 'cancelled', error = $2, finished_at = now()
      WHERE id = $1 AND ${IN_PROCESS_OWNS} RETURNING id`,
    [id, CANCELLED_RUNNING_MESSAGE],
  );
  return rows.length > 0;
}

/** An in-process ending that is not a result: written only while the row is still the lane's. */
async function endInProcess(id: string, error: string, endReason: EndReason | null): Promise<boolean> {
  const { rows } = await query(
    `UPDATE backtests SET status = 'error', end_reason = $3, error = $2, finished_at = now()
      WHERE id = $1 AND ${IN_PROCESS_OWNS} RETURNING id`,
    [id, error, endReason],
  );
  return rows.length > 0;
}

export type InProcessFinish = "finished" | "cancelled" | "superseded";

/**
 * OWNER17:CMP-07: write an in-process result only onto a row that is still the
 * lane's (`IN_PROCESS_OWNS`), with the row locked so a cancel, a computer's
 * claim or a second writer cannot land between the check and the write. A
 * cancel asked for before the write wins (nothing is saved, as a cancel
 * promises); a row that ended another way keeps its newer state.
 */
export async function finishInProcess(
  id: string, output: Parameters<typeof backtestRepo.finishBacktest>[1],
): Promise<InProcessFinish> {
  const client = await pool.connect();
  const sql = (text: string, params?: unknown[]) => client.query(text, params);
  try {
    await client.query("BEGIN");
    const { rows: [row] } = await client.query<{ ours: boolean; cancel: boolean }>(
      `SELECT (${IN_PROCESS_OWNS}) AS ours, cancel_requested_at IS NOT NULL AS cancel
         FROM backtests WHERE id = $1 FOR UPDATE`, [id]);
    if (!row?.ours) { await client.query("ROLLBACK"); return "superseded"; }
    if (row.cancel) {
      await sql(`UPDATE backtests SET status = 'error', end_reason = 'cancelled', error = $2, finished_at = now()
                  WHERE id = $1`, [id, CANCELLED_RUNNING_MESSAGE]);
      await client.query("COMMIT");
      return "cancelled";
    }
    await backtestRepo.finishBacktest(id, output, sql);
    // A run swept as interrupted that did finish keeps its real result.
    await sql("UPDATE backtests SET end_reason = NULL, error = NULL WHERE id = $1 AND end_reason IS NOT NULL", [id]);
    await client.query("COMMIT");
    return "finished";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

type Execute = (
  job: BacktestRow, log: (msg: string) => void,
  options?: { signal?: AbortSignal; warmupFloorMs?: Record<string, number> },
) => ReturnType<typeof executeBacktest>;

/**
 * PINEOPT-01: a combination of a Pine settings search (no native strategy,
 * a Pine revision instead) runs on the Pine worker pool; every other row on
 * the native engine, as before.
 */
export const executeQueuedRow = (
  job: BacktestRow, log: (msg: string) => void, options?: ExecuteOptions,
): ReturnType<typeof executeBacktest> => job.strategyId === null
  ? executePineCombination(job, log, options)
  : executeBacktest(job, log, options);

export const ENGINE_CHANGED_MESSAGE =
  "Not run: this server's engine changed after the search started, so this setting would not be computed "
  + "the same way as the ones already tested. Start the search again to compare on one engine.";

/**
 * RES-01 review F3: a combination of a search runs only on the engine the
 * search recorded at creation. A server updated mid-search would otherwise
 * rank rows from two engines together. True when the job was ended here.
 */
export async function refuseIfEngineChanged(job: BacktestRow): Promise<{ refused: boolean; warmupFloorMs?: Record<string, number> }> {
  if (!job.optimizationRunId) return { refused: false };
  const { rows } = await query<{ fingerprint: string | null; floors: Record<string, number> | null; pine: boolean }>(
    `SELECT input_manifest->'engine'->>'fingerprint' AS fingerprint,
            input_manifest->'dataset'->'warmupFloorMs' AS floors,
            pine_source IS NOT NULL AS pine
       FROM optimization_runs WHERE id = $1`,
    [job.optimizationRunId],
  );
  const recorded = rows[0]?.fingerprint ?? null;
  // PINEOPT-01: a Pine search recorded the Pine engine (interpreter + native broker/metrics).
  const current = rows[0]?.pine ? pineEngineFingerprint() : nativeEngineFingerprint();
  // RESBT-01 review F1: the search's fixed warm-up start, when its venue keeps only recent history.
  if (recorded === current) return { refused: false, ...(rows[0]?.floors ? { warmupFloorMs: rows[0].floors } : {}) };
  await query(
    `UPDATE backtests SET status = 'error', end_reason = 'interrupted', error = $2, finished_at = now()
      WHERE id = $1 AND status = 'running'`,
    [job.id, ENGINE_CHANGED_MESSAGE],
  );
  return { refused: true };
}

/**
 * Claim and run one queued backtest. Returns false when the queue was empty.
 * `execute` is injectable so the lifecycle can be tested without market data.
 */
export async function processNextBacktest(
  log: Pick<FastifyBaseLogger, "info" | "error">,
  execute: Execute = executeQueuedRow,
  heartbeatMs = HEARTBEAT_MS,
): Promise<boolean> {
  // OWNER17:CMP-06: an in-process lane exists only where this server runs research itself.
  assertHeavyWorkAllowed("a queued backtest");
  const job = await backtestRepo.claimNextQueued();
  if (!job) return false;
  const search = await refuseIfEngineChanged(job);
  if (search.refused) {
    log.info({ backtestId: job.id }, "search combination not run: engine changed since the search started");
    return true;
  }
  log.info({ backtestId: job.id, symbol: job.symbol }, "backtest started");
  let stop = await beat(job.id);
  /*
   * RESBT-01: a cancel seen by the heartbeat also aborts a provider download
   * in flight (the canonical path passes this signal to every read), so a
   * run waiting on Coinbase or Kraken stops at once rather than at the next
   * page or feed boundary.
   */
  const downloads = new AbortController();
  if (stop) downloads.abort();
  const timer = setInterval(() => {
    beat(job.id).then((s) => { if (s) { stop = true; downloads.abort(); } }).catch(() => { /* next beat retries */ });
  }, heartbeatMs);
  runningHere.set(job.id, () => { stop = true; downloads.abort(); });
  try {
    const output = await execute(job, (msg) => {
      if (stop) throw new RunCancelled();
      log.info({ backtestId: job.id }, msg);
    }, { signal: downloads.signal, ...(search.warmupFloorMs ? { warmupFloorMs: search.warmupFloorMs } : {}) });
    // The flag may have been set just as the simulation returned.
    if (stop || await beat(job.id)) {
      await endCancelled(job.id);
      log.info({ backtestId: job.id }, "backtest cancelled");
      return true;
    }
    // OWNER17:CMP-07: written only while the row is still this lane's; a cancel that landed first wins.
    const written = await finishInProcess(job.id, output);
    if (written !== "finished") {
      log.info({ backtestId: job.id, outcome: written }, written === "cancelled"
        ? "backtest cancelled" : "backtest result not written: the run ended another way meanwhile");
      return true;
    }
    log.info(
      // OWNER17:CMP-03: the feed cache's size and use, with every finished run.
      { backtestId: job.id, trades: output.metrics.totalTrades, netPct: output.metrics.netProfitPct,
        feedCache: feedCacheStats() },
      "backtest finished",
    );
  } catch (err) {
    // An aborted download surfaces as the fetch's own error; it was a cancel.
    if (err instanceof RunCancelled || stop) {
      await endCancelled(job.id);
      log.info({ backtestId: job.id }, "backtest cancelled");
    } else if (err instanceof NativeEngineChangedError) {
      /*
       * Review M1: the thread that would have run it loaded engine code (or
       * settings) other than the ones this server — and a search's recorded
       * fingerprint — describe. Nothing was computed or saved; a search's
       * combination says so in the search's own words.
       */
      await endInProcess(job.id, job.optimizationRunId ? ENGINE_CHANGED_MESSAGE : err.message, "interrupted");
      log.error({ backtestId: job.id }, "backtest not run: the engine on disk is not the one this server started with");
    } else {
      const message = (err as Error).message;
      // OWNER17:CMP-07: a late failure never turns a finished, cancelled or computer-held run into an error.
      await endInProcess(job.id, message, null);
      log.error({ backtestId: job.id, err: message }, "backtest failed");
    }
  } finally {
    clearInterval(timer);
    runningHere.delete(job.id);
  }
  return true;
}

/**
 * OWNER17:CMP-02: `lanes` independent copies of the one-at-a-time loop. Each
 * claims (SKIP LOCKED) and runs a job until the queue is empty, then stops;
 * every tick sweeps stale runs and restarts the lanes that stopped. `execute`
 * is injectable for the test that proves the lanes overlap.
 */
export function startBacktestWorker(
  log: FastifyBaseLogger,
  opts: { lanes?: number; execute?: Execute; pollMs?: number; heartbeatMs?: number } = {},
): { stop: () => void } {
  // OWNER17:CMP-06: a hosted-control-only server has no in-process executor at all.
  assertHeavyWorkAllowed("the backtest worker");
  const lanes = Math.max(1, opts.lanes ?? BACKTEST_MAX_CONCURRENT);
  // Review M2: the threads and heap this process may use, stated once.
  log.info({ ...workerBudget(), lanes, feedCacheMb: feedCacheStats().maxBytes / 1024 / 1024 }, "backtest worker started");
  let active = 0;
  let sweeping = false;
  let stopped = false;

  const lane = async (): Promise<void> => {
    active += 1;
    try {
      while (!stopped && await processNextBacktest(log, opts.execute, opts.heartbeatMs)) { /* next */ }
    } catch (err) {
      log.error({ err: (err as Error).message }, "backtest worker tick failed");
    } finally {
      active -= 1;
    }
  };

  const tick = async (): Promise<void> => {
    if (sweeping || stopped) return;
    sweeping = true;
    try {
      const swept = await sweepStaleRuns();
      if (swept.length > 0) log.warn({ backtestIds: swept }, "backtests marked interrupted (stale heartbeat)");
    } catch (err) {
      log.error({ err: (err as Error).message }, "backtest worker tick failed");
    } finally {
      sweeping = false;
    }
    while (!stopped && active < lanes) void lane();
  };

  const interval = setInterval(() => void tick(), opts.pollMs ?? POLL_MS);
  const nudge = (): void => void tick();
  wake = nudge;
  void sweepAtStartup()
    .then((swept) => {
      if (swept.length > 0) log.warn({ backtestIds: swept }, "backtests marked interrupted (server restarted)");
    })
    .catch((err) => log.error({ err: (err as Error).message }, "start-up sweep failed"))
    .finally(() => void tick());
  /*
   * R25 reliability (verified on a real restart): a process killed and restarted within a few seconds left
   * its runs' heartbeats fresh, so the start-up sweep (missed >= 3 beats) skipped them and they — and their
   * search — read "running" until the ordinary 10-minute sweep. The same start-up rule is applied once more
   * when those beats are certainly missed; a run another live process still owns keeps beating and is not
   * touched, exactly as at start-up.
   */
  const afterStartup = setTimeout(() => {
    if (stopped) return;
    void sweepAtStartup()
      .then((swept) => {
        if (swept.length > 0) log.warn({ backtestIds: swept }, "backtests marked interrupted (server restarted)");
      })
      .catch((err) => log.error({ err: (err as Error).message }, "start-up sweep failed"))
      .finally(() => void tick());
  }, STARTUP_STALE_AFTER_MS + 1_000);
  afterStartup.unref?.();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(afterStartup);
      clearInterval(interval);
      if (wake === nudge) wake = null;
    },
  };
}

/**
 * OWNER17:CMP-06: what a hosted-control-only server runs instead of the
 * worker — the sweeps, and nothing that executes. Runs left `running` by an
 * earlier in-process build are interrupted at start-up as before; a computer
 * that stopped beating loses its run back to the queue (its own lease).
 */
export function startComputeControl(
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">, pollMs = POLL_MS,
): { stop: () => void } {
  const sweep = async (startup: boolean): Promise<void> => {
    try {
      const swept = startup ? await sweepAtStartup() : await sweepStaleRuns();
      if (swept.length > 0) log.warn({ backtestIds: swept }, "backtests marked interrupted");
    } catch (err) {
      log.error({ err: (err as Error).message }, "compute control sweep failed");
    }
  };
  void sweep(true);
  const interval = setInterval(() => void sweep(false), pollMs);
  interval.unref();
  return { stop: () => clearInterval(interval) };
}
