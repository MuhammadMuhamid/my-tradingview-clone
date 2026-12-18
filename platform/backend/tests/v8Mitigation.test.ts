/**
 * OWNER17:CMP-06 review H1 — every process that runs research here has V8's
 * Maglev tier off on Node 26, whose Maglev miscompiles engine code (a frozen
 * feed fingerprint's double fields rewritten; `computeDeviceWire` parity red
 * about 40% of runs with it on, never with it off).
 *
 * Proven on the real V8 state, not on argv: a child started WITHOUT the flag
 * that loads the entry points' first import reports `%IsMaglevEnabled()` false,
 * in the main thread and in a worker thread (the native simulation and Pine run
 * on worker threads). Plus pins on every entry point we control.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { maglevAffected, maglevMitigation, maglevSentence } from "../src/runtime/v8Mitigation";

const BACKEND = path.resolve(__dirname, "..");
const PLATFORM = path.resolve(BACKEND, "..");

test("which Node versions are affected", () => {
  assert.equal(maglevAffected("v26.0.0"), true);
  assert.equal(maglevAffected("v26.3.1"), true);
  for (const v of ["v20.18.0", "v22.11.0", "v24.4.0"]) assert.equal(maglevAffected(v), false, v);
});

test("this test process runs with Maglev off when its Node is affected (the test scripts pass --no-maglev)", () => {
  const m = maglevMitigation();
  if (m.affected) assert.notEqual(m.maglev, "on");
  assert.equal(m.unsafe, false, maglevSentence(m));
  assert.match(maglevSentence(m), new RegExp(`Node ${m.node.replace(/\./g, "\\.")}`), "the start-up line names the Node version");
});

test("without the flag, the entry points' first import turns Maglev off for the whole process, worker threads included", (t) => {
  if (!maglevAffected()) { t.skip(`Node ${process.version} is not affected`); return; }
  const probe = `
    require("./src/runtime/v8Mitigation");
    const enabled = new Function("return %IsMaglevEnabled()");
    const { Worker } = require("node:worker_threads");
    const w = new Worker('require("node:worker_threads").parentPort.postMessage(new Function("return %IsMaglevEnabled()")())',
      { eval: true });
    w.on("message", (inWorker) => { console.log(JSON.stringify({ main: enabled(), worker: inWorker })); process.exit(0); });`;
  const run = (extra: string[]) => JSON.parse(execFileSync(process.execPath,
    ["--allow-natives-syntax", ...extra, "--import", "tsx", "-e", probe], { cwd: BACKEND, encoding: "utf8" }).trim()) as
    { main: boolean; worker: boolean };
  assert.deepStrictEqual(run([]), { main: false, worker: false });
  assert.deepStrictEqual(run(["--no-maglev"]), { main: false, worker: false });
  // The control: the same probe without the module reports Maglev ON on this Node.
  const control = JSON.parse(execFileSync(process.execPath, ["--allow-natives-syntax", "-e",
    'console.log(JSON.stringify(new Function("return %IsMaglevEnabled()")()))'], { encoding: "utf8" }).trim());
  assert.equal(control, true, "Maglev is on by default here, so the checks above are not vacuous");
});

test("NODE_OPTIONS cannot carry the flag, which is why it is on every command line", () => {
  assert.throws(() => execFileSync(process.execPath, ["-e", "0"], {
    env: { ...process.env, NODE_OPTIONS: "--no-maglev" }, stdio: "pipe" }), /not allowed in NODE_OPTIONS/);
});

test("every entry point we control starts node with --no-maglev or imports the mitigation first", () => {
  const pkg = JSON.parse(readFileSync(path.join(BACKEND, "package.json"), "utf8")) as { scripts: Record<string, string> };
  for (const name of ["dev", "start", "test", "compute-device", "bench:candles", "bench:multiasset", "bench:search-workers"]) {
    assert.match(pkg.scripts[name] ?? "", /(^node|tsx watch) --no-maglev /, `npm run ${name}`);
  }
  const plist = readFileSync(path.join(BACKEND, "launchd/com.alphaweb.clone-backend.plist"), "utf8");
  assert.match(plist, /<string>__NODE_BIN__<\/string>\s*(<!--[\s\S]*?-->\s*)?<string>--no-maglev<\/string>\s*<string>__CHECKOUT__\/platform\/backend\/dist\/index\.js<\/string>/);
  for (const [file, spec] of [["src/index.ts", "./runtime/v8Mitigation"], ["src/compute/deviceMain.ts", "../runtime/v8Mitigation"]] as const) {
    const firstImport = /^import [^;]+;/m.exec(readFileSync(path.join(BACKEND, file), "utf8"))?.[0] ?? "";
    assert.ok(firstImport.includes(`"${spec}"`), `${file}'s first import is the mitigation: ${firstImport}`);
  }
  const installer = readFileSync(path.join(PLATFORM, "scripts/install-launchd.sh"), "utf8");
  assert.match(installer, /--no-maglev/);
  // OWNER17:CMP-09: a node the bench spawns for each configuration runs the engine too; execArgv is not inherited.
  const bench = readFileSync(path.join(BACKEND, "scripts/bench_search_workers.ts"), "utf8");
  // CMP-09 review LOW-3: EVERY way of starting a process is checked, not only `spawn(process.execPath, [`.
  const problems = nodeChildrenWithoutFlag(bench);
  assert.deepEqual(problems.unflagged, [], "a node child of the bench starts without --no-maglev");
  assert.ok(problems.nodeChildren > 0, "the bench spawns its configurations");
});

/**
 * Every child-process call in `source` (spawn/spawnSync/fork/exec/execSync/execFile/execFileSync) that
 * runs node must carry --no-maglev in the call. A command is node when it is `process.execPath`,
 * `process.argv[0]`, a literal naming node/tsx/npx, or any `fork(`; a command held in a parameter
 * (a small wrapper such as `sh(cmd, args)`) is resolved through every call of that wrapper. Anything
 * not resolvable counts as node, so a new form cannot slip past unchecked.
 */
