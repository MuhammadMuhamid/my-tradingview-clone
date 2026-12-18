/**
 * OWNER17:CMP-06 — the loop that runs on one of the account's own computers.
 *
 * Outbound only: it calls the Platform (claim, heartbeat, result) and opens
 * no port. It holds the computer's connection key and nothing else — no
 * database address, no trading key — and runs only the native engine it was
 * built with (`runNativeInWorker`: the CMP-02 worker thread, with this
 * computer's own thread count, heap and wall-clock limits from its
 * environment). A job whose engine differs is refused by the thread itself.
 *
 * It never prints the key. Its log lines are JSON, one per event.
 *
 * OWNER17:CMP-10: it also runs Pine search settings (the Pine worker thread)
 * when it states the Platform's Pine engine, and reports the heap one run may
 * use here, so the Platform sizes what it hands over by this computer.
 *
 * OWNER17:CMP-08: its claim poll and job heartbeat carry a small measured
 * sample of this computer (`deviceSample.ts`); the Platform stores it at most
 * every 15 s. Stopping (`stop()`, SIGTERM from its service, Ctrl-C) is
 * graceful: no new claim; a run in progress gets `stopGraceMs` to finish and
 * upload, and is otherwise handed back at once (`/release`) rather than left
 * to its lease.
 */
import { createHash } from "node:crypto";
import { NativeEngineChangedError, nativeEngineIdentity } from "../engine/nativeRun";
import {
  NativeRunAborted, PineBusyError, pineOutcomeFailure, pineSettingFields, runNativeInWorker, runPineInWorker, workerBudget,
  type PineRunRequest,
} from "../pine/runInWorker";
import { pineEngineFingerprint } from "../pine/pineIdentity";
import { decodeNativeInput, decodePineInput, encodeWire } from "./wire";
import { runnerWords, sampler } from "./deviceSample";

