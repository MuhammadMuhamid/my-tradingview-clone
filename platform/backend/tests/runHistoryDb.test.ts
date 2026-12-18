/**
 * OWNER17:CMP-07 — one owned run identity and history.
 *
 * Against a real PostgreSQL (its own database). Runs are made the way their
 * routes store them (rows in `backtests`, `optimization_runs`, `stress_runs`);
 * the worker is the real one with the engine replaced by a stand-in, so a run
 * ends without reading market data. Checked: the history lists every kind the
 * account owns with its exact market, timeframe, dates and strategy/script,
 * and nothing of another account's (404 by reference); paging; a reference
 * read again later (a reload, another device) names the same run as the page
 * it reopens; a late, duplicate or cancelled in-process write cannot replace
 * a newer state; completed settings of an interrupted search are kept.
 * (The computers' path — late, duplicate and cancelled results — is proven
 * in computeDevicesDb.test.ts, CMP-06, and re-run with this ticket.)
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_run_history`;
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

interface Item {
  ref: { kind: string; id: string }; kind: string; id: string; symbol: string | null; timeframe: string | null;
  startTime: string | null; endTime: string | null; state: string; where: string | null; device: string | null;
  strategy: { name: string | null; key: string | null } | null; script: { id: string | null; name: string | null } | null;
  progress: { done: number | null; finished: number | null; total: number | null } | null; createdAt: string; updatedAt: string;
}

test("the gate: every account reaches its own run history, read-only", async () => {
  const { userMayReach } = await import("../src/security/requestUser");
  for (const path of ["/api/runs", "/api/runs/backtest/x", "/api/runs/search/x", "/api/runs/stress/x", "/api/runs/recipe/x"]) {
    assert.ok(userMayReach("GET", path), path);
  }
  for (const [method, path] of [["POST", "/api/runs"], ["DELETE", "/api/runs/backtest/x"], ["GET", "/api/runs/other/x"],
    ["GET", "/api/runs/backtest/x/y"], ["GET", "/api/runsx"]] as const) {
    assert.ok(!userMayReach(method, path), `${method} ${path}`);
  }
});

test("run history: owned, every kind, exact market, reopenable; late writes refused", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  // No Research service in this test: a closed loopback port, so a recipe read fails at once.
  const closed = http.createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const port = (closed.address() as { port: number }).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const previousUrl = process.env.RESEARCH_CONTROLLER_URL;
  process.env.RESEARCH_CONTROLLER_URL = `http://127.0.0.1:${port}`;
  after(() => { if (previousUrl === undefined) delete process.env.RESEARCH_CONTROLLER_URL; else process.env.RESEARCH_CONTROLLER_URL = previousUrl; });

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { backtestRoutes } = await import("../src/api/routes/backtests");
  const { optimizerRunRoutes } = await import("../src/api/routes/optimizerRuns");
  const { stressRoutes } = await import("../src/api/routes/stress");
  const { runHistoryRoutes } = await import("../src/api/routes/runHistory");
  const repo = await import("../src/repositories/backtests");
  const stressRepo = await import("../src/repositories/stress");
  const worker = await import("../src/engine/worker");
  const { ADMIN_USER_ID } = await import("../src/repositories/users");
  after(() => closePool());
  await migrate();

  const app = Fastify({ logger: false });
  // Session gate stand-in: `x-test-user` is that standard account; none is the administrator (unauthenticated instance).
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(backtestRoutes);
  await app.register(optimizerRunRoutes);
  await app.register(stressRoutes);
  await app.register(runHistoryRoutes);
  t.after(() => app.close());

  const newUser = async (name: string) => (await query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ($1, 'user') RETURNING id", [name])).rows[0]!.id;
  const alice = await newUser("Alice");
  const bob = await newUser("Bob");
  const as = (user: string | null, url: string) =>
    app.inject({ method: "GET", url, headers: user ? { "x-test-user": user } : {} });
  const history = async (user: string | null, qs = "") => {
    const res = await as(user, `/api/runs${qs}`);
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { runs: Item[]; next: string | null; recipesNote: string | null };
  };

  const { rows: [strategy] } = await query<{ id: number; name: string }>("SELECT id, name FROM strategies WHERE key = 'ma_rr_v9'");
  const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
  const backtest = async (owner: string | null, symbol: string, timeframe = "1h") => {
    const run = await repo.createBacktest({
      strategyId: strategy!.id, symbol, timeframe: timeframe as "1h",
      startTime: Date.parse("2025-01-01T00:00:00Z"), endTime: Date.parse("2025-02-01T00:00:00Z"),
      params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
    });
    if (owner) await query("UPDATE backtests SET owner_user_id = $2 WHERE id = $1", [run.id, owner]);
    return run.id;
  };
  const SEARCH_COLUMNS = `strategy_id, symbol, timeframe, start_time, end_time, base_params, varied, objective, budget, grid_size,
    total, sampled, initial_capital, commission_pct, slippage_ticks, holdout_fraction, owner_user_id, status,
    pine_script_id, pine_revision, pine_name, pine_source, pine_inputs, pine_settings`;
  const search = async (owner: string, o: { symbol: string; timeframe: string; status: string; total: number;
    pine?: { id: string; name: string } }) => (await query<{ id: string }>(
    `INSERT INTO optimization_runs (${SEARCH_COLUMNS})
     VALUES ($1, $2, $3, '2025-03-01', '2025-04-01', '{}', '[]', '{"metric":"score"}', $4::int, $4::int, $4::int, false, 1000, 0.1, 2, 0.2, $5, $6,
             $7, $8, $9, $10, $11, $12) RETURNING id`,
    [o.pine ? null : strategy!.id, o.symbol, o.timeframe, o.total, owner, o.status,
      o.pine?.id ?? null, o.pine ? 1 : null, o.pine?.name ?? null, o.pine ? "//@version=5\nstrategy('x')" : null,
      o.pine ? "[]" : null, o.pine ? "{}" : null])).rows[0]!.id;
  const child = async (searchId: string, ordinal: number, status: string, extra = "") => (await query<{ id: string }>(
    `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, status, optimization_run_id, optimization_ordinal,
                            started_at, heartbeat_at, finished_at ${extra ? ", result_provenance" : ""})
     SELECT strategy_id, symbol, timeframe, start_time, end_time, '{}', $2, id, $3,
            now(), now(), CASE WHEN $2 IN ('done', 'error') THEN now() END ${extra ? ", $4::jsonb" : ""}
       FROM optimization_runs WHERE id = $1 RETURNING id`,
    extra ? [searchId, status, ordinal, extra] : [searchId, status, ordinal])).rows[0]!.id;

  // Alice: a backtest on an exact Coinbase market, a native search on ETH (one setting here, one on her computer), a Pine search.
  const aliceBacktest = await backtest(alice, COINBASE);
  const aliceSearch = await search(alice, { symbol: "ETHUSDT", timeframe: "15m", status: "done", total: 2 });
  await child(aliceSearch, 1, "done");
  await child(aliceSearch, 2, "done", JSON.stringify({ computedOn: { where: "device", deviceName: "Ada Mac" } }));
  const { rows: [script] } = await query<{ id: string }>(
    "INSERT INTO pine_scripts (name, source, kind, user_id) VALUES ('My RSI', 'x', 'strategy', $1) RETURNING id", [alice]);
  const alicePine = await search(alice, { symbol: "SOLUSDT", timeframe: "1h", status: "done", total: 1, pine: { id: script!.id, name: "My RSI" } });
  // Bob: one backtest. The administrator: a Stress analysis it started, and one from before ownership.
  const bobBacktest = await backtest(bob, "BTCUSDT", "4h");
  const stress = (owner: string | null) => stressRepo.createStressRun({
    strategyId: strategy!.id, configId: null, sourceBacktestId: null, symbol: "SOLUSDT", timeframe: "1h", params: {},
    initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, benchmarkSymbol: "BTCUSDT", benchmarkInterval: "1d",
    discovery: { searched: { startMs: Date.parse("2024-01-01T00:00:00Z"), endMs: Date.parse("2025-01-01T00:00:00Z"), bars: 366 } } as never,
    windows: [], ownerUserId: owner,
  });
  const adminStress = (await stress(ADMIN_USER_ID)).id;
  const legacyStress = (await stress(null)).id;

  await t.test("an account's history lists every kind it owns, newest first, with the exact market and config", async () => {
    const { runs } = await history(alice);
    assert.deepEqual(runs.map((r) => `${r.kind}:${r.id}`), [`search:${alicePine}`, `search:${aliceSearch}`, `backtest:${aliceBacktest}`]);
    const [pine, native, bt] = runs;
    assert.deepEqual([bt!.symbol, bt!.timeframe, bt!.startTime, bt!.endTime, bt!.state, bt!.strategy?.name, bt!.where],
      [COINBASE, "1h", "2025-01-01T00:00:00.000Z", "2025-02-01T00:00:00.000Z", "waiting", strategy!.name, null],
      "the canonical market id is kept exactly, never another market's");
    assert.deepEqual([native!.symbol, native!.timeframe, native!.state, native!.progress, native!.where, native!.device],
      ["ETHUSDT", "15m", "done", { done: 2, finished: 2, total: 2 }, "both", "Ada Mac"]);
    assert.deepEqual([pine!.symbol, pine!.strategy, pine!.script], ["SOLUSDT", null, { id: script!.id, name: "My RSI" }]);
    assert.ok(runs.every((r) => r.ref.kind === r.kind && r.ref.id === r.id && Date.parse(r.updatedAt) >= Date.parse(r.createdAt)));
  });

  await t.test("another account's runs are never listed and every reference to them is not found", async () => {
    const { runs } = await history(bob);
    assert.deepEqual(runs.map((r) => r.id), [bobBacktest]);
    for (const url of [`/api/runs/backtest/${aliceBacktest}`, `/api/runs/search/${aliceSearch}`, `/api/runs/search/${alicePine}`,
      `/api/runs/stress/${adminStress}`, `/api/runs/backtest/${aliceSearch}`, "/api/runs/backtest/not-a-uuid", "/api/runs/other/x"]) {
      assert.equal((await as(bob, url)).statusCode, 404, url);
    }
    // The administrator sees neither account's runs: ownership, not a tier.
    const admin = await history(null);
    assert.ok(!admin.runs.some((r) => [aliceBacktest, aliceSearch, alicePine, bobBacktest].includes(r.id)));
    assert.equal((await as(null, `/api/runs/backtest/${aliceBacktest}`)).statusCode, 404);
  });

  // OWNER17:ACCT-A superseded policy: Stress and recipes were listed only to the administrator, and an ownerless
  // row was the administrator's. New regressions: every account lists its OWN analyses and recipe runs, never
  // another's; a row with no owner is nobody's, for every account.
  await t.test("ACCT-A: Stress analyses are listed to their owner only, with the period they searched", async () => {
    const admin = await history(null);
    const stressRows = admin.runs.filter((r) => r.kind === "stress");
    assert.deepEqual(stressRows.map((r) => r.id), [adminStress], "its own; an ownerless one is nobody's");
    assert.deepEqual([stressRows[0]!.symbol, stressRows[0]!.timeframe, stressRows[0]!.startTime, stressRows[0]!.state],
      ["SOLUSDT", "1h", "2024-01-01T00:00:00.000Z", "waiting"]);
    assert.equal(admin.recipesNote, null, "no recipe run listed, so nothing to say about the Research service");
    const aliceStress = (await stress(alice)).id;
    const aliceRows = (await history(alice)).runs.filter((r) => r.kind === "stress").map((r) => r.id);
    assert.deepEqual(aliceRows, [aliceStress], "an ordinary account lists its own analysis, and only that");
    assert.ok(!(await history(bob)).runs.some((r) => r.kind === "stress"), "Bob sees none of Alice's or the owner's");
    for (const [user, id] of [[alice, adminStress], [bob, aliceStress], [null, aliceStress], [alice, legacyStress], [null, legacyStress]] as const) {
      assert.equal((await as(user, `/api/runs/stress/${id}`)).statusCode, 404, `${user ?? "owner"} → ${id}`);
    }
    assert.equal((await as(alice, `/api/runs/stress/${aliceStress}`)).statusCode, 200);
    await query("DELETE FROM stress_runs WHERE id = $1", [aliceStress]);

    await query(`INSERT INTO research_recipe_runs (run_id, owner_user_id, tree_id, kind, symbols)
                 VALUES ('bt-20261218T090000Z-0123456789ab', $1, 'optimizer1y15m', 'search', '["SOLUSDT"]')`, [ADMIN_USER_ID]);
    const withRecipe = await history(null);
    assert.match(withRecipe.recipesNote ?? "", /could not be read/, "the Research service being down is said, not hidden");
    const recipe = withRecipe.runs.find((r) => r.kind === "recipe");
    assert.equal(recipe?.state, "unknown", "listed, with its state unknown rather than guessed");
    assert.ok(!(await history(alice)).runs.some((r) => r.kind === "recipe"), "another account's recipe run is not listed");
    assert.equal((await as(alice, "/api/runs/recipe/bt-20261218T090000Z-0123456789ab")).statusCode, 404);
    const { rows: [owner] } = await query<{ owner_user_id: string | null }>("SELECT owner_user_id FROM stress_runs WHERE id = $1", [adminStress]);
    assert.equal(owner?.owner_user_id, ADMIN_USER_ID, "the starter is recorded (migration 078)");
  });

  await t.test("ACCT-A (supersedes review L7's administrator rule): a run with no owner is nobody's, for every account", async () => {
    const legacyBacktest = await backtest(null, "XRPUSDT");
    const { rows: [legacySearch] } = await query<{ id: string }>(
      `INSERT INTO optimization_runs (${SEARCH_COLUMNS})
       VALUES ($1, 'XRPUSDT', '1h', '2025-03-01', '2025-04-01', '{}', '[]', '{"metric":"score"}', 1, 1, 1, false, 1000, 0.1, 2, 0.2,
               NULL, 'done', NULL, NULL, NULL, NULL, NULL, NULL) RETURNING id`, [strategy!.id]);
    for (const user of [alice, bob, null]) {
      const ids = (await history(user)).runs.map((r) => r.id);
      assert.ok(!ids.includes(legacyBacktest) && !ids.includes(legacySearch!.id), "not listed");
      assert.equal((await as(user, `/api/runs/backtest/${legacyBacktest}`)).statusCode, 404);
      assert.equal((await as(user, `/api/runs/search/${legacySearch!.id}`)).statusCode, 404);
    }
    await query("DELETE FROM backtests WHERE id = $1", [legacyBacktest]);
    await query("DELETE FROM optimization_runs WHERE id = $1", [legacySearch!.id]);
  });

  await t.test("paging walks every run once; a bad cursor or size is refused", async () => {
    const all = (await history(alice)).runs.map((r) => r.id);
    const seen: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const page = await history(alice, `?limit=1${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`);
      seen.push(...page.runs.map((r) => r.id));
      cursor = page.next;
      assert.ok(seen.length <= all.length, "the walk ends");
    }
    assert.deepEqual(seen, all);
    for (const qs of ["?limit=0", "?limit=101", "?limit=x", "?before=nope", "?before=1_x;drop"]) {
      assert.equal((await as(alice, `/api/runs${qs}`)).statusCode, 400, qs);
    }
  });

  await t.test("a reference read again later names the same run as the page it reopens (reload, another device)", async () => {
    const bt = (await as(alice, `/api/runs/backtest/${aliceBacktest}`)).json().run as Item;
    const page = (await as(alice, `/api/backtests/${aliceBacktest}`)).json() as { symbol: string; timeframe: string };
    assert.deepEqual([bt.symbol, bt.timeframe], [page.symbol, page.timeframe]);
    const s = (await as(alice, `/api/runs/search/${aliceSearch}`)).json().run as Item;
    const opened = (await as(alice, `/api/optimizer/runs/${aliceSearch}`)).json() as { run: { symbol: string; timeframe: string; id: string } };
    assert.deepEqual([s.symbol, s.timeframe, s.id], [opened.run.symbol, opened.run.timeframe, opened.run.id]);
  });

  await t.test("states are said in one vocabulary: waiting, cancelled, interrupted, running on a computer", async () => {
    const queued = await backtest(alice, "SOLUSDT");
    assert.equal((await as(alice, `/api/runs/backtest/${queued}`)).json().run.state, "waiting");
    await app.inject({ method: "POST", url: `/api/backtests/${queued}/cancel`, headers: { "x-test-user": alice } });
    assert.equal((await as(alice, `/api/runs/backtest/${queued}`)).json().run.state, "cancelled");
    const lost = await backtest(alice, "SOLUSDT");
    await query("UPDATE backtests SET status = 'running', started_at = now() - interval '2 hours' WHERE id = $1", [lost]);
    assert.equal((await as(alice, `/api/runs/backtest/${lost}`)).json().run.state, "interrupted", "a read sweeps a dead worker's run");
  });

  await t.test("an interrupted search keeps its completed settings and says what finished", async () => {
    const s = await search(alice, { symbol: "ADAUSDT", timeframe: "1h", status: "running", total: 3 });
    await child(s, 1, "done");
    const stuck = await child(s, 2, "running");
    await child(s, 3, "running");
    await query("UPDATE backtests SET heartbeat_at = now() - interval '11 minutes' WHERE optimization_run_id = $1 AND status = 'running'", [s]);
    const run = (await as(alice, `/api/runs/search/${s}`)).json().run as Item;
    assert.deepEqual([run.state, run.progress], ["done", { done: 1, finished: 3, total: 3 }], "settled from its children; the finished setting is kept");
    const { rows: [kept] } = await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests WHERE optimization_run_id = $1 AND status = 'done'", [s]);
    assert.equal(kept!.n, 1);
    assert.equal((await query<{ end_reason: string }>("SELECT end_reason FROM backtests WHERE id = $1", [stuck])).rows[0]!.end_reason, "interrupted");
  });

  // ── in-process writes: a late, duplicate or cancelled write never replaces a newer state ──
  const output = {
    metrics: { totalTrades: 1, netProfitPct: 5 }, equityCurve: [], openTrade: null, engine: "test-engine",
    trades: [{ tradeNo: 1, direction: "long", entryTime: Date.parse("2025-01-02T00:00:00Z"), entryPrice: 1, exitTime: null,
      exitPrice: null, qty: 1, pnl: null, pnlPct: null, exitReason: null, runUpPct: null, drawdownPct: null, cumProfit: null }],
  } as unknown as Awaited<ReturnType<typeof import("../src/engine/backtester").executeBacktest>>;
  const clearQueue = () => query("UPDATE backtests SET status = 'done' WHERE status IN ('queued', 'running')");
  const row = async (id: string) => (await query<{ status: string; end_reason: string | null; metrics: unknown; error: string | null; trades: number }>(
    `SELECT status, end_reason, metrics, error, (SELECT count(*)::int FROM backtest_trades WHERE backtest_id = b.id) AS trades
       FROM backtests b WHERE id = $1`, [id])).rows[0]!;

  await t.test("a result arriving after one of the account's computers took the run over is not written", async () => {
    await clearQueue();
    const id = await backtest(alice, "SOLUSDT");
    await worker.processNextBacktest(QUIET, async () => {
      // Meanwhile: the run went back to the queue and a computer claimed it (a new attempt).
      await query("UPDATE backtests SET status = 'running', compute_attempt_id = gen_random_uuid(), compute_attempts = 1 WHERE id = $1", [id]);
      return output;
    });
    const r = await row(id);
    assert.deepEqual([r.status, r.metrics, r.trades], ["running", null, 0], "the computer's attempt still holds it");
  });

  await t.test("a result arriving after the run was cancelled is not written; the cancel stands", async () => {
    await clearQueue();
    const id = await backtest(alice, "SOLUSDT");
    await worker.processNextBacktest(QUIET, async () => {
      await query(`UPDATE backtests SET status = 'error', end_reason = 'cancelled', error = 'Cancelled', cancel_requested_at = now(),
                     finished_at = now() WHERE id = $1`, [id]);
      return output;
    });
    const r = await row(id);
    assert.deepEqual([r.status, r.end_reason, r.metrics, r.trades], ["error", "cancelled", null, 0]);
    // The race the heartbeat cannot see: a cancel asked for between the last beat and the write.
    const raced = await backtest(alice, "SOLUSDT");
    await query("UPDATE backtests SET status = 'running', started_at = now(), heartbeat_at = now(), cancel_requested_at = now() WHERE id = $1", [raced]);
    assert.equal(await worker.finishInProcess(raced, output), "cancelled");
    const c = await row(raced);
    assert.deepEqual([c.status, c.end_reason, c.metrics, c.trades], ["error", "cancelled", null, 0], "a cancel promises nothing is saved");
  });

  await t.test("a late failure never turns a finished run into an error; a second write is refused", async () => {
    await clearQueue();
    const id = await backtest(alice, "SOLUSDT");
    await worker.processNextBacktest(QUIET, async () => {
      // Meanwhile another writer finished it (e.g. a duplicate claim's result).
      await query(`UPDATE backtests SET status = 'done', metrics = '{"totalTrades":7}', finished_at = now() WHERE id = $1`, [id]);
      throw new Error("late engine failure");
    });
    const r = await row(id);
    assert.deepEqual([r.status, r.metrics, r.error], ["done", { totalTrades: 7 }, null]);
    assert.equal(await worker.finishInProcess(id, output), "superseded", "a duplicate result on a finished run is refused");
    assert.deepEqual((await row(id)).metrics, { totalTrades: 7 });
    const requeued = await backtest(alice, "SOLUSDT");
    assert.equal(await worker.finishInProcess(requeued, output), "superseded", "a queued (requeued) run is not this lane's");
    assert.equal((await row(requeued)).status, "queued");
  });

  await t.test("a run swept as interrupted that does finish keeps its real result (completed work kept)", async () => {
    await clearQueue();
    const id = await backtest(alice, "SOLUSDT");
    await worker.processNextBacktest(QUIET, async () => {
      await query("UPDATE backtests SET status = 'error', end_reason = 'interrupted', error = 'Interrupted' WHERE id = $1", [id]);
      return output;
    });
    const r = await row(id);
    assert.deepEqual([r.status, r.end_reason, r.error, r.trades], ["done", null, null, 1]);
    assert.equal((await as(alice, `/api/runs/backtest/${id}`)).json().run.where, "server");
  });
});