function nodeChildrenWithoutFlag(source: string): { nodeChildren: number; unflagged: string[] } {
  const CALL = /\b(spawnSync|spawn|fork|execSync|execFileSync|execFile|exec)\(\s*([^,)]+)/g;
  const isNodeLiteral = (lit: string) => /^["'`]\s*(node|tsx|npx|.*\/node)\b/.test(lit);
  const unflagged: string[] = [];
  let nodeChildren = 0;
  const check = (where: string, window: string) => {
    nodeChildren += 1;
    if (!window.includes("--no-maglev")) unflagged.push(where);
  };
  for (const m of source.matchAll(CALL)) {
    const [, kind, rawCmd] = m;
    const cmd = rawCmd!.trim();
    if (kind === "exec" && source[m.index! - 1] === ".") continue; // RegExp#exec, not child_process
    const window = source.slice(m.index!, m.index! + 400);
    const at = `${kind}(${cmd}) at offset ${m.index}`;
    if (kind === "fork" || cmd === "process.execPath" || cmd === "process.argv[0]") { check(at, window); continue; }
    if (/^["'`]/.test(cmd)) { if (isNodeLiteral(cmd)) check(at, window); continue; }
    // A parameter: find the wrapper that takes it and check what each of its callers passes.
    if (!/^[A-Za-z_$][\w$]*$/.test(cmd)) { unflagged.push(`${at}: command not resolvable`); continue; }
    const wrapper = new RegExp(`function (\\w+)\\(\\s*${cmd}\\b|(\\w+)\\s*=\\s*\\(\\s*${cmd}\\b`).exec(source);
    const name = wrapper?.[1] ?? wrapper?.[2];
    if (!name) { unflagged.push(`${at}: command not resolvable`); continue; }
    for (const c of source.matchAll(new RegExp(`\\b${name}\\(\\s*([^,)]+)`, "g"))) {
      const arg = c[1]!.trim();
      if (arg === cmd || arg.startsWith(`${cmd}:`)) continue; // the wrapper's own signature
      if (!/^["'`]/.test(arg) || isNodeLiteral(arg)) unflagged.push(`${name}(${arg}) at offset ${c.index}: runs node or is not resolvable`);
    }
  }
  return { nodeChildren, unflagged };
}

test("the bench pin catches a node child started any other way (CMP-09 LOW-3)", () => {
  const flagged = `spawn(process.execPath, ["--no-maglev", "x.ts"]);`;
  assert.deepEqual(nodeChildrenWithoutFlag(flagged).unflagged, []);
  for (const bad of [
    `spawn(process.execPath, ["x.ts"]);`,
    `fork("scripts/child.ts", [], {});`,
    `execFile("node", ["x.ts"]);`,
    `execFileSync("npx", ["tsx", "x.ts"]);`,
    `spawnSync(process.argv[0], ["x.ts"]);`,
    `execSync("node x.ts");`,
    `function run(bin: string) { return execFileSync(bin, []); }\nrun("node");`,
    `execFileSync(someCommand(), []);`,
  ]) {
    assert.ok(nodeChildrenWithoutFlag(`${flagged}\n${bad}`).unflagged.length > 0, `not caught: ${bad}`);
  }
  // A non-node helper (the bench's own sysctl/vm_stat wrapper) passes.
  const helper = `function sh(cmd: string, a: string[]) { return execFileSync(cmd, a); }\nsh("sysctl", ["vm.swapusage"]); sh("vm_stat", []);`;
  assert.deepEqual(nodeChildrenWithoutFlag(`${flagged}\n${helper}`).unflagged, []);
});
