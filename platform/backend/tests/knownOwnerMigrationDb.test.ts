/**
 * OWNER17:ACCT-A — migration 083 on a database seeded with legacy rows.
 *
 * Against a real PostgreSQL (own database). Every migration up to 082 runs,
 * NULL-owner rows are written the way the code before ACCT-A wrote them, then
 * 083 runs. Checked: known owner records (stress runs, ordinary backtests,
 * searches, Research-app recipe runs, strategy configs) go to the owner
 * account; Stress windows inherit their analysis's owner; a search's settings
 * keep NULL (judged by their search); a deleted account's recipe run stays
 * nobody's; rows that already had an owner are untouched; every change is in
 * `owner_assignments`; a second run changes nothing; the documented down path
 * restores exactly the pre-083 owners; and through the routes the owner account
 * now reads its records while another account does not.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_known_owner`;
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

const FILE = "083_known_owner_records.sql";
const OWNER = "00000000-0000-4000-8000-000000000001";

test("migration 083 assigns known owner records, audited and reversible", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  after(() => closePool());
  // Everything up to 082: 083 is marked applied first, so the runner skips it this time.
  await query("CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  await query("INSERT INTO schema_migrations (filename) VALUES ($1)", [FILE]);
  await migrate();
  const { rows: [has] } = await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'strategy_configs' AND column_name = 'owner_user_id'");
  assert.equal(has!.n, 0, "the database is at 082");

  // ── legacy rows, as the code before ACCT-A stored them ─────────────────────
  const { rows: [user] } = await query<{ id: string }>("INSERT INTO users (display_name, role) VALUES ('Ann', 'user') RETURNING id");
  const ann = user!.id;
  const { rows: [s] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
  const bt = async (extra: Record<string, unknown> = {}) => {
    const cols = Object.keys(extra);
    return (await query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
         slippage_ticks, status${cols.map((c) => `, ${c}`).join("")})
       VALUES ($1, 'BTCUSDT', '1h', '2025-01-01', '2025-02-01', '{}', 1000, 0.1, 2, 'done'${cols.map((_, i) => `, $${i + 2}`).join("")})
       RETURNING id`, [s!.id, ...Object.values(extra)])).rows[0]!.id;
  };
  const search = async (owner: string | null) => (await query<{ id: string }>(
    `INSERT INTO optimization_runs (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied, objective,
       budget, grid_size, total, sampled, initial_capital, commission_pct, slippage_ticks, holdout_fraction, owner_user_id, status)
     VALUES ($1, 'BTCUSDT', '1h', '2025-01-01', '2025-02-01', '{}', '[]', '{}', 1, 1, 1, false, 1000, 0.1, 2, 0.2, $2, 'done')
     RETURNING id`, [s!.id, owner])).rows[0]!.id;
  const stress = async (owner: string | null) => (await query<{ id: string }>(
    `INSERT INTO stress_runs (strategy_id, symbol, timeframe, params, initial_capital, commission_pct, slippage_ticks,
       benchmark_symbol, benchmark_interval, discovery, windows, owner_user_id)
     VALUES ($1, 'BTCUSDT', '1h', '{}', 1000, 0.1, 2, 'BTCUSDT', '1d', '{}', '[]', $2) RETURNING id`, [s!.id, owner])).rows[0]!.id;

  await query("INSERT INTO symbols (symbol, base_asset, quote_asset) VALUES ('BTCUSDT', 'BTC', 'USDT') ON CONFLICT DO NOTHING");
  const legacyBacktest = await bt();
  const annBacktest = await bt({ owner_user_id: ann });
  const legacySearch = await search(null);
  const legacyCombo = await bt({ optimization_run_id: legacySearch, optimization_ordinal: 0 });
  const annSearch = await search(ann);
  const legacyStress = await stress(null);
  const legacyWindow = await bt({ stress_run_id: legacyStress });
  const annStress = await stress(ann);
  const annWindow = await bt({ stress_run_id: annStress }); // recorded before windows carried an owner
  const rid = (n: number) => `bt-20261218T00000${n}Z-0123456789ab`;
  await query(`INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, tree_id, kind) VALUES
      ($1, NULL, false, 't', 'search'), ($2, NULL, true, 't', 'search'), ($3, $4, true, 't', 'search')`,
    [rid(1), rid(2), rid(3), ann]);
  const { rows: configs } = await query<{ id: string }>(
    `INSERT INTO strategy_configs (strategy_id, name, timeframe, params) VALUES ($1, 'Preset A', '1h', '{}'), ($1, 'Preset B', '5m', '{}')
     RETURNING id`, [s!.id]);
  const ownersBefore = async () => (await query<{ t: string; id: string; owner: string | null }>(
    `SELECT 'backtests' AS t, id::text, owner_user_id::text AS owner FROM backtests
     UNION ALL SELECT 'optimization_runs', id::text, owner_user_id::text FROM optimization_runs
     UNION ALL SELECT 'stress_runs', id::text, owner_user_id::text FROM stress_runs
     UNION ALL SELECT 'research_recipe_runs', run_id, owner_user_id::text FROM research_recipe_runs
     ORDER BY 1, 2`)).rows;
  const before = await ownersBefore();

  // ── 083 ─────────────────────────────────────────────────────────────────────
  await query("DELETE FROM schema_migrations WHERE filename = $1", [FILE]);
  assert.deepEqual(await migrate(), [FILE]);

  const ownerOf = async (table: string, id: string, key = "id") =>
    (await query<{ o: string | null }>(`SELECT owner_user_id::text AS o FROM ${table} WHERE ${key}::text = $1`, [id])).rows[0]!.o;

  await t.test("known owner records go to the owner account; windows inherit; combinations and deleted-account runs do not move", async () => {
    assert.equal(await ownerOf("backtests", legacyBacktest), OWNER);
    assert.equal(await ownerOf("optimization_runs", legacySearch), OWNER);
    assert.equal(await ownerOf("backtests", legacyCombo), null, "a search's setting is judged by its search");
    assert.equal(await ownerOf("stress_runs", legacyStress), OWNER);
    assert.equal(await ownerOf("backtests", legacyWindow), OWNER, "a window of the owner's analysis");
    assert.equal(await ownerOf("backtests", annWindow), ann, "a window inherits its analysis's owner, whoever it is");
    assert.equal(await ownerOf("research_recipe_runs", rid(1), "run_id"), OWNER, "a Research-app run is the owner's");
    assert.equal(await ownerOf("research_recipe_runs", rid(2), "run_id"), null, "a deleted account's run stays nobody's");
    for (const c of configs) assert.equal(await ownerOf("strategy_configs", c.id), OWNER);
    // Already owned: untouched.
    assert.equal(await ownerOf("backtests", annBacktest), ann);
    assert.equal(await ownerOf("optimization_runs", annSearch), ann);
    assert.equal(await ownerOf("stress_runs", annStress), ann);
    assert.equal(await ownerOf("research_recipe_runs", rid(3), "run_id"), ann);
  });

  await t.test("every change is audited, and only those", async () => {
    const { rows } = await query<{ table_name: string; row_id: string; owner_user_id: string; reason: string; migration: string }>(
      "SELECT table_name, row_id, owner_user_id::text, reason, migration FROM owner_assignments ORDER BY table_name, row_id");
    const got = rows.map((r) => `${r.table_name}:${r.row_id}:${r.owner_user_id}`).sort();
    const want = [
      `backtests:${legacyBacktest}:${OWNER}`, `backtests:${legacyWindow}:${OWNER}`, `backtests:${annWindow}:${ann}`,
      `optimization_runs:${legacySearch}:${OWNER}`, `stress_runs:${legacyStress}:${OWNER}`,
      `research_recipe_runs:${rid(1)}:${OWNER}`, ...configs.map((c) => `strategy_configs:${c.id}:${OWNER}`),
    ].sort();
    assert.deepEqual(got, want);
    assert.ok(rows.every((r) => r.migration === "083_known_owner_records" && r.reason.length > 10));
  });

  await t.test("idempotent: running 083 again assigns and records nothing", async () => {
    const sql = fs.readFileSync(path.join(__dirname, "../src/db/migrations", FILE), "utf8");
    const count = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM owner_assignments")).rows[0]!.n;
    const n = await count();
    await query(sql);
    assert.equal(await count(), n);
  });

  await t.test("a config name is unique per account, not installation-wide", async () => {
    await query("INSERT INTO strategy_configs (strategy_id, name, timeframe, params, owner_user_id) VALUES ($1, 'Preset A', '1h', '{}', $2)", [s!.id, ann]);
    await assert.rejects(query("INSERT INTO strategy_configs (strategy_id, name, timeframe, params, owner_user_id) VALUES ($1, 'Preset A', '1h', '{}', $2)", [s!.id, ann]),
      /strategy_configs_owner_strategy_name_key/);
    await query("DELETE FROM strategy_configs WHERE owner_user_id = $1", [ann]);
  });

  await t.test("through the routes: the owner account reads its records; another account does not", async () => {
    const Fastify = (await import("fastify")).default;
    const { backtestRoutes } = await import("../src/api/routes/backtests");
    const { strategyRoutes } = await import("../src/api/routes/strategies");
    const app = Fastify({ logger: false });
    app.decorateRequest("user", null);
    app.addHook("onRequest", async (req) => {
      const id = req.headers["x-test-user"];
      req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
    });
    await app.register(backtestRoutes);
    await app.register(strategyRoutes);
    t.after(() => app.close());
    const get = (url: string, as?: string) => app.inject({ method: "GET", url, headers: as ? { "x-test-user": as } : {} });
    assert.equal((await get(`/api/backtests/${legacyBacktest}`)).statusCode, 200, "the owner account (no session: the built-in account)");
    assert.equal((await get(`/api/backtests/${legacyWindow}`)).statusCode, 200);
    assert.equal((await get(`/api/configs/${configs[0]!.id}`)).statusCode, 200);
    assert.equal((await get("/api/strategies/ma_rr_v9/configs")).json().length, 2);
    for (const url of [`/api/backtests/${legacyBacktest}`, `/api/backtests/${legacyWindow}`, `/api/configs/${configs[0]!.id}`]) {
      assert.equal((await get(url, ann)).statusCode, 404, url);
    }
    assert.deepEqual((await get("/api/strategies/ma_rr_v9/configs", ann)).json(), []);
  });

  await t.test("the documented down path restores exactly the pre-083 owners", async () => {
    const sql = fs.readFileSync(path.join(__dirname, "../src/db/migrations", FILE), "utf8");
    assert.match(sql, /Down path/);
    for (const [table, key] of [["backtests", "id"], ["optimization_runs", "id"], ["stress_runs", "id"], ["research_recipe_runs", "run_id"]]) {
      await query(`UPDATE ${table} x SET owner_user_id = NULL FROM owner_assignments a
                    WHERE a.migration = '083_known_owner_records' AND a.table_name = '${table}' AND x.${key}::text = a.row_id`);
    }
    await query("ALTER TABLE strategy_configs DROP CONSTRAINT strategy_configs_owner_strategy_name_key");
    await query("ALTER TABLE strategy_configs ADD CONSTRAINT strategy_configs_strategy_id_name_key UNIQUE (strategy_id, name)");
    await query("ALTER TABLE strategy_configs DROP COLUMN owner_user_id");
    assert.deepEqual(await ownersBefore(), before);
  });
});
