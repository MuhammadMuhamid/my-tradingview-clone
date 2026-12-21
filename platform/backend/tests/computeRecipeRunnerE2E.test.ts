/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * OWNER17:D1 — SAME-MACHINE end-to-end: a hosted-control-only site
 * (COMPUTE_EXECUTION=devices, real API, gates and PostgreSQL), a SEPARATELY
 * STARTED compute runner process (`npm run compute-device`'s entry point,
 * `node --no-maglev`, with only its key file — no database address) and a
 * REAL Research controller process (research `backtester.controller`, test
 * mode: its `controller_test` tree runs research `backtester.test_runner`, no
 * engine and no market data).
 *
 * It proves the lifecycle on ONE computer: the runner reports its Research
 * service's recipes; a recipe started on the site is created under the site's
 * run id on that service, run there and its results kept as the account's;
 * a runner restart hands the run back and the next runner REATTACHES to the
 * same run (never creating it twice); Stop on the site stops it there and
 * keeps what it wrote. It is NOT evidence of a second, physically separate
 * computer.
 *
 * Needs the Research checkout: RESEARCH_ROOT=<research checkout>. Skipped
 * (and says so) without it.
 */
process.env.COMPUTE_EXECUTION = "devices";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_recipe_runner_e2e`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();
const BACKEND = path.resolve(__dirname, "..");
const RESEARCH = process.env.RESEARCH_ROOT ? path.resolve(process.env.RESEARCH_ROOT) : null;

async function prepare(): Promise<string | null> {
  if (!RESEARCH || !existsSync(path.join(RESEARCH, "backtester", "controller.py"))) {
    return "RESEARCH_ROOT is not set to a Research checkout (same-machine end-to-end skipped)";
  }
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
    return null;
  } catch (error) {
    return `no local PostgreSQL (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
}

const PASSWORD = "correct horse battery";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

