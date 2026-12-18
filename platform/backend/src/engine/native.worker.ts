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
 */
import { parentPort, workerData } from "node:worker_threads";
import {
  NativeEngineChangedError, simulateNative, unpackFeeds, type NativeSimulationInput, type NativeSimulationResult, type PackedBars,
} from "./nativeRun";

/** The input with its feeds packed for transfer (`packFeeds`). */
export interface NativeWorkerRequest {
  mode: "native";
  input: Omit<NativeSimulationInput, "feeds"> & { feeds: PackedBars[] };
}

export type NativeWorkerResponse =
  | { kind: "native"; result: NativeSimulationResult }
  /** `engineChanged`: this thread's engine is not the caller's (review M1). */
  | { kind: "native-error"; message: string; engineChanged?: true };

export function executeNative(req: NativeWorkerRequest): NativeWorkerResponse {
  try {
    return { kind: "native", result: simulateNative({ ...req.input, feeds: unpackFeeds(req.input.feeds) }) };
  } catch (err) {
    return { kind: "native-error", message: (err as Error).message,
      ...(err instanceof NativeEngineChangedError ? { engineChanged: true as const } : {}) };
  }
}

if (parentPort) {
  // Every module is loaded by now: from here the parent may terminate this thread safely (runInWorker.ts).
  parentPort.postMessage({ kind: "loaded" });
  parentPort.postMessage(executeNative(workerData as NativeWorkerRequest));
}
