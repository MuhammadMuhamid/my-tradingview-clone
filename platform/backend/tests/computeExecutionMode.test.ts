/**
 * OWNER17:CMP-06 — a hosted-control-only server (COMPUTE_EXECUTION=devices)
 * never runs research itself, through any entry point; a local install
 * (COMPUTE_EXECUTION=local, or unset outside production) keeps running it.
 *
 * The mode is fixed when its module loads, so each mode is exercised in a
 * CHILD process (`support/hostedModeProbe.ts`), whose database and network
 * record every use: "refused" means refused before anything was read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { resolveComputeExecution } from "../src/compute/executionMode";

const BACKEND = path.resolve(__dirname, "..");

function probe(mode: string | undefined, nodeEnv = "test"): Record<string, unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: nodeEnv };
  delete env.COMPUTE_EXECUTION;
  if (mode !== undefined) env.COMPUTE_EXECUTION = mode;
  // A database name that does not exist: the probe's pool refuses every query anyway.
  env.DATABASE_URL = "postgres://postgres@127.0.0.1:5433/cmp06_probe_never_created";
  // NODE_ENV=production refuses the suite's published placeholder key; a non-secret fixture value instead.
  if (nodeEnv === "production") env.ALERT_ENCRYPTION_KEY = "cmp06-probe-fixture-key-not-a-secret-000000";
  const out = execFileSync(process.execPath, ["--env-file=tests/test.env", "--import", "tsx", "tests/support/hostedModeProbe.ts"],
    { cwd: BACKEND, env: { ...env, DOTENV_CONFIG_PATH: "tests/no-dotenv-under-test.env" }, encoding: "utf8",
      timeout: 60_000 });
  const line = out.trim().split("\n").pop()!;
  return JSON.parse(line) as Record<string, unknown>;
}

const ENTRY_POINTS = [
  "startBacktestWorker", "processNextBacktest", "claimNextQueued", "executeBacktest", "executeBacktestInThread",
  "executeQueuedRow", "executePineCombination", "runNativeInWorker", "runPineInWorkerQueue",
] as const;

test("the setting: local, devices, unset by NODE_ENV, and anything else fails closed", () => {
  assert.deepStrictEqual(resolveComputeExecution({ COMPUTE_EXECUTION: "local" }), { mode: "local", problem: null });
  assert.deepStrictEqual(resolveComputeExecution({ COMPUTE_EXECUTION: " Devices " }), { mode: "devices", problem: null });
  assert.deepStrictEqual(resolveComputeExecution({ NODE_ENV: "development" }), { mode: "local", problem: null });
  assert.deepStrictEqual(resolveComputeExecution({}), { mode: "local", problem: null });
  const prod = resolveComputeExecution({ NODE_ENV: "production" });
  assert.equal(prod.mode, "devices", "production with the setting unset runs nothing heavy");
  assert.match(prod.problem ?? "", /COMPUTE_EXECUTION is not set/);
  for (const typo of ["cloud", "in-process", "true", "1", "localhost", "device"]) {
    const r = resolveComputeExecution({ COMPUTE_EXECUTION: typo, NODE_ENV: "development" });
    assert.equal(r.mode, "devices", `${typo} fails closed`);
    assert.match(r.problem ?? "", /fails closed/);
  }
  assert.equal(resolveComputeExecution({ COMPUTE_EXECUTION: "", NODE_ENV: "production" }).mode, "devices");
});

test("hosted control only: every in-process research entry point refuses before reading anything", () => {
  const out = probe("devices");
  assert.equal(out.crashed, undefined, String(out.crashed));
  assert.equal(out.mode, "devices");
  for (const name of ENTRY_POINTS) {
    const o = out[name] as { refused: boolean; message: string };
    assert.equal(o.refused, true, `${name}: ${o.message}`);
    assert.match(o.message, /hosted control only/);
  }
  assert.deepStrictEqual(out.queries, [], "no database query was made by any refused entry point");
  assert.deepStrictEqual(out.fetches, [], "no network request (no provider download, no Research controller)");
  assert.equal((out.queueThreadsUsed as { running: number }).running, 0, "no queue worker thread ran");
  /*
   * OWNER17:D1 (owner decision 2026-12-20) supersedes CMP-06's 409
   * hosted_control_only: a hosted gateway now QUEUES a recipe for the account's
   * own computers (computeRecipesDb.test.ts). What stays pinned here: it never
   * relays the recipe to a Research service on this host (no network request
   * above) and starts nothing here — with this probe's database refusing every
   * query, it cannot even queue.
   */
  assert.notEqual((out.gatewayStart as { status: number }).status, 201, "nothing was started or queued on this host");
  assert.ok((out.gatewayQueries as string[]).length > 0, "the gateway went to its database queue, not to a Research service");
});

