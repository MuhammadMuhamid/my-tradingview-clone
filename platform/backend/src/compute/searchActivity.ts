/**
 * OWNER17:CMP-08 — what a settings search is doing, in words, from the rows
 * that already record it (mission §7.4). Read-time only: nothing is stored.
 *
 * Every figure is measured from durable state: the settings' own rows
 * (`backtests`: status, end reason, start/finish/heartbeat times, the computer
 * holding it and its stage, attempts) and the account's computers' last
 * reports (`compute_device_reports`). There is no estimate without evidence:
 * a throughput needs at least two finished settings, an ETA at least three and
 * work left, and only while settings are being worked on now and nothing has
 * gone quiet; otherwise they are null and the stage words stand alone.
 *
 * A computer is said to be working on the search only while it holds one of
 * its settings, and to have contributed only when a setting's stored result
 * was computed on it — never merely because it is online.
 */
import { BACKTEST_MAX_CONCURRENT } from "../pine/runInWorker";
import { DEVICE_LEASE_MS, HEARTBEAT_MS, STALE_AFTER_MS } from "../engine/worker";
import { computeExecution, type ComputeExecution } from "./executionMode";
import { sampler, type DeviceSample } from "./deviceSample";
import { listComputers } from "./telemetry";

export type SearchStage =
  | "waiting_computer" | "waiting_queue" | "preparing" | "running" | "finalizing"
  | "completed" | "cancelled" | "interrupted" | "failed";

export interface SearchComputer {
  id: string; name: string; authorized: boolean; online: boolean;
  /** Settings of this search it holds right now. */
  working: number;
  /** Settings of this search whose stored result it computed. */
  finished: number;
  lastSeenAt: string | null; reportedAt: string | null; sample: DeviceSample | null; engineMatch: boolean | null;
}

export interface SearchActivity {
  stage: SearchStage;
  /** The stage in words, with the exact reason where there is one. */
  sentence: string;
  /** Latest durable event of the search (a setting started, beat or ended; the search was created or ended). */
  updatedAt: string;
  /** A search that should be moving and has shown no event for longer than its bound, in words; else null. */
  stale: string | null;
  elapsedMs: number;
  /** Settings taken again after a computer was lost. */
  retried: number;
  /** Finished settings per minute, measured; null with fewer than two finished. */
  perMinute: number | null;
  /** Remaining time at the measured rate; null unless at least three finished and work is left. */
  etaMs: number | null;
  /** Settings the rate was measured over. */
  measuredOver: number;
  mode: ComputeExecution;
  /** Local mode: this server runs the search itself. */
  server: { lanes: number; working: number; sample: DeviceSample; sampledAt: string } | null;
  computers: SearchComputer[];
}

/** A setting's row, as the search read already loads it (`optimizerRuns.ts` `children()`). */
export interface ChildRow {
  status: "queued" | "running" | "done" | "error"; end_reason: string | null; error: string | null;
  started_at: Date | null; finished_at: Date | null; heartbeat_at: Date | null; created_at: Date;
  compute_device_id: string | null; held: boolean; compute_stage: string | null; compute_attempts: number;
}

export interface SearchForActivity {
  id: string; status: "running" | "done" | "cancelled" | "error"; error: string | null; total: number;
  created_at: Date; finished_at: Date | null; owner_user_id: string | null; strategy_id: number | null;
}

const serverSample = sampler();

