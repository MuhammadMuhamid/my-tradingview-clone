/**
 * OWNER17:CMP-06 review H1 — Node 26's V8 Maglev tier miscompiles our engine
 * code, so every process that runs research here turns it off.
 *
 * What was seen (Node 26.0.0, V8 14.6): after a Maglev OSR compile of
 * `feedFingerprint`, a feed fingerprint that had already been built — even
 * frozen — had its two double fields (`firstOpenMs`, `lastOpenMs`) rewritten
 * with the NEXT feed's values. No JavaScript writes them. The stored
 * provenance of a run was then wrong; trades were not seen to change, but the
 * bug class (aliased double fields) is not limited to one function. With
 * `--no-maglev` the parity test is green every time (0/25 failures, against
 * 8/20 with Maglev on). Hosted production runs `node:20`, where Maglev is off.
 *
 * The mitigation, strongest first:
 *   1. `--no-maglev` on the node command line: package.json scripts
 *      (start, test, compute-device, benches), the launchd plist. It must be a
 *      command-line flag: NODE_OPTIONS refuses it ("not allowed in
 *      NODE_OPTIONS").
 *   2. This module, imported FIRST by every entry point (`index.ts`,
 *      `compute/deviceMain.ts`): on an affected Node it turns Maglev off
 *      before any engine module is loaded, for a process started without the
 *      flag (`tsx watch`, a hand-typed `node dist/index.js`).
 *
 * V8 flags are process-wide: the worker threads the native simulation and
 * Pine run on (`pine/runInWorker.ts`, no `execArgv` of their own) inherit it,
 * and `node --test` passes it on to each test file's process.
 *
 * Recommended runtime: Node 22 or 24 LTS (the hosted image is Node 20).
 */
import { setFlagsFromString } from "node:v8";

export type MaglevState = "off (command line)" | "off (set at start-up)" | "on" | "on (not affected)";

/** Node majors whose Maglev tier is known to miscompile the engine. */
export const MAGLEV_AFFECTED_MAJORS: readonly number[] = [26];

export function maglevAffected(version: string = process.version): boolean {
  const major = Number(/^v(\d+)\./.exec(version)?.[1]);
  return MAGLEV_AFFECTED_MAJORS.includes(major);
}

const onCommandLine = (argv: readonly string[]): boolean => argv.includes("--no-maglev");

let state: MaglevState;
if (onCommandLine(process.execArgv)) state = "off (command line)";
else if (maglevAffected()) {
  setFlagsFromString("--no-maglev");
  state = "off (set at start-up)";
} else state = "on (not affected)";

export interface MaglevMitigation {
  node: string;
  v8: string;
  affected: boolean;
  maglev: MaglevState;
  /** True when this Node is affected and Maglev is still on (never, unless the flag could not be set). */
  unsafe: boolean;
}

export function maglevMitigation(): MaglevMitigation {
  const affected = maglevAffected();
  return { node: process.version, v8: process.versions.v8, affected, maglev: state, unsafe: affected && state === "on" };
}

/** One line for a start-up log. */
export function maglevSentence(m: MaglevMitigation = maglevMitigation()): string {
  if (!m.affected) return `Node ${m.node} (V8 ${m.v8}): Maglev ${m.maglev === "off (command line)" ? "off (command line)" : "left on (this Node is not affected)"}.`;
  if (m.unsafe) {
    return `Node ${m.node} (V8 ${m.v8}) miscompiles engine code with Maglev on, and it could not be turned off: `
      + "start node with --no-maglev, or use Node 22/24 LTS.";
  }
  return `Node ${m.node} (V8 ${m.v8}): Maglev ${m.maglev}, because this Node miscompiles engine code with it on. `
    + "Node 22/24 LTS is the recommended runtime.";
}
