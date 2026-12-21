/**
 * OWNER17:CMP-02 — the native engine's worker thread.
 *
 * `executeBacktest` used to run the simulation on the API's own event loop:
 * the backtest worker's heartbeat could not beat, a cancel could not be seen,
 * and every other request waited while a long run was inside it. The
 * simulation is unchanged (`simulateNative`); it simply runs here, on a thread
 * with its own heap, started by `runNativeInWorker` (`../pine/runInWorker.ts`),
 * which also stops it — by terminating the thread — for a cancel or when its
 * wall clock runs out.
 *
 * An error the simulation throws is an ordinary failed run, with the same
 * words it would have had on the API thread.
 *
 * ── R26 perf: a thread kept between runs ─────────────────────────────────────
 *
 * Started with `workerData.persistent`, the thread answers one run per
 * message instead of one run per thread, so a settings search no longer pays
 * a thread start and a full module load (0.2–2 s from source) per
 * combination. Nothing a run computes survives it except, when the caller
 * names a reuse scope, the feeds it sent: kept here by the caller's feed id so
 * the next combination of the same search need not send them again. The
 * caller decides what is kept and what is dropped (`evict`), so the two sides
 * never disagree; a request naming a feed this thread does not hold is a
 * failed run, never a guess. Within the scope, a strategy's signal arrays are
 * reused when they would be computed from the same kept feeds and the same
 * values of every setting they read (`signalMemo.ts`). A request in another
 * scope (another search, another account) starts from nothing: every kept
 * feed and signal array is dropped first.
 *
 * The engine identity is taken once, when the modules are loaded, and every
 * request is checked against it (`simulateNative`), so a thread loaded before
 * an engine change refuses after it rather than mix two engines in a ranking.
 */
import v8 from "node:v8";
import { parentPort, workerData } from "node:worker_threads";
import {
  NativeEngineChangedError, nativeEngineFingerprint, simulateNative, unpackFeed, unpackFeeds, type NativeSimulationInput,
  type NativeSimulationResult, type PackedBars,
} from "./nativeRun";
import type { Bars } from "./mtf";
import { SignalMemo, withSignalMemo } from "./signalMemo";

/** The input with its feeds packed for transfer (`packFeeds`). */
export interface NativeWorkerRequest {
  mode: "native";
  input: Omit<NativeSimulationInput, "feeds"> & { feeds: PackedBars[] };
}

/** One feed of a kept thread's run: sent now (and kept under `keep` when set), or one it already holds. */
export type NativeFeedRef = { packed: PackedBars; keep: number | null } | { resident: number };

/** R26 perf: one run on a kept thread. */
export interface NativeThreadRequest {
  kind: "run";
  /** Null: nothing is kept for this run, and nothing kept before is used. */
  scope: string | null;
  /** Kept feeds to drop before this run (the caller's budget). */
  evict: number[];
  input: Omit<NativeSimulationInput, "feeds"> & { feeds: NativeFeedRef[] };
}

/** What a kept thread adds to its answer for the caller's bookkeeping (removed before anyone else sees it). */
export interface KeptThreadNote { heapUsed?: number; signalHits?: number; signalMisses?: number }

export type NativeWorkerResponse =
  | ({ kind: "native"; result: NativeSimulationResult } & KeptThreadNote)
  /** `engineChanged`: this thread's engine is not the caller's (review M1). */
  | ({ kind: "native-error"; message: string; engineChanged?: true } & KeptThreadNote);

function answer(input: NativeSimulationInput): NativeWorkerResponse {
  try {
    return { kind: "native", result: simulateNative(input) };
  } catch (err) {
    return { kind: "native-error", message: (err as Error).message,
      ...(err instanceof NativeEngineChangedError ? { engineChanged: true as const } : {}) };
  }
}

export function executeNative(req: NativeWorkerRequest): NativeWorkerResponse {
  return answer({ ...req.input, feeds: unpackFeeds(req.input.feeds) });
}

/** The feeds a kept thread holds, by the caller's id, and the scope they were sent in. */
const kept = new Map<number, Bars>();
let keptScope: string | null = null;
const envNumber = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};
/*
 * The scope's signal arrays (`signalMemo.ts`): reused only when the feeds are
 * these very kept arrays and every setting `computeSignals` read is the same.
 * `SIGNAL_MEMO_MAX_ENTRIES=0` turns it off.
 */
const memo = new SignalMemo(envNumber("SIGNAL_MEMO_MAX_ENTRIES", 6), envNumber("SIGNAL_MEMO_MAX_MB", 192) * 1024 * 1024);
const memoOn = envNumber("SIGNAL_MEMO_MAX_ENTRIES", 6) > 0;

export function executeKept(req: NativeThreadRequest): NativeWorkerResponse {
  if (req.scope === null || req.scope !== keptScope) {
    kept.clear();
    memo.clear();
    keptScope = req.scope;
  }
  for (const id of req.evict) kept.delete(id);
  const feeds: Bars[] = [];
  for (const ref of req.input.feeds) {
    if ("resident" in ref) {
      const bars = kept.get(ref.resident);
      if (!bars) return { kind: "native-error", message: "The backtest's worker thread lost a feed it was asked to reuse, so this run was not computed. Run it again." };
      feeds.push(bars);
    } else {
      const bars = unpackFeed(ref.packed);
      if (ref.keep !== null && req.scope !== null) kept.set(ref.keep, bars);
      feeds.push(bars);
    }
  }
  if (req.scope === null || !memoOn) return answer({ ...req.input, feeds });
  const before = memo.stats();
  const out = withSignalMemo(memo, () => answer({ ...req.input, feeds }));
  const after = memo.stats();
  out.signalHits = after.hits - before.hits;
  out.signalMisses = after.misses - before.misses;
  return out;
}

if (parentPort) {
  const port = parentPort;
  const persistent = (workerData as { persistent?: boolean } | undefined)?.persistent === true;
  // The identity of the code just loaded, taken before any run (see the header).
  if (persistent) nativeEngineFingerprint();
  // Every module is loaded by now: from here the parent may terminate this thread safely (runInWorker.ts).
  port.postMessage({ kind: "loaded" });
  if (persistent) {
    port.on("message", (req: NativeThreadRequest) => {
      const out = executeKept(req);
      out.heapUsed = v8.getHeapStatistics().used_heap_size;
      port.postMessage(out);
    });
  } else {
    port.postMessage(executeNative(workerData as NativeWorkerRequest));
  }
}
