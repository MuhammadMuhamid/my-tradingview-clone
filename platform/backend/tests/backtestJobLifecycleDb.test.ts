/**
 * X-11 / P-10 — a backtest can no longer sit "running" for ever, and can be
 * cancelled.
 *
 * Against a real PostgreSQL (its own database, derived from DATABASE_URL), with
 * the engine replaced by a stand-in so no market data is read: what is under
 * test is the job lifecycle the worker and the routes share, not a simulation.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { syntheticInput } from "./support/nativeSynthetic";
import { runNativeInWorker } from "../src/pine/runInWorker";
import { NativeEngineChangedError, nativeEngineFingerprint } from "../src/engine/nativeRun";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_job_lifecycle`;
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

const QUIET = { info: () => {}, error: () => {}, warn: () => {} };

test("backtest job lifecycle: heartbeat, interrupted, cancel", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { backtestRoutes } = await import("../src/api/routes/backtests");
  const { stressRoutes } = await import("../src/api/routes/stress");
  const repo = await import("../src/repositories/backtests");
  const stressRepo = await import("../src/repositories/stress");
  const worker = await import("../src/engine/worker");
  after(() => closePool());
  await migrate();

  const app = Fastify({ logger: false });
  await app.register(backtestRoutes);
  await app.register(stressRoutes);
  t.after(() => app.close());

  const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
  // The routes here run as the built-in owner account (no session: AUTH_ENABLED=false). OWNER17:ACCT-A: a run is
  // read only by its owner, so each row is the owner account's, as the Backtest route writes it.
  const { ADMIN_USER_ID } = await import("../src/repositories/users");
  const queue = async () => {
    const row = await repo.createBacktest({
      strategyId: strategy!.id, symbol: "BTCUSDT", timeframe: "1h",
      startTime: Date.parse("2025-01-01T00:00:00Z"), endTime: Date.parse("2025-02-01T00:00:00Z"),
      params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
    });
    await query("UPDATE backtests SET owner_user_id = $2 WHERE id = $1", [row.id, ADMIN_USER_ID]);
    return row;
  };
  // Only one queued row at a time, so the worker claims the one the step means.
  const clearQueue = () => query("UPDATE backtests SET status = 'done' WHERE status IN ('queued', 'running')");
  const output = {
    metrics: { totalTrades: 0, netProfitPct: 0 }, equityCurve: [], trades: [], openTrade: null,
    engine: "test-engine",
  } as unknown as Awaited<ReturnType<typeof import("../src/engine/backtester").executeBacktest>>;
  const read = async (id: string) => (await app.inject({ method: "GET", url: `/api/backtests/${id}` })).json();

  await t.test("a queued run is cancelled at once, says so, and is never run", async () => {
    const run = await queue();
    const res = await app.inject({ method: "POST", url: `/api/backtests/${run.id}/cancel` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.status, "error");
    assert.equal(body.endReason, "cancelled");
    assert.equal(body.error, worker.CANCELLED_QUEUED_MESSAGE);
    assert.equal(await worker.processNextBacktest(QUIET, async () => { throw new Error("must not run"); }), false,
      "nothing is left in the queue to claim");
    const again = await app.inject({ method: "POST", url: `/api/backtests/${run.id}/cancel` });
    assert.equal(again.statusCode, 409, "an ended run has nothing to cancel");
    assert.match(again.json().error, /already ended/);
  });

  await t.test("a running run whose worker went quiet becomes Interrupted on the next read", async () => {
    await clearQueue();
    const run = await queue();
    await repo.claimNextQueued();
    // Fresh heartbeat: still running.
    await query("UPDATE backtests SET heartbeat_at = now() WHERE id = $1", [run.id]);
    assert.equal((await read(run.id)).status, "running");
    // The worker was killed eleven minutes ago.
    await query("UPDATE backtests SET heartbeat_at = now() - interval '11 minutes' WHERE id = $1", [run.id]);
    const body = await read(run.id);
    assert.equal(body.status, "error");
    assert.equal(body.endReason, "interrupted");
    assert.equal(body.error, worker.INTERRUPTED_MESSAGE);
    assert.match(body.error, /Nothing was saved/);
    const list = (await app.inject({ method: "GET", url: "/api/backtests" })).json() as { id: string; endReason: string | null }[];
    assert.equal(list.find((r) => r.id === run.id)?.endReason, "interrupted", "the list carries the reason too");
    // Not running any more, so it can be deleted.
    const del = await app.inject({ method: "DELETE", url: `/api/backtests/${run.id}` });
    assert.equal(del.statusCode, 204, del.body);
  });

  await t.test("a run left running by a build without heartbeats is recovered from its start time", async () => {
    await clearQueue();
    const run = await queue();
    await query("UPDATE backtests SET status = 'running', started_at = now() - interval '2 hours' WHERE id = $1", [run.id]);
    assert.deepEqual(await worker.sweepStaleRuns(), [run.id]);
    assert.equal((await read(run.id)).endReason, "interrupted");
  });

  await t.test("the worker writes a heartbeat while it owns a run, and a normal run ends with no reason", async () => {
    await clearQueue();
    const run = await queue();
    let beatSeen = false;
    assert.equal(await worker.processNextBacktest(QUIET, async () => {
      const { rows } = await query<{ heartbeat_at: Date | null }>("SELECT heartbeat_at FROM backtests WHERE id = $1", [run.id]);
      beatSeen = rows[0]!.heartbeat_at !== null;
      return output;
    }), true);
    assert.ok(beatSeen, "the heartbeat is written before the engine starts");
    const body = await read(run.id);
    assert.equal(body.status, "done");
    assert.equal(body.endReason, null);
    assert.equal(body.error, null);
  });

  await t.test("cancel while running stops the run at its next progress step and saves nothing", async () => {
    await clearQueue();
    const run = await queue();
    let reachedAfterCancel = false;
    await worker.processNextBacktest(QUIET, async (_job, log) => {
      const res = await app.inject({ method: "POST", url: `/api/backtests/${run.id}/cancel` });
      assert.equal(res.statusCode, 202, res.body);
      assert.equal(res.json().status, "running");
      assert.equal(res.json().cancelRequested, true);
      await new Promise((r) => setTimeout(r, 60)); // a few heartbeats (20 ms below)
      log("loading candles");
      reachedAfterCancel = true;
      return output;
    }, 20);
    assert.equal(reachedAfterCancel, false, "the progress callback stops the engine");
    const body = await read(run.id);
    assert.equal(body.status, "error");
    assert.equal(body.endReason, "cancelled");
    assert.equal(body.error, worker.CANCELLED_RUNNING_MESSAGE);
    assert.equal(body.metrics, null, "no result was written");
  });

  await t.test("a cancel seen only after the simulation returns still saves nothing", async () => {
    await clearQueue();
    const run = await queue();
    await worker.processNextBacktest(QUIET, async () => {
      await worker.requestCancel(run.id);
      return output; // no progress call after the cancel: the synchronous simulation case
    });
    const body = await read(run.id);
    assert.equal(body.endReason, "cancelled");
    assert.equal(body.metrics, null);
  });

  await t.test("a run swept as interrupted that does finish keeps its real result", async () => {
    await clearQueue();
    const run = await queue();
    await worker.processNextBacktest(QUIET, async () => {
      await query("UPDATE backtests SET heartbeat_at = now() - interval '1 hour' WHERE id = $1", [run.id]);
      assert.deepEqual(await worker.sweepStaleRuns(), [run.id]);
      return output;
    });
    const body = await read(run.id);
    assert.equal(body.status, "done");
    assert.equal(body.endReason, null);
    assert.equal(body.error, null);
  });

  await t.test("an engine failure stays an ordinary failure with its own words", async () => {
    await clearQueue();
    const run = await queue();
    await worker.processNextBacktest(QUIET, async () => { throw new Error("no 1h data for BTCUSDT"); });
    const body = await read(run.id);
    assert.equal(body.status, "error");
    assert.equal(body.endReason, null);
    assert.equal(body.error, "no 1h data for BTCUSDT");
  });

  /*
   * OWNER17:CMP-02: the simulation runs on a worker thread, so while it runs
   * this thread writes the heartbeat and sees a cancel — which terminates the
   * thread at once instead of waiting for the run to finish.
   */
  await t.test("a native run on its worker thread keeps beating, and a cancel terminates it and saves nothing", async () => {
    await clearQueue();
    const run = await queue();
    // SYNTHETIC FIXTURE input: a long msb_sr simulation (about a second on this thread).
    const heavy = syntheticInput("msb_sr", "1h", 200_000, { qty_cash: 100 });
    const beats: number[] = [];
    const started = Date.now();
    let finishedSimulation = false;
    await worker.processNextBacktest(QUIET, async (_job, log, opts) => {
      log("running msb_sr");
      const watcher = (async () => {
        for (let i = 0; i < 6; i++) {
          await new Promise((r) => setTimeout(r, 40));
          const { rows } = await query<{ heartbeat_at: Date }>("SELECT heartbeat_at FROM backtests WHERE id = $1", [run.id]);
          beats.push(rows[0]!.heartbeat_at.getTime());
        }
        await worker.requestCancel(run.id);
      })();
      const sim = await runNativeInWorker(heavy, opts?.signal);
      finishedSimulation = true;
      await watcher;
      return { ...output, metrics: sim.metrics };
    }, 20);
    assert.equal(finishedSimulation, false, "the cancel ended the simulation; it did not run to the end");
    assert.ok(new Set(beats).size >= 3, `the heartbeat moved while the simulation ran: ${beats.join(", ")}`);
    assert.ok(Date.now() - started < 5_000);
    const body = await read(run.id);
    assert.equal(body.status, "error");
    assert.equal(body.endReason, "cancelled");
    assert.equal(body.error, worker.CANCELLED_RUNNING_MESSAGE);
    assert.equal(body.metrics, null, "no result was written");
  });

  /* R25 perf: the run is on this process's lane, so the cancel stops it now — not at the next heartbeat. */
  await t.test("a cancel of a run on this process's lane terminates it at once, without waiting for a heartbeat", async () => {
    await clearQueue();
    const run = await queue();
    const heavy = syntheticInput("msb_sr", "1h", 400_000, { qty_cash: 100 });
    let cancelledAt = 0;
    let finishedSimulation = false;
    await worker.processNextBacktest(QUIET, async (_job, log, opts) => {
      log("running msb_sr");
      const canceller = (async () => {
        await new Promise((r) => setTimeout(r, 150));
        cancelledAt = Date.now();
        assert.equal((await worker.requestCancel(run.id)).outcome, "cancelling");
      })();
      try {
        const sim = await runNativeInWorker(heavy, opts?.signal);
        finishedSimulation = true;
        return { ...output, metrics: sim.metrics };
      } finally {
        await canceller;
      }
    }, 60_000); // a heartbeat a minute away: only the immediate path can stop this run in time
    const endedAfter = Date.now() - cancelledAt;
    assert.equal(finishedSimulation, false, "the cancel ended the simulation; it did not run to the end");
    assert.ok(endedAfter < 2_000, `ended ${endedAfter} ms after the cancel`);
    const body = await read(run.id);
    assert.equal(body.status, "error");
    assert.equal(body.endReason, "cancelled");
    assert.equal(body.error, worker.CANCELLED_RUNNING_MESSAGE);
    assert.equal(body.metrics, null, "no result was written");
  });

  /*
   * Review M1: each simulation loads engine code afresh on its own thread. If
   * that code is not what the server's fingerprint (and a search's recorded
   * one) describes — a deploy or an edit while it runs — nothing is computed
   * or saved, and a search's combination says so in the search's own words.
   * A stale fingerprint stands in for the changed code.
   */
  await t.test("a search combination whose worker loaded a different engine is refused and saves nothing", async () => {
    await clearQueue();
    const { rows: [search] } = await query<{ id: string }>(
      `INSERT INTO optimization_runs (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied,
         objective, budget, grid_size, total, sampled, initial_capital, commission_pct, slippage_ticks,
         holdout_fraction, input_manifest)
       VALUES ($1, 'BTCUSDT', '1h', now() - interval '30 days', now(), '{}', '[]', '{}', 1, 1, 1, false, 1000, 0.1, 2, 0.2,
         jsonb_build_object('engine', jsonb_build_object('fingerprint', $2::text)))
       RETURNING id`, [strategy!.id, nativeEngineFingerprint()]);
    const combo = await repo.createBacktest({
      strategyId: strategy!.id, symbol: "BTCUSDT", timeframe: "1h",
      startTime: Date.parse("2025-01-01T00:00:00Z"), endTime: Date.parse("2025-02-01T00:00:00Z"),
      params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
      optimizationRunId: search!.id, optimizationOrdinal: 0,
    });
    const stale = syntheticInput("msb_sr", "1h", 500, { qty_cash: 100 });
    stale.engine = { ...stale.engine, code: "native:stale-engine-from-before-a-deploy" };
    let ran = false;
    await worker.processNextBacktest(QUIET, async (_job, _log, opts) => {
      ran = true;
      const sim = await runNativeInWorker(stale, opts?.signal);
      return { ...output, metrics: sim.metrics };
    });
    assert.ok(ran, "the search's own fingerprint matched, so the combination reached the engine");
    const { rows: [row] } = await query<{ status: string; end_reason: string; error: string; metrics: unknown }>(
      "SELECT status, end_reason, error, metrics FROM backtests WHERE id = $1", [combo.id]);
    assert.equal(row!.status, "error");
    assert.equal(row!.end_reason, "interrupted");
    assert.equal(row!.error, worker.ENGINE_CHANGED_MESSAGE);
    assert.equal(row!.metrics, null, "no result was written");

    // An ordinary backtest says it in its own words.
    const plain = await queue();
    await worker.processNextBacktest(QUIET, async () => { throw new NativeEngineChangedError(); });
    const body = await read(plain.id);
    assert.equal(body.endReason, "interrupted");
    assert.match(body.error, /^Not run: .*Restart the server and run it again\.$/);
    assert.equal(body.metrics, null);
  });

  /* Review L3: the native wall clock, through the queue, with a tiny budget in place of 30 minutes. */
  await t.test("a native run past its wall clock ends the row as a failure in words and saves nothing", async () => {
    await clearQueue();
    const run = await queue();
    // SYNTHETIC FIXTURE input that needs several seconds; budget 0 leaves only the 2-second grace.
    const long = syntheticInput("msb_sr", "1h", 700_000, { qty_cash: 100 });
    await worker.processNextBacktest(QUIET, async (_job, _log, opts) => {
      const sim = await runNativeInWorker(long, opts?.signal, 0);
      return { ...output, metrics: sim.metrics };
    }, 20);
    const body = await read(run.id);
    assert.equal(body.status, "error");
    assert.equal(body.endReason, null, "an ordinary failure, not a cancel or an interruption");
    assert.match(body.error, /^Stopped: this backtest's simulation ran longer than 1 second, the limit for one run\. Nothing was saved\./);
    assert.equal(body.metrics, null);
  });

  await t.test("the worker runs independent queued jobs at once, each claimed once, each finished", async () => {
    await clearQueue();
    const runs = [await queue(), await queue(), await queue()];
    let inFlight = 0;
    let most = 0;
    const seen: string[] = [];
    const lanes = worker.startBacktestWorker(QUIET as never, {
      lanes: 2, pollMs: 50, heartbeatMs: 20,
      execute: async (job) => {
        seen.push(job.id);
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((r) => setTimeout(r, 150));
        inFlight -= 1;
        return output;
      },
    });
    try {
      for (let i = 0; i < 100; i++) {
        const { rows } = await query<{ n: number }>(
          "SELECT count(*)::int AS n FROM backtests WHERE id = ANY($1::uuid[]) AND status = 'done'", [runs.map((r) => r.id)]);
        if (rows[0]!.n === runs.length) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      lanes.stop();
    }
    assert.equal(most, 2, "two jobs ran at the same time, and never more than the lanes");
    assert.deepEqual([...seen].sort(), runs.map((r) => r.id).sort(), "each job was claimed exactly once");
    for (const r of runs) assert.equal((await read(r.id)).status, "done");
  });

  /* R25 perf: a run queued by this process starts at once, not at the worker's next poll. */
  await t.test("a run queued and followed by wakeBacktestWorker() is claimed without waiting for the poll", async () => {
    await clearQueue();
    let claimedAt = 0;
    // A poll a minute away: only the wake can start the run within the bound below.
    const lanes = worker.startBacktestWorker(QUIET as never, {
      lanes: 1, pollMs: 60_000, heartbeatMs: 20,
      execute: async () => { claimedAt = Date.now(); return output; },
    });
    try {
      await new Promise((r) => setTimeout(r, 300)); // the start-up tick finds nothing queued
      const run = await queue();
      const queuedAt = Date.now();
      worker.wakeBacktestWorker();
      for (let i = 0; i < 100 && claimedAt === 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(claimedAt > 0, "the woken worker claimed the run");
      assert.ok(claimedAt - queuedAt < 1_500, `claimed ${claimedAt - queuedAt} ms after queueing`);
      for (let i = 0; i < 50 && (await read(run.id)).status !== "done"; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal((await read(run.id)).status, "done");
    } finally {
      lanes.stop();
    }
    worker.wakeBacktestWorker(); // a stopped worker is not woken (no throw, nothing claimed)
  });

  await t.test("cancelling a stress analysis stops its windows and says Cancelled, not 'failed'", async () => {
    await clearQueue();
    const coordinator = await stressRepo.createStressRun({
      strategyId: strategy!.id, configId: null, sourceBacktestId: null, symbol: "BTCUSDT", timeframe: "1h",
      params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
      benchmarkSymbol: "BTCUSDT", benchmarkInterval: "1h",
      discovery: { schemaVersion: "stress-discovery.v2" } as never, windows: [], ownerUserId: ADMIN_USER_ID,
    });
    const windows = [];
    for (let i = 0; i < 2; i++) {
      const child = await repo.createBacktest({
        stressRunId: coordinator.id, strategyId: strategy!.id, symbol: "BTCUSDT", timeframe: "1h",
        startTime: Date.parse("2025-01-01T00:00:00Z") + i * 86_400_000,
        endTime: Date.parse("2025-01-02T00:00:00Z") + i * 86_400_000,
        params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
      });
      await query("UPDATE backtests SET owner_user_id = $2 WHERE id = $1", [child.id, ADMIN_USER_ID]);
      windows.push({
        rank: i + 1, startMs: Date.parse(child.startTime), endMs: Date.parse(child.endTime), bars: 24,
        benchmarkReturnPct: -5, benchmarkDrawdownPct: 6, benchmarkVolatilityPct: 1,
        selectedBy: { metric: "worst_return", value: -5 }, backtestId: child.id,
      });
    }
    await stressRepo.attachStressWindows(coordinator.id, windows as never);
    const res = await app.inject({ method: "POST", url: `/api/stress/runs/${coordinator.id}/cancel` });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().status, "error");
    assert.equal(res.json().stopping, 2);
    assert.match(res.json().error, /^Cancelled\./);
    const detail = (await app.inject({ method: "GET", url: `/api/stress/runs/${coordinator.id}` })).json();
    assert.match(detail.error, /^Cancelled\./);
    assert.equal(detail.results[0].backtest.endReason, "cancelled");
    const again = await app.inject({ method: "POST", url: `/api/stress/runs/${coordinator.id}/cancel` });
    assert.equal(again.statusCode, 409);
  });

  await t.test("R26 verify: an unknown setting is ignored and said, on create, on read and on a re-run of a stored run", async () => {
    await clearQueue();
    const body = (params: Record<string, unknown>) => ({
      strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
      startTime: "2025-01-01T00:00:00.000Z", endTime: "2025-02-01T00:00:00.000Z",
      initialCapital: 1000, params,
    });
    // A new request with a typo: queued (not refused), with the warning.
    const typo = await app.inject({ method: "POST", url: "/api/backtests", payload: body({ qty_cash: 500, rrRatoi: 3 }) });
    assert.equal(typo.statusCode, 201, typo.body);
    assert.deepEqual(typo.json().warnings, ["ignored unknown setting rrRatoi for ma_rr_v9"]);
    assert.deepEqual((await read(typo.json().id)).warnings, ["ignored unknown setting rrRatoi for ma_rr_v9"], "said on every read");
    await clearQueue();

    // A stored run whose settings carry a key a later version removed, re-run with the same settings.
    const stored = await queue();
    await query("UPDATE backtests SET params = $2, status = 'done' WHERE id = $1",
      [stored.id, JSON.stringify({ qty_cash: 500, removedSinceKey: true })]);
    const old = await read(stored.id);
    assert.deepEqual(old.warnings, ["ignored unknown setting removedSinceKey for ma_rr_v9"]);
    const rerun = await app.inject({ method: "POST", url: "/api/backtests", payload: body(old.params) });
    assert.equal(rerun.statusCode, 201, `a re-run of a stored run is not refused: ${rerun.body}`);
    assert.deepEqual(rerun.json().warnings, ["ignored unknown setting removedSinceKey for ma_rr_v9"]);
    assert.equal(rerun.json().params.removedSinceKey, true, "stored as sent, so the chart's exact-match reuse still works");
    const listed = ((await app.inject({ method: "GET", url: "/api/backtests?view=summary" })).json() as { id: string; warnings?: string[] }[])
      .find((r) => r.id === rerun.json().id);
    assert.deepEqual(listed?.warnings, ["ignored unknown setting removedSinceKey for ma_rr_v9"]);
    // A run with only known settings carries no warnings field.
    await clearQueue();
    const clean = await app.inject({ method: "POST", url: "/api/backtests", payload: body({ qty_cash: 500 }) });
    assert.equal(clean.statusCode, 201, clean.body);
    assert.equal(clean.json().warnings, undefined);
    await clearQueue();
  });
});
