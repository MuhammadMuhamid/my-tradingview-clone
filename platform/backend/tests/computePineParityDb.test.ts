/**
 * OWNER17:CMP-10 — a Pine search setting computed on one of the account's
 * computers equals the same setting computed on this server, bit for bit.
 *
 * A server that runs research itself (COMPUTE_EXECUTION=local), a real
 * PostgreSQL (own database), the real Pine search routes and queue worker.
 * The same search is started twice: the first is run by this server's queue
 * worker (`processNextBacktest` → `executePineCombination`), the second by a
 * computer — claimed through `claimForDevice`, computed by the device
 * runner's own `computeJob` (the Pine worker thread, as on the computer), and
 * stored through `submitForDevice`. Every figure of every setting must match.
 *
 * OWNER17:CMP-11: the computer keeps the market data columns it was sent
 * (`InputCache`) and names them on each claim, so every setting after the
 * first arrives as parts with references; it rebuilds the input from its own
 * cache, and the figures must still match the server's own run.
 *
 * DATA: SYNTHETIC FIXTURE candles (`support/pineSearchFixture.ts`).
 */
process.env.COMPUTE_EXECUTION = "local";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_pine_parity`;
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

test("Pine search settings: computer == this server", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutesFor } = await import("../src/api/routes/optimizerRuns");
  const { pineRoutesFor } = await import("../src/api/routes/pine");
  const worker = await import("../src/engine/worker");
  const jobs = await import("../src/compute/deviceJobs");
  const { computeJob, runnerEngine } = await import("../src/compute/deviceRunner");
  const { InputCache } = await import("../src/compute/inputCache");
  const { forgetRememberedReads } = await import("../src/engine/marketSource");
  const fx = await import("./support/pineSearchFixture");
  after(() => closePool());
  await migrate();
  const sql = <T>(text: string, params?: unknown[]) => query(text, params) as unknown as Promise<{ rows: T[] }>;
  const { rows: [ada] } = await query<{ id: string }>("INSERT INTO users (display_name, role) VALUES ('Ada', 'user') RETURNING id");
  const ADA = ada!.id;
  const registry = fx.coinbaseFixtureRegistry();
  t.after(() => forgetRememberedReads());

  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => { req.user = { id: ADA, role: "user", sessionVersion: 1 }; });
  await app.register(optimizerRunRoutesFor(registry));
  await app.register(pineRoutesFor(registry));
  t.after(() => app.close());
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
  const mac = await fx.deviceFor(sql, ADA, "Ada's Mac");

  const search = async (scriptId: string) => {
    const res = await post("/api/optimizer/runs", fx.pineSearchBody(scriptId));
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as { run: { id: string } }).run.id;
  };
  type Row = { optimization_ordinal: number; params: unknown; metrics: unknown; equity_curve: unknown; segments: unknown;
    execution_truth: unknown; result_provenance: Record<string, unknown>; status: string; error: string | null; trades: unknown };
  const settings = async (runId: string) => (await query<Row>(
    `SELECT b.optimization_ordinal, b.params, b.metrics, b.equity_curve, b.segments, b.execution_truth, b.result_provenance,
            b.status, b.error,
            (SELECT json_agg(t ORDER BY t.trade_no) FROM (SELECT trade_no, direction, entry_time, entry_price, exit_time,
               exit_price, qty, pnl, pnl_pct FROM backtest_trades WHERE backtest_id = b.id) t) AS trades
       FROM backtests b WHERE b.optimization_run_id = $1 ORDER BY b.optimization_ordinal`, [runId])).rows;

  for (const [label, source] of [["plain cross", fx.MA_CROSS], ["cross from another symbol + a 4h feed", fx.MA_CROSS_SECURITY]] as const) {
    await t.test(`${label}: every setting's figures are identical`, async () => {
      const saved = await post("/api/pine", { name: label, source });
      assert.equal(saved.statusCode, 201, saved.body);
      const scriptId = (saved.json() as { id: string }).id;

      // 1. This server runs the first search itself.
      const here = await search(scriptId);
      let n = 0;
      while (n < 20 && await worker.processNextBacktest(QUIET,
        (job, log, options) => worker.executeQueuedRow(job, log, { ...options, registry }), 25)) n += 1;
      const inProcess = await settings(here);
      assert.equal(inProcess.length, 4);
      for (const r of inProcess) assert.equal(r.status, "done", r.error ?? "");

      // 2. A computer runs the second, through the device path.
      const there = await search(scriptId);
      const ability = { pine: true, capacity: null };
      const cache = new InputCache(64 * 1048576);
      for (let i = 0; i < 4; i += 1) {
        const offered = cache.offer();
        const claimed = await jobs.claimForDevice(mac, QUIET, { ...ability, held: new Set(offered.keys()) }, registry);
        assert.ok(claimed && typeof claimed === "object", "a Pine setting is handed to the computer");
        assert.equal(claimed.kind, "pine");
        // CMP-11: what the computer receives (`sentJob`), rebuilt from its own cache.
        const sent = jobs.sentJob(claimed);
        let input = sent.input;
        if (i === 0) assert.equal(sent.inputParts, undefined, "the first setting arrives whole");
        else {
          assert.equal(sent.input, undefined, "a later setting arrives without the columns the computer holds");
          const rebuilt = InputCache.assemble(sent.inputParts, offered)!;
          assert.ok(rebuilt.refs.length > 0);
          input = rebuilt.input;
          const sentChars = sent.inputParts!.reduce((n: number, p) => n + (typeof p === "string" ? p.length : 0), 0);
          assert.ok(sentChars < claimed.input.length, `sent ${sentChars} of ${claimed.input.length} characters`);
        }
        assert.equal(input, claimed.input, "bit-identical to the full input");
        cache.learn(input!);
        const job = { ...sent, input: input! };
        const outcome = await computeJob(job, new AbortController().signal);
        assert.equal(outcome.kind, "ok", JSON.stringify(outcome));
        const stored = await jobs.submitForDevice(mac, job.id, job.attemptId, job.inputSha256,
          { kind: "ok", result: (outcome as { result: string }).result, engine: runnerEngine() }, QUIET);
        assert.deepEqual(stored, { outcome: "accepted" });
      }
      assert.equal(await jobs.claimForDevice(mac, QUIET, ability, registry), null, "nothing left");
      const onDevice = await settings(there);
      for (const r of onDevice) assert.equal(r.status, "done", r.error ?? "");

      for (let i = 0; i < 4; i += 1) {
        const a = inProcess[i]!;
        const b = onDevice[i]!;
        assert.deepStrictEqual(b.params, a.params);
        assert.deepStrictEqual(b.metrics, a.metrics, `metrics of setting ${i}`);
        assert.deepStrictEqual(b.trades, a.trades, `trades of setting ${i}`);
        assert.deepStrictEqual(b.equity_curve, a.equity_curve, `equity of setting ${i}`);
        assert.deepStrictEqual(b.segments, a.segments, `windows of setting ${i}`);
        assert.deepStrictEqual(b.execution_truth, a.execution_truth);
        const { computedOn, ...provB } = b.result_provenance;
        assert.deepStrictEqual(provB, a.result_provenance, "the same provenance, plus where it was computed");
        assert.equal((computedOn as { where: string }).where, "device");
        assert.equal((computedOn as { engine: { pine: string } }).engine.pine, runnerEngine().pine);
      }
      assert.ok((inProcess[0]!.metrics as { totalTrades: number }).totalTrades > 0, "the setting trades (not a vacuous match)");
    });
  }

  await t.test("a computer that does not state this server's Pine engine is not handed a Pine setting", async () => {
    const { rows: [script] } = await query<{ id: string }>("SELECT id FROM pine_scripts ORDER BY created_at LIMIT 1");
    await search(script!.id);
    assert.equal(await jobs.claimForDevice(mac, QUIET, { pine: false, capacity: null }, registry), null);
    assert.equal(jobs.pineEngineMatches({ ...runnerEngine(), pine: "pine:other" }), false);
    assert.equal(jobs.pineEngineMatches(runnerEngine()), true);
    await query("UPDATE backtests SET status = 'done' WHERE status = 'queued'");
  });
});