export interface DeviceRunnerOptions {
  url: string;
  token: string;
  lanes?: number;
  pollMs?: number;
  heartbeatMs?: number;
  /** How long a finished result keeps being offered while the Platform cannot be reached. */
  uploadPatienceMs?: number;
  /** On stop: how long a run in progress may still finish and upload before it is handed back (default 10 s). */
  stopGraceMs?: number;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export interface Job {
  id: string; attemptId: string; kind: string; symbol: string; timeframe: string; input: string; inputSha256: string;
  /** CMP-10: a Pine setting names the Pine engine its search recorded. */
  pineEngine?: string;
}

class Fatal extends Error {}

/** The engine this computer states on a claim and with a result: native, and (CMP-10) Pine. */
export const runnerEngine = (): ReturnType<typeof nativeEngineIdentity> & { pine: string } =>
  ({ ...nativeEngineIdentity(), pine: pineEngineFingerprint() });

/** Thrown when a job was stopped (cancel, replaced, this computer stopping); nothing is reported. */
export class JobStopped extends Error {}

export type JobOutcome = { kind: "ok"; result: string } | { kind: "error"; message: string; engineChanged?: boolean };

/**
 * OWNER17:CMP-10 — what this computer computes for one job: a native run on
 * the native worker thread, or a Pine search setting on the Pine worker
 * thread (`runPineInWorker`, the queue lane: this computer's own heap, the
 * setting's time budget and the interpreter's sandbox), with the same
 * engines a server that runs research itself uses. Exported for the parity
 * test (device == in-process).
 */
export async function computeJob(job: Job, signal: AbortSignal): Promise<JobOutcome> {
  if (createHash("sha256").update(job.input).digest("hex") !== job.inputSha256) {
    return { kind: "error", message: "the input arrived damaged (its hash does not match)" };
  }
  if (job.kind === "pine") {
    if (job.pineEngine !== pineEngineFingerprint()) {
      return { kind: "error", engineChanged: true, message: "This computer's Pine engine is not the one this search started on." };
    }
    const request = decodePineInput(job.input) as unknown as PineRunRequest;
    for (;;) {
      try {
        const outcome = await runPineInWorker(request, signal, "queue");
        if (outcome.kind === "aborted" || signal.aborted) throw new JobStopped();
        const failure = pineOutcomeFailure(outcome);
        if (failure !== null || outcome.kind !== "ok") return { kind: "error", message: failure ?? "The script stopped with an error." };
        return { kind: "ok", result: encodeWire(pineSettingFields(outcome.run)) };
      } catch (e) {
        // This computer's own lanes are full: wait for one, as the server's queue does.
        if (!(e instanceof PineBusyError)) throw e;
        await sleep(1_000, signal);
        if (signal.aborted) throw new JobStopped();
      }
    }
  }
  try {
    return { kind: "ok", result: encodeWire(await runNativeInWorker(decodeNativeInput(job.input), signal)) };
  } catch (e) {
    if (e instanceof NativeRunAborted || signal.aborted) throw new JobStopped();
    if (e instanceof NativeEngineChangedError) return { kind: "error", message: e.message, engineChanged: true };
    return { kind: "error", message: (e as Error).message };
  }
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

export function startDeviceRunner(opts: DeviceRunnerOptions): { stop: () => void; done: Promise<string> } {
  const lanes = Math.max(1, opts.lanes ?? 1);
  const stopGraceMs = opts.stopGraceMs ?? 10_000;
  const measure = sampler();
  /** Runs this computer holds now, by job id: their stop switch. */
  const inFlight = new Map<string, () => void>();
  // CMP-10: the heaps one run may use here, so the Platform sizes what it hands this computer by this computer.
  const heaps = { nativeHeapMb: workerBudget().nativeHeapMb, pineHeapMb: workerBudget().pineHeapMb };
  const report = () => ({ sample: { ...measure(lanes, inFlight.size), ...heaps }, runner: runnerWords() });
  const pollMs = opts.pollMs ?? 3_000;
  const heartbeatMs = opts.heartbeatMs ?? 5_000;
  const patience = opts.uploadPatienceMs ?? 10 * 60_000;
  const log = opts.log ?? ((event, fields) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(),
    pid: process.pid, event, ...fields })}\n`));
  const stopping = new AbortController();
  let fatal: string | null = null;

  const call = async (path: string, body: unknown, timeoutMs = 60_000): Promise<{ status: number; json: unknown }> => {
    const res = await fetch(`${opts.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json: unknown = null;
    try { json = await res.json(); } catch { json = null; }
    if (res.status === 401) throw new Fatal("this computer's key was refused (disconnected, expired, or the account signed out everywhere)");
    return { status: res.status, json };
  };

