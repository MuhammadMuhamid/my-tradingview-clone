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
 *
 * OWNER17:CMP-11: it keeps the market data columns of the inputs it received
 * (`inputCache.ts`, in memory, `inputCacheMb`) and names them on its claim, so
 * the next setting of the same search arrives without them; the rebuilt input
 * must still match the job's hash, or the run is handed back and sent in full.
 * While its memory pressure is critical (as its operating system measures it)
 * it takes no new run — it still reports in — and resumes when it eases.
 */
import { createHash } from "node:crypto";
import { NativeEngineChangedError, nativeEngineIdentity } from "../engine/nativeRun";
import {
  NativeRunAborted, PineBusyError, pineOutcomeFailure, pineSettingFields, runNativeInWorker, runPineInWorker, workerBudget,
  type PineRunRequest,
} from "../pine/runInWorker";
import { pineEngineFingerprint } from "../pine/pineIdentity";
import { decodeNativeInput, decodePineInput, encodeWire, engineLabel } from "./wire";
import { runnerWords, sampler } from "./deviceSample";
import { InputCache, type InputPart } from "./inputCache";
import { runRecipeLane } from "./recipeRunner";
import type { ControllerAt } from "../research/controllerClient";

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
  /** CMP-11: memory for the market data columns kept between runs (default 64 MB; 0 keeps none). */
  inputCacheMb?: number;
  /** CMP-11 (tests): the sampler to use; by default this computer's own. */
  measure?: ReturnType<typeof sampler>;
  /**
   * OWNER17:D1: follow recipe runs on this computer's own Research service
   * (one at a time, beside the backtest lanes). Off unless set: `true` (the
   * `npm run compute-device` entry point, unless COMPUTE_DEVICE_RECIPES=0) uses
   * RESEARCH_CONTROLLER_URL/TOKEN; an object names the service (tests).
   */
  recipes?: boolean | ControllerAt;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export interface Job {
  id: string; attemptId: string; kind: string; symbol: string; timeframe: string; input: string; inputSha256: string;
  /** CMP-10: a Pine setting names the Pine engine its search recorded. */
  pineEngine?: string;
}

class Fatal extends Error {}

