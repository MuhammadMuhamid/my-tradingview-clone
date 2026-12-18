/**
 * OWNER17:CMP-06 — the backtest queue, served to the account's own computers.
 *
 * Not a second scheduler: the rows, the SKIP LOCKED claim, the heartbeat, the
 * cancel flag, the search's engine check and `finishBacktest` are the queue's
 * own (`engine/worker.ts`, `repositories/backtests.ts`). What a computer adds
 * is an attempt: a claim stamps the row with the computer's token id
 * (`compute_device_id`) and a fresh `compute_attempt_id`; every heartbeat and
 * the result must name both, so a duplicate, late, replaced or cancelled
 * attempt changes nothing.
 *
 * Split of the work (the CMP-02 seam): this server does the database and
 * provider half (`prepareNativeRun`) at claim time and keeps the result's
 * envelope on the row; the computer runs the simulation (`runNativeInWorker`,
 * the same engine files and engine-fingerprint refusal); this server then
 * assembles and stores the result (`assembleNativeOutput`, `finishBacktest`).
 *
 * Ownership: a computer belongs to one account (its token's), and claims only
 * that account's rows — an ordinary run by its `owner_user_id`, a search
 * setting by its search's. OWNER17:ACCT-A review L1: a Stress window carries
 * its analysis's owner, so (on a local server, where Stress runs) that
 * account's own computer may take it like any of its backtests — same claim,
 * attempt, engine check and `finishBacktest`. A row with no owner is never
 * offered. Another account's row is "not found".
 */
import { createHash } from "node:crypto";
import { pool, query } from "../db/pool";
import * as backtestRepo from "../repositories/backtests";
import * as aiTokens from "../repositories/aiTokens";
import {
  assembleNativeOutput, feedBarCosts, nativeEngineFingerprint, prepareNativeRun, type BacktestOutput, type NativeEnvelope,
} from "../engine/backtester";
import { nativeEngineIdentity, type NativeSimulationInput, type NativeSimulationResult } from "../engine/nativeRun";
import {
  CANCELLED_RUNNING_MESSAGE, DEVICE_LEASE_MS, ENGINE_CHANGED_MESSAGE, HEARTBEAT_MS, MAX_DEVICE_ATTEMPTS, RELEASE_DEVICE_COLUMNS,
  refuseIfEngineChanged, sweepLostDeviceAttempts,
} from "../engine/worker";
import { envInt } from "../pine/runInWorker";
import { limitsFor } from "../optimizer/searchLimits";
import { isComputeDevice } from "../security/aiTokens";
import { INTERVAL_MS, isInterval, type Interval } from "../types/market";
import type { BacktestRow } from "../types/backtest";
import { WireError, decodeWire, encodeNativeInput, encodeWire } from "./wire";

/** A computer: its token's id, its account, its name, and the account session version the token is bound to. */
export interface Device { id: string; userId: string; name: string; sessionVersion: number }

/** The account that owns a backtest row, as SQL over `b` (the row) and `r` (its search). */
const OWNER_SQL = "(CASE WHEN b.optimization_run_id IS NULL THEN b.owner_user_id ELSE r.owner_user_id END)";

export const ENGINE_MISMATCH =
  "This computer runs a different version of the Trading Scene engine than the website, so it may not run research "
  + "for it (its results would not be comparable). Update Trading Scene on this computer, then start it again.";

export type EngineIdentity = NativeSimulationInput["engine"];

export function engineMatches(stated: unknown): boolean {
  const here = nativeEngineIdentity();
  const s = stated as Partial<EngineIdentity> | null;
  return !!s && s.code === here.code && s.corrections === here.corrections && s.merge === here.merge;
}

export interface ClaimedJob {
  id: string;
  attemptId: string;
  kind: "native";
  symbol: string;
  timeframe: string;
  /** The input as wire text (`compute/wire.ts`), and its sha256 — the result must name it. */
  input: string;
  inputSha256: string;
}

