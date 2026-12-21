/**
 * RES-01 — "Find better settings" end to end against a real PostgreSQL, with
 * the engine replaced by a deterministic stand-in (its in-sample net is the
 * tested rrRatio × 2), so ranking, progress, cancel and isolation are checked
 * without reading market data. The worker loop is the real one.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  const { closePool, pool } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutes } = await import("../src/api/routes/optimizerRuns");
  const { backtestRoutes } = await import("../src/api/routes/backtests");
  const { nativeEngineFingerprint } = await import("../src/engine/backtester");
  const { splitWindows } = await import("../src/engine/holdout");
  const { createBacktest } = await import("../src/repositories/backtests");
  const worker = await import("../src/engine/worker");
  after(() => closePool());
  await migrate();

  const app = Fastify({ logger: false });
  // The session gate stand-in: `x-test-user` signs the request in as that
  // ordinary account; no header is the administrator (AUTH_ENABLED=false).
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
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
  const post = (url: string, payload: object, as?: string) =>
    app.inject({ method: "POST", url, payload, headers: as ? { "x-test-user": as } : {} });
  const get = async (url: string, as?: string) =>
    (await app.inject({ method: "GET", url, headers: as ? { "x-test-user": as } : {} })).json();

  /** Deterministic stand-in: in-sample net = rrRatio × 2 when useRR, else 0; 40 trades. */
  let fingerprintOf = (_params: Record<string, unknown>) => "same-candles";
  const covered = { startMs: end - 80 * DAY, endMs: end };
  const split = splitWindows(covered);
  const fake = async (job: { params: Record<string, unknown> }) => {
    const rr = Number(job.params.rrRatio);
    const isNet = job.params.useRR ? rr * 2 : 0;
    const metric = (net: number, trades: number) => ({
      netProfitPct: net, maxDrawdownPct: 1, totalTrades: trades, entries: trades, profitFactor: 1.1,
    });
    return {
      metrics: metric(isNet, 80), equityCurve: [], trades: [], openTrade: null, engine: "stand-in",
      provenance: { nativeEngineFingerprint: nativeEngineFingerprint(), dataset: { windowFeeds: {
        "BTCUSDT 1h": fingerprintOf(job.params),
      } } },
      segments: { available: true, holdoutFraction: 0.2, split, inSample: metric(isNet, 40), outOfSample: metric(1, 20), holdout: metric(-3, 10) },
      executionTruth: { covered },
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
    assert.ok(preview.json().feedBarsPerRun > preview.json().barsPerRun);
    assert.equal(preview.json().feedBarsTotal, preview.json().feedBarsPerRun * 6);
    assert.match(preview.json().objectiveText, /^Overall score = in-sample net result %/);
    // R20-03: the parts the form names are the engine's own split of the range the run will use.
    const { splitWindows } = await import("../src/engine/holdout");
    const p = preview.json();
    const split = splitWindows({ startMs: Date.parse(p.startTime), endMs: Date.parse(p.endTime) }, { holdoutFraction: 0.2 });
    const iso = (ms: number) => new Date(ms).toISOString();
    assert.equal(p.holdoutFraction, 0.2);
    assert.deepEqual(p.segments, {
      inSample: { start: p.startTime, end: iso(split.inSample.endMs) },
      outOfSample: { start: iso(split.outOfSample.startMs), end: iso(split.holdout.startMs) },
      holdout: { start: iso(split.holdout.startMs), end: p.endTime },
    });
    const span = Date.parse(p.endTime) - Date.parse(p.startTime);
    assert.ok(Math.abs((Date.parse(p.segments.holdout.start) - Date.parse(p.startTime)) / span - 0.8) < 1e-6, "the holdout is the last 20 %");
    assert.ok(Math.abs((Date.parse(p.segments.inSample.end) - Date.parse(p.startTime)) / span - 0.4) < 1e-6, "ranked on the first 40 %");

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

  await t.test("a daily chart respects the fine-feed and full-search candle limits", async () => {
    const baseParams = { qty_cash: 500, qty_pct_equity: 0, useMaTrend: true, ma1_tf: "1" };
    const long = request({ timeframe: "1d", startTime: "2018-01-01T00:00:00Z", baseParams });
    for (const path of ["/api/optimizer/runs/preview", "/api/optimizer/runs"]) {
      const checked = await post(path, long);
      assert.equal(checked.statusCode, 400, checked.body);
      assert.match(checked.json().error, /BTCUSDT 1m .*warm-up included/);
    }
    const full = await post("/api/optimizer/runs/preview", request({
      timeframe: "1d", baseParams, budget: 200,
      varied: [{ key: "rrRatio", values: Array.from({ length: 20 }, (_, i) => 1 + i / 4) },
        { key: "rrSwingLb", values: Array.from({ length: 10 }, (_, i) => 5 + i) }],
    }));
    assert.equal(full.statusCode, 400, full.body);
    assert.match(full.json().error, /200 settings would load .*12,000,000/);
  });

  await t.test("an unsupported setting, or percent-of-equity sizing, is refused before anything is queued", async () => {
    const bad = await post("/api/optimizer/runs", request({ varied: [{ key: "madeUp", values: [1, 2] }] }));
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /has no setting called "madeUp"/);
    const pct = await post("/api/optimizer/runs", request({ baseParams: { qty_pct_equity: 50 } }));
    assert.equal(pct.statusCode, 400);
    assert.match(pct.json().error, /fixed cash amount per trade/);
    // R26 verify: an unknown fixed setting is not silently ignored: the preview says so.
    const unknown = await post("/api/optimizer/runs/preview", request({ baseParams: { qty_cash: 500, qty_pct_equity: 0, not_a_param: 1 } }));
    assert.equal(unknown.statusCode, 200, unknown.body);
    assert.deepEqual(unknown.json().warnings, ["ignored unknown setting not_a_param for ma_rr_v9"]);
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
    assert.equal(detail.holdout, null);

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
    assert.equal(ranked[0].outOfSample.netPct, 1);
    assert.ok(ranked.every((row: object) => !("holdout" in row)));
    assert.deepEqual(detail.holdout, { backtestId: ranked[0].backtestId, netPct: -3, trades: 10 });
    assert.deepEqual(detail.applied, { covered, split });
    assert.notEqual(detail.applied.split.inSample.endMs, detail.inputs.dataset.inSample.endMs);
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
    // R25 (pages review B1): the list states each search's rank-1 outcome — the same row the detail ranks first.
    const listed = runs.find((r: { id: string }) => r.id === firstId);
    const top = first.rows.find((r: { rank: number | null }) => r.rank === 1);
    assert.ok(listed && top, "the finished search and its rank-1 row");
    assert.equal(listed.best?.backtestId, top.backtestId, "best is the detail's rank-1 row");
    assert.equal(listed.best?.score, top.score);
    assert.deepEqual(listed.best?.inSample, top.inSample);
    assert.deepEqual(listed.best?.outOfSample, top.outOfSample);
    for (const r of runs as { best: unknown }[]) assert.ok("best" in r, "every listed search carries best (null when none is ranked)");
  });

  // ── RES-01 completion: ownership, inputs, determinism, separation, restart ──

  const { rows: [alice] } = await pool.query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ('Alice', 'user') RETURNING id");
  const { rows: [bob] } = await pool.query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ('Bob', 'user') RETURNING id");
  const A = alice!.id;
  const B = bob!.id;

  await t.test("manual backtests take priority and search owners get turns", async () => {
    const alice = await post("/api/optimizer/runs", request(), A);
    const bob = await post("/api/optimizer/runs", request(), B);
    assert.equal(alice.statusCode, 201, alice.body);
    assert.equal(bob.statusCode, 201, bob.body);
    const aId = alice.json().run.id;
    const bId = bob.json().run.id;
    const manual = await createBacktest({
      strategyId: alice.json().run.strategyId, symbol: "BTCUSDT", timeframe: "1h", params: {},
      startTime: end - 90 * DAY, endTime: end,
      initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
    });
    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      assert.equal(await worker.processNextBacktest(QUIET, async (job) => {
        order.push(job.optimizationRunId ?? job.id);
        return fake(job);
      }), true);
    }
    assert.deepEqual(order, [manual.id, aId, bId, aId, bId]);
    await drain();
    await pool.query("DELETE FROM backtests WHERE id = $1", [manual.id]);
    await pool.query("DELETE FROM optimization_runs WHERE id IN ($1, $2)", [aId, bId]);
  });

  await t.test("concurrent accounts share one cap on queued combinations", async () => {
    const { rows: [third] } = await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, role) VALUES ('Fixture third account', 'user') RETURNING id");
    const startTime = new Date(end - 20 * DAY).toISOString();
    const payload = request({ startTime, budget: 200, varied: [
      { key: "rrRatio", values: Array.from({ length: 20 }, (_, i) => 1 + i / 4) },
      { key: "rrSwingLb", values: Array.from({ length: 10 }, (_, i) => 5 + i) },
    ] });
    const owners = [A, B, third!.id];
    const responses = await Promise.all(owners.map((owner) => post("/api/optimizer/runs", payload, owner)));
    assert.deepEqual(responses.map((res) => res.statusCode).sort(), [201, 201, 429]);
    for (const response of responses.filter((res) => res.statusCode === 201)) {
      await pool.query("DELETE FROM optimization_runs WHERE id = $1", [response.json().run.id]);
    }
  });

  let aliceRun = "";
  await t.test("a run belongs to its account: another account cannot list, read or cancel it", async () => {
    const created = await post("/api/optimizer/runs", request(), A);
    assert.equal(created.statusCode, 201, created.body);
    aliceRun = created.json().run.id;

    assert.deepEqual((await get("/api/optimizer/runs", B)).runs, [], "Bob sees none of Alice's runs");
    assert.equal((await get("/api/optimizer/runs", A)).runs.length, 1);
    assert.ok(!(await get("/api/optimizer/runs")).runs.some((r: { id: string }) => r.id === aliceRun),
      "nor does the administrator's own list");

    const read = await app.inject({ method: "GET", url: `/api/optimizer/runs/${aliceRun}`, headers: { "x-test-user": B } });
    assert.equal(read.statusCode, 404, "another account's run reads as not found");
    assert.deepEqual(read.json(), { error: "optimization run not found" }, "the same answer as no such run");
    const adminRead = await app.inject({ method: "GET", url: `/api/optimizer/runs/${aliceRun}` });
    assert.equal(adminRead.statusCode, 404);

    const cancel = await post(`/api/optimizer/runs/${aliceRun}/cancel`, {}, B);
    assert.equal(cancel.statusCode, 404);
    assert.equal((await get(`/api/optimizer/runs/${aliceRun}`, A)).run.status, "running", "Bob's cancel changed nothing");

    // A combination of Alice's search is not readable through the Backtest routes either.
    const child = (await get(`/api/optimizer/runs/${aliceRun}`, A)).rows[0].backtestId;
    assert.equal((await app.inject({ method: "GET", url: `/api/backtests/${child}` })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/api/backtests/${child}/trades` })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/api/backtests/${child}/parity` })).statusCode, 404);
    assert.equal((await post(`/api/backtests/${child}/cancel`, {})).statusCode, 404);

    // Bob may run his own at the same time; Alice may not start a second one.
    const second = await post("/api/optimizer/runs", request(), A);
    assert.equal(second.statusCode, 409);
    assert.match(second.json().error, /already have a search running/);
    const bobs = await post("/api/optimizer/runs", request(), B);
    assert.equal(bobs.statusCode, 201, bobs.body);
    assert.equal((await post(`/api/optimizer/runs/${bobs.json().run.id}/cancel`, {}, B)).statusCode, 200);
  });

  await t.test("the run records its immutable inputs: range, resolved settings, objective, costs, engine", async () => {
    const detail = await get(`/api/optimizer/runs/${aliceRun}`, A);
    const inputs = detail.inputs;
    assert.equal(inputs.version, "optimization-inputs.v1");
    assert.equal(inputs.engine.version, "v2-corrected");
    assert.match(inputs.engine.fingerprint, /\S/);
    assert.equal(inputs.dataset.symbol, "BTCUSDT");
    assert.equal(inputs.dataset.endMs, end, "a past range is not moved");
    assert.ok(inputs.dataset.inSample.endMs <= inputs.dataset.outOfSample.startMs,
      "the in-sample window ends before the out-of-sample one starts");
    const { engineDefaultParams } = await import("../src/engine/backtester");
    const defaults = engineDefaultParams("ma_rr_v9")!;
    for (const key of Object.keys(defaults)) {
      if (key === "rrRatio" || key === "useRR") continue;
      assert.ok(key in inputs.config.baseParams, `${key} is recorded, resolved, not left to a later default`);
    }
    assert.equal(inputs.config.baseParams.qty_cash, 500, "the form's value wins over the engine default");
    assert.match(inputs.configDigest, /^[0-9a-f]{64}$/);

    // Each combination runs the fully resolved settings.
    const { rows } = await pool.query<{ params: Record<string, unknown> }>(
      "SELECT params FROM backtests WHERE optimization_run_id = $1 ORDER BY optimization_ordinal", [aliceRun]);
    assert.equal(Object.keys(rows[0]!.params).length, Object.keys(defaults).length);
    assert.deepEqual(rows.map((r) => [r.params.rrRatio, r.params.useRR]),
      [[1, true], [1, false], [2, true], [2, false], [3, true], [3, false]], "children are stored in plan order");

    // A range that reaches today is fixed at the last closed bar when the search is made.
    const { validate } = await import("../src/api/routes/optimizerRuns");
    const now = Date.parse("2025-06-01T10:37:00Z");
    const checked = await validate(request({
      startTime: "2025-05-01T00:00:00Z", endTime: "2025-06-01T23:59:59Z",
    }) as never, now);
    assert.ok(checked.ok);
    if (checked.ok) {
      assert.equal(checked.value.endMs, Date.parse("2025-06-01T09:59:59.999Z"), "clamped to the close of the last finished 1h bar");
      assert.equal(checked.value.requestedEndMs, Date.parse("2025-06-01T23:59:59Z"));
    }
  });

  await t.test("restart: a combination that was running is marked interrupted at once; the rest still run", async () => {
    // The worker claims Alice's first combination, then the server "dies".
    const claimed = await (await import("../src/repositories/backtests")).claimNextQueued();
    assert.ok(claimed);
    await pool.query("UPDATE backtests SET heartbeat_at = now() - interval '1 minute' WHERE id = $1", [claimed!.id]);
    let detail = await get(`/api/optimizer/runs/${aliceRun}`, A);
    assert.equal(detail.progress.running, 1, "before the restart it still looks running (heartbeat < 10 min)");

    const swept = await worker.sweepAtStartup();
    assert.deepEqual(swept, [claimed!.id]);
    detail = await get(`/api/optimizer/runs/${aliceRun}`, A);
    assert.equal(detail.progress.running, 0);
    assert.equal(detail.progress.interrupted, 1, "said, not silently running");
    const row = detail.rows.find((r: { backtestId: string }) => r.backtestId === claimed!.id);
    assert.equal(row.unscored, "Interrupted before it finished.");
    const { rows: [stored] } = await pool.query<{ error: string }>("SELECT error FROM backtests WHERE id = $1", [claimed!.id]);
    assert.match(stored!.error, /server restarted/);

    // A live worker's fresh heartbeat is not touched.
    assert.deepEqual(await worker.sweepAtStartup(), []);

    await drain();
    detail = await get(`/api/optimizer/runs/${aliceRun}`, A);
    assert.equal(detail.run.status, "done");
    assert.equal(detail.progress.done, 5);
    assert.equal(detail.progress.interrupted, 1);
    assert.deepEqual(detail.dataset, { fingerprint: "same-candles", consistent: true, recorded: 5, warning: null });
  });

  await t.test("the same inputs give the same plan, the same inputs digest and the same ranking", async () => {
    const one = await post("/api/optimizer/runs", request({ budget: 4,
      varied: [{ key: "rrRatio", values: [1, 1.5, 2, 2.5, 3, 3.5] }, { key: "useRR", values: [true, false] }] }), A);
    assert.equal(one.statusCode, 201, one.body);
    await drain();
    const { config, dataset } = one.json().inputs;
    const two = await post("/api/optimizer/runs", {
      ...config, symbol: dataset.symbol, timeframe: dataset.timeframe, holdoutFraction: dataset.holdoutFraction,
      startTime: new Date(dataset.startMs).toISOString(), endTime: new Date(dataset.endMs).toISOString(),
    }, A);
    assert.equal(two.statusCode, 201, two.body);
    await drain();
    const a = await get(`/api/optimizer/runs/${one.json().run.id}`, A);
    const b = await get(`/api/optimizer/runs/${two.json().run.id}`, A);
    assert.equal(a.run.sampled, true);
    assert.equal(a.inputs.configDigest, b.inputs.configDigest);
    const strip = (d: { rows: { backtestId: string }[] }) => d.rows.map(({ backtestId: _id, ...rest }) => rest);
    assert.deepEqual(strip(a), strip(b), "identical rows, scores and order (ties in plan order)");
  });

  await t.test("selection reads in-sample only: a later part that disagrees does not change the order", async () => {
    // Out-of-sample is the mirror image of in-sample here: the best in-sample
    // setting is the worst later. Ranking must still follow in-sample.
    const saved = fake;
    const mirrored = async (job: { params: Record<string, unknown> }) => {
      const out = await saved(job) as unknown as { segments: Record<string, unknown> };
      const rr = Number(job.params.rrRatio);
      const m = (net: number, n: number) => ({ netProfitPct: net, maxDrawdownPct: 1, totalTrades: n, entries: n, profitFactor: 1.1 });
      out.segments = { ...out.segments, inSample: m(rr * 2, 40), outOfSample: m(-rr * 5, 20), holdout: m(0, 10) };
      return out as never;
    };
    const created = await post("/api/optimizer/runs", request({ varied: [{ key: "rrRatio", values: [1, 2, 3] }] }), A);
    assert.equal(created.statusCode, 201, created.body);
    while (await worker.processNextBacktest(QUIET, mirrored)) { /* drain */ }
    const detail = await get(`/api/optimizer/runs/${created.json().run.id}`, A);
    assert.deepEqual(detail.rows.map((r: { settings: { rrRatio: number } }) => r.settings.rrRatio), [3, 2, 1]);
    assert.deepEqual(detail.rows.map((r: { outOfSample: { netPct: number } }) => r.outOfSample.netPct), [-15, -10, -5],
      "the out-of-sample result is reported beside each row");
    assert.equal(detail.holdout.backtestId, detail.rows[0].backtestId);
  });

  await t.test("a search queued under a different engine ends without executing its combinations", async () => {
    const created = await post("/api/optimizer/runs", request({ varied: [{ key: "rrRatio", values: [1, 2] }] }), A);
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().run.id;
    await pool.query("UPDATE optimization_runs SET input_manifest = jsonb_set(input_manifest, '{engine,fingerprint}', to_jsonb('previous-engine'::text)) WHERE id = $1", [id]);
    let executed = 0;
    while (await worker.processNextBacktest(QUIET, async (job) => { executed++; return fake(job); })) { /* drain */ }
    assert.equal(executed, 0);
    const detail = await get(`/api/optimizer/runs/${id}`, A);
    assert.equal(detail.progress.interrupted, 2);
    assert.equal(detail.engine.refused, 2);
    assert.equal(detail.engine.consistent, false);
    assert.match(detail.run.error, /engine changed/);
    assert.equal(detail.holdout, null);
  });

  await t.test("objective: rank by net result with a worst-drop limit; mixed candles are flagged", async () => {
    fingerprintOf = (p) => `candles-${p.rrRatio}`;
    const refused = await post("/api/optimizer/runs/preview", request({ objective: { metric: "sharpe", minTrades: 10, ddWeight: 1 } }), A);
    assert.equal(refused.statusCode, 400);
    const created = await post("/api/optimizer/runs", request({
      varied: [{ key: "rrRatio", values: [1, 2] }],
      objective: { metric: "netPct", minTrades: 10, ddWeight: 1, maxDrawdownPct: 0.5 },
    }), A);
    assert.equal(created.statusCode, 201, created.body);
    await drain();
    const detail = await get(`/api/optimizer/runs/${created.json().run.id}`, A);
    assert.match(detail.run.objectiveText, /^Ranked by in-sample net result %\. .*worst drop above 0\.5 %/);
    assert.ok(detail.rows.every((r: { score: number | null; unscored: string }) =>
      r.score === null && /above the 0\.5 % limit/.test(r.unscored)), "every row is over the 1 % drop limit");
    assert.equal(detail.dataset.consistent, false);
    assert.match(detail.dataset.warning, /not all tested on the same candles/);
    fingerprintOf = () => "same-candles";
  });

  await t.test("a search whose only combination was interrupted by a restart says Interrupted, not 'failed'", async () => {
    const { rows: [carol] } = await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, role) VALUES ('Carol', 'user') RETURNING id");
    const C = carol!.id;
    const created = await post("/api/optimizer/runs", request({ varied: [{ key: "rrRatio", values: [2] }] }), C);
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().run.id;
    const claimed = await (await import("../src/repositories/backtests")).claimNextQueued();
    assert.ok(claimed);
    await pool.query("UPDATE backtests SET heartbeat_at = now() - interval '1 minute' WHERE id = $1", [claimed!.id]);
    assert.deepEqual(await worker.sweepAtStartup(), [claimed!.id]);
    const detail = await get(`/api/optimizer/runs/${id}`, C);
    assert.equal(detail.run.status, "error");
    assert.match(detail.run.error, /^Interrupted: the server or its worker stopped before any setting finished/);
    assert.equal(detail.progress.interrupted, 1);
    assert.equal(detail.progress.failed, 0, "an interruption is not counted as a failure");
    // The account can start again: the interrupted search no longer holds its one running slot.
    const again = await post("/api/optimizer/runs", request({ varied: [{ key: "rrRatio", values: [2] }] }), C);
    assert.equal(again.statusCode, 201, again.body);
    await drain();
  });

  await t.test("the native worker searches stored BTCUSDT candles and agrees across different warm-ups", async () => {
    const { upsertCandles } = await import("../src/repositories/candles");
    const fixture = JSON.parse(readFileSync(resolve(__dirname, "../../frontend/tests/fixtures/binance-btcusdt-4h.json"), "utf8")) as {
      rows: [number, number, number, number, number, number][];
    };
    const step = 4 * 60 * 60 * 1000;
    const candles = fixture.rows.map(([openTime, open, high, low, close, volume]) => ({
      symbol: "BTCUSDT", interval: "4h" as const, openTime, closeTime: openTime + step - 1, open, high, low, close, volume,
    }));
    await pool.query("UPDATE symbols SET price_tick = 0.01, qty_step = 0.00001 WHERE symbol = 'BTCUSDT'");
    await upsertCandles(candles);
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("This test uses stored BTCUSDT candles only"); };
    try {
      const created = await post("/api/optimizer/runs", request({
        strategyKey: "msb_st", timeframe: "4h", startTime: new Date(candles[950]!.openTime).toISOString(),
        endTime: new Date(candles[1500]!.closeTime).toISOString(),
        varied: [{ key: "zigzag_len", values: [15, 20] }], objective: { metric: "netPct", minTrades: 0, ddWeight: 1 },
      }), B);
      assert.equal(created.statusCode, 201, created.body);
      const id = created.json().run.id;
      while (await worker.processNextBacktest(QUIET)) { /* drain */ }
      const detail = await get(`/api/optimizer/runs/${id}`, B);
      assert.equal(detail.progress.done, 2);
      assert.equal(detail.engine.consistent, true);
      assert.equal(detail.dataset.recorded, 2);
      assert.equal(detail.dataset.consistent, true);
      assert.match(detail.dataset.fingerprint, /^[0-9a-f]{64}$/);
      assert.equal(detail.rows[0].rank, 1);
      assert.equal(detail.holdout.backtestId, detail.rows[0].backtestId);
      const { rows } = await pool.query<{ fingerprint: string }>(
        "SELECT result_provenance->'dataset'->>'fingerprint' AS fingerprint FROM backtests WHERE optimization_run_id = $1", [id]);
      assert.notEqual(rows[0]!.fingerprint, rows[1]!.fingerprint, "the full provenance includes the different warm-ups");
    } finally {
      globalThis.fetch = fetchBefore;
    }
  });
});
