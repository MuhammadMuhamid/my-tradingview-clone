/**
 * The cohort scheduler, RETIRED with Packages (owner mission §8.4, X-21).
 *
 * It used to start and end every cohort on time and keep each active package
 * two terms ahead. It no longer schedules any cohort, and it starts at all only
 * when cohorts still hold recorded member money (`memberMoneyStillHeld`):
 * those it keeps finishing exactly as before (open to running at its start,
 * running to settling or settled at its end, settling to settled), so money
 * members already handed over is never stranded mid-term without a decision.
 * A cohort nobody funded is left as it is. It moves no money and places no
 * orders; whether to keep even this is the owner's decision (docs/PACKAGES.md).
 *
 * One scheduler at a time across Platform instances: a session advisory lock,
 * held for the tick. A failure on one cohort is logged and the rest go on.
 */
import { pool } from "../db/pool";
import * as packages from "../repositories/packages";

const LOCK_KEY = "package_scheduler";

interface Log {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface TickResult { advanced: { cohortId: string; status: string }[]; skipped?: "locked" }

export async function runPackageSchedulerOnce(log: Log, now = new Date()): Promise<TickResult> {
  const client = await pool.connect();
  try {
    const lock = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [LOCK_KEY]);
    if (!lock.rows[0]?.ok) return { advanced: [], skipped: "locked" };
    try {
      const advanced: TickResult["advanced"] = [];
      for (const cohortId of await packages.cohortsDueForAdvance(now)) {
        try {
          const status = await packages.advanceCohort(cohortId, now);
          advanced.push({ cohortId, status });
        } catch (error) {
          log.warn({ cohortId, err: (error as Error).message }, "package scheduler could not advance a cohort");
        }
      }
      const changed = advanced.filter((a) => a.status !== "settling");
      if (changed.length) log.info({ advanced: changed }, "package scheduler tick (winding down recorded member money)");
      return { advanced };
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

export type StopScheduler = (() => void) & { started: Promise<boolean> };

/**
 * Checks once whether any cohort still holds member money. None: logs that
 * Packages are retired and starts nothing (`started` resolves false). Some:
 * warns, with the counts, and finishes those cohorts once a minute, never
 * overlapping itself (`started` resolves true).
 */
export function startPackageScheduler(log: Log, intervalMs = 60_000): StopScheduler {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await runPackageSchedulerOnce(log); }
    catch (error) { log.warn({ err: (error as Error).message }, "package scheduler tick failed"); }
    finally { running = false; }
  };
  const started = packages.memberMoneyStillHeld().then((held) => {
    if (stopped) return false;
    if (held.unfinished === 0) {
      if (held.unpaid > 0) log.warn(held, "Packages are retired; settled cohorts still hold member money not yet paid out (owner decision, docs/PACKAGES.md)");
      else log.info({}, "Packages are retired; the cohort scheduler is not started");
      return false;
    }
    log.warn(held, "Packages are retired, but cohorts still hold recorded member money: the scheduler only finishes those (owner decision, docs/PACKAGES.md)");
    timer = setInterval(() => void tick(), intervalMs);
    timer.unref();
    void tick();
    return true;
  }, (error: Error) => {
    log.warn({ err: error.message }, "package scheduler could not check for recorded member money; not started");
    return false;
  });
  return Object.assign(() => { stopped = true; if (timer) clearInterval(timer); }, { started });
}
