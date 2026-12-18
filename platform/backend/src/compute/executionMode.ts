/**
 * OWNER17:CMP-06 — where research runs: on this server, or only on the
 * account's own computers.
 *
 *   COMPUTE_EXECUTION=local    this server runs backtests and searches itself
 *                              (a local install: the owner's own Mac, the preview)
 *   COMPUTE_EXECUTION=devices  hosted control only: jobs are queued here and run
 *                              ONLY on computers their account enrolled
 *                              (`api/routes/compute.ts`); nothing heavy runs here
 *
 * Unset is `local`, except under NODE_ENV=production, where it is `devices`:
 * the hosted image sets `devices` explicitly, and a production-mode install
 * that never heard of this setting fails closed rather than computing on a
 * host that may be a cloud server. Any other value is `devices` too, and the
 * start-up log says why (`computeExecutionProblem`).
 *
 * Read once, when this module loads, from the environment only. No request,
 * account, body or header can change it, and changing `process.env` later
 * changes nothing (there is no ordinary-user override, by design).
 *
 * The guard (`assertHeavyWorkAllowed`) sits in every in-process executor:
 * the queue worker's start, its claim, `executeBacktest`,
 * `executePineCombination`, `runNativeInWorker` and the queue pool of
 * `runPineInWorker`. So a timeout, a retry, a restart or a caller nobody
 * thought of cannot make a hosted server simulate.
 *
 * This file imports nothing from the server (no config, no database), so the
 * device runner can load it too.
 */

export type ComputeExecution = "local" | "devices";

export interface ResolvedComputeExecution {
  mode: ComputeExecution;
  /** Why the mode is not what the setting literally says, or why it was chosen; null when set plainly. */
  problem: string | null;
}

export function resolveComputeExecution(env: NodeJS.ProcessEnv): ResolvedComputeExecution {
  const raw = (env.COMPUTE_EXECUTION ?? "").trim().toLowerCase();
  if (raw === "local" || raw === "devices") return { mode: raw, problem: null };
  if (raw === "") {
    return (env.NODE_ENV ?? "").trim().toLowerCase() === "production"
      ? { mode: "devices", problem: "COMPUTE_EXECUTION is not set and NODE_ENV=production, so research runs only on "
          + "enrolled computers (devices). A local install that should run research itself sets COMPUTE_EXECUTION=local." }
      : { mode: "local", problem: null };
  }
  return { mode: "devices", problem: `COMPUTE_EXECUTION=${JSON.stringify(raw.slice(0, 40))} is not "local" or "devices", `
    + "so this server fails closed: research runs only on enrolled computers (devices)." };
}

const RESOLVED: Readonly<ResolvedComputeExecution> = Object.freeze(resolveComputeExecution(process.env));

/** This process's mode, fixed at start-up. */
export const computeExecution = (): ComputeExecution => RESOLVED.mode;
export const computeExecutionProblem = (): string | null => RESOLVED.problem;
export const isHostedControlOnly = (): boolean => RESOLVED.mode === "devices";

/**
 * The device runner (`compute/deviceMain.ts`) is a separate process on the
 * account owner's own computer: it is the executor, whatever its NODE_ENV.
 * Only that entry point calls this; a server process never does (a source
 * test pins that).
 */
let deviceRunnerProcess = false;
export function declareDeviceRunnerProcess(): void {
  deviceRunnerProcess = true;
}

export const WAITING_FOR_COMPUTER =
  "Waiting for one of your computers. Research runs only on computers you have connected to this account; "
  + "none has taken this run yet. It starts as soon as one does.";

/**
 * What a hosted-control-only server refuses at the request, because no
 * computer can run it yet: refused before anything is queued, rather than
 * queued to wait for ever.
 */
export const PINE_SEARCH_NOT_ON_DEVICES =
  "Pine settings searches cannot run on your connected computers yet, and this server does not run research "
  + "(hosted control only). Run Pine searches from Trading Scene installed on your own computer; built-in "
  + "strategy searches and backtests run here on your connected computers.";
export const STRESS_NOT_ON_DEVICES =
  "Stress analyses cannot run on your connected computers yet (a Stress window has no owning account), and this "
  + "server does not run research (hosted control only). Run Stress from Trading Scene installed on your own computer.";

/** Thrown by an in-process executor on a hosted-control-only server. Nothing was run. */
export class HeavyWorkRefused extends Error {
  constructor(what: string) {
    super(`Not run here: this server is hosted control only (COMPUTE_EXECUTION=devices), so ${what} runs only `
      + "on one of the account's own computers.");
  }
}

/** Throws unless this process may run research itself. */
export function assertHeavyWorkAllowed(what: string): void {
  if (RESOLVED.mode === "devices" && !deviceRunnerProcess) throw new HeavyWorkRefused(what);
}