/** CMP-11 review LOW 1: failed input rebuilds after which a runner stops reusing columns (below the 3 free hand-backs). */
export const REUSE_GIVE_UP_AFTER = 2;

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
  const measure = opts.measure ?? sampler();
  const cache = new InputCache(Math.max(0, opts.inputCacheMb ?? 64) * 1048576);
  /** CMP-11: after an input could not be rebuilt, the next claim names no columns (the run then comes in full). */
  let sendWhole = false;
  /**
   * Review LOW 1: after `REUSE_GIVE_UP_AFTER` failed rebuilds this process
   * stops reusing columns altogether (whole inputs only, as an older runner),
   * so a persistent mismatch cannot use up a run's free hand-backs.
   */
  let rebuildFailures = 0;
  let reuse = cache.maxBytes > 0;
  let pausedForMemory = false;
  /** R25: the Pine-engine notice is logged once (again only after the Platform accepted the Pine engine in between). */
  let warnedPine = false;
  let warnedNode = false;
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

  const call = async (path: string, body: unknown, timeoutMs = 60_000): Promise<{ status: number; json: unknown; bytes: number | null }> => {
    const res = await fetch(`${opts.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json: unknown = null;
    try { json = await res.json(); } catch { json = null; }
    if (res.status === 401) throw new Fatal("this computer's key was refused (disconnected, expired, or the account signed out everywhere)");
    const length = Number(res.headers.get("content-length"));
    return { status: res.status, json, bytes: Number.isFinite(length) && length > 0 ? length : null };
  };

  /** Hand a run back now rather than leave it to its lease (stopping; CMP-11: its input could not be rebuilt). */
  const release = async (job: { id: string; attemptId: string }, reason?: "input_unreadable"): Promise<void> => {
    try {
      const res = await call(`/api/compute/jobs/${job.id}/release`, { attemptId: job.attemptId, ...(reason ? { reason } : {}) }, 10_000);
      log("run handed back", { jobId: job.id, status: res.status, released: (res.json as { released?: boolean } | null)?.released ?? null,
        ...(reason ? { reason } : {}) });
    } catch (e) {
      log("run not handed back; its lease will return it", { jobId: job.id, error: (e as Error).message });
    }
  };

  /**
   * CMP-11: the claimed job's full input — sent whole, or rebuilt from its
   * parts and the columns offered on this claim — checked against its hash.
   * Null (and the run handed back) when it cannot be rebuilt exactly.
   */
  const receive = async (claimed: Job & { inputParts?: InputPart[] }, offered: Map<string, Buffer>):
    Promise<{ job: Job; refs: number } | null> => {
    if (typeof claimed.input === "string" && claimed.inputParts === undefined) {
      if (reuse && createHash("sha256").update(claimed.input).digest("hex") === claimed.inputSha256) cache.learn(claimed.input);
      return { job: claimed, refs: 0 };
    }
    const rebuilt = InputCache.assemble(claimed.inputParts, offered);
    if (rebuilt && createHash("sha256").update(rebuilt.input).digest("hex") === claimed.inputSha256) {
      cache.learn(rebuilt.input, rebuilt.refs);
      const { inputParts: _parts, ...job } = claimed;
      return { job: { ...job, input: rebuilt.input }, refs: rebuilt.refs.length };
    }
    // Something it held is not what the Platform meant: forget it, hand the run back, take it whole next time.
    const named = (Array.isArray(claimed.inputParts) ? claimed.inputParts : [])
      .flatMap((p) => (p && typeof p === "object" && typeof (p as { ref?: unknown }).ref === "string" ? [(p as { ref: string }).ref] : []));
    cache.drop(named);
    sendWhole = true;
    rebuildFailures += 1;
    log("input could not be rebuilt from the columns held here; handing the run back", { jobId: claimed.id, columns: named.length });
    if (reuse && rebuildFailures >= REUSE_GIVE_UP_AFTER) {
      reuse = false;
      cache.clear();
      log("market data reuse switched off for this process: inputs could not be rebuilt twice; every run now comes whole",
        { failures: rebuildFailures });
    }
    await release(claimed, "input_unreadable");
    return null;
  };

  const runJob = async (job: Job, received: { bytes: number | null; refs: number }): Promise<void> => {
    const startedAt = Date.now();
    log("job claimed", { jobId: job.id, attemptId: job.attemptId, symbol: job.symbol, timeframe: job.timeframe,
      inputBytes: job.input.length, receivedBytes: received.bytes, reusedColumns: received.refs });
    const halt = new AbortController();
    let stopWhy: string | null = null;
    let stage = "simulating";
    inFlight.set(job.id, () => { if (!stopWhy) stopWhy = "stopping"; halt.abort(); });
    const handBack = (): Promise<void> => release(job);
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
            // R26 review F4(d): the Node major this ran on, recorded with the result (never a reason to refuse it).
            { attemptId: job.attemptId, inputSha256: job.inputSha256, outcome, engine: runnerEngine(), node: process.versions.node.split(".")[0] }, 5 * 60_000);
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
        const now = report();
        // CMP-11: under critical memory pressure, report in but take no new run until it eases.
        const pressed = now.sample.memPressure === "critical";
        if (pressed !== pausedForMemory) {
          pausedForMemory = pressed;
          log(pressed ? "memory pressure critical: taking no new run until it eases" : "memory pressure eased: taking runs again",
            { lane: n, memAvailableMb: now.sample.memAvailableMb ?? null, swapUsedMb: now.sample.swapUsedMb ?? null });
        }
        const offered = sendWhole || !reuse ? new Map<string, Buffer>() : cache.offer();
        sendWhole = false;
        const res = await call("/api/compute/claim", { engine: runnerEngine(), report: now, ...(pressed ? { take: false } : {}),
          ...(reuse ? { inputCache: { held: [...offered.keys()] } } : {}) }, 10 * 60_000);
        if (offline) { log("Platform reachable again", { lane: n }); offline = false; }
        if (res.status === 409) throw new Fatal((res.json as { error?: string } | null)?.error ?? "the Platform refused this computer");
        if (res.status !== 200) { await sleep(pollMs, stopping.signal); continue; }
        const answer = res.json as { job: (Job & { inputParts?: InputPart[] }) | null; pineEngine?: boolean; siteNode?: unknown };
        // R26-D5: Node's major version is not in the engine fingerprint; a different one is said once (results are still checked).
        const ownNode = process.versions.node.split(".")[0];
        if (!warnedNode && typeof answer.siteNode === "string" && /^\d{1,3}$/.test(answer.siteNode) && answer.siteNode !== ownNode) {
          warnedNode = true;
          log("this computer runs a different Node.js major version from the site's: install the site's version here so every result is computed the same way",
            { node: ownNode, siteNode: answer.siteNode });
        }
        // R25: native runs still come; Pine search settings wait for a computer on the site's Pine engine.
        if (answer.pineEngine === false && !warnedPine) {
          warnedPine = true;
          log("this computer's Pine engine differs from the site's: it takes native runs only; update Trading Scene here to take Pine search settings too",
            { engine: engineLabel(runnerEngine()) });
        } else if (answer.pineEngine === true) warnedPine = false;
        const claimed = answer.job;
        if (!claimed) { await sleep(pollMs, stopping.signal); continue; }
        const got = await receive(claimed, offered);
        if (!got) continue;
        await runJob(got.job, { bytes: res.bytes, refs: got.refs });
      } catch (e) {
        if (e instanceof Fatal) { fatal = e.message; stopping.abort(); break; }
        if (!offline) { log("Platform unreachable; waiting", { lane: n, error: (e as Error).message }); offline = true; }
        await sleep(pollMs, stopping.signal);
      }
    }
  };

  /** OWNER17:D1: the recipe lane (`recipeRunner.ts`); a refused key stops the whole runner, as on a backtest lane. */
  const recipeLane = async (): Promise<void> => {
    if (!opts.recipes) return;
    try {
      await runRecipeLane({
        call, isFatal: (e) => e instanceof Fatal, engine: runnerEngine, report, stopping: stopping.signal, log,
        ...(typeof opts.recipes === "object" ? { controller: opts.recipes } : {}),
        ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}), heartbeatMs, uploadPatienceMs: patience,
      });
    } catch (e) {
      if (e instanceof Fatal) { fatal = e.message; stopping.abort(); return; }
      log("recipe lane stopped", { error: (e as Error).message });
    }
  };

  log("computer started", { url: opts.url, lanes, recipes: !!opts.recipes, engine: engineLabel(runnerEngine()) });
  const done = Promise.all([...Array.from({ length: lanes }, (_, i) => lane(i + 1)), recipeLane()]).then(() => {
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