type Log = { info: (o: object, m: string) => void; error: (o: object, m: string) => void };

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/*
 * OWNER17:CMP-06 review M3: a claim makes THIS server read the run's data
 * (provider downloads, folding, hashing, encoding), inside the computer's
 * request. So each claim is bounded, the same for every account:
 *  - before anything is read, by a search setting's per-setting bounds
 *    (`limitsFor()`: chart bars and candles over every feed, warm-up
 *    included — the arithmetic the request checks use, `feedBarCosts`);
 *  - after, by the size of what would be handed over (`MAX_CLAIM_INPUT_BYTES`:
 *    that many candles as 7 Float64 columns in base64, plus room for the rest);
 *  - and an account has at most `COMPUTE_CLAIMS_PER_ACCOUNT` claims being
 *    prepared at once (default 2), whatever number of computers or lanes it runs.
 * A run over a bound ends in words; it would never fit.
 */
export const CLAIM_LIMITS = limitsFor();
export const MAX_CLAIM_INPUT_BYTES = Math.ceil(CLAIM_LIMITS.candlesPerSetting * 7 * 8 * 4 / 3) + 8 * 1024 * 1024;
export const CLAIMS_PER_ACCOUNT = envInt("COMPUTE_CLAIMS_PER_ACCOUNT", 2, 1, 16);
const claimsInFlight = new Map<string, number>();

/** Claims being prepared for this account right now (for tests and the route). */
export const claimsPreparing = (userId: string): number => claimsInFlight.get(userId) ?? 0;

const n = (v: number): string => v.toLocaleString("en-US");

/** Why this claimed run is too large for a computer's claim, or null. Reads only its strategy's key. */
async function claimCostProblem(job: BacktestRow): Promise<string | null> {
  if (!isInterval(job.timeframe) || job.strategyId === null) return null;
  const { rows: [strategy] } = await query<{ key: string }>("SELECT key FROM strategies WHERE id = $1", [job.strategyId]);
  if (!strategy) return null; // prepareNativeRun says what is wrong, as before
  return deviceRunCostProblem(strategy.key, job.params, job.symbol, job.timeframe, Date.parse(job.startTime), Date.parse(job.endTime));
}

/**
 * Why a run is too large for a computer's claim, or null — pure, so the
 * Backtest route refuses it at submission on a hosted-control-only server
 * (OWNER17:ACCT-A recheck N2) with the same sentence a claim would end it with.
 */
export function deviceRunCostProblem(
  strategyKey: string, params: BacktestRow["params"], symbol: string, timeframe: Interval, startMs: number, endMs: number,
): string | null {
  const bars = Math.ceil((endMs - startMs) / INTERVAL_MS[timeframe]);
  if (bars > CLAIM_LIMITS.barsPerSetting) {
    return `This period is ${n(bars)} ${timeframe} bars; a run on your computers may simulate at most `
      + `${n(CLAIM_LIMITS.barsPerSetting)}. Shorten the period or use a longer timeframe.`;
  }
  let loaded = 0;
  try {
    loaded = (feedBarCosts(strategyKey, params, symbol, timeframe, startMs, endMs) ?? [])
      .reduce((sum, f) => sum + f.bars, 0);
  } catch { return null; } // settings the strategy refuses: prepareNativeRun says so
  if (!Number.isFinite(loaded) || loaded > CLAIM_LIMITS.candlesPerSetting) {
    return `This run would load ${Number.isFinite(loaded) ? n(loaded) : "too many"} candles across the timeframes `
      + `its strategy reads, warm-up included; a run on your computers may load at most ${n(CLAIM_LIMITS.candlesPerSetting)}. `
      + "Choose a shorter period or settings that use coarser timeframes.";
  }
  return null;
}

/** End a claimed attempt in words (it is not handed over and will not be retried). */
async function endClaimed(jobId: string, attemptId: string, message: string): Promise<void> {
  await query(
    `UPDATE backtests SET status = 'error', error = $3, end_reason = NULL, finished_at = now(),
            compute_attempt_id = NULL, compute_envelope = NULL, compute_stage = 'ended'
      WHERE id = $1 AND compute_attempt_id = $2 AND status = 'running'`,
    [jobId, attemptId, message]);
}

/**
 * Claim the account's next queued native run for this computer, prepare its
 * input here (database and providers only), and hand it over. Null when there
 * is nothing to run (or what was claimed ended before it could be handed over,
 * e.g. a market that cannot be read: that row then says why, as before).
 */
