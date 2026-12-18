/**
 * The cohort scheduler, RETIRED with Packages (owner mission §8.4, X-21).
 *
 * It used to start and end every cohort on time and keep each active package
 * two terms ahead. It no longer schedules any cohort. It starts only while some
 * cohort is unfinished (open, running or settling), and then only finishes or
 * cancels those exactly as before: open to running at its start (or to
 * cancelled, with no ledger row, if nobody funded it, so an approved seat in it
 * stops blocking account deletion), running to settling or settled at its end,
 * settling to settled. So money members already handed over is never stranded
 * mid-term. It moves no money and places no orders; whether to keep even this
 * is the owner's decision (docs/PACKAGES.md).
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
      if (changed.length) log.info({ advanced: changed }, "package scheduler tick (winding down existing cohorts)");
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
 * Checks once whether any cohort is unfinished. None: logs that Packages are
 * retired (warning if settled cohorts still owe payouts) and starts nothing
 * (`started` resolves false). Some: logs the counts (a warning when member
 * money is held) and finishes or cancels them once a minute, never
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
  const started = Promise.all([packages.unfinishedCohorts(), packages.memberMoneyStillHeld()]).then(([unfinished, held]) => {
    if (stopped) return false;
    if (unfinished === 0) {
      if (held.unpaid > 0) log.warn(held, "Packages are retired; settled cohorts still hold member money not yet paid out (owner decision, docs/PACKAGES.md)");
      else log.info({}, "Packages are retired; the cohort scheduler is not started");
      return false;
    }
    if (held.unfinished > 0) {
      log.warn({ ...held, cohorts: unfinished }, "Packages are retired, but cohorts still hold recorded member money: the scheduler only finishes or cancels existing cohorts (owner decision, docs/PACKAGES.md)");
    } else {
      log.info({ cohorts: unfinished }, "Packages are retired; the scheduler only cancels the remaining unfunded cohorts at their start");
    }
    timer = setInterval(() => void tick(), intervalMs);
    timer.unref();
    void tick();
    return true;
  }, (error: Error) => {
    log.warn({ err: error.message }, "package scheduler could not check for unfinished cohorts; not started");
    return false;
  });
  return Object.assign(() => { stopped = true; if (timer) clearInterval(timer); }, { started });
}