  const runJob = async (job: Job): Promise<void> => {
    const startedAt = Date.now();
    log("job claimed", { jobId: job.id, attemptId: job.attemptId, symbol: job.symbol, timeframe: job.timeframe,
      inputBytes: job.input.length });
    const halt = new AbortController();
    let stopWhy: string | null = null;
    let stage = "simulating";
    inFlight.set(job.id, () => { if (!stopWhy) stopWhy = "stopping"; halt.abort(); });
    /** This computer is being stopped: hand the run back now rather than leave it to its lease. */
    const handBack = async (): Promise<void> => {
      try {
        const res = await call(`/api/compute/jobs/${job.id}/release`, { attemptId: job.attemptId }, 10_000);
        log("run handed back", { jobId: job.id, status: res.status, released: (res.json as { released?: boolean } | null)?.released ?? null });
      } catch (e) {
        log("run not handed back; its lease will return it", { jobId: job.id, error: (e as Error).message });
      }
    };
    // A claim answered after this computer began stopping is handed straight back.
    if (stopping.signal.aborted) { inFlight.delete(job.id); await handBack(); return; }
    const beat = async (): Promise<void> => {
      try {
        const res = await call(`/api/compute/jobs/${job.id}/heartbeat`, { attemptId: job.attemptId, stage, report: report() }, 15_000);
        if (res.status === 409 || res.status === 404) {
          stopWhy = (res.json as { stop?: string } | null)?.stop ?? "not_found";
          halt.abort();
        }
      } catch (e) {
        if (e instanceof Fatal) { fatal = e.message; stopWhy = "revoked"; halt.abort(); stopping.abort(); }
        // Unreachable: keep computing; the lease decides.
      }
    };
    const timer = setInterval(() => void beat(), heartbeatMs);
    try {
      let outcome: JobOutcome;
      try {
        outcome = await computeJob(job, halt.signal);
        if (outcome.kind === "ok") log("job simulated", { jobId: job.id, kind: job.kind, ms: Date.now() - startedAt });
      } catch (e) {
        if (e instanceof JobStopped || halt.signal.aborted) {
          log("job stopped", { jobId: job.id, why: stopWhy ?? "stopping" });
          if (stopWhy === "stopping") await handBack();
          return;
        }
        outcome = { kind: "error", message: (e as Error).message };
      }
      stage = "uploading";
      const deadline = Date.now() + patience;
      for (;;) {
        if (halt.signal.aborted) {
          log("result not sent", { jobId: job.id, why: stopWhy });
          if (stopWhy === "stopping") await handBack();
          return;
        }
        try {
          const res = await call(`/api/compute/jobs/${job.id}/result`,
            { attemptId: job.attemptId, inputSha256: job.inputSha256, outcome, engine: runnerEngine() }, 5 * 60_000);
          const answer = res.json as { outcome?: string; reason?: string } | null;
          if (res.status < 500) {
            log("result answered", { jobId: job.id, status: res.status, outcome: answer?.outcome ?? null,
              reason: answer?.reason ?? null });
            return;
          }
        } catch (e) {
          if (e instanceof Fatal) throw e;
        }
        if (Date.now() > deadline) { log("result abandoned: the Platform stayed unreachable", { jobId: job.id }); return; }
        log("result upload waiting for the Platform", { jobId: job.id });
        await sleep(Math.min(5_000, pollMs), halt.signal);
        if (stopping.signal.aborted && fatal) return;
      }
    } finally {
      clearInterval(timer);
      inFlight.delete(job.id);
    }
  };

  const lane = async (n: number): Promise<void> => {
    let offline = false;
    while (!stopping.signal.aborted) {
      try {
        const res = await call("/api/compute/claim", { engine: runnerEngine(), report: report() }, 10 * 60_000);
        if (offline) { log("Platform reachable again", { lane: n }); offline = false; }
        if (res.status === 409) throw new Fatal((res.json as { error?: string } | null)?.error ?? "the Platform refused this computer");
        if (res.status !== 200) { await sleep(pollMs, stopping.signal); continue; }
        const job = (res.json as { job: Job | null }).job;
        if (!job) { await sleep(pollMs, stopping.signal); continue; }
        await runJob(job);
      } catch (e) {
        if (e instanceof Fatal) { fatal = e.message; stopping.abort(); break; }
        if (!offline) { log("Platform unreachable; waiting", { lane: n, error: (e as Error).message }); offline = true; }
        await sleep(pollMs, stopping.signal);
      }
    }
  };

  log("computer started", { url: opts.url, lanes });
  const done = Promise.all(Array.from({ length: lanes }, (_, i) => lane(i + 1))).then(() => {
    const why = fatal ?? "stopped";
    log("computer stopped", { why });
    return why;
  });
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  void done.then(() => clearTimeout(graceTimer));
  const stop = (): void => {
    if (stopping.signal.aborted) return;
    log("computer stopping", { inFlight: inFlight.size, graceMs: stopGraceMs });
    stopping.abort();
    graceTimer = setTimeout(() => { for (const halt of inFlight.values()) halt(); }, stopGraceMs);
  };
  return { stop, done };
}