export async function claimForDevice(device: Device, log: Log): Promise<ClaimedJob | null | "busy"> {
  const held = claimsPreparing(device.userId);
  if (held >= CLAIMS_PER_ACCOUNT) return "busy";
  claimsInFlight.set(device.userId, held + 1);
  try {
    return await claimOne(device, log);
  } finally {
    const left = claimsPreparing(device.userId) - 1;
    if (left > 0) claimsInFlight.set(device.userId, left); else claimsInFlight.delete(device.userId);
  }
}

async function claimOne(device: Device, log: Log): Promise<ClaimedJob | null> {
  // A computer that went quiet loses its run back to the queue before anyone claims.
  await sweepLostDeviceAttempts();
  const { rows } = await query<backtestRepo.DbBacktest & { compute_attempt_id: string }>(
    `WITH pick AS (
       SELECT q.id FROM backtests q LEFT JOIN optimization_runs r ON r.id = q.optimization_run_id
        WHERE q.status = 'queued' AND q.strategy_id IS NOT NULL
          AND (CASE WHEN q.optimization_run_id IS NULL THEN q.owner_user_id ELSE r.owner_user_id END) = $1
        ORDER BY (q.optimization_run_id IS NOT NULL) ASC,
                 (SELECT max(s.started_at) FROM backtests s
                   WHERE s.optimization_run_id = q.optimization_run_id) ASC NULLS FIRST,
                 q.created_at ASC, q.optimization_ordinal ASC NULLS LAST, q.id ASC
        LIMIT 1
        FOR UPDATE OF q SKIP LOCKED)
     UPDATE backtests b
        SET status = 'running', started_at = now(), heartbeat_at = now(), compute_device_id = $2,
            compute_attempt_id = gen_random_uuid(), compute_attempts = b.compute_attempts + 1,
            compute_stage = 'preparing', compute_envelope = NULL, compute_input_sha256 = NULL
       FROM pick WHERE b.id = pick.id
     RETURNING b.*`,
    [device.userId, device.id],
  );
  const claimed = rows[0];
  if (!claimed) return null;
  const job = backtestRepo.toBacktestRow(claimed);
  const attemptId = claimed.compute_attempt_id;
  log.info({ backtestId: job.id, deviceId: device.id, attemptId }, "backtest claimed by a computer");

  const search = await refuseIfEngineChanged(job);
  if (search.refused) return null;

  const tooLarge = await claimCostProblem(job);
  if (tooLarge) {
    await endClaimed(job.id, attemptId, tooLarge);
    log.info({ backtestId: job.id, deviceId: device.id }, "claim refused before its data was read: too large");
    return null;
  }

  // While the data is read here, the row beats for the computer; a cancel aborts the reads.
  const reads = new AbortController();
  const stillOurs = async (): Promise<boolean> => {
    const { rows: alive } = await query(
      `UPDATE backtests SET heartbeat_at = now()
        WHERE id = $1 AND compute_attempt_id = $2 AND status = 'running' RETURNING id`, [job.id, attemptId]);
    return alive.length > 0;
  };
  const timer = setInterval(() => {
    stillOurs().then((ok) => { if (!ok) reads.abort(); }).catch(() => { /* the next beat retries */ });
  }, HEARTBEAT_MS);
  let input: NativeSimulationInput;
  let envelope: NativeEnvelope;
  try {
    ({ input, envelope } = await prepareNativeRun(job, (msg) => log.info({ backtestId: job.id }, msg), {
      signal: reads.signal, ...(search.warmupFloorMs ? { warmupFloorMs: search.warmupFloorMs } : {}),
    }));
  } catch (err) {
    if (!reads.signal.aborted) {
      await query(
        `UPDATE backtests SET status = 'error', error = $3, end_reason = NULL, finished_at = now(),
                compute_attempt_id = NULL, compute_envelope = NULL
          WHERE id = $1 AND compute_attempt_id = $2 AND status = 'running'`,
        [job.id, attemptId, (err as Error).message]);
      log.error({ backtestId: job.id, err: (err as Error).message }, "backtest failed while its data was read");
    }
    return null;
  } finally {
    clearInterval(timer);
  }
  const wire = encodeNativeInput(input);
  if (wire.length > MAX_CLAIM_INPUT_BYTES) {
    await endClaimed(job.id, attemptId, `This run's market data came to ${n(Math.ceil(wire.length / 1048576))} MB; `
      + `a run handed to your computers may carry at most ${n(Math.floor(MAX_CLAIM_INPUT_BYTES / 1048576))} MB. `
      + "Choose a shorter period or settings that use coarser timeframes.");
    log.info({ backtestId: job.id, deviceId: device.id, bytes: wire.length }, "claim refused after its data was read: too large");
    return null;
  }
  const inputSha256 = sha256(wire);
  const { rows: handed } = await query(
    `UPDATE backtests SET compute_envelope = $3, compute_input_sha256 = $4, compute_stage = 'sent', heartbeat_at = now()
      WHERE id = $1 AND compute_attempt_id = $2 AND status = 'running' RETURNING id`,
    [job.id, attemptId, encodeWire(envelope), inputSha256]);
  if (handed.length === 0) return null; // cancelled while its data was read
  return { id: job.id, attemptId, kind: "native", symbol: job.symbol, timeframe: job.timeframe, input: wire, inputSha256 };
}

