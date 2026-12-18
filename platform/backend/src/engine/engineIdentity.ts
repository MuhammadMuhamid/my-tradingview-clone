/**
 * OWNER17:CMP-06 recheck R1 — one engine identity for a compiled server and a
 * computer running from source.
 *
 * The native engine fingerprint used to hash the bytes of the engine files the
 * process had loaded: `.js` in a built server (`node dist/index.js`, the hosted
 * image), `.ts` on a computer started with tsx (`npm run compute-device`). The
 * same engine code therefore never had the same fingerprint, and a hosted
 * server refused every computer.
 *
 * The canonical identity is now the engine's SOURCE: sha256 over every
 * `src/engine/**\/*.ts` file (path relative to `engine/`, `/`-separated, and
 * the text with CRLF read as LF, so a Windows checkout says the same), plus
 * the files outside `engine/` that the simulation also loads and that change
 * results (`ENGINE_EXTRA_FILES`: the TA functions and the market types — review
 * R1 follow-up). It changes with any change to that code.
 *
 *  - Run from source, a thread hashes the `.ts` files it loads.
 *  - `npm run build` writes `dist/engine/engine-identity.json`: that source
 *    hash AND a hash of the `.js` files the build produced. A built thread
 *    hashes the `.js` files it loads; when they are exactly the ones the record
 *    describes, its identity is the recorded source hash. When they are not
 *    (a file edited or replaced after the build, a partial deploy, no record),
 *    its identity is that `.js` hash, marked unverified, which equals no
 *    source identity: the CMP-02 per-thread check and the claim's engine check
 *    refuse it, as they refused changed code before.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

export const ENGINE_IDENTITY_FILE = "engine-identity.json";

export interface EngineIdentityRecord {
  schema: 1;
  /** sha256 over the engine's `.ts` source files. */
  source: string;
  /** sha256 over the `.js` files this build produced from them. */
  compiled: string;
  sourceFiles: number;
  compiledFiles: number;
}

/**
 * Files outside `engine/` (relative to it, without extension) that the native
 * simulation loads and whose code changes results. Pinned by a test, so adding
 * an engine dependency without listing it here fails loudly.
 */
export const ENGINE_EXTRA_FILES: readonly string[] = Object.freeze(["../ta/core", "../types/market"]);

/** sha256 over the files of `root` (recursively) with this extension, plus ENGINE_EXTRA_FILES, in a fixed order. */
export function engineTreeHash(root: string, extension: ".ts" | ".js"): { hash: string; files: number } {
  const hash = createHash("sha256");
  let files = 0;
  for (const extra of ENGINE_EXTRA_FILES) {
    const file = join(root, `${extra}${extension}`);
    // A missing extra file is part of the identity too (it can only differ from a complete tree).
    const text = existsSync(file) ? readFileSync(file, "utf8").replace(/\r\n/g, "\n") : "\u0000missing";
    hash.update(`extra:${extra}`).update("\0").update(text).update("\0");
    files += 1;
  }
  const walk = (dir: string, rel: string): void => {
    const entries = readdirSync(join(root, dir), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), path);
      else if (entry.isFile() && extname(entry.name) === extension && !entry.name.endsWith(".d.ts")) {
        const text = readFileSync(join(root, dir, entry.name), "utf8").replace(/\r\n/g, "\n");
        hash.update(path).update("\0").update(text).update("\0");
        files += 1;
      }
    }
  };
  walk("", "");
  return { hash: hash.digest("hex"), files };
}

/**
 * The engine code this directory holds, canonically: `source:<hash>` for the
 * engine's source, or `unverified-build:<hash>` for built files no record vouches for.
 */
export function engineCodeIdentity(engineDir: string, runningExtension: string): string {
  if (runningExtension === ".ts") return `source:${engineTreeHash(engineDir, ".ts").hash}`;
  const compiled = engineTreeHash(engineDir, ".js").hash;
  const recordPath = join(engineDir, ENGINE_IDENTITY_FILE);
  if (existsSync(recordPath)) {
    try {
      const record = JSON.parse(readFileSync(recordPath, "utf8")) as Partial<EngineIdentityRecord>;
      if (record.schema === 1 && record.compiled === compiled && typeof record.source === "string" && /^[0-9a-f]{64}$/.test(record.source)) {
        return `source:${record.source}`;
      }
    } catch { /* an unreadable record vouches for nothing */ }
  }
  return `unverified-build:${compiled}`;
}

/** Written by `npm run build`, after tsc: the record a built engine is identified by. */
export function writeEngineIdentity(sourceEngineDir: string, builtEngineDir: string): EngineIdentityRecord {
  const source = engineTreeHash(sourceEngineDir, ".ts");
  const compiled = engineTreeHash(builtEngineDir, ".js");
  if (source.files === 0 || compiled.files === 0) throw new Error("engine identity: no engine files found");
  const record: EngineIdentityRecord = { schema: 1, source: source.hash, compiled: compiled.hash,
    sourceFiles: source.files, compiledFiles: compiled.files };
  writeFileSync(join(builtEngineDir, ENGINE_IDENTITY_FILE), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

// `node dist/engine/engineIdentity.js --write <src/engine> <dist/engine>` (the build's last step).
if (require.main === module && process.argv[2] === "--write") {
  const [sourceDir, builtDir] = process.argv.slice(3);
  if (!sourceDir || !builtDir) throw new Error("usage: engineIdentity --write <source engine dir> <built engine dir>");
  const record = writeEngineIdentity(sourceDir, builtDir);
  process.stdout.write(`engine identity: source ${record.source.slice(0, 16)}… (${record.sourceFiles} files), `
    + `build ${record.compiled.slice(0, 16)}… (${record.compiledFiles} files)\n`);
}
