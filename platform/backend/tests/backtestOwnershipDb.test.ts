/**
 * RESFIN-01 — a standard account runs its own single backtests.
 *
 * Against a real PostgreSQL (migration 072 gives `backtests` an owner). The
 * worker is the real one with the engine replaced by a stand-in, so a run
 * reaches `done` without reading market data. Checked: the gate lets a
 * standard account reach exactly the own-run routes (parity stays the
 * administrator's); a standard account queues, lists, reads, cancels and
 * deletes its own run; another account (the administrator included) gets 404
 * for it and never sees it listed; saved configs are refused; a search
 * setting's cost bounds and the waiting-run caps are enforced (429, nothing
 * queued); the administrator is not limited.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_backtest_owner`;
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

test("the gate: a standard account reaches its own backtest routes, not parity", async () => {
  const { userMayReach } = await import("../src/security/requestUser");
  for (const [method, path] of [
    ["GET", "/api/backtests"], ["POST", "/api/backtests"], ["GET", "/api/backtests/x"],
    ["GET", "/api/backtests/x/trades"], ["POST", "/api/backtests/x/cancel"], ["DELETE", "/api/backtests/x"],
  ] as const) assert.ok(userMayReach(method, path), `${method} ${path} should be reachable`);
  for (const [method, path] of [
    ["GET", "/api/backtests/x/parity"], ["PATCH", "/api/backtests/x"], ["PUT", "/api/backtests"],
    ["GET", "/api/backtests/x/y"], ["POST", "/api/backtests/x"], ["GET", "/api/backtestsx"],
  ] as const) assert.ok(!userMayReach(method, path), `${method} ${path} must stay admin-only`);
});

test("standard-account backtests: own, private, bounded", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, pool } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const routes = await import("../src/api/routes/backtests");
  const worker = await import("../src/engine/worker");
  after(() => closePool());
  await migrate();

  const app = Fastify({ logger: false });
  // Session gate stand-in: `x-test-user` is that standard account; none is the administrator.
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(routes.backtestRoutes);
  t.after(() => app.close());

  const newUser = async (name: string) => (await pool.query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ($1, 'user') RETURNING id", [name])).rows[0]!.id;
  const alice = await newUser("Alice");
  const bob = await newUser("Bob");

  const DAY = 86_400_000;
  const end = Date.parse("2025-06-01T00:00:00Z");
  const body = (over: Record<string, unknown> = {}) => ({
    strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
    startTime: new Date(end - 30 * DAY).toISOString(), endTime: new Date(end).toISOString(),
    params: { qty_cash: 500, qty_pct_equity: 0 }, ...over,
  });
  const call = (method: "GET" | "POST" | "DELETE", url: string, as?: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}), headers: as ? { "x-test-user": as } : {} });

  const fake = async () => ({
    metrics: { netProfitPct: 1.5, maxDrawdownPct: 1, totalTrades: 3, entries: 3, profitFactor: 1.2 },
    equityCurve: [], trades: [], openTrade: null, engine: "stand-in",
  }) as never;

  let aliceRun = "";
  await t.test("a standard account queues a run; it belongs to that account", async () => {
    const queued = await call("POST", "/api/backtests", alice, body());
    assert.equal(queued.statusCode, 201, queued.body);
    aliceRun = queued.json().id;
    const { rows } = await pool.query("SELECT owner_user_id FROM backtests WHERE id = $1", [aliceRun]);
    assert.equal(rows[0].owner_user_id, alice, "the owner is the session's account");
  });

  await t.test("it runs, and its owner reads it, its trades and its list row", async () => {
    assert.ok(await worker.processNextBacktest(QUIET, fake), "the worker claims the standard account's run");
    const read = await call("GET", `/api/backtests/${aliceRun}`, alice);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().status, "done");
    assert.equal(read.json().metrics.netProfitPct, 1.5);
    assert.equal((await call("GET", `/api/backtests/${aliceRun}/trades`, alice)).statusCode, 200);
    const list = (await call("GET", "/api/backtests", alice)).json() as { id: string }[];
    assert.deepEqual(list.map((r) => r.id), [aliceRun]);
  });

  await t.test("another account, the administrator included, cannot read, cancel or delete it", async () => {
    for (const as of [bob, undefined]) {
      const who = as ? "another standard account" : "the administrator";
      assert.equal((await call("GET", `/api/backtests/${aliceRun}`, as)).statusCode, 404, who);
      assert.equal((await call("GET", `/api/backtests/${aliceRun}/trades`, as)).statusCode, 404, who);
      assert.equal((await call("POST", `/api/backtests/${aliceRun}/cancel`, as, {})).statusCode, 404, who);
      assert.equal((await call("DELETE", `/api/backtests/${aliceRun}`, as)).statusCode, 404, who);
      const list = (await call("GET", "/api/backtests", as)).json() as { id: string }[];
      assert.ok(!list.some((r) => r.id === aliceRun), `${who} does not see it listed`);
    }
    assert.equal((await call("GET", `/api/backtests/${aliceRun}`, alice)).statusCode, 200, "still there for its owner");
  });

  await t.test("the administrator's runs stay the administrator's", async () => {
    const own = await call("POST", "/api/backtests", undefined, body());
    assert.equal(own.statusCode, 201, own.body);
    const legacy = await pool.query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital,
         commission_pct, slippage_ticks, status)
       SELECT strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
              slippage_ticks, 'done' FROM backtests WHERE id = $1 RETURNING id`, [own.json().id]);
    const legacyId = legacy.rows[0]!.id;
    const adminList = ((await call("GET", "/api/backtests")).json() as { id: string }[]).map((r) => r.id);
    assert.ok(adminList.includes(own.json().id) && adminList.includes(legacyId), "own and pre-ownership rows");
    assert.equal((await call("GET", `/api/backtests/${legacyId}`, alice)).statusCode, 404, "a pre-ownership row is the administrator's");
    assert.equal((await call("GET", `/api/backtests/${own.json().id}`, bob)).statusCode, 404);
    assert.ok(!((await call("GET", "/api/backtests", bob)).json() as { id: string }[]).length, "Bob has none");
    await worker.processNextBacktest(QUIET, fake);
  });

  await t.test("a saved config is the administrator's", async () => {
    const r = await call("POST", "/api/backtests", alice, body({ configId: "00000000-0000-4000-8000-0000000000aa" }));
    assert.equal(r.statusCode, 403);
    assert.match(r.json().error, /administrator's/);
  });

  await t.test("a standard account gets a search setting's cost bounds; the administrator does not", async () => {
    const long = body({ timeframe: "1m", startTime: new Date(end - 120 * DAY).toISOString() });
    const refused = await call("POST", "/api/backtests", alice, long);
    assert.equal(refused.statusCode, 400, refused.body);
    assert.match(refused.json().error, /at most 100,000/);
    const fine = body({ timeframe: "1d", startTime: "2018-01-01T00:00:00Z",
      params: { qty_cash: 500, qty_pct_equity: 0, useMaTrend: true, ma1_tf: "1" } });
    const feeds = await call("POST", "/api/backtests", alice, fine);
    assert.equal(feeds.statusCode, 400, feeds.body);
    assert.match(feeds.json().error, /candles across the timeframes .*warm-up included/);
    const before = (await pool.query("SELECT count(*)::int AS n FROM backtests")).rows[0].n;
    const admin = await call("POST", "/api/backtests", undefined, long);
    assert.equal(admin.statusCode, 201, `the administrator is not capped: ${admin.body}`);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM backtests")).rows[0].n, before + 1);
    await call("POST", `/api/backtests/${admin.json().id}/cancel`, undefined, {});
  });

  await t.test("waiting runs are capped per account and across standard accounts", async () => {
    const cap = routes.USER_MAX_ACTIVE_BACKTESTS;
    for (let i = 0; i < cap; i += 1) {
      const r = await call("POST", "/api/backtests", bob, body());
      assert.equal(r.statusCode, 201, `run ${i + 1}: ${r.body}`);
    }
    const count = async (owner: string) => (await pool.query(
      "SELECT count(*)::int AS n FROM backtests WHERE owner_user_id = $1", [owner])).rows[0].n as number;
    const over = await call("POST", "/api/backtests", bob, body());
    assert.equal(over.statusCode, 429);
    assert.match(over.json().error, new RegExp(`already has ${cap} backtests waiting or running`));
    assert.equal(await count(bob), cap, "nothing was queued");
    // Two at once at the edge: the lock lets exactly one through.
    await pool.query("DELETE FROM backtests WHERE id = (SELECT id FROM backtests WHERE owner_user_id = $1 LIMIT 1)", [bob]);
    const race = await Promise.all([call("POST", "/api/backtests", bob, body()), call("POST", "/api/backtests", bob, body())]);
    assert.deepEqual(race.map((r) => r.statusCode).sort(), [201, 429]);
    assert.equal(await count(bob), cap);
    // A finished run frees its place.
    await pool.query("UPDATE backtests SET status = 'done' WHERE id = (SELECT id FROM backtests WHERE owner_user_id = $1 AND status = 'queued' LIMIT 1)", [bob]);
    assert.equal((await call("POST", "/api/backtests", bob, body())).statusCode, 201);

    // Server-wide: fill the remaining room with other standard accounts.
    const room = routes.SERVER_MAX_USER_ACTIVE_BACKTESTS - cap;
    let filled = 0;
    while (filled < room) {
      const someone = await newUser(`Filler ${filled}`);
      for (let i = 0; i < Math.min(cap, room - filled); i += 1) {
        assert.equal((await call("POST", "/api/backtests", someone, body())).statusCode, 201);
      }
      filled += Math.min(cap, room - filled);
    }
    const busy = await call("POST", "/api/backtests", alice, body());
    assert.equal(busy.statusCode, 429);
    assert.match(busy.json().error, /server is busy with other accounts' backtests/);
    const admin = await call("POST", "/api/backtests", undefined, body());
    assert.equal(admin.statusCode, 201, "the administrator is not held by the standard accounts' cap");
  });

  await t.test("review F1: the administrator's run (and an unowned one) is claimed before standard runs, which keep FIFO", async () => {
    // State left by the cap test: 60 standard runs queued, then one admin run queued after them.
    const order = async () => (await pool.query<{ id: string; owner_user_id: string | null }>(
      "SELECT id, owner_user_id FROM backtests WHERE status = 'queued' ORDER BY created_at, id")).rows;
    const queuedBefore = await order();
    const adminRun = queuedBefore.at(-1)!;
    assert.equal(adminRun.owner_user_id, "00000000-0000-4000-8000-000000000001", "the last queued run is the administrator's");
    assert.ok(queuedBefore.length > 60, `${queuedBefore.length} runs waiting`);
    // An unowned (Stress-window-like) row queued after everything.
    const unowned = (await pool.query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital,
         commission_pct, slippage_ticks, status)
       SELECT strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
              slippage_ticks, 'queued' FROM backtests WHERE id = $1 RETURNING id`, [adminRun.id])).rows[0]!.id;
    const claimed: string[] = [];
    const record = async (job: { id: string }) => { claimed.push(job.id); return fake(); };
    for (let i = 0; i < 4; i += 1) await worker.processNextBacktest(QUIET, record as never);
    assert.deepEqual(claimed.slice(0, 2), [adminRun.id, unowned], "admin and unowned first, in their own order");
    const standard = queuedBefore.filter((r) => r.owner_user_id !== null && r.id !== adminRun.id).map((r) => r.id);
    assert.deepEqual(claimed.slice(2), standard.slice(0, 2), "then standard runs, oldest first");
  });

  await t.test("review L1: a run left running by a dead worker does not hold a place under the cap", async () => {
    const carol = await newUser("Carol");
    const cap = routes.USER_MAX_ACTIVE_BACKTESTS;
    await pool.query("DELETE FROM backtests WHERE status IN ('queued', 'running') AND owner_user_id <> $1", [carol]);
    for (let i = 0; i < cap; i += 1) assert.equal((await call("POST", "/api/backtests", carol, body())).statusCode, 201);
    // One of them was claimed by a worker that then died long ago.
    await pool.query(`UPDATE backtests SET status = 'running', started_at = now() - interval '2 hours', heartbeat_at = now() - interval '2 hours'
                       WHERE id = (SELECT id FROM backtests WHERE owner_user_id = $1 LIMIT 1)`, [carol]);
    const r = await call("POST", "/api/backtests", carol, body());
    assert.equal(r.statusCode, 201, `the stale run is swept before counting: ${r.body}`);
  });

  await t.test("OWNER17:CMP-06 recheck R2: on a server that runs research (local), the owner's 20-market batch is accepted while another backtest waits, and again back to back", async () => {
    const mode = await import("../src/compute/executionMode");
    assert.equal(mode.computeExecution(), "local", "this file runs the server as a local install");
    const cap = routes.USER_MAX_ACTIVE_BACKTESTS;
    await pool.query("DELETE FROM backtests WHERE status IN ('queued', 'running')");
    assert.equal((await call("POST", "/api/backtests", undefined, body())).statusCode, 201, "one already waiting");
    for (let batch = 0; batch < 2; batch += 1) {
      for (let i = 0; i < cap; i += 1) {
        const r = await call("POST", "/api/backtests", undefined, body());
        assert.equal(r.statusCode, 201, `batch ${batch + 1}, market ${i + 1}: ${r.body}`);
      }
    }
    // A standard account is still held to its 20 and the shared 60, as at 9ccf338 (asserted above).
  });

  await t.test("deleting the account deletes its runs", async () => {
    await pool.query("DELETE FROM users WHERE id = $1", [alice]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM backtests WHERE id = $1", [aliceRun])).rows[0].n, 0);
  });
});