/** Why a computer must stop working on a job, or null when it may go on. */
export type StopReason = "cancelled" | "replaced" | "finished";

interface AttemptRow {
  status: string; end_reason: string | null; owner: string | null; compute_device_id: string | null;
  compute_attempt_id: string | null; compute_input_sha256: string | null; compute_envelope: NativeEnvelope | null;
  optimization_run_id: string | null;
  /** The attempt's lease has not run out: it beat within `DEVICE_LEASE_MS` (review L1). */
  lease_current: boolean;
}

function stopReason(row: AttemptRow, device: Device, attemptId: string): StopReason | null {
  const ours = row.compute_device_id === device.id && row.compute_attempt_id === attemptId;
  if (row.status === "running" && ours) return null;
  if (row.status === "error" && row.end_reason === "cancelled") return "cancelled";
  if (!ours) return "replaced";
  return "finished";
}

/**
 * A computer's beat: keeps its lease and records its stage. "not_found" for a
 * job that is not its account's (or does not exist).
 */
export async function beatForDevice(device: Device, jobId: string, attemptId: string, stage: string | null):
  Promise<{ ok: true } | { ok: false; stop: StopReason } | "not_found"> {
  const { rows } = await query(
    `UPDATE backtests SET heartbeat_at = now(), compute_stage = COALESCE($4, compute_stage)
      WHERE id = $1 AND compute_device_id = $2 AND compute_attempt_id = $3 AND status = 'running'
        AND cancel_requested_at IS NULL
      RETURNING id`,
    [jobId, device.id, attemptId, stage]);
  if (rows.length > 0) return { ok: true };
  const row = await readAttempt(jobId, device);
  if (!row) return "not_found";
  return { ok: false, stop: stopReason(row, device, attemptId) ?? "cancelled" };
}

async function readAttempt(jobId: string, device: Device, sql: typeof query = query, lock = false): Promise<AttemptRow | null> {
  const { rows } = await sql<AttemptRow>(
    `SELECT b.status, b.end_reason, ${OWNER_SQL} AS owner, b.compute_device_id, b.compute_attempt_id::text,
            b.compute_input_sha256, b.compute_envelope, b.optimization_run_id,
            COALESCE(b.heartbeat_at > clock_timestamp() - make_interval(secs => $2::double precision / 1000), false)
              AS lease_current
       FROM backtests b LEFT JOIN optimization_runs r ON r.id = b.optimization_run_id
      WHERE b.id = $1${lock ? " FOR UPDATE OF b" : ""}`,
    [jobId, DEVICE_LEASE_MS]);
  const row = rows[0];
  return row && row.owner === device.userId ? row : null;
}