const ms = (d: Date | null): number => (d ? d.getTime() : 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const ago = (msAgo: number): string => (msAgo < 90_000 ? `${Math.max(1, Math.round(msAgo / 1000))} s`
  : msAgo < 90 * 60_000 ? `${Math.round(msAgo / 60_000)} min` : `${Math.round(msAgo / 3_600_000)} h`);

export async function searchActivity(
  run: SearchForActivity, kids: readonly ChildRow[], nowMs = Date.now(),
): Promise<SearchActivity> {
  const mode = computeExecution();
  const count = (f: (c: ChildRow) => boolean) => kids.filter(f).length;
  const running = kids.filter((c) => c.status === "running");
  const waiting = count((c) => c.status === "queued");
  const done = kids.filter((c) => c.status === "done");
  const ended = kids.filter((c) => c.status === "done" || c.status === "error");

  // Computers: the account's own, plus any that computed part of this search (even if since disconnected).
  const deviceIds = [...new Set(kids.map((c) => c.compute_device_id).filter((d): d is string => d !== null))];
  const computers: SearchComputer[] = run.owner_user_id
    ? (await listComputers(run.owner_user_id, deviceIds)).map((d) => ({
      id: d.id, name: d.name, authorized: d.authorized, online: d.online,
      working: running.filter((c) => c.held && c.compute_device_id === d.id).length,
      finished: done.filter((c) => c.compute_device_id === d.id).length,
      lastSeenAt: d.lastSeenAt, reportedAt: d.reportedAt, sample: d.sample, engineMatch: d.engineMatch,
    }))
    : [];
  const inProcess = running.filter((c) => !c.held).length;
  const server = mode === "local"
    ? { lanes: BACKTEST_MAX_CONCURRENT, working: inProcess, sample: serverSample(BACKTEST_MAX_CONCURRENT, inProcess),
      sampledAt: new Date(nowMs).toISOString() }
    : null;

  // Reduced, not spread: a large search has many settings.
  const updatedMs = kids.reduce((m, c) => Math.max(m, ms(c.started_at), ms(c.heartbeat_at), ms(c.finished_at)),
    Math.max(ms(run.created_at), ms(run.finished_at)));
  const firstStart = kids.reduce((m, c) => (c.started_at ? Math.min(m, ms(c.started_at)) : m), Infinity);
  const lastFinish = ended.reduce((m, c) => Math.max(m, ms(c.finished_at)), 0);
  const endMs = run.status === "running" ? nowMs : ms(run.finished_at) || lastFinish || nowMs;
  const elapsedMs = Math.max(0, endMs - ms(run.created_at));

  // Throughput: settings that produced a result, over the time from the first start to the last finish.
  const measured = done.length;
  const span = Number.isFinite(firstStart) ? lastFinish - firstStart : 0;
  const perMinute = measured >= 2 && span > 0 ? Math.round((measured / (span / 60_000)) * 10) / 10 : null;
  const left = waiting + running.length;

  const online = computers.filter((c) => c.online);
  /*
   * OWNER17:CMP-09: a computer refused for its engine still reports (its claim
   * carries a sample), so it is "online"; it can take nothing, so it is not
   * counted as a computer that could take this search.
   */
  const usable = online.filter((c) => c.engineMatch !== false);
  let stage: SearchStage;
  let sentence: string;
  let stale: string | null = null;
  const tally = `${plural(done.length, "setting")} of ${run.total.toLocaleString("en-US")} tested`;

  if (run.status === "done") {
    stage = "completed";
    const failed = count((c) => c.status === "error" && c.end_reason === null);
    sentence = `Completed: ${tally}${failed ? `, ${failed} failed` : ""}.`;
  } else if (run.status === "cancelled") {
    stage = "cancelled";
    sentence = `Cancelled: ${tally} before it was stopped; those are kept and ranked.`;
  } else if (run.status === "error") {
    stage = run.error?.startsWith("Interrupted") ? "interrupted" : "failed";
    sentence = run.error ?? "Ended without a result.";
  } else if (running.length > 0) {
    const preparing = running.filter((c) => c.held && c.compute_stage === "preparing").length;
    const uploading = running.filter((c) => c.held && c.compute_stage === "uploading").length;
    const where = [
      ...computers.filter((c) => c.working > 0).map((c) => `your computer "${c.name}" (${c.working})`),
      ...(inProcess > 0 ? [`this server (${inProcess})`] : []),
    ].join(", ");
    if (preparing === running.length) {
      stage = "preparing";
      sentence = `Preparing history: this server is reading the market data for ${plural(preparing, "setting")} `
        + `before handing ${preparing === 1 ? "it" : "them"} to your computer. ${tally}.`;
    } else if (uploading === running.length) {
      stage = "finalizing";
      sentence = `Finalizing: your computer is sending ${plural(uploading, "result")}. ${tally}.`;
    } else {
      stage = "running";
      sentence = `Running ${plural(running.length, "setting")} on ${where || "a worker"}. ${tally}, ${waiting} waiting.`;
    }
    // Stale: the settings in progress have not beaten for longer than their bound.
    const lastBeat = running.reduce((m, c) => Math.max(m, ms(c.heartbeat_at) || ms(c.started_at)), 0);
    const quiet = nowMs - lastBeat;
    const heldOnly = running.every((c) => c.held);
    const bound = heldOnly ? 3 * HEARTBEAT_MS : 6 * HEARTBEAT_MS;
    if (quiet > bound) {
      stale = heldOnly
        ? `No report from the computer for ${ago(quiet)}. If it stays silent for ${DEVICE_LEASE_MS / 1000} s in all, `
          + "its setting goes back to the queue for one of your computers."
        : `No report from this server's worker for ${ago(quiet)}. After ${STALE_AFTER_MS / 60_000} min of silence `
          + "the setting is marked interrupted.";
    }
  } else if (mode === "devices") {
    const requeued = kids.find((c) => c.status === "queued" && c.compute_stage)?.compute_stage;
    stage = "waiting_computer";
    if (usable.length === 0) {
      const mismatched = computers.find((c) => c.authorized && c.engineMatch === false);
      sentence = mismatched
        ? `Waiting for a computer: "${mismatched.name}" runs a different engine version than this site and was refused. `
          + "Update Trading Scene on it, then start it again (Research → Computers)."
        : computers.some((c) => c.authorized)
          ? "Waiting for a computer: none of your connected computers has reported in the last minute. "
            + "Check that one is switched on, awake and running Trading Scene's compute service (Research → Computers)."
          : "Waiting for a computer: research runs only on computers you connect, and none is connected yet. "
            + "Connect one in Research → Computers.";
    } else {
      sentence = `Waiting: ${plural(usable.length, "computer")} of yours ${usable.length === 1 ? "is" : "are"} online `
        + `but none has taken this search yet (each takes one setting per lane; runs ahead of it go first). ${tally}.`;
      // CMP-09 review LOW-1: an online computer refused for its engine is named, not silently left out of the count.
      const refusedOnline = online.filter((c) => c.engineMatch === false);
      if (refusedOnline.length > 0) {
        const names = refusedOnline.map((c) => `"${c.name}"`).join(", ");
        sentence += ` ${names} ${refusedOnline.length === 1 ? "was" : "were"} refused for running a different engine `
          + "version than this site; update Trading Scene on it.";
      }
      // CMP-10: a Pine setting goes only to a computer that runs this site's Pine engine too.
      if (run.strategy_id === null) {
        sentence += " Pine settings go only to computers running this site's Pine engine; a computer updated before "
          + "Pine ran on computers does not take them until Trading Scene is updated on it.";
      }
    }
    if (requeued) sentence = `${requeued} ${sentence}`;
  } else {
    stage = "waiting_queue";
    sentence = `Waiting in the queue: runs ahead of it go first. ${tally}.`;
    const waited = nowMs - updatedMs;
    if (waited > 60_000) {
      stale = `Nothing has started for ${ago(waited)}. If nothing else is running, the backtest worker may not be running `
        + "on this server (System → Operations).";
    }
  }

  /*
   * Review M2 (§7.4: an ETA only when observed throughput supports it): only
   * while settings are actually being worked on now and nothing has gone
   * quiet. A search waiting for a computer (asleep, offline, refused) or
   * marked stale has no time left to promise, whatever its past rate.
   */
  const workingNow = (stage === "running" || stage === "preparing" || stage === "finalizing") && stale === null;
  const etaMs = run.status === "running" && workingNow && measured >= 3 && left > 0 && perMinute
    ? Math.round((left / perMinute) * 60_000) : null;

  return {
    stage, sentence, updatedAt: new Date(updatedMs).toISOString(), stale, elapsedMs,
    retried: count((c) => c.compute_attempts > 1 || (c.status === "queued" && c.compute_attempts > 0)), perMinute, etaMs, measuredOver: measured,
    mode, server, computers,
  };
}
