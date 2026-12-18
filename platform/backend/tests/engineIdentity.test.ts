/**
 * OWNER17:CMP-06 recheck R1 — a built server (`npm run build`, `node dist/…`,
 * the hosted image) and a computer running from source (`npm run
 * compute-device`, tsx) state the SAME engine identity for the same engine
 * code, in the main thread and in worker threads; a built engine whose files
 * are not the ones its build recorded states another.
 *
 * Builds the backend into a scratch directory inside the package (so its
 * modules resolve), exactly as `npm run build` does, and removes it after.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { nativeEngineFingerprint, nativeEngineIdentity } from "../src/engine/nativeRun";
import { ENGINE_IDENTITY_FILE, engineCodeIdentity, engineTreeHash } from "../src/engine/engineIdentity";
import { pineEngineFingerprint } from "../src/pine/pineIdentity";

const BACKEND = path.resolve(__dirname, "..");
const out = path.join(BACKEND, `.engine-identity-build-${process.pid}`);
after(() => rmSync(out, { recursive: true, force: true }));

function build(): void {
  execFileSync(process.execPath, [path.join(BACKEND, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json", "--outDir", out],
    { cwd: BACKEND, stdio: "pipe" });
  // The build script's last step, as package.json runs it.
  execFileSync(process.execPath, [path.join(out, "engine/engineIdentity.js"), "--write", "src/engine", path.join(out, "engine")],
    { cwd: BACKEND, stdio: "pipe" });
  // OWNER17:CMP-10: and the Pine engine's record (package.json "build").
  execFileSync(process.execPath, [path.join(out, "engine/engineIdentity.js"), "--write", "src/pine", path.join(out, "pine")],
    { cwd: BACKEND, stdio: "pipe" });
}

/** The identity the BUILT engine states, in its main thread and in a worker thread. */
function builtIdentity(): { main: unknown; worker: unknown; fingerprint: string } {
  const nativeRun = path.join(out, "engine/nativeRun.js");
  const probe = `
    const n = require(${JSON.stringify(nativeRun)});
    const { Worker } = require("node:worker_threads");
    const w = new Worker('const n = require(${JSON.stringify(nativeRun).replace(/"/g, '\\"')}); require("node:worker_threads").parentPort.postMessage(n.nativeEngineIdentity())', { eval: true });
    w.on("message", (worker) => { console.log(JSON.stringify({ main: n.nativeEngineIdentity(), worker, fingerprint: n.nativeEngineFingerprint() })); process.exit(0); });`;
  return JSON.parse(execFileSync(process.execPath, ["--no-maglev", "-e", probe], { cwd: BACKEND, encoding: "utf8" }).trim());
}

test("a built engine and the same engine run from source state one identity, in every thread", { timeout: 300_000 }, () => {
  build();
  const record = JSON.parse(readFileSync(path.join(out, "engine", ENGINE_IDENTITY_FILE), "utf8")) as { source: string; schema: number };
  assert.equal(record.schema, 1);
  assert.equal(record.source, engineTreeHash(path.join(BACKEND, "src/engine"), ".ts").hash, "the build recorded the source hash");
  const fromSource = nativeEngineIdentity();
  const built = builtIdentity();
  assert.deepStrictEqual(built.main, fromSource, "the built server's identity is the source run's");
  assert.deepStrictEqual(built.worker, fromSource, "and so is a built worker thread's (the CMP-02 per-thread check)");
  assert.equal(built.fingerprint, nativeEngineFingerprint());
  // OWNER17:CMP-10: the built Pine engine states the source run's Pine identity too (a computer may run Pine settings).
  const builtPine = execFileSync(process.execPath, ["--no-maglev", "-e",
    `console.log(require(${JSON.stringify(path.join(out, "pine/pineIdentity.js"))}).pineEngineFingerprint())`],
  { cwd: BACKEND, encoding: "utf8" }).trim();
  assert.equal(builtPine, pineEngineFingerprint(), "the built Pine engine's identity is the source run's");

  // A built engine file changed after the build: no longer vouched for; equals no source identity.
  appendFileSync(path.join(out, "engine/metrics.js"), "\n// edited after the build\n");
  const edited = builtIdentity();
  assert.notDeepStrictEqual(edited.main, fromSource);
  assert.match((edited.main as { code: string }).code, /^native:/);
  assert.equal(engineCodeIdentity(path.join(out, "engine"), ".js").startsWith("unverified-build:"), true);
  // No record at all: the same.
  unlinkSync(path.join(out, "engine", ENGINE_IDENTITY_FILE));
  assert.equal(engineCodeIdentity(path.join(out, "engine"), ".js").startsWith("unverified-build:"), true);
});