test("no override: changing the environment after start-up changes nothing", () => {
  const out = probe("devices");
  assert.equal((out.afterEnvChange as { refused: boolean }).refused, true);
  assert.equal(out.modeAfterEnvChange, "devices");
});

test("misconfiguration fails closed: a typo, and production with the setting unset, behave as devices", () => {
  for (const [mode, nodeEnv] of [["cloud", "test"], [undefined, "production"]] as const) {
    const out = probe(mode, nodeEnv);
    assert.equal(out.mode, "devices", `${mode ?? "unset"} / ${nodeEnv}`);
    assert.equal((out.runNativeInWorker as { refused: boolean }).refused, true);
    assert.equal((out.startBacktestWorker as { refused: boolean }).refused, true);
  }
});

test("chart and editor Pine runs (not research jobs) still run on a hosted server", () => {
  assert.equal(probe("devices").interactivePine, "ok");
});

test("a local install keeps running research on this server", () => {
  const out = probe("local");
  assert.equal(out.mode, "local");
  assert.equal((out.runNativeInWorker as { refused: boolean }).refused, false, "the simulation ran here");
  assert.equal((out.runPineInWorkerQueue as { refused: boolean }).refused, false);
  assert.notEqual((out.gatewayStart as { status: number }).status, 409);
});

test("start-up: a hosted server never starts the queue worker, whatever WORKER_ENABLED says", () => {
  const src = readFileSync(path.join(BACKEND, "src/index.ts"), "utf8");
  const hosted = src.indexOf("if (isHostedControlOnly()) {");
  const start = src.indexOf("startBacktestWorker(app.log)");
  assert.ok(hosted > 0 && start > hosted, "the worker start is after the hosted branch");
  const between = src.slice(hosted, start);
  assert.match(between, /startComputeControl\(app\.log\);\s*\} else if \(process\.env\.WORKER_ENABLED !== "false"\) \{\s*$/,
    "the worker starts only in the else branch");
  assert.equal(src.split("startBacktestWorker(").length - 1, 1, "one call site");
});

test("only the device runner declares itself an executor", () => {
  const callers: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".ts") && /declareDeviceRunnerProcess\(\)/.test(readFileSync(full, "utf8"))) {
        callers.push(path.relative(BACKEND, full));
      }
    }
  };
  walk(path.join(BACKEND, "src"));
  assert.deepStrictEqual(callers.sort(), ["src/compute/deviceMain.ts", "src/compute/executionMode.ts"].sort());
});

test("the hosted deployment is configured as hosted control only", () => {
  const docker = readFileSync(path.join(BACKEND, "Dockerfile"), "utf8");
  const runtime = docker.slice(docker.indexOf("AS runtime"), docker.indexOf("AS optimizer"));
  assert.match(runtime, /ENV COMPUTE_EXECUTION=devices/);
  const compose = readFileSync(path.join(BACKEND, "../deployment/aws/compose.app.yml"), "utf8");
  assert.match(compose, /COMPUTE_EXECUTION: "devices"/);
  assert.doesNotMatch(compose, /COMPUTE_EXECUTION: \$\{/, "not overridable from the host environment");
  const plist = readFileSync(path.join(BACKEND, "launchd/com.alphaweb.clone-backend.plist"), "utf8");
  assert.match(plist, /<key>COMPUTE_EXECUTION<\/key><string>local<\/string>/, "the local install keeps running research");
});

test("the device runner loads the engine only: no database pool, no server config, no provider registry", () => {
  const out = execFileSync(process.execPath, ["--import", "tsx", "-e", `
    require("./src/compute/deviceRunner.ts"); require("./src/mcp/main.ts");
    const bad = Object.keys(require.cache).filter((k) => /src\\/(db|config|repositories|market\\/providers)/.test(k));
    process.stdout.write(JSON.stringify(bad));`], { cwd: BACKEND, encoding: "utf8", timeout: 60_000 });
  assert.deepStrictEqual(JSON.parse(out), []);
});
