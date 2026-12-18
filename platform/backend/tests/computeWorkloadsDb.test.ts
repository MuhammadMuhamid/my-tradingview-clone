/**
 * OWNER17:CMP-10 — on a hosted-control-only server (COMPUTE_EXECUTION=devices)
 * every research workload runs on the account's own computers, and never here.
 *
 * Real PostgreSQL (own database), the real Optimize, Pine, Backtest and
 * Stress routes, the real device claim / heartbeat / result functions with
 * real `compute:device` token rows. The "computer" in this process computes
 * with the pure engines it runs on its worker threads (`executePine`,
 * `simulateNative`); this process's own research worker pools are watched and
 * must never have run anything (`acquired` stays 0).
 *
 * Per workload: queued and waiting in plain words while no computer has it;
 * taken only by the owner's computer (a Pine setting only by one on this
 * server's Pine engine); finished from the computer's result; cancel; a lost
 * computer's lease; a run larger than a computer can hold.
 *
 * DATA: SYNTHETIC FIXTURE candles (`support/pineSearchFixture.ts`,
 * `support/sessionMarkets.ts`). Nothing reaches a network.
 */
process.env.COMPUTE_EXECUTION = "devices";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_compute_workloads`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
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

const QUIET = { info: () => {}, error: () => {} };
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

test("hosted control only: Pine searches and Stress run on the account's computers, never here", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const mode = await import("../src/compute/executionMode");
  const { optimizerRunRoutesFor } = await import("../src/api/routes/optimizerRuns");
  const { pineRoutesFor } = await import("../src/api/routes/pine");
  const { backtestRoutesFor } = await import("../src/api/routes/backtests");
  const { stressRoutesFor } = await import("../src/api/routes/stress");
  const worker = await import("../src/engine/worker");
  const jobs = await import("../src/compute/deviceJobs");
  const pools = await import("../src/pine/runInWorker");
  const { executePine } = await import("../src/pine/runner.worker");
  const { simulateNative } = await import("../src/engine/nativeRun");
  const { decodeNativeInput, decodePineInput, encodeWire } = await import("../src/compute/wire");
  const { runnerEngine } = await import("../src/compute/deviceRunner");
  const { createAlpacaUsEquityAdapter } = await import("../src/market/alpacaEquitiesAdapter");
  const { equityDeps } = await import("./support/sessionMarkets");
  const { forgetRememberedReads } = await import("../src/engine/marketSource");
  const fx = await import("./support/pineSearchFixture");
  assert.equal(mode.computeExecution(), "devices");
  after(() => closePool());
  await migrate();
  const sql = <T>(text: string, params?: unknown[]) => query(text, params) as unknown as Promise<{ rows: T[] }>;
  const user = async (name: string) => (await query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ($1, 'user') RETURNING id", [name])).rows[0]!.id;
  const ANN = await user("Ann");
  const BEN = await user("Ben");

  const registry = fx.coinbaseFixtureRegistry();
  registry.register(createAlpacaUsEquityAdapter(equityDeps()));
  t.after(() => forgetRememberedReads());
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(optimizerRunRoutesFor(registry));
  await app.register(pineRoutesFor(registry));
  await app.register(backtestRoutesFor(registry));
  await app.register(stressRoutesFor(registry));
  t.after(() => app.close());
  const call = (method: "GET" | "POST", url: string, as: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}), headers: { "x-test-user": as } });

  const annMac = await fx.deviceFor(sql, ANN, "Ann's Mac");
  const benMac = await fx.deviceFor(sql, BEN, "Ben's Mac");
  const FULL: import("../src/compute/deviceJobs").ClaimAbility = { pine: true, capacity: null };
  type Claimed = NonNullable<Exclude<Awaited<ReturnType<typeof jobs.claimForDevice>>, "busy" | "server_busy">>;
  /** What the computer computes (the pure engines its worker threads run). */
  const compute = (job: Claimed): string => {
    if (job.kind === "pine") {
      const out = executePine(decodePineInput(job.input) as never);
      assert.equal(out.kind, "ok", JSON.stringify(out).slice(0, 300));
      return encodeWire(pools.pineSettingFields((out as { run: Record<string, unknown> }).run));
    }
    return encodeWire(simulateNative(decodeNativeInput(job.input)));
  };
  const finish = (device: typeof annMac, job: Claimed) => jobs.submitForDevice(device, job.id, job.attemptId, job.inputSha256,
    { kind: "ok", result: compute(job), engine: runnerEngine() }, QUIET);
  const claimed = async (device: typeof annMac, ability = FULL): Promise<Claimed> => {
    const job = await jobs.claimForDevice(device, QUIET, ability, registry);
    assert.ok(job && typeof job === "object", "a job is handed over");
    return job;
  };
  const poolsUsed = () => ({ queue: pools.backtestPoolState().acquired, interactive: pools.poolState().acquired });

  const saved = await call("POST", "/api/pine", ANN, { name: "MA cross", source: fx.MA_CROSS });
  assert.equal(saved.statusCode, 201, saved.body);
  const scriptId = (saved.json() as { id: string }).id;

  let pineRun = "";
  await t.test("Pine search: accepted (no longer refused), waiting for a computer in plain words", async () => {
    const res = await call("POST", "/api/optimizer/runs", ANN, fx.pineSearchBody(scriptId));
    assert.equal(res.statusCode, 201, res.body);
    pineRun = (res.json() as { run: { id: string } }).run.id;
    const view = (await call("GET", `/api/optimizer/runs/${pineRun}`, ANN)).json();
    assert.equal(view.activity.stage, "waiting_computer");
    assert.match(view.activity.sentence, /^Waiting for a computer: none of your connected computers has reported/);
    const { rows } = await query<{ id: string }>("SELECT id FROM backtests WHERE optimization_run_id = $1", [pineRun]);
    const states = await worker.jobStates(rows.map((r) => r.id));
    for (const s of states.values()) assert.equal(s.computeWaiting, mode.WAITING_FOR_COMPUTER);
    // The worker never takes it here, whatever calls it.
    await assert.rejects(() => worker.processNextBacktest(QUIET), /hosted control only/);
  });

  await t.test("Pine search: only the owner's computer, and only one on this server's Pine engine, takes a setting", async () => {
    assert.equal(await jobs.claimForDevice(benMac, QUIET, FULL, registry), null, "Ben's computer: not his");
    assert.equal(await jobs.claimForDevice(annMac, QUIET, { pine: false, capacity: null }, registry), null,
      "a computer that did not state this server's Pine engine (an older runner) is not handed one");
    const job = await claimed(annMac);
    assert.equal(job.kind, "pine");
    assert.equal(job.pineEngine, runnerEngine().pine);
    // The result must name this server's Pine engine.
    const other = await jobs.submitForDevice(annMac, job.id, job.attemptId, job.inputSha256,
      { kind: "ok", result: compute(job), engine: { ...runnerEngine(), pine: "pine:other" } }, QUIET);
    assert.equal(other.outcome, "refused");
    assert.equal((other as { reason: string }).reason, "engine_mismatch");
  });

  await t.test("Pine search: the computer's results are stored and ranked; nothing ran on this server", async () => {
    for (let i = 0; i < 4; i += 1) {
      const job = await jobs.claimForDevice(annMac, QUIET, FULL, registry);
      if (!job || typeof job !== "object") break;
      assert.deepEqual(await finish(annMac, job), { outcome: "accepted" });
    }
    const { rows } = await query<{ status: string; params: { fastLen: number; slowLen: number };
      metrics: { totalTrades: number; netProfit: number } | null; result_provenance: { computedOn?: { where: string } } | null }>(
      "SELECT status, params, metrics, result_provenance FROM backtests WHERE optimization_run_id = $1", [pineRun]);
    const done = rows.filter((r) => r.status === "done");
    assert.equal(done.length, 3, "three settings finished on the computer (the fourth ended on the wrong engine)");
    for (const r of done) assert.equal(r.result_provenance?.computedOn?.where, "device");
    const k5 = done.find((r) => r.params.fastLen === 1 && r.params.slowLen === 5) ?? done.find((r) => r.params.slowLen === 5);
    assert.ok(k5?.metrics && k5.metrics.totalTrades === 10, "the hand-checked PINEOPT-01 figure (10 round trips)");
    assert.deepEqual(poolsUsed(), { queue: 0, interactive: 0 }, "this server ran no Pine or native research thread");
  });

  await t.test("Pine search: cancel while a computer holds a setting; its result is refused; a lost computer's lease", async () => {
    const res = await call("POST", "/api/optimizer/runs", ANN, fx.pineSearchBody(scriptId));
    const runId = (res.json() as { run: { id: string } }).run.id;
    const held = await claimed(annMac);
    // A computer that goes quiet loses the setting back to the queue (never to this server).
    const lost = await claimed(annMac);
    await query("UPDATE backtests SET heartbeat_at = now() - interval '2 minutes' WHERE id = $1", [lost.id]);
    const swept = await worker.sweepLostDeviceAttempts();
    assert.deepEqual(swept.requeued, [lost.id]);
    const { rows: [back] } = await query<{ status: string; compute_stage: string }>(
      "SELECT status, compute_stage FROM backtests WHERE id = $1", [lost.id]);
    assert.equal(back!.status, "queued");
    assert.equal(back!.compute_stage, worker.DEVICE_REQUEUED_NOTE);
    const late = await finish(annMac, lost);
    assert.equal(late.outcome, "refused", "the lost attempt's late result is not used");
    const cancelled = await call("POST", `/api/optimizer/runs/${runId}/cancel`, ANN);
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    const beat = await jobs.beatForDevice(annMac, held.id, held.attemptId, "simulating");
    assert.deepEqual(beat, { ok: false, stop: "cancelled" }, "the computer is told to stop on its next beat");
    const after = await finish(annMac, held);
    assert.equal(after.outcome, "refused");
    const { rows } = await query<{ status: string; end_reason: string | null }>(
      "SELECT status, end_reason FROM backtests WHERE optimization_run_id = $1", [runId]);
    assert.ok(rows.every((r) => r.status === "error" && r.end_reason === "cancelled"), JSON.stringify(rows));
  });

  const stressBody = (over: Record<string, unknown> = {}) => ({
    strategyKey: "msb_st", symbol: AAPL, timeframe: "1h", params: { qty_cash: 500 },
    benchmarkSymbol: AAPL, benchmarkInterval: "1h", startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z",
    method: "deepest_drawdown", lengthBars: 14, topN: 2, ...over,
  });

  await t.test("Stress: accepted (no longer refused); its windows wait for, and run on, the owner's computer", async () => {
    const created = await call("POST", "/api/stress/runs", ANN, stressBody());
    assert.equal(created.statusCode, 201, created.body);
    const analysis = (created.json() as { id: string }).id;
    const windows = (created.json().windows as { backtestId: string }[]).map((w) => w.backtestId);
    assert.equal(windows.length, 2);
    for (const s of (await worker.jobStates(windows)).values()) assert.equal(s.computeWaiting, mode.WAITING_FOR_COMPUTER);
    assert.equal(await jobs.claimForDevice(benMac, QUIET, FULL, registry), null, "another account's computer never takes a window");
    for (let i = 0; i < 2; i += 1) {
      const job = await claimed(annMac);
      assert.equal(job.kind, "native");
      assert.ok(windows.includes(job.id));
      assert.deepEqual(await finish(annMac, job), { outcome: "accepted" });
    }
    const read = (await call("GET", `/api/stress/runs/${analysis}`, ANN)).json();
    assert.equal(read.status, "done", JSON.stringify(read).slice(0, 400));
    assert.deepEqual(poolsUsed(), { queue: 0, interactive: 0 }, "this server ran no research thread for Stress either");
  });

  await t.test("Stress: cancel while one window is on a computer and one waits", async () => {
    const created = await call("POST", "/api/stress/runs", ANN, stressBody());
    const analysis = (created.json() as { id: string }).id;
    const job = await claimed(annMac);
    const res = await call("POST", `/api/stress/runs/${analysis}/cancel`, ANN);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await finish(annMac, job)).outcome, "refused");
    const read = (await call("GET", `/api/stress/runs/${analysis}`, ANN)).json();
    assert.notEqual(read.status, "running");
  });

  await t.test("limits follow the computer: a run larger than it holds waits for a bigger one; none can → refused", async () => {
    const res = await call("POST", "/api/optimizer/runs", ANN, fx.pineSearchBody(scriptId, {
      varied: [{ key: "fastLen", values: [1] }, { key: "slowLen", values: [3] }] }));
    assert.equal(res.statusCode, 201, res.body);
    const runId = (res.json() as { run: { id: string } }).run.id;
    const small = { pine: true, capacity: { nativeCandles: 1_000_000, pineBars: 100 } };
    assert.equal(await jobs.claimForDevice(annMac, QUIET, small, registry), null, "handed back: too large for this computer");
    const { rows: [row] } = await query<{ id: string; status: string; compute_cost: string; compute_stage: string; compute_attempts: number }>(
      "SELECT id, status, compute_cost, compute_stage, compute_attempts FROM backtests WHERE optimization_run_id = $1", [runId]);
    assert.equal(row!.status, "queued");
    assert.equal(row!.compute_attempts, 0, "not counted as a lost attempt");
    assert.ok(Number(row!.compute_cost) > 100);
    assert.match(row!.compute_stage, /^Your computer "Ann's Mac" can hold about 100 bars in one run and this one needs /);
    const sentence = (await worker.jobStates([row!.id])).get(row!.id)!.computeWaiting!;
    assert.ok(sentence.startsWith(row!.compute_stage), "the waiting sentence says why");
    assert.equal(await jobs.claimForDevice(annMac, QUIET, small, registry), null, "not offered to that computer again");
    const big = await claimed(annMac, { pine: true, capacity: { nativeCandles: 1_000_000, pineBars: 1_000_000 } });
    assert.equal(big.id, row!.id, "a computer that can hold it takes it");
    assert.deepEqual(await finish(annMac, big), { outcome: "accepted" });

    // At submission: every reporting computer of the account is too small → refused in words, nothing queued.
    await query(`INSERT INTO compute_device_reports (device_id, reported_at, sample)
                 VALUES ($1, now(), $2::jsonb)
                 ON CONFLICT (device_id) DO UPDATE SET reported_at = now(), sample = EXCLUDED.sample`,
    [annMac.id, JSON.stringify({ cpuPct: 1, load1: 0, cores: 8, memFreeMb: 100, memTotalMb: 200, lanes: 1, busyLanes: 0, nativeHeapMb: 0.001 })]);
    const before = (await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests")).rows[0]!.n;
    const refused = await call("POST", "/api/stress/runs", ANN, stressBody());
    assert.equal(refused.statusCode, 400, refused.body);
    assert.match(refused.json().error, /the largest run any of your connected computers can hold is about \d+ \("Ann's Mac"\)/);
    assert.equal((await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests")).rows[0]!.n, before);
    await query("DELETE FROM compute_device_reports WHERE device_id = $1", [annMac.id]);
    assert.deepEqual(poolsUsed(), { queue: 0, interactive: 0 });
  });
});