test("the source identity is the same on a checkout with CRLF line endings, and changes with the code", () => {
  const a = mkdtempSync(path.join(tmpdir(), "engine-lf-"));
  const b = mkdtempSync(path.join(tmpdir(), "engine-crlf-"));
  try {
    for (const [root, eol] of [[a, "\n"], [b, "\r\n"]] as const) {
      mkdirSync(path.join(root, "strategies"));
      writeFileSync(path.join(root, "nativeRun.ts"), ["export const a = 1;", "export const b = 2;", ""].join(eol));
      writeFileSync(path.join(root, "strategies/x.ts"), ["export const x = 3;", ""].join(eol));
      writeFileSync(path.join(root, "notes.md"), "not engine code");
    }
    assert.equal(engineCodeIdentity(a, ".ts"), engineCodeIdentity(b, ".ts"));
    writeFileSync(path.join(b, "strategies/x.ts"), "export const x = 4;\n");
    assert.notEqual(engineCodeIdentity(a, ".ts"), engineCodeIdentity(b, ".ts"), "a change to engine code changes it");
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("the engine identity covers every non-engine file the native simulation imports (pinned)", async () => {
  // Static walk of runtime imports (type-only imports erased) from the simulation's entry points.
  const { ENGINE_EXTRA_FILES } = await import("../src/engine/engineIdentity");
  const { existsSync: exists } = await import("node:fs");
  const src = path.join(BACKEND, "src");
  const seen = new Set<string>(); const outside = new Set<string>();
  const resolveSpec = (from: string, spec: string): string | null => {
    const p = path.resolve(path.dirname(from), spec);
    for (const c of [`${p}.ts`, path.join(p, "index.ts")]) if (exists(c)) return c;
    return null;
  };
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    // Comments stripped first: prose such as "must not import the database ... from" is not an import.
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const re = /^\s*(import|export)\s([^;]*?)from\s+["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']/gm;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[1] === "import" && /^type\s/.test(m[2] ?? "")) continue;
      const target = resolveSpec(file, (m[3] ?? m[4])!);
      if (!target) continue;
      if (!target.startsWith(path.join(src, "engine") + path.sep)) outside.add(path.relative(path.join(src, "engine"), target).replace(/\.ts$/, "").split(path.sep).join("/"));
      walk(target);
    }
  };
  walk(path.join(src, "engine/nativeRun.ts"));
  walk(path.join(src, "engine/native.worker.ts"));
  assert.deepStrictEqual([...outside].sort(), [...ENGINE_EXTRA_FILES].sort(),
    "a non-engine file the simulation loads must be listed in ENGINE_EXTRA_FILES (it changes results)");
});

test("changing a TA function changes the engine identity (review R1 follow-up)", () => {
  const before = engineTreeHash(path.join(BACKEND, "src/engine"), ".ts").hash;
  const scratch = mkdtempSync(path.join(tmpdir(), "engine-id-"));
  try {
    mkdirSync(path.join(scratch, "engine")); mkdirSync(path.join(scratch, "ta")); mkdirSync(path.join(scratch, "types"));
    const copy = (rel: string): void => writeFileSync(path.join(scratch, rel), readFileSync(path.join(BACKEND, "src", rel)));
    copy("ta/core.ts"); copy("types/market.ts");
    writeFileSync(path.join(scratch, "engine/a.ts"), "export const a = 1;\n");
    const base = engineTreeHash(path.join(scratch, "engine"), ".ts").hash;
    appendFileSync(path.join(scratch, "ta/core.ts"), "\n// a TA change\n");
    assert.notEqual(engineTreeHash(path.join(scratch, "engine"), ".ts").hash, base, "a TA change must change the identity");
    unlinkSync(path.join(scratch, "types/market.ts"));
    assert.notEqual(engineTreeHash(path.join(scratch, "engine"), ".ts").hash, base, "a missing extra file must change it too");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  assert.equal(engineTreeHash(path.join(BACKEND, "src/engine"), ".ts").hash, before, "the real tree is untouched");
});