test("same machine: site, a separately started runner and a real Research controller", { timeout: 300_000 }, async (t) => {
  const skip = await prepare();
  if (skip) { t.skip(skip); return; }

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const pools = await import("../src/pine/runInWorker");
  const recipes = await import("../src/compute/recipeJobs");
  after(() => closePool());
  await migrate();
  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "recipe-runner-e2e-session-secret-00000000000",
    allowSignups: true, emailFrom: "", cookieSecure: false });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});
  const app = buildServer(() => ({} as never));
  await app.listen({ port: 0, host: "127.0.0.1" });
  t.after(() => app.close());
  const site = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

  const work = mkdtempSync(path.join(os.tmpdir(), "ts-d1-e2e-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const children: ChildProcess[] = [];
  t.after(() => { for (const c of children) if (c.exitCode === null) c.kill("SIGKILL"); });

  // The account and its computer's key (kept in a file only the runner reads).
  loginLimiter.reset("127.0.0.1");
  const signup = await app.inject({ method: "POST", url: "/api/auth/signup", payload: { email: "ada@example.com", password: PASSWORD } });
  assert.equal(signup.statusCode, 201, signup.body);
  const ada = (signup.json() as { user: { id: string } }).user.id;
  const cookie = [signup.headers["set-cookie"]].flat().map((c) => /^srtrend_session=([^;]*)/.exec(String(c))?.[0]).find(Boolean)!;
  stepUpLimiter.reset(ada);
  const enrolled = await app.inject({ method: "POST", url: "/api/compute/devices", headers: { cookie },
    payload: { name: "This Mac", credential: { password: PASSWORD } } });
  assert.equal(enrolled.statusCode, 201, enrolled.body);
  const keyFile = path.join(work, "device.key");
  writeFileSync(keyFile, (enrolled.json() as { token: string }).token, { mode: 0o600 });
  const asAda = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

  // The computer's own Research service: a real controller, test mode.
  mkdirSync(path.join(work, "service"));
  const py = spawn("python3", [path.join(__dirname, "support", "researchControllerFixture.py"), BACKEND, path.join(work, "service")],
    { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PYTHONPATH: RESEARCH! }, stdio: ["ignore", "pipe", "ignore"] });
  children.push(py);
  const controller = await new Promise<{ port: number; runs: string }>((resolve, reject) => {
    createInterface({ input: py.stdout! }).once("line", (l) => resolve(JSON.parse(l)));
    py.once("exit", (code) => reject(new Error(`controller exited ${code}`)));
  });
  const controllerUrl = `http://127.0.0.1:${controller.port}`;
  const ctl = async (p: string) => (await fetch(`${controllerUrl}${p}`)).json() as Promise<Record<string, any>>;

  const logs: string[] = [];
  const startRunner = (): ChildProcess => {
    const child = spawn(process.execPath, ["--no-maglev", "--import", "tsx", "src/compute/deviceMain.ts"], {
      cwd: BACKEND,
      // Only what a computer's runner needs: the site, its key file, its own Research service. No database address.
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TRADING_SCENE_URL: site,
        TRADING_SCENE_DEVICE_TOKEN_FILE: keyFile, RESEARCH_CONTROLLER_URL: controllerUrl, COMPUTE_DEVICE_STOP_GRACE_MS: "500" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    createInterface({ input: child.stdout! }).on("line", (l) => logs.push(l));
    children.push(child);
    return child;
  };
  const stopRunner = async (child: ChildProcess) => {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await exited;
  };
  const runsOf = async () => (await asAda("GET", "/api/research/optimize/runs")).json() as {
    runs: { id: string; state: string; computer: string | null; progress: { completed: number | null } }[] };
  const runState = async (id: string) => (await runsOf()).runs.find((r) => r.id === id)?.state;

  let runner = startRunner();

  await t.test("the runner reports its own Research service's recipes to the site", async () => {
    const listed = await until("recipes from the computer", async () => {
      const res = await asAda("GET", "/api/research/optimize/recipes");
      return res.statusCode === 200 ? res.json() as { runsOn: { computers: { name: string }[] }; strategies: { recipes: { treeId: string }[] }[] } : null;
    });
    assert.deepStrictEqual(listed.runsOn.computers.map((c) => c.name), ["This Mac"]);
    assert.ok(listed.strategies.some((s) => s.recipes.some((r) => r.treeId === "controller_test")));
  });

  await t.test("a recipe started on the site runs on the computer's Research service under the site's run id", async () => {
    const res = await asAda("POST", "/api/research/optimize/runs", { treeId: "controller_test", symbols: ["BTCUSDT"], effort: "quick" });
    assert.equal(res.statusCode, 201, res.body);
    const id = (res.json() as { run: { id: string } }).run.id;
    await until("the run to complete on the computer", async () => (await runState(id)) === "completed");
    const manifest = await ctl(`/api/runs/${id}/manifest`);
    assert.equal(manifest.id, id, "created there under the id the site chose");
    assert.equal(manifest.effectiveConfiguration.output.scope, "run", "its own results, never the tree's leaderboards");
    assert.equal(manifest.effectiveConfiguration.budget.perUnit, 50, "Quick = 50 settings per symbol, as validated on the site");
    const kept = (await asAda("GET", `/api/research/optimize/runs/${id}/results`)).json() as {
      state: string; results: { provisional: boolean; computedOn: { deviceName: string; researchService: { engineFilesMatchRunner: boolean } } } };
    assert.deepStrictEqual([kept.state, kept.results.provisional, kept.results.computedOn.deviceName], ["completed", false, "This Mac"]);
    assert.equal(kept.results.computedOn.researchService.engineFilesMatchRunner, true,
      "the Research service ran the same Platform engine files as the runner, whose engine the site checked");
  });

  await t.test("restart: the runner is stopped, the run keeps going there, and the next runner reattaches to it", async () => {
    // A run the fixture keeps running until stopped (research test_runner `--mode stop`, chosen by its name).
    const id = recipes.newRecipeRunId();
    await recipes.queueDeviceRecipe({ runId: id, ownerId: ada, treeId: "controller_test", kind: "search", name: "stop",
      symbols: ["BTCUSDT"], settings: { effort: "quick" }, parentRunId: null, computer: null,
      request: { name: "stop", tree: "controller_test", symbols: ["BTCUSDT"], evaluationBudget: 50, outputScope: "run" } });
    await until("the long run to be running on the computer", async () =>
      (await runState(id)) === "running" && (await ctl(`/api/runs/${id}/status`)).state === "running");
    await stopRunner(runner);
    const { rows: [released] } = await query<{ device_state: string; compute_attempts: number }>(
      "SELECT device_state, compute_attempts FROM research_recipe_runs WHERE run_id = $1", [id]);
    assert.deepStrictEqual([released!.device_state, released!.compute_attempts], ["queued", 0], "handed back at once, not a lost attempt");
    assert.equal((await ctl(`/api/runs/${id}/status`)).state, "running", "the Research service keeps running it");
    runner = startRunner();
    await until("the new runner to reattach", async () => logs.some((l) => l.includes("reattached") && l.includes(id)));
    await until("running again on the site", async () => (await runState(id)) === "running");
    const created = logs.filter((l) => l.includes("recipe created on this computer's Research service") && l.includes(id));
    assert.equal(created.length, 1, "created once, by the first runner only");
    const listedThere = ((await ctl("/api/runs")).runs as { id: string }[]).filter((r) => r.id === id);
    assert.equal(listedThere.length, 1, "one run under that id on the computer");

    // Review HIGH-1: a lease lost while the runner is alive (a blip) — its next beat resumes the run; nothing is stopped there.
    await query("UPDATE research_recipe_runs SET heartbeat_at = now() - interval '5 minutes' WHERE run_id = $1", [id]);
    await recipes.sweepLostRecipeAttempts();
    assert.equal((await query<{ s: string }>("SELECT device_state AS s FROM research_recipe_runs WHERE run_id = $1", [id])).rows[0]!.s, "queued");
    await until("the runner's next beat to resume it", async () => (await runState(id)) === "running");
    assert.equal((await ctl(`/api/runs/${id}/status`)).state, "running", "still running on the computer's Research service");
    assert.equal(logs.filter((l) => l.includes("stopping it here") || l.includes("letting go")).length, 0);

    // What it wrote so far (as a search writes its best setting per symbol), then Stop on the site.
    const best = path.join(controller.runs, id, "artifacts", "output", "best");
    mkdirSync(best, { recursive: true });
    writeFileSync(path.join(best, "BTCUSDT.json"), JSON.stringify({ score: 4.2, params: { length: 20 },
      metrics: { net_pct: 3.1, dd_pct: 1.2, win_rate: 50, trades: 61, profit_factor: 1.3 } }));
    const stop = await asAda("POST", `/api/research/optimize/runs/${id}/stop`, {});
    assert.equal((stop.json() as { state: string }).state, "stop_requested");
    await until("the run to stop there and its results to be kept", async () => (await runState(id)) === "stopped");
    assert.equal((await ctl(`/api/runs/${id}/status`)).state, "stopped", "stopped on the computer's Research service");
    const kept = (await asAda("GET", `/api/research/optimize/runs/${id}/results`)).json() as { state: string; results: { search: { symbol: string; score: number }[] } };
    assert.deepStrictEqual([kept.state, kept.results.search.map((s) => [s.symbol, s.score])], ["stopped", [["BTCUSDT", 4.2]]]);
  });

  await stopRunner(runner);
  await t.test("the site itself ran nothing", () => {
    assert.equal(pools.backtestPoolState().acquired, 0);
    assert.equal(pools.poolState().acquired, 0);
  });
});