export type ResultOutcome =
  | { outcome: "accepted" }
  | { outcome: "duplicate" }
  | { outcome: "refused";
    reason: StopReason | "input_mismatch" | "invalid" | "lease_expired" | "engine_mismatch"; message: string }
  | { outcome: "revoked" }
  | { outcome: "not_found" };

/**
 * What a computer reports. `engine` is the identity of the engine it says it
 * ran (review L2): self-reported, accepted only when it is this server's, and
 * recorded as the computer's own statement on the result.
 */
export type DeviceReport =
  | { kind: "ok"; result: string; engine: unknown }
  | { kind: "error"; message: string; engineChanged?: boolean; engine?: unknown };

/**
 * Review L2: a result computed on one of the account's computers says so, and
 * says that its engine is the computer's own statement — this server checked
 * that the statement equals its engine, not that the computer ran it.
 */
export function stampComputedOnDevice(output: BacktestOutput, device: Device, engine: EngineIdentity): BacktestOutput {
  const provenance: Record<string, unknown> = { ...output.provenance };
  if (typeof provenance.nativeEngineFingerprint === "string") provenance.nativeEngineFingerprint = engine.code;
  provenance.computedOn = {
    where: "device", deviceId: device.id, deviceName: device.name,
    engine: { code: engine.code, corrections: engine.corrections, merge: engine.merge },
    engineCheck: "reported by the computer; accepted because it equals this server's engine — not re-run here",
  };
  return { ...output, engine: engine.corrections, provenance };
}

const MAX_TRADES = 1_000_000;
const MAX_POINTS = 2_000_000;

const num = (v: unknown): boolean => typeof v === "number";
const numOrNull = (v: unknown): boolean => v === null || typeof v === "number";

/** What is wrong with a simulation result's shape, or null. The figures themselves are the computer's. */
export function nativeResultProblem(r: unknown): string | null {
  if (!r || typeof r !== "object" || Array.isArray(r)) return "not a result";
  const s = r as Partial<Record<keyof NativeSimulationResult, unknown>>;
  const m = s.metrics as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object" || !num(m.totalTrades) || !num(m.netProfitPct) || !num(m.netProfit)) return "no metrics";
  if (!Array.isArray(s.equityCurve) || s.equityCurve.length > MAX_POINTS
    || !s.equityCurve.every((p) => p && typeof p === "object" && num((p as { t: unknown }).t) && num((p as { equity: unknown }).equity))) {
    return "a malformed equity curve";
  }
  if (!Array.isArray(s.trades) || s.trades.length > MAX_TRADES || !s.trades.every((t) => {
    const x = t as Record<string, unknown> | null;
    return !!x && typeof x === "object" && Number.isInteger(x.tradeNo) && (x.direction === "long" || x.direction === "short")
      && num(x.entryTime) && num(x.entryPrice) && numOrNull(x.exitTime) && numOrNull(x.exitPrice) && num(x.qty)
      && numOrNull(x.pnl) && numOrNull(x.pnlPct) && (x.exitReason === null || typeof x.exitReason === "string")
      && numOrNull(x.runUpPct) && numOrNull(x.drawdownPct) && numOrNull(x.cumProfit);
  })) return "malformed trades";
  if (s.openTrade !== null && (typeof s.openTrade !== "object" || Array.isArray(s.openTrade))) return "a malformed open trade";
  if (!Array.isArray(s.rejectedLegs) || !Array.isArray(s.rejectedEntries)) return "malformed refusals";
  if (!s.segments || typeof s.segments !== "object") return "no windows";
  const truth = s.executionTruth as Record<string, unknown> | undefined;
  if (!truth || typeof truth !== "object" || !num(truth.barsProcessed)) return "no execution record";
  if (!num(s.spreadPaid)) return "no spread figure";
  if (!Array.isArray(s.logs) || s.logs.length > 10_000 || !s.logs.every((l) => typeof l === "string")) return "a malformed log";
  return null;
}

/** A device's words, bounded, one line. */
const words = (raw: unknown): string => String(raw ?? "")
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  .replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 500) || "no reason given";

/**
 * A computer's result for one attempt. Accepted only for the attempt that
 * holds the row (same computer, same attempt id, same input), while it runs
 * and is not cancelled — checked with the row locked, in the transaction that
 * stores it, so a cancel or a lease sweep cannot interleave.
 */
