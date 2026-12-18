"use client";
/**
 * X-11: how a backtest's ending reads, and the Cancel control.
 *
 * A run that was interrupted (its worker stopped reporting) or cancelled is
 * stored as `error` with an `endReason`, so older readers keep working. These
 * helpers say which kind of ending it was, in words, instead of "error".
 */
import { useState } from "react";
import { Button } from "@/components/ui";
import { ApiError, api, researchApi, type JobFields } from "@/lib/api";
import { describeAction } from "@/lib/errorCopy";
import type { Backtest } from "@/lib/types";

type Run = Pick<Backtest, "status" | "error" | "createdAt" | "startedAt"> & JobFields;

/** The word for the status badge. */
export function jobStatusLabel(r: Run): string {
  if (r.status === "error" && r.endReason === "interrupted") return "interrupted";
  if (r.status === "error" && r.endReason === "cancelled") return "cancelled";
  if ((r.status === "running" || r.status === "queued") && r.cancelRequested) return "cancelling";
  return r.status;
}

/** A plain sentence for an ending that was not an engine failure, or null. */
export function jobEnding(r: Run): { headline: string; action: string } | null {
  if (r.status !== "error") return null;
  if (r.endReason === "interrupted") {
    // OWNER17:CMP-08: the server's own sentence says exactly why (a restart, a worker gone quiet, a computer lost
    // three times, an engine change); the generic line is for an older row without one.
    const exact = r.error && /^Interrupted\b/.test(r.error) ? r.error : null;
    return {
      headline: exact ?? "Interrupted: the worker running it stopped reporting, usually because the server or worker restarted. Nothing was saved.",
      action: "Run it again with the same settings.",
    };
  }
  if (r.endReason === "cancelled") {
    return { headline: "Cancelled. Nothing was saved.", action: "Run it again whenever you like." };
  }
  return null;
}

/** How long a queued run may wait before the page says the worker may not be running. */
export const WAITING_NOTE_AFTER_MS = 60_000;

/** OWNER17:CMP-08: a computer's reported stage, in words. */
export const COMPUTE_STAGE_WORDS: Record<string, string> = {
  preparing: "this server is preparing its price history",
  sent: "handed to the computer",
  simulating: "simulating",
  uploading: "sending its result",
};

/** OWNER17:CMP-08: a computer holding a run beats every 5 s; after 60 s without one the run goes back to the queue. */
export const COMPUTER_QUIET_AFTER_MS = 15_000;
export const COMPUTER_LEASE_MS = 60_000;
/** An in-process run beats every 5 s; after 10 min of silence it is marked interrupted. */
export const WORKER_QUIET_AFTER_MS = 30_000;

const secondsOrMinutes = (ms: number): string => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/** For a run still waiting to start, a sentence once it has waited a while. */
export function waitingNote(r: Run, nowMs: number): string | null {
  // OWNER17:CMP-06: where research runs on the account's own computers, the server says what the run waits for.
  if (r.status === "running" && r.computeDevice) {
    // OWNER17:CMP-08: its stage and how fresh the last report is; silent for long, say what happens next.
    const words = r.computeStage ? COMPUTE_STAGE_WORDS[r.computeStage] ?? r.computeStage : null;
    const quiet = r.heartbeatAt ? nowMs - Date.parse(r.heartbeatAt) : null;
    const retried = (r.computeAttempts ?? 0) > 1 ? ` · attempt ${r.computeAttempts}` : "";
    const head = `Running on your computer "${r.computeDevice}"${words ? ` · ${words}` : ""}${retried}`;
    if (quiet === null) return `${head}.`;
    if (quiet > COMPUTER_QUIET_AFTER_MS) {
      return `${head}. No report from it for ${secondsOrMinutes(quiet)}: if it stays silent for `
        + `${COMPUTER_LEASE_MS / 1000} s in all, the run goes back to the queue for one of your computers.`;
    }
    return `${head} · last report ${secondsOrMinutes(Math.max(0, quiet))} ago.`;
  }
  if (r.status === "running" && r.heartbeatAt && nowMs - Date.parse(r.heartbeatAt) > WORKER_QUIET_AFTER_MS) {
    return `No report from the worker running it for ${secondsOrMinutes(nowMs - Date.parse(r.heartbeatAt))}. `
      + "After 10 min of silence it is marked interrupted.";
  }
  if (r.status !== "queued") return null;
  if (r.computeWaiting) return r.computeWaiting;
  const waited = nowMs - Date.parse(r.createdAt);
  if (!(waited > WAITING_NOTE_AFTER_MS)) return null;
  const minutes = Math.max(1, Math.round(waited / 60_000));
  return `Still waiting to start after ${minutes} min. Runs ahead of it go first; if nothing is running, `
    + "the backtest worker may not be running on this server (System → Operations).";
}

export function canCancel(r: Run): boolean {
  return (r.status === "queued" || r.status === "running") && !r.cancelRequested;
}

/** Cancel for one backtest. Reports the new row; failures are said beside the button. */
export function CancelRunButton({ run, label, onChanged }: {
  run: Run & { id: string };
  /** Accessible name; defaults to "Cancel this run". */
  label?: string;
  onChanged: (row: Backtest & JobFields) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!canCancel(run)) return null;
  return (
    <span className="inline-flex items-center gap-2"
      data-help="Stops the run. A queued run never starts; a running one stops at its next step. Nothing is saved for it.">
      <Button variant="ghost" disabled={busy} label={label ?? "Cancel this run"}
        onClick={async () => {
          setBusy(true); setErr(null);
          try { onChanged(await researchApi.cancelBacktest(run.id)); }
          catch (e) {
            setErr(describeAction(e, "cancel the run").headline);
            /*
             * JOURNEYS-C: a 409 means the run ended before the cancel landed.
             * The row on screen still said "Queued" beside "already ended"
             * until the next poll; read the row now so the badge says how it
             * really ended.
             */
            if (e instanceof ApiError && e.status === 409) {
              try { onChanged(await api.getBacktest(run.id) as Backtest & JobFields); } catch { /* the next poll will */ }
            }
          }
          finally { setBusy(false); }
        }}>
        {busy ? "Cancelling…" : "Cancel"}
      </Button>
      {err && <span role="alert" className="text-xs text-down">{err}</span>}
    </span>
  );
}

/** Cancel for a whole stress analysis: every window not yet finished stops; finished ones are kept. */
export function CancelStressButton({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-2"
      data-help="Stops every window that has not finished. Windows that already finished keep their results.">
      <Button variant="ghost" disabled={busy} label="Cancel this stress analysis"
        onClick={async () => {
          setBusy(true); setErr(null);
          try { await researchApi.cancelStressRun(id); onChanged(); }
          catch (e) { setErr(describeAction(e, "cancel the stress analysis").headline); }
          finally { setBusy(false); }
        }}>
        {busy ? "Cancelling…" : "Cancel"}
      </Button>
      {err && <span role="alert" className="text-xs text-down">{err}</span>}
    </span>
  );
}
