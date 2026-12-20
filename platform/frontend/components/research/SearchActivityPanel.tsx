"use client";
/**
 * OWNER17:CMP-08 — what a settings search is doing, from the server's own
 * measurements (`activity` on the search read; mission §7.4).
 *
 * Words first: the stage with its exact reason, when it last changed, and a
 * warning when it has gone quiet. Then only figures the server measured: time
 * elapsed, settings finished per minute (from at least two finished), a time
 * left only when the server could measure one (at least three finished), and
 * settings taken again after a computer was lost. Then the computers: which
 * are online, which are actually working on THIS search (a computer that is
 * merely online is never shown as working), what each finished here, and its
 * last CPU/RAM sample with its age. No estimate is drawn without evidence.
 */
import Link from "next/link";
import { Notice } from "@/components/ui";
import type { ComputerSample, SearchActivity } from "@/lib/api";

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

export const ago = (iso: string, nowMs: number): string => `${duration(Math.max(0, nowMs - Date.parse(iso)))} ago`;

/**
 * A computer's sample in words: CPU, memory, lanes in use. OWNER17:CMP-11:
 * memory available, memory pressure and swap as its operating system measured
 * them; a computer that did not report one (an older runner, or a system with
 * no source, e.g. Windows) says "not reported" — nothing is estimated.
 */
export function sampleWords(s: ComputerSample): string {
  const gb = (mb: number) => (mb / 1024).toFixed(mb < 10 * 1024 ? 1 : 0);
  const memory = s.memAvailableMb !== undefined
    ? `memory ${gb(s.memAvailableMb)} of ${gb(s.memTotalMb)} GB available`
    : `memory ${gb(s.memFreeMb)} of ${gb(s.memTotalMb)} GB free`;
  const pressure = s.memPressure ? `memory pressure ${s.memPressure}` : "memory pressure not reported";
  const swap = s.swapUsedMb !== undefined && s.swapTotalMb !== undefined
    ? (s.swapTotalMb === 0 ? "no swap" : `swap ${gb(s.swapUsedMb)} of ${gb(s.swapTotalMb)} GB used`)
    : "swap not reported";
  return `CPU ${Math.round(s.cpuPct)} % of ${s.cores} cores · ${memory} · ${pressure} · ${swap}`
    + ` · ${s.busyLanes} of ${s.lanes} lane${s.lanes === 1 ? "" : "s"} busy`;
}

/** OWNER17:CMP-11: where the pressure level came from, for the sample's tooltip. */
export function pressureSource(s: ComputerSample): string | undefined {
  if (s.memPressureFrom === "macos") return "Memory pressure: the macOS kernel's own level";
  if (s.memPressureFrom === "linux-psi") {
    return `Memory pressure: Linux pressure-stall information${s.memStallPct !== undefined ? ` (tasks waited for memory ${s.memStallPct} % of the last 10 s)` : ""}`;
  }
  return undefined;
}

const STAGE_LABEL: Record<SearchActivity["stage"], string> = {
  waiting_computer: "Waiting for a computer",
  waiting_queue: "Waiting in the queue",
  preparing: "Preparing history",
  running: "Running",
  finalizing: "Finalizing",
  completed: "Completed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
  failed: "Failed",
};

export function SearchActivityPanel({ activity: a, active, nowMs = Date.now() }: {
  activity: SearchActivity;
  /** Settings are still running or waiting: ranks are provisional. */
  active: boolean;
  nowMs?: number;
}) {
  const working = a.computers.filter((c) => c.working > 0 || c.finished > 0 || c.online);
  return (
    <section data-search-activity aria-label="What this search is doing" className="space-y-2 rounded-md border border-border p-3 text-sm">
      <p role="status" data-activity-stage={a.stage}>
        {/* R22: the server's sentence often already opens with the stage ("Completed: …"); say it once. */}
        {!a.sentence.startsWith(STAGE_LABEL[a.stage]) && <><span className="font-medium">{STAGE_LABEL[a.stage]}.</span>{" "}</>}
        <span data-activity-sentence>{a.sentence}</span>
      </p>
      <p className="text-xs text-ink-muted" data-activity-figures>
        <span title={a.updatedAt}>Last update {ago(a.updatedAt, nowMs)}</span>
        {` · elapsed ${duration(a.elapsedMs)}`}
        {a.perMinute !== null && ` · ${a.perMinute} settings/min, measured over ${a.measuredOver}`}
        {a.etaMs !== null
          ? ` · about ${duration(a.etaMs)} left at that rate`
          : active ? " · no time estimate until 3 settings have finished" : ""}
        {a.retried > 0 && ` · ${a.retried} taken again after a computer was lost or stopped`}
      </p>
      {a.stale && <Notice tone="warn"><span data-activity-stale>{a.stale}</span></Notice>}
      {(a.server || working.length > 0 || a.mode === "devices") && (
        <ul data-activity-computers className="space-y-1 text-xs">
          {a.server && (
            <li data-activity-server title={pressureSource(a.server.sample)}>
              <span className="font-medium">This server</span>
              {` · working on ${a.server.working} of ${a.server.lanes} lanes · ${sampleWords(a.server.sample)}`}
            </li>
          )}
          {working.map((c) => (
            <li key={c.id} data-activity-computer={c.name} title={c.online && c.sample ? pressureSource(c.sample) : undefined}>
              <span className="font-medium">{c.name}</span>
              {" · "}
              {c.online ? "online" : c.authorized ? `offline${c.lastSeenAt ? `, last seen ${ago(c.lastSeenAt, nowMs)}` : ""}` : "disconnected"}
              {" · "}
              {c.working > 0 ? `working on ${c.working} setting${c.working === 1 ? "" : "s"} of this search` : "not working on this search"}
              {c.finished > 0 && ` · finished ${c.finished} here`}
              {c.engineMatch === false && " · refused: a different engine version"}
              {c.online && c.sample && c.reportedAt && ` · ${sampleWords(c.sample)} (measured ${ago(c.reportedAt, nowMs)})`}
              {c.online && c.sample?.memPressure === "critical" && " · taking no new settings until its memory pressure eases"}
            </li>
          ))}
          {a.mode === "devices" && (
            <li className="text-ink-faint">
              Research runs only on computers you connect; this site never runs it itself.{" "}
              {/* accent-is-meaning: a link to the page where computers are connected */}
              <Link className="text-accent underline-offset-2 hover:underline" href="/research?tab=computers">Your computers</Link>
            </li>
          )}
        </ul>
      )}
      {active && (
        <p data-activity-provisional className="text-xs text-ink-faint">
          Provisional: the ranking below uses only the settings finished so far, ranked on the first part of your dates
          (in-sample). The later part is the check, and the final check for rank 1 is made only when the search completes.
        </p>
      )}
    </section>
  );
}
