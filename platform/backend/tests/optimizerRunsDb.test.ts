/**
 * RES-01 — "Find better settings" end to end against a real PostgreSQL, with
 * the engine replaced by a deterministic stand-in (its in-sample net is the
 * tested rrRatio × 2), so ranking, progress, cancel and isolation are checked
 * without reading market data. The worker loop is the real one.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_optimizer_runs`;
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

test("optimization runs: count, cap, progress, cancel, ranking, isolation", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutes } = await import("../src/api/routes/optimizerRuns");
  const { backtestRoutes } = await import("../src/api/routes/backtests");
  const worker = await import("../src/engine/worker");
  after(() => closePool());
  await migrate();

  const app = Fastify({ logger: false });
  await app.register(optimizerRunRoutes);
  await app.register(backtestRoutes);
  t.after(() => app.close());

  const DAY = 86_400_000;
  const end = Date.parse("2025-06-01T00:00:00Z");
  const request = (over: Record<string, unknown> = {}) => ({
    strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
    startTime: new Date(end - 90 * DAY).toISOString(), endTime: new Date(end).toISOString(),
    baseParams: { qty_cash: 500, qty_pct_equity: 0 },
    varied: [{ key: "rrRatio", values: [1, 2, 3] }, { key: "useRR", values: [true, false] }],
    budget: 50, ...over,
  });
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
  const get = async (url: string) => (await app.inject({ method: "GET", url })).json();

  /** Deterministic stand-in: in-sample net = rrRatio × 2 when useRR, else 0; 40 trades. */
  const fake = async (job: { params: Record<string, unknown> }) => {
    const rr = Number(job.params.rrRatio);
    const isNet = job.params.useRR ? rr * 2 : 0;
    const metric = (net: number, trades: number) => ({
      netProfitPct: net, maxDrawdownPct: 1, totalTrades: trades, entries: trades, profitFactor: 1.1,
    });
    return {
      metrics: metric(isNet, 80), equityCurve: [], trades: [], openTrade: null, engine: "stand-in",
      segments: { available: true, holdoutFraction: 0.2, split: {}, inSample: metric(isNet, 40), outOfSample: metric(1, 20), holdout: metric(-3, 10) },
    } as never;
  };
  const drain = async (limit = 100) => {
    let n = 0;
    while (n < limit && await worker.processNextBacktest(QUIET, fake)) n += 1;
    return n;
  };

  await t.test("the exact count is shown before running, and the server enforces the cap", async () => {
    const preview = await post("/api/optimizer/runs/preview", request());
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().gridSize, 6);
    assert.equal(preview.json().total, 6);
    assert.equal(preview.json().sampled, false);
    assert.match(preview.json().objectiveText, /^Overall score = in-sample net result %/);

    const big = await post("/api/optimizer/runs/preview", request({
      varied: [{ key: "rrRatio", values: Array.from({ length: 20 }, (_, i) => 1 + i / 4) },
        { key: "rrSwingLb", values: Array.from({ length: 20 }, (_, i) => 5 + i) }],
      budget: 50,
    }));
    assert.equal(big.json().gridSize, 400);
    assert.equal(big.json().total, 50, "a grid over the budget is sampled down to the budget");
    assert.equal(big.json().sampled, true);

    const over = await post("/api/optimizer/runs", request({ budget: 201 }));
    assert.equal(over.statusCode, 400);
    assert.match(over.json().error, /from 1 to 200/);

    const long = await post("/api/optimizer/runs", request({
      timeframe: "1m", startTime: new Date(end - 120 * DAY).toISOString(),
    }));
    assert.equal(long.statusCode, 400, "a period too long for one setting is refused");
    assert.match(long.json().error, /at most 100,000 per setting/);
  });

  await t.test("an unsupported setting, or percent-of-equity sizing, is refused before anything is queued", async () => {
    const bad = await post("/api/optimizer/runs", request({ varied: [{ key: "madeUp", values: [1, 2] }] }));
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /has no setting called "madeUp"/);
    const pct = await post("/api/optimizer/runs", request({ baseParams: { qty_pct_equity: 50 } }));
    assert.equal(pct.statusCode, 400);
    assert.match(pct.json().error, /fixed cash amount per trade/);
    assert.equal((await get("/api/optimizer/runs")).runs.length, 0, "nothing was created");
  });

  let firstId = "";
  await t.test("a run queues one ordinary backtest per combination, reports real progress, and ranks on in-sample", async () => {
    const created = await post("/api/optimizer/runs", request());
    assert.equal(created.statusCode, 201, created.body);
    firstId = created.json().run.id;
    let detail = await get(`/api/optimizer/runs/${firstId}`);
    assert.equal(detail.progress.total, 6);
    assert.equal(detail.progress.waiting, 6);
    assert.equal(detail.progress.finished, 0);

    assert.equal(await drain(2), 2);
    detail = await get(`/api/optimizer/runs/${firstId}`);
    assert.equal(detail.progress.finished, 2, "progress is the number of combinations actually finished");
    assert.equal(detail.run.status, "running");

    await drain();
    detail = await get(`/api/optimizer/runs/${firstId}`);
    assert.equal(detail.progress.done, 6);
    assert.equal(detail.run.status, "done");
    const ranked = detail.rows.filter((r: { rank: number | null }) => r.rank !== null);
    assert.deepEqual(ranked.map((r: { settings: Record<string, unknown> }) => r.settings),
      [{ rrRatio: 3, useRR: true }, { rrRatio: 2, useRR: true }, { rrRatio: 1, useRR: true },
        ...ranked.slice(3).map((r: { settings: Record<string, unknown> }) => r.settings)]);
    assert.equal(ranked[0].score, 5, "6 % in-sample − 1 % worst drop");
    assert.equal(ranked[0].later.netPct, -2, "the later part (1 + −3) is reported beside it");
    assert.match(detail.caution, /partly luck/);
    assert.match(detail.caution, /in-sample part only/);
  });

  await t.test("cancel stops what has not finished and keeps what has", async () => {
    const created = await post("/api/optimizer/runs", request({ varied: [{ key: "rrRatio", values: [1, 2, 3, 4, 5] }] }));
    const id = created.json().run.id;
    assert.equal(await drain(2), 2);
    const cancel = await post(`/api/optimizer/runs/${id}/cancel`, {});
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json().stopping, 3);
    assert.equal(await drain(), 0, "nothing of it is left to run");
    const detail = await get(`/api/optimizer/runs/${id}`);
    assert.equal(detail.run.status, "cancelled");
    assert.equal(detail.progress.done, 2);
    assert.equal(detail.progress.cancelled, 3);
    assert.equal(detail.rows.filter((r: { score: number | null }) => r.score !== null).length, 2,
      "the two finished combinations stay ranked");
    assert.equal((await post(`/api/optimizer/runs/${id}/cancel`, {})).statusCode, 409);
  });

  await t.test("results belong to their run, and combinations stay out of the Backtest list", async () => {
    const first = await get(`/api/optimizer/runs/${firstId}`);
    assert.equal(first.rows.length, 6, "the first run still has exactly its own six");
    const list = await get("/api/backtests");
    assert.equal(list.length, 0, "no combination is listed as a hand-started backtest");
    const runs = (await get("/api/optimizer/runs")).runs;
    assert.equal(runs.length, 2);
  });
});
