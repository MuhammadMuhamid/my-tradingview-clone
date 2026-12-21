/**
 * R25 perf: `GET /api/backtests?view=summary` — the run list without equity
 * curves. Measured on the preview: 17 runs listed as 1.49 MB of JSON, 1.38 MB
 * of it equity curves the Research/Stress lists never draw, re-read every 2.5 s
 * while a run is pending. The summary must be the SAME rows — same ids, order,
 * ownership, metrics and every other field — with only `equityCurve` null; the
 * default list and the single-run read keep the curve.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_backtest_summary`;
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

test("the summary list is the same rows without equity curves; the full list and one run keep them", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, pool } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const routes = await import("../src/api/routes/backtests");
  after(() => closePool());
  await migrate();

  const app = Fastify({ logger: false });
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
  const strategy = (await pool.query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'")).rows[0]!.id;

  const curve = Array.from({ length: 500 }, (_, i) => ({ t: 1_735_689_600_000 + i * 3_600_000, equity: 10_000 + i, drawdownPct: 0 }));
  const insert = async (owner: string, symbol: string, createdAt: string) => (await pool.query<{ id: string }>(
    `INSERT INTO backtests (owner_user_id, strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital,
       commission_pct, slippage_ticks, status, metrics, equity_curve, created_at, finished_at)
     VALUES ($1, $2, $3, '1h', '2025-01-01', '2025-02-01', '{"qty_cash":500}', 10000, 0.1, 0, 'done',
       '{"netProfitPct":1.5,"totalTrades":3}', $4, $5, $5) RETURNING id`,
    [owner, strategy, symbol, JSON.stringify(curve), createdAt])).rows[0]!.id;
  const a1 = await insert(alice, "BTCUSDT", "2025-03-01T00:00:00Z");
  const a2 = await insert(alice, "ETHUSDT", "2025-03-02T00:00:00Z");
  await insert(bob, "BTCUSDT", "2025-03-03T00:00:00Z");

  const get = (url: string, as?: string) => app.inject({ method: "GET", url, headers: as ? { "x-test-user": as } : {} });
  type Row = Record<string, unknown> & { id: string; equityCurve: unknown };

  const full = (await get("/api/backtests", alice)).json() as Row[];
  const summary = (await get("/api/backtests?view=summary", alice)).json() as Row[];
  assert.deepEqual(full.map((r) => r.id), [a2, a1], "the owner's rows, newest first");
  assert.deepEqual(summary.map((r) => r.id), [a2, a1], "the same rows in the same order — no other account's");
  for (const r of full) assert.equal((r.equityCurve as unknown[]).length, 500, "the default list keeps the curve");
  for (const [i, r] of summary.entries()) {
    assert.equal(r.equityCurve, null, "the summary drops only the curve");
    const { equityCurve: _a, ...rest } = r;
    const { equityCurve: _b, ...fullRest } = full[i]!;
    assert.deepEqual(rest, fullRest, "every other field is identical");
  }
  assert.ok(JSON.stringify(summary).length * 5 < JSON.stringify(full).length, "and the payload is a fraction of the full one");

  const bySymbol = (await get("/api/backtests?view=summary&symbol=btcusdt", alice)).json() as Row[];
  assert.deepEqual(bySymbol.map((r) => r.id), [a1], "symbol filter still applies");
  const one = (await get(`/api/backtests/${a1}`, alice)).json() as Row;
  assert.equal((one.equityCurve as unknown[]).length, 500, "one run's read keeps its curve");
  assert.equal(((await get("/api/backtests?view=summary", bob)).json() as Row[]).length, 1, "Bob sees only his own");
});
