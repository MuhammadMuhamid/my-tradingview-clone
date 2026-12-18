/**
 * The Pine engine's identity (PINEOPT-01; OWNER17:CMP-10: the same for a
 * built server and a computer running from source).
 *
 * A search records it at creation and refuses to rank settings computed on
 * another (`engine/worker.refuseIfEngineChanged`); a computer that runs a
 * Pine search setting must state the same one (`compute/deviceJobs.ts`).
 *
 * It covers the native engine (broker, metrics, segment scoring: its own
 * fingerprint) and every file of `pine/` — the interpreter, its order
 * emulator and the strategy runner — as SOURCE, the way the native identity
 * does (`engine/engineIdentity.ts`): `.ts` text from source, or the source
 * hash `npm run build` recorded for exactly the `.js` files it produced
 * (`dist/pine/engine-identity.json`); anything else is "unverified" and
 * equals no source identity.
 *
 * Imports no database, config or provider, so the device runner can load it.
 */
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { nativeEngineFingerprint } from "../engine/nativeRun";
import { engineCodeIdentity } from "../engine/engineIdentity";

let pineFingerprint: string | undefined;

export function pineEngineFingerprint(): string {
  if (pineFingerprint) return pineFingerprint;
  const hash = createHash("sha256").update(nativeEngineFingerprint()).update("\0");
  hash.update(engineCodeIdentity(__dirname, extname(__filename)));
  pineFingerprint = `pine:${hash.digest("hex")}`;
  return pineFingerprint;
}