export async function submitForDevice(
  device: Device, jobId: string, attemptId: string, inputSha256: string, report: DeviceReport, log: Log,
): Promise<ResultOutcome> {
  // Decode and check outside the transaction: a large result does not hold the row lock while it is parsed.
  let sim: NativeSimulationResult | null = null;
  let invalid: string | null = null;
  if (report.kind === "ok") {
    try {
      sim = decodeWire(report.result) as NativeSimulationResult;
      invalid = nativeResultProblem(sim);
    } catch (e) {
      invalid = e instanceof WireError ? `its encoding: ${e.message}` : "its encoding";
    }
  }
  const client = await pool.connect();
  const sql: typeof query = (text, params) => client.query(text, params);
  let discard = false;
  try {
    await client.query("BEGIN");
    // Review L1: the key is checked again here, after the body arrived and with
    // the token row locked: a computer disconnected while it uploaded stores nothing.
    const scopes = await aiTokens.lockWritePrincipal(sql, device.userId, device.id, device.sessionVersion);
    if (!scopes || !isComputeDevice(scopes)) { await client.query("ROLLBACK"); return { outcome: "revoked" }; }
    const row = await readAttempt(jobId, device, sql, true);
    if (!row) { await client.query("ROLLBACK"); return { outcome: "not_found" }; }
    if (row.status === "done" && row.compute_device_id === device.id && row.compute_attempt_id === attemptId) {
      await client.query("ROLLBACK");
      return { outcome: "duplicate" };
    }
    const stop = stopReason(row, device, attemptId);
    if (stop) {
      await client.query("ROLLBACK");
      return { outcome: "refused", reason: stop, message: stop === "cancelled"
        ? CANCELLED_RUNNING_MESSAGE : "This attempt no longer holds the run; its result was not used." };
    }
    if (!row.lease_current) {
      await client.query("ROLLBACK");
      return { outcome: "refused", reason: "lease_expired",
        message: "This attempt's lease ran out before its result arrived; the run waits for one of your computers again." };
    }
    if (row.compute_input_sha256 !== inputSha256 || !row.compute_envelope) {
      await client.query("ROLLBACK");
      return { outcome: "refused", reason: "input_mismatch",
        message: "This result names an input other than the one this server sent for the attempt." };
    }
    // Review L2: the engine the computer says it ran must be this server's.
    const otherEngine = report.kind === "ok" && !engineMatches(report.engine);
    if (report.kind === "error" || invalid || otherEngine) {
      const engineEnded = otherEngine || (report.kind === "error" && report.engineChanged);
      const message = engineEnded
        ? (row.optimization_run_id ? ENGINE_CHANGED_MESSAGE : ENGINE_MISMATCH)
        : report.kind === "error"
          ? `On your computer "${device.name}": ${words(report.message)}`
          : `Your computer "${device.name}" sent a result this server could not accept (${invalid}). Nothing was saved.`;
      await sql(
        `UPDATE backtests SET status = 'error', error = $2, end_reason = $3, finished_at = now(),
                compute_envelope = NULL, compute_stage = 'ended'
          WHERE id = $1`,
        [jobId, message, engineEnded ? "interrupted" : null]);
      await client.query("COMMIT");
      log.info({ backtestId: jobId, deviceId: device.id }, report.kind === "ok" ? "computer result refused" : "backtest failed on a computer");
      if (otherEngine) return { outcome: "refused", reason: "engine_mismatch", message };
      return invalid ? { outcome: "refused", reason: "invalid", message } : { outcome: "accepted" };
    }
    // Kept as wire JSON in jsonb (key order aside, exactly what was prepared: -0, NaN, undefined included).
    const envelope = decodeWire(JSON.stringify(row.compute_envelope)) as NativeEnvelope;
    const output = stampComputedOnDevice(assembleNativeOutput(envelope, sim!), device, report.engine as EngineIdentity);
    await backtestRepo.finishBacktest(jobId, output, sql);
    await sql("UPDATE backtests SET compute_envelope = NULL, compute_stage = 'done', end_reason = NULL, error = NULL WHERE id = $1",
      [jobId]);
    await client.query("COMMIT");
    log.info({ backtestId: jobId, deviceId: device.id, trades: output.metrics.totalTrades }, "backtest finished on a computer");
    return { outcome: "accepted" };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

/**
 * A revoked computer's runs go back to the queue at once (its credential no
 * longer works, so it can neither beat nor report). Returns their ids.
 */
export async function releaseDeviceRuns(deviceId: string, sql: typeof query = query): Promise<string[]> {
  const { rows } = await sql<{ id: string }>(
    `UPDATE backtests SET ${RELEASE_DEVICE_COLUMNS}, compute_stage = $2
      WHERE compute_device_id = $1 AND status = 'running' AND compute_attempt_id IS NOT NULL
      RETURNING id`,
    [deviceId, "The computer running this was disconnected from the account, so it is waiting for one of your computers again."]);
  return rows.map((r) => r.id);
}

/** The engine this server describes, for a computer's start-up check. */
export const serverEngine = (): { identity: EngineIdentity; fingerprint: string } =>
  ({ identity: nativeEngineIdentity(), fingerprint: nativeEngineFingerprint() });

/** OWNER17:CMP-08: why a run waits again after its computer was stopped on purpose. */
export const releasedNote = (deviceName: string): string =>
  `Your computer "${deviceName.slice(0, 60)}" was stopped before it finished this, so it is waiting for one of your computers again.`;

/** OWNER17:CMP-08 review LOW-1: hand-backs that do not count as a lost attempt, per run. */
export const FREE_RELEASES = 3;
export const releasedTooOftenMessage = (deviceName: string): string =>
  "Interrupted: the computers that took this run were stopped, or stopped reporting, before finishing it too many times "
  + `(last: "${deviceName.slice(0, 60)}"), so it was not taken again. Nothing was saved. Run it again when a computer `
  + "can stay on until it finishes.";

/**
 * OWNER17:CMP-08 — a computer being stopped (its service stopped, Ctrl-C)
 * hands back a run it cannot finish in time, instead of leaving it to its
 * lease. Only the attempt that holds the row may; it goes back to the queue
 * for one of the account's computers (never to this server).
 *
 * Bounded (review LOW-1): the first `FREE_RELEASES` hand-backs of a run do
 * not count towards the lost-computer limit (nothing was lost); after that
 * each counts as an attempt, so once `MAX_DEVICE_ATTEMPTS` is reached the run
 * ends Interrupted in words rather than being prepared again for ever.
 */
export async function releaseForDevice(device: Device, jobId: string, attemptId: string):
  Promise<{ released: true; ended?: "interrupted" } | { released: false; stop: StopReason } | "not_found"> {
  const { rows } = await query(
    `UPDATE backtests SET ${RELEASE_DEVICE_COLUMNS},
            compute_attempts = CASE WHEN compute_releases < $5 THEN GREATEST(compute_attempts - 1, 0) ELSE compute_attempts END,
            compute_releases = compute_releases + 1, compute_stage = $4
      WHERE id = $1 AND compute_device_id = $2 AND compute_attempt_id = $3 AND status = 'running'
        AND (compute_releases < $5 OR compute_attempts < $6)
      RETURNING id`,
    [jobId, device.id, attemptId, releasedNote(device.name), FREE_RELEASES, MAX_DEVICE_ATTEMPTS]);
  if (rows.length > 0) return { released: true };
  const { rows: ended } = await query(
    `UPDATE backtests SET status = 'error', end_reason = 'interrupted', error = $4, finished_at = now(),
            compute_attempt_id = NULL, compute_envelope = NULL, compute_releases = compute_releases + 1, compute_stage = 'ended'
      WHERE id = $1 AND compute_device_id = $2 AND compute_attempt_id = $3 AND status = 'running'
      RETURNING id`,
    [jobId, device.id, attemptId, releasedTooOftenMessage(device.name)]);
  if (ended.length > 0) return { released: true, ended: "interrupted" };
  const row = await readAttempt(jobId, device);
  if (!row) return "not_found";
  return { released: false, stop: stopReason(row, device, attemptId) ?? "finished" };
}
