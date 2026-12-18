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
 */
import { createHash } from "node:crypto";
import { NativeEngineChangedError, nativeEngineIdentity } from "../engine/nativeRun";
import { NativeRunAborted, runNativeInWorker } from "../pine/runInWorker";
import { decodeNativeInput, encodeWire } from "./wire";

export interface DeviceRunnerOptions {
  url: string;
  token: string;
  lanes?: number;
  pollMs?: number;
  heartbeatMs?: number;
  /** How long a finished result keeps being offered while the Platform cannot be reached. */
  uploadPatienceMs?: number;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

interface Job { id: string; attemptId: string; kind: string; symbol: string; timeframe: string; input: string; inputSha256: string }

class Fatal extends Error {}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

export function startDeviceRunner(opts: DeviceRunnerOptions): { stop: () => void; done: Promise<string> } {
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
    const beat = async (): Promise<void> => {
      try {
        const res = await call(`/api/compute/jobs/${job.id}/heartbeat`, { attemptId: job.attemptId, stage }, 15_000);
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
      let outcome: { kind: "ok"; result: string } | { kind: "error"; message: string; engineChanged?: boolean };
      if (createHash("sha256").update(job.input).digest("hex") !== job.inputSha256) {
        outcome = { kind: "error", message: "the input arrived damaged (its hash does not match)" };
      } else {
        try {
          const sim = await runNativeInWorker(decodeNativeInput(job.input), halt.signal);
          outcome = { kind: "ok", result: encodeWire(sim) };
          log("job simulated", { jobId: job.id, trades: sim.metrics.totalTrades, ms: Date.now() - startedAt });
        } catch (e) {
          if (e instanceof NativeRunAborted || halt.signal.aborted) {
            log("job stopped", { jobId: job.id, why: stopWhy ?? "stopping" });
            return;
          }
          outcome = e instanceof NativeEngineChangedError
            ? { kind: "error", message: e.message, engineChanged: true }
            : { kind: "error", message: (e as Error).message };
        }
      }
      stage = "uploading";
      const deadline = Date.now() + patience;
      for (;;) {
        if (halt.signal.aborted) { log("result not sent", { jobId: job.id, why: stopWhy }); return; }
        try {
          const res = await call(`/api/compute/jobs/${job.id}/result`,
            { attemptId: job.attemptId, inputSha256: job.inputSha256, outcome, engine: nativeEngineIdentity() }, 5 * 60_000);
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
        await sleep(Math.min(5_000, pollMs), stopping.signal);
        if (stopping.signal.aborted && fatal) return;
      }
    } finally {
      clearInterval(timer);
    }
  };

  const lane = async (n: number): Promise<void> => {
    let offline = false;
    while (!stopping.signal.aborted) {
      try {
        const res = await call("/api/compute/claim", { engine: nativeEngineIdentity() }, 10 * 60_000);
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

  const lanes = Math.max(1, opts.lanes ?? 1);
  log("computer started", { url: opts.url, lanes });
  const done = Promise.all(Array.from({ length: lanes }, (_, i) => lane(i + 1))).then(() => {
    const why = fatal ?? "stopped";
    log("computer stopped", { why });
    return why;
  });
  return { stop: () => stopping.abort(), done };
}
