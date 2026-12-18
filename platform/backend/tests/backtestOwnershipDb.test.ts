/**
 * RESFIN-01 — a standard account runs its own single backtests.
 *
 * Against a real PostgreSQL (migration 072 gives `backtests` an owner). The
 * worker is the real one with the engine replaced by a stand-in, so a run
 * reaches `done` without reading market data. Checked: the gate lets a
 * standard account reach exactly the own-run routes (parity stays the
 * administrator's); a standard account queues, lists, reads, cancels and
 * deletes its own run; another account (the administrator included) gets 404
 * for it and never sees it listed; a saved config is only its owner's; a
 * search setting's cost bounds and the waiting-run caps are enforced (429,
 * nothing queued).
 *
 * OWNER17:ACCT-A superseded policy: the administrator was not limited, a
 * pre-ownership row was the administrator's, saved configs were refused, and
 * the worker claimed the administrator's runs first. Rewritten as: the owner
 * account gets exactly the same bounds, caps and turn as any account; an
 * unowned row is nobody's; a config is its owner's; Stress windows go first by
 * kind and accounts take turns.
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

  await t.test("ACCT-A: the owner account's runs are its own; an unowned row is nobody's", async () => {
    const own = await call("POST", "/api/backtests", undefined, body());
    assert.equal(own.statusCode, 201, own.body);
    const legacy = await pool.query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital,
         commission_pct, slippage_ticks, status)
       SELECT strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
              slippage_ticks, 'done' FROM backtests WHERE id = $1 RETURNING id`, [own.json().id]);
    const legacyId = legacy.rows[0]!.id;
    const adminList = ((await call("GET", "/api/backtests")).json() as { id: string }[]).map((r) => r.id);
    assert.ok(adminList.includes(own.json().id), "its own row");
    // Migration 083 gave every known pre-ownership row its owner; a row with none is nobody's, for every account.
    assert.ok(!adminList.includes(legacyId), "an unowned row is not the administrator's any more");
    for (const as of [alice, undefined]) assert.equal((await call("GET", `/api/backtests/${legacyId}`, as)).statusCode, 404);
    assert.equal((await call("GET", `/api/backtests/${own.json().id}`, bob)).statusCode, 404);
    assert.ok(!((await call("GET", "/api/backtests", bob)).json() as { id: string }[]).length, "Bob has none");
    await pool.query("DELETE FROM backtests WHERE id = $1", [legacyId]);
    await worker.processNextBacktest(QUIET, fake);
  });

  await t.test("ACCT-A: a saved config is its owner's — another account's reads as not found", async () => {
    const strategies = await import("../src/repositories/strategies");
    const strategy = (await strategies.getStrategyByKey("ma_rr_v9"))!;
    const bobs = await strategies.createConfig({ ownerUserId: bob, strategyId: strategy.id, name: "Bob's preset",
      timeframe: "1h", params: { qty_cash: 500, qty_pct_equity: 0 } });
    for (const as of [alice, undefined]) {
      const r = await call("POST", "/api/backtests", as, body({ configId: bobs.id }));
      assert.equal(r.statusCode, 404, r.body);
      assert.equal(r.json().error, "config not found");
    }
    const mine = await call("POST", "/api/backtests", bob, body({ configId: bobs.id }));
    assert.equal(mine.statusCode, 201, mine.body);
    await call("POST", `/api/backtests/${mine.json().id}/cancel`, bob, {});
    assert.equal((await call("POST", "/api/backtests", alice, body({ configId: "00000000-0000-4000-8000-0000000000aa" }))).statusCode, 404);
  });

  // ACCT-A review H1 / recheck N1: a single backtest has its own candle limit (SEARCH_MAX_CANDLES_PER_BACKTEST, by
  // default this machine's heap-and-lanes ceiling, ~1.46M here), not a search setting's 300,000 — the owner's BT-02 run (default ma_rr_v9, 1d, ~985k candles) ran before
  // ACCT-A and runs again, for every account alike.
  await t.test("review H1: a BT-02-sized run is admitted for every account; over the single-run limit is refused in words", async () => {
    const { feedBarCosts } = await import("../src/engine/backtester");
    const { CANDLES_PER_BACKTEST, ceilingsFor, thisMachine } = await import("../src/optimizer/searchLimits");
    assert.equal(CANDLES_PER_BACKTEST, ceilingsFor(thisMachine()).candlesPerBacktest, "unset: the measured ceiling");
    const bt02 = body({ timeframe: "1d", startTime: "2025-07-01T00:00:00Z", endTime: "2026-12-17T00:00:00Z", params: {} });
    const loads = (b: { params: object; timeframe: string; startTime: string; endTime: string }) =>
      (feedBarCosts("ma_rr_v9", b.params as never, "BTCUSDT", b.timeframe as never, Date.parse(b.startTime), Date.parse(b.endTime)) ?? [])
        .reduce((sum, f) => sum + f.bars, 0);
    const bt02Candles = loads(bt02);
    assert.ok(bt02Candles > 900_000 && bt02Candles < 1_100_000, `BT-02 loads ~985k candles: ${bt02Candles}`);
    assert.ok(CANDLES_PER_BACKTEST > bt02Candles, `this machine's ceiling ${CANDLES_PER_BACKTEST} admits BT-02`);
    const tooMuch = body({ timeframe: "1d", startTime: "2018-01-01T00:00:00Z",
      params: { qty_cash: 500, qty_pct_equity: 0, useMaTrend: true, ma1_tf: "1" } });
    assert.ok(loads(tooMuch) > CANDLES_PER_BACKTEST, "the refused case really is over the limit");
    for (const as of [alice, undefined]) {
      const admitted = await call("POST", "/api/backtests", as, bt02);
      assert.equal(admitted.statusCode, 201, `${as ?? "owner account"}: ${admitted.body}`);
      await call("POST", `/api/backtests/${admitted.json().id}/cancel`, as, {});
      const before = (await pool.query("SELECT count(*)::int AS n FROM backtests")).rows[0].n;
      const refused = await call("POST", "/api/backtests", as, tooMuch);
      assert.equal(refused.statusCode, 400, refused.body);
      assert.match(refused.json().error, /^This run would load [\d,]+ candles across the timeframes this strategy reads, warm-up included; a backtest from your account allows at most [\d,]+ \(the limit SEARCH_MAX_CANDLES_PER_BACKTEST set on this server\)\. Choose a shorter period/);
      assert.ok(refused.json().error.includes(CANDLES_PER_BACKTEST.toLocaleString("en-US")));
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM backtests")).rows[0].n, before, "nothing was queued");
    }
  });

  await t.test("waiting runs are capped per account and across every account, the owner account included", async () => {
    const cap = routes.ACCOUNT_MAX_ACTIVE_BACKTESTS;
    for (let i = 0; i < cap; i += 1) {
      const r = await call("POST", "/api/backtests", bob, body());
      assert.equal(r.statusCode, 201, `run ${i + 1}: ${r.body}`);
    }
    const count = async (owner: string) => (await pool.query(
      "SELECT count(*)::int AS n FROM backtests WHERE owner_user_id = $1", [owner])).rows[0].n as number;
    const bobBefore = await count(bob);
    const over = await call("POST", "/api/backtests", bob, body());
    assert.equal(over.statusCode, 429);
    assert.match(over.json().error, new RegExp(`already has ${cap} backtests waiting or running \\(at most ${cap}, the limit SEARCH_MAX_ACTIVE_BACKTESTS set on this server\\)`));
    assert.equal(await count(bob), bobBefore, "nothing was queued");
    // Two at once at the edge: the lock lets exactly one through.
    await pool.query("DELETE FROM backtests WHERE id = (SELECT id FROM backtests WHERE owner_user_id = $1 AND status = 'queued' LIMIT 1)", [bob]);
    const race = await Promise.all([call("POST", "/api/backtests", bob, body()), call("POST", "/api/backtests", bob, body())]);
    assert.deepEqual(race.map((r) => r.statusCode).sort(), [201, 429]);
    // A finished run frees its place.
    await pool.query("UPDATE backtests SET status = 'done' WHERE id = (SELECT id FROM backtests WHERE owner_user_id = $1 AND status = 'queued' LIMIT 1)", [bob]);
    assert.equal((await call("POST", "/api/backtests", bob, body())).statusCode, 201);

    // Server-wide: fill the remaining room with other accounts.
    const room = routes.SERVER_MAX_ACTIVE_BACKTESTS - cap;
    let filled = 0;
    while (filled < room) {
      const someone = await newUser(`Filler ${filled}`);
      for (let i = 0; i < Math.min(cap, room - filled); i += 1) {
        assert.equal((await call("POST", "/api/backtests", someone, body())).statusCode, 201);
      }
      filled += Math.min(cap, room - filled);
    }
    for (const as of [alice, undefined]) {
      const busy = await call("POST", "/api/backtests", as, body());
      assert.equal(busy.statusCode, 429, `${as ?? "the owner account"} is held by the shared cap like any account`);
      assert.match(busy.json().error, /server is busy with other accounts' backtests/);
    }
  });

  await t.test("ACCT-A (supersedes review F1): accounts take turns, each account's Stress window first, each in its own order", async () => {
    await pool.query("DELETE FROM backtests WHERE status IN ('queued', 'running')");
    const ann = await newUser("Ann"), dan = await newUser("Dan");
    const queued: Record<string, string[]> = { ann: [], dan: [] };
    for (let i = 0; i < 3; i += 1) queued.ann!.push((await call("POST", "/api/backtests", ann, body())).json().id);
    for (let i = 0; i < 2; i += 1) queued.dan!.push((await call("POST", "/api/backtests", dan, body())).json().id);
    // A Stress window of Dan's analysis, queued after everything.
    const stressRepo = await import("../src/repositories/stress");
    const { rows: [src] } = await pool.query<{ strategy_id: number }>("SELECT strategy_id FROM backtests WHERE id = $1", [queued.dan![0]]);
    const analysis = await stressRepo.createStressRun({
      strategyId: src!.strategy_id, configId: null, sourceBacktestId: null, symbol: "BTCUSDT", timeframe: "1h",
      params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, benchmarkSymbol: "BTCUSDT",
      benchmarkInterval: "1d", discovery: {} as never, windows: [], ownerUserId: dan,
    });
    const window = (await pool.query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital,
         commission_pct, slippage_ticks, status, stress_run_id, owner_user_id)
       SELECT strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
              slippage_ticks, 'queued', $2, $3 FROM backtests WHERE id = $1 RETURNING id`, [queued.dan![0], analysis.id, dan])).rows[0]!.id;
    const claimed: string[] = [];
    const record = async (job: { id: string }) => { claimed.push(job.id); return fake(); };
    for (let i = 0; i < 6; i += 1) await worker.processNextBacktest(QUIET, record as never);
    const [a1, a2, a3] = queued.ann!, [d1, d2] = queued.dan!;
    // Plain FIFO would be a1 a2 a3 d1 d2: Ann's whole queue before Dan's first. Dan's window goes first within Dan's turn.
    assert.deepEqual(claimed, [window, a1, d1, a2, d2, a3], "the accounts in turn; Dan's window leads Dan's turn");
  });

  await t.test("review M2: one account's many Stress windows cannot keep another account's backtest waiting", async () => {
    await pool.query("DELETE FROM backtests WHERE status IN ('queued', 'running')");
    const eve = await newUser("Eve"), fay = await newUser("Fay");
    const stressRepo = await import("../src/repositories/stress");
    const fayRun = (await call("POST", "/api/backtests", fay, body())).json().id as string;
    const { rows: [src] } = await pool.query<{ strategy_id: number }>("SELECT strategy_id FROM backtests WHERE id = $1", [fayRun]);
    const eveWindows: string[] = [];
    // Eve keeps submitting analyses: three of six windows each (18 waiting), all queued after Fay's run and before it is claimed.
    for (let a = 0; a < 3; a += 1) {
      const analysis = await stressRepo.createStressRun({
        strategyId: src!.strategy_id, configId: null, sourceBacktestId: null, symbol: "BTCUSDT", timeframe: "1h",
        params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, benchmarkSymbol: "BTCUSDT",
        benchmarkInterval: "1d", discovery: {} as never, windows: [], ownerUserId: eve,
      });
      for (let w = 0; w < 6; w += 1) {
        eveWindows.push((await pool.query<{ id: string }>(
          `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital,
             commission_pct, slippage_ticks, status, stress_run_id, owner_user_id)
           SELECT strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
                  slippage_ticks, 'queued', $2, $3 FROM backtests WHERE id = $1 RETURNING id`, [fayRun, analysis.id, eve])).rows[0]!.id);
      }
    }
    const claimed: string[] = [];
    const record = async (job: { id: string }) => { claimed.push(job.id); return fake(); };
    for (let i = 0; i < 3; i += 1) await worker.processNextBacktest(QUIET, record as never);
    assert.ok(claimed.slice(0, 2).includes(fayRun), `Fay's run is claimed within the first two, not after Eve's 18 windows: ${claimed.indexOf(fayRun)}`);
    assert.ok(claimed.filter((id) => eveWindows.includes(id)).length >= 1, "Eve's windows still run in her turns");
  });

  await t.test("review L1: a run left running by a dead worker does not hold a place under the cap", async () => {
    const carol = await newUser("Carol");
    const cap = routes.ACCOUNT_MAX_ACTIVE_BACKTESTS;
    await pool.query("DELETE FROM backtests WHERE status IN ('queued', 'running') AND owner_user_id <> $1", [carol]);
    for (let i = 0; i < cap; i += 1) assert.equal((await call("POST", "/api/backtests", carol, body())).statusCode, 201);
    // One of them was claimed by a worker that then died long ago.
    await pool.query(`UPDATE backtests SET status = 'running', started_at = now() - interval '2 hours', heartbeat_at = now() - interval '2 hours'
                       WHERE id = (SELECT id FROM backtests WHERE owner_user_id = $1 LIMIT 1)`, [carol]);
    const r = await call("POST", "/api/backtests", carol, body());
    assert.equal(r.statusCode, 201, `the stale run is swept before counting: ${r.body}`);
  });

  await t.test("ACCT-A (supersedes CMP-06 recheck R2's owner exemption): on a local server the owner account has the same 20 waiting as any account", async () => {
    const mode = await import("../src/compute/executionMode");
    assert.equal(mode.computeExecution(), "local", "this file runs the server as a local install");
    const cap = routes.ACCOUNT_MAX_ACTIVE_BACKTESTS;
    await pool.query("DELETE FROM backtests WHERE status IN ('queued', 'running')");
    for (let i = 0; i < cap; i += 1) {
      const r = await call("POST", "/api/backtests", undefined, body());
      assert.equal(r.statusCode, 201, `market ${i + 1}: ${r.body}`);
    }
    const over = await call("POST", "/api/backtests", undefined, body());
    assert.equal(over.statusCode, 429, over.body);
    assert.match(over.json().error, new RegExp(`already has ${cap} backtests waiting or running`));
  });

  await t.test("deleting the account deletes its runs", async () => {
    await pool.query("DELETE FROM users WHERE id = $1", [alice]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM backtests WHERE id = $1", [aliceRun])).rows[0].n, 0);
  });
});
