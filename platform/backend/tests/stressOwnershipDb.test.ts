/**
 * OWNER17:ACCT-A — a Stress analysis is its starter's, and so is every one of
 * its windows.
 *
 * Two ordinary accounts, the real Stress, Backtest and run-history routes,
 * a real PostgreSQL (own database). The markets are the real Alpaca adapter
 * over in-memory fixtures (`support/sessionMarkets.ts`); nothing reaches a
 * network. Checked, server-side: Ann's analysis and its windows carry Ann's id;
 * Ben cannot list, read, cancel, draw the benchmark of, or open a window of it
 * by any id (404, the same as no such id); a body naming another owner is
 * ignored; a row with no owner is nobody's (the owner account included);
 * windows count against the account's waiting-backtest cap; only Ann deletes
 * her analysis, only once it has ended, and its windows go with it (R20-03).
 *
 * Supersedes: Stress was the administrator's, and its list/get/cancel/benchmark
 * read every analysis whoever started it (stress.ts before ACCT-A).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_stress_owner`;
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

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

test("the gate: every account reaches the Stress routes", async () => {
  const { userMayReach } = await import("../src/security/requestUser");
  for (const [method, path] of [
    ["POST", "/api/stress/windows"], ["POST", "/api/stress/runs"], ["GET", "/api/stress/runs"], ["GET", "/api/stress/runs/x"],
    ["POST", "/api/stress/runs/x/cancel"], ["GET", "/api/stress/runs/x/benchmark"], ["DELETE", "/api/stress/runs/x"],
  ] as const) assert.ok(userMayReach(method, path), `${method} ${path}`);
  for (const [method, path] of [
    ["DELETE", "/api/stress/runs/x/benchmark"], ["DELETE", "/api/stress/runs"], ["PATCH", "/api/stress/runs/x"], ["GET", "/api/stress/runs/x/y"], ["GET", "/api/stressx"],
  ] as const) assert.ok(!userMayReach(method, path), `${method} ${path} is no route`);
});

test("Stress analyses and their windows are each the starter's own", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { backtestRoutesFor, ACCOUNT_MAX_ACTIVE_BACKTESTS } = await import("../src/api/routes/backtests");
  const { stressRoutesFor } = await import("../src/api/routes/stress");
  const { runHistoryRoutes } = await import("../src/api/routes/runHistory");
  const stressRepo = await import("../src/repositories/stress");
  const { ProviderRegistry } = await import("../src/market/registry");
  const { createAlpacaUsEquityAdapter } = await import("../src/market/alpacaEquitiesAdapter");
  const { equityDeps } = await import("./support/sessionMarkets");
  after(() => closePool());
  await migrate();
  const newUser = async (name: string) => (await query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ($1, 'user') RETURNING id", [name])).rows[0]!.id;
  const ann = await newUser("Ann");
  const ben = await newUser("Ben");

  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter(equityDeps()));
  const app = Fastify({ logger: false });
  // Session gate stand-in: `x-test-user` is that ordinary account; none is the built-in owner account.
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(backtestRoutesFor(registry));
  await app.register(stressRoutesFor(registry));
  await app.register(runHistoryRoutes);
  t.after(() => app.close());
  const call = (method: "GET" | "POST" | "DELETE", url: string, as?: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}), headers: as ? { "x-test-user": as } : {} });

  const request = (over: Record<string, unknown> = {}) => ({
    strategyKey: "msb_st", symbol: AAPL, timeframe: "1h", params: { qty_cash: 500 },
    benchmarkSymbol: AAPL, benchmarkInterval: "1h", startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z",
    method: "deepest_drawdown", lengthBars: 14, topN: 2, ...over,
  });

  let analysis = "";
  let windows: string[] = [];
  await t.test("Ann starts one; the analysis and every window carry Ann's id", async () => {
    const created = await call("POST", "/api/stress/runs", ann, request());
    assert.equal(created.statusCode, 201, created.body);
    analysis = created.json().id;
    windows = (created.json().windows as { backtestId: string }[]).map((w) => w.backtestId);
    assert.equal(windows.length, 2);
    const { rows: [run] } = await query<{ owner_user_id: string }>("SELECT owner_user_id FROM stress_runs WHERE id = $1", [analysis]);
    assert.equal(run!.owner_user_id, ann);
    const { rows } = await query<{ owner_user_id: string | null }>("SELECT owner_user_id FROM backtests WHERE stress_run_id = $1", [analysis]);
    assert.deepEqual(rows.map((r) => r.owner_user_id), [ann, ann], "each window inherits the analysis's owner");
    assert.deepEqual((await call("GET", "/api/stress/runs", ann)).json().map((r: { id: string }) => r.id), [analysis]);
    assert.equal((await call("GET", `/api/stress/runs/${analysis}`, ann)).statusCode, 200);
    assert.equal((await call("GET", `/api/stress/runs/${analysis}/benchmark`, ann)).statusCode, 200);
    assert.equal((await call("GET", `/api/backtests/${windows[0]}`, ann)).statusCode, 200);
    assert.equal((await call("GET", `/api/runs/stress/${analysis}`, ann)).statusCode, 200);
  });

  await t.test("Ben cannot list, read, cancel, draw or open a window of it, by any id", async () => {
    assert.deepEqual((await call("GET", "/api/stress/runs", ben)).json(), [], "Ben's list is empty");
    const probes: [string, "GET" | "POST" | "DELETE", string][] = [
      ["read", "GET", `/api/stress/runs/${analysis}`],
      ["cancel", "POST", `/api/stress/runs/${analysis}/cancel`],
      ["benchmark", "GET", `/api/stress/runs/${analysis}/benchmark`],
      ["history reference", "GET", `/api/runs/stress/${analysis}`],
      ...windows.flatMap((w): [string, "GET" | "POST" | "DELETE", string][] => [
        ["window read", "GET", `/api/backtests/${w}`], ["window trades", "GET", `/api/backtests/${w}/trades`],
        ["window cancel", "POST", `/api/backtests/${w}/cancel`], ["window delete", "DELETE", `/api/backtests/${w}`],
        ["window history reference", "GET", `/api/runs/backtest/${w}`],
      ]),
    ];
    for (const [label, method, url] of probes) {
      const res = await call(method, url, ben, method === "POST" ? {} : undefined);
      assert.equal(res.statusCode, 404, `${label}: ${res.body}`);
    }
    assert.ok(!((await call("GET", "/api/runs", ben)).json().runs as { id: string }[]).some((r) => r.id === analysis || windows.includes(r.id)));
    // Nothing changed for Ann: still running, windows still queued.
    const { rows } = await query<{ status: string; cancel: boolean }>(
      "SELECT status, cancel_requested_at IS NOT NULL AS cancel FROM backtests WHERE stress_run_id = $1", [analysis]);
    assert.deepEqual(rows.map((r) => [r.status, r.cancel]), [["queued", false], ["queued", false]]);
  });

  await t.test("a body naming another owner is ignored; the starter is the session's account", async () => {
    const forged = await call("POST", "/api/stress/runs", ben, request({ ownerUserId: ann, owner: ann, userId: ann, topN: 1 }));
    assert.equal(forged.statusCode, 201, forged.body);
    const { rows: [run] } = await query<{ owner_user_id: string }>("SELECT owner_user_id FROM stress_runs WHERE id = $1", [forged.json().id]);
    assert.equal(run!.owner_user_id, ben);
    assert.deepEqual((await call("GET", "/api/stress/runs", ann)).json().map((r: { id: string }) => r.id), [analysis], "Ann's list is unchanged");
    assert.equal((await call("POST", `/api/stress/runs/${forged.json().id}/cancel`, ben, {})).statusCode, 200, "Ben cancels his own");
  });

  await t.test("a row with no owner is nobody's — for the owner account too", async () => {
    const found = (await stressRepo.getStressRun(analysis))!;
    const orphan = await stressRepo.createStressRun({ ...found, configId: null, sourceBacktestId: null,
      benchmarkSymbol: found.discovery.benchmark.symbol, benchmarkInterval: found.discovery.benchmark.interval as never,
      ownerUserId: null } as never);
    for (const as of [ann, ben, undefined]) {
      assert.equal((await call("GET", `/api/stress/runs/${orphan.id}`, as)).statusCode, 404, `${as ?? "owner account"}`);
      assert.equal((await call("POST", `/api/stress/runs/${orphan.id}/cancel`, as, {})).statusCode, 404);
      assert.ok(!((await call("GET", "/api/stress/runs", as)).json() as { id: string }[]).some((r) => r.id === orphan.id));
    }
  });

  await t.test("windows wait under the account's own cap; nothing is queued when over it", async () => {
    // Ben fills his cap but one with ordinary queued runs (rows as the Backtest route writes them).
    const { rows: [src] } = await query<{ id: string }>("SELECT id FROM backtests WHERE stress_run_id = $1 LIMIT 1", [analysis]);
    for (let i = 0; i < ACCOUNT_MAX_ACTIVE_BACKTESTS - 1; i += 1) {
      await query(`INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital,
                     commission_pct, slippage_ticks, status, owner_user_id)
                   SELECT strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
                          slippage_ticks, 'queued', $2 FROM backtests WHERE id = $1`, [src!.id, ben]);
    }
    const before = (await query<{ n: number }>("SELECT count(*)::int AS n FROM stress_runs WHERE owner_user_id = $1", [ben])).rows[0]!.n;
    const over = await call("POST", "/api/stress/runs", ben, request());
    assert.equal(over.statusCode, 429, over.body);
    assert.match(over.json().error, /already has 19 backtests waiting or running \(at most 20, and this adds 2/);
    assert.equal((await query<{ n: number }>("SELECT count(*)::int AS n FROM stress_runs WHERE owner_user_id = $1", [ben])).rows[0]!.n, before);
    // Ann, with only her two windows waiting, is not held by Ben's queue.
    const annAgain = await call("POST", "/api/stress/runs", ann, request({ topN: 1 }));
    assert.equal(annAgain.statusCode, 201, annAgain.body);
  });

  await t.test("R20-03: only the starter deletes an ended analysis, with its windows; a waiting one is refused", async () => {
    const count = async (sql: string, args: unknown[]) => (await query<{ n: number }>(sql, args)).rows[0]!.n;
    const survives = async () => {
      assert.equal(await count("SELECT count(*)::int AS n FROM stress_runs WHERE id = $1", [analysis]), 1);
      assert.equal(await count("SELECT count(*)::int AS n FROM backtests WHERE id = ANY($1::uuid[])", [windows]), 2);
    };
    // Still waiting: refused in words, for Ann; not found, for Ben.
    const waiting = await call("DELETE", `/api/stress/runs/${analysis}`, ann);
    assert.equal(waiting.statusCode, 409, waiting.body);
    assert.match(waiting.json().error, /still running\. Cancel it first/);
    assert.equal((await call("DELETE", `/api/stress/runs/${analysis}`, ben)).statusCode, 404);
    await survives();
    // Ended (cancelled): Ben still cannot, and nothing of Ann's moves.
    assert.equal((await call("POST", `/api/stress/runs/${analysis}/cancel`, ann, {})).statusCode, 200);
    assert.equal((await call("DELETE", `/api/stress/runs/${analysis}`, ben)).statusCode, 404);
    assert.equal((await call("DELETE", "/api/stress/runs/not-a-uuid", ann)).statusCode, 404);
    await survives();
    // A window is still not deleted on its own.
    assert.equal((await call("DELETE", `/api/backtests/${windows[0]}`, ann)).statusCode, 409);
    // Ann deletes the ended analysis; its windows (and their trades) go with it.
    const gone = await call("DELETE", `/api/stress/runs/${analysis}`, ann);
    assert.equal(gone.statusCode, 204, gone.body);
    assert.equal(await count("SELECT count(*)::int AS n FROM stress_runs WHERE id = $1", [analysis]), 0);
    assert.equal(await count("SELECT count(*)::int AS n FROM backtests WHERE id = ANY($1::uuid[])", [windows]), 0);
    assert.equal((await call("GET", `/api/stress/runs/${analysis}`, ann)).statusCode, 404);
    assert.equal((await call("DELETE", `/api/stress/runs/${analysis}`, ann)).statusCode, 404);
    assert.ok(!((await call("GET", "/api/stress/runs", ann)).json() as { id: string }[]).some((r) => r.id === analysis));
    // Ben's own analyses are untouched.
    assert.ok(((await call("GET", "/api/stress/runs", ben)).json() as unknown[]).length > 0);
  });
});
