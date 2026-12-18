/**
 * OWNER17:CMP-04, one limit set since OWNER17:ACCT-A — every account's limits,
 * enforced by the routes against a real PostgreSQL, with the owner's settings
 * (new names and CMP-04's deprecated tier names) applying to every account
 * alike. No market data is read and no provider is called (`fetch` throws):
 * only validation and queueing run.
 *
 * ACCT-A superseded policy: the administrator had a raised tier, a standard
 * account its own, and the administrator a queue reserve. Rewritten as: both
 * accounts read and are refused by the same limits, in the same words, and
 * share the same queue room.
 *
 * Also: a larger budget leaves the in-sample / out-of-sample / holdout split
 * exactly as it was (no leakage from a bigger search).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

// Set BEFORE the resolver is imported: it reads the environment once, as at start-up.
process.env.SEARCH_MAX_COMBINATIONS = "600";
// A deprecated tier name alone: used for every account.
process.env.SEARCH_ADMIN_MAX_TOTAL_CANDLES = "100000000";
// Both deprecated tier names: the stricter (2,000) for every account.
process.env.SEARCH_ADMIN_MAX_BARS_PER_SETTING = "5000";
process.env.SEARCH_USER_MAX_BARS_PER_SETTING = "2000";
process.env.SEARCH_MAX_VARIED_SETTINGS = "not-a-number";
// SEARCH_MAX_QUEUED_COMBINATIONS unset: 400, raised to the 600 settings per search.

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_search_limits`;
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

test("one search limit set for every account: stated, enforced, and the split unchanged", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("no provider may be called in this test"); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const { migrate } = await import("../src/db/migrate");
  const { closePool, pool } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutes } = await import("../src/api/routes/optimizerRuns");
  const { backtestRoutes } = await import("../src/api/routes/backtests");
  const { splitWindows } = await import("../src/engine/holdout");
  const { MAX_QUEUED_COMBINATIONS } = await import("../src/optimizer/searchLimits");
  after(() => closePool());
  await migrate();

  const app = Fastify({ logger: false });
  // Session gate stand-in: `x-test-user` is that ordinary account; none is the built-in owner account (an administrator).
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(optimizerRunRoutes);
  await app.register(backtestRoutes);
  t.after(() => app.close());

  const alice = (await pool.query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ('Alice', 'user') RETURNING id")).rows[0]!.id;

  const DAY = 86_400_000;
  const end = Date.parse("2025-06-01T00:00:00Z");
  const request = (over: Record<string, unknown> = {}) => ({
    strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
    startTime: new Date(end - 80 * DAY).toISOString(), endTime: new Date(end).toISOString(),
    baseParams: { qty_cash: 500, qty_pct_equity: 0 },
    varied: [{ key: "rrRatio", values: [1, 2, 3] }, { key: "useRR", values: [true, false] }],
    ...over,
  });
  const post = (url: string, payload: object, as?: string) =>
    app.inject({ method: "POST", url, payload, headers: as ? { "x-test-user": as } : {} });
  const get = async (url: string, as?: string) =>
    (await app.inject({ method: "GET", url, headers: as ? { "x-test-user": as } : {} })).json();

  await t.test("every account reads the same limits, with no tier named", async () => {
    const own = await get("/api/optimizer/runs/limits");
    const std = await get("/api/optimizer/runs/limits", alice);
    assert.deepEqual(std, own, "the owner account and an invited account read the same object");
    assert.deepEqual(Object.keys(own), ["limits"], "no administrator/standard label");
    assert.equal(own.limits.combinations, 600);
    assert.equal(own.limits.totalCandles, 100_000_000, "a deprecated name alone applies to every account");
    assert.equal(own.limits.barsPerSetting, 2_000, "both deprecated names: the stricter, for every account");
    assert.equal(own.limits.variedSettings, 4, "an invalid setting keeps today's value");
    assert.equal(MAX_QUEUED_COMBINATIONS, 600);

    const preview = await post("/api/optimizer/runs/preview", request(), alice);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().maxBudget, 600);
    assert.equal(preview.json().limits.combinations, 600);
    assert.equal((await post("/api/optimizer/runs/preview", request())).json().maxBudget, 600);
  });

  await t.test("over the limit: refused for every account with the same sentence naming the limit", async () => {
    for (const as of [alice, undefined]) {
      const over = await post("/api/optimizer/runs/preview", request({ budget: 601 }), as);
      assert.equal(over.statusCode, 400);
      assert.equal(over.json().error, "The budget must be a whole number of settings from 1 to 600: this account may "
        + "test at most 600 settings in one search (the limit SEARCH_MAX_COMBINATIONS set on this server).");
      assert.equal((await post("/api/optimizer/runs/preview", request({ budget: 300 }), as)).statusCode, 200,
        "300 is over today's 200 but within the raised limit");
      // 90 days of 1h = 2,160 chart bars: over the 2,000 per setting, for the owner account too.
      const refused = await post("/api/optimizer/runs/preview", request({ startTime: new Date(end - 90 * DAY).toISOString() }), as);
      assert.equal(refused.statusCode, 400);
      assert.match(refused.json().error,
        /2,160 1h bars; a search from this account allows at most 2,000 per setting \(the limit SEARCH_MAX_BARS_PER_SETTING set on this server\)/);
      assert.doesNotMatch(refused.json().error, /administrator|standard/);
      // A single backtest has the same per-setting bound — no owner exemption (ACCT-A).
      const backtest = await post("/api/backtests", {
        strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
        startTime: new Date(end - 90 * DAY).toISOString(), endTime: new Date(end).toISOString(),
        params: { qty_cash: 500, qty_pct_equity: 0 },
      }, as);
      assert.equal(backtest.statusCode, 400, backtest.body);
      assert.match(backtest.json().error, /a backtest from your account allows at most 2,000 \(the limit SEARCH_MAX_BARS_PER_SETTING set on this server\)/);
    }
    assert.equal((await get("/api/optimizer/runs", alice)).runs.length, 0, "nothing was queued");
    assert.equal((await get("/api/optimizer/runs")).runs.length, 0, "nothing was queued");
  });

  await t.test("a larger budget leaves the in-sample / out-of-sample / holdout split unchanged", async () => {
    // 20 × 20 × 2 = 800 combinations, sampled to each account's budget.
    const grid = [
      { key: "rrRatio", values: Array.from({ length: 20 }, (_, i) => 1 + i / 4) },
      { key: "rrSwingLb", values: Array.from({ length: 20 }, (_, i) => 5 + i) },
      { key: "useRR", values: [true, false] },
    ];
    const small = await post("/api/optimizer/runs", request({ varied: grid, budget: 10 }), alice);
    assert.equal(small.statusCode, 201, small.body);
    const large = await post("/api/optimizer/runs", request({ varied: grid, budget: 590 }));
    assert.equal(large.statusCode, 201, large.body);
    assert.equal(small.json().progress.total, 10);
    assert.equal(large.json().progress.total, 590);

    const a = small.json().inputs.dataset;
    const b = large.json().inputs.dataset;
    for (const key of ["startMs", "endMs", "holdoutFraction", "inSample", "outOfSample"]) {
      assert.deepEqual(b[key], a[key], `${key} does not depend on the budget`);
    }
    assert.deepEqual(splitWindows({ startMs: b.startMs, endMs: b.endMs }, { holdoutFraction: b.holdoutFraction }).inSample, b.inSample);
    assert.ok(b.inSample.endMs <= b.outOfSample.startMs, "ranking's window ends where the checked part starts (as optimizerRunsDb)");

    // Every one of the 600 queued settings runs the same dates and the same split.
    const { rows } = await pool.query<{ windows: string; n: number }>(
      `SELECT start_time::text || ' ' || end_time::text || ' ' || holdout_fraction::text AS windows, count(*)::int AS n
         FROM backtests WHERE optimization_run_id = ANY($1::uuid[]) GROUP BY 1`,
      [[small.json().run.id, large.json().run.id]]);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.n, 600);
  });

  await t.test("ACCT-A (supersedes CMP-04 review MEDIUM-1): every account shares one queue room, the owner account included", async () => {
    await pool.query("DELETE FROM optimization_runs");
    const newUser = async (name: string) => (await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, role) VALUES ($1, 'user') RETURNING id", [name])).rows[0]!.id;
    const bob = await newUser("Bob");
    const carol = await newUser("Carol");
    const grid = [
      { key: "rrRatio", values: Array.from({ length: 20 }, (_, i) => 1 + i / 4) },
      { key: "rrSwingLb", values: Array.from({ length: 20 }, (_, i) => 5 + i) },
      { key: "useRR", values: [true, false] },
    ];
    // Bob fills the whole room (600).
    const full = await post("/api/optimizer/runs", request({ varied: grid, budget: 600 }), bob);
    assert.equal(full.statusCode, 201, full.body);
    for (const as of [carol, undefined]) {
      const late = await post("/api/optimizer/runs", request({ varied: grid, budget: 1 }), as);
      assert.equal(late.statusCode, 429, `${as ?? "the owner account"} waits like any other account`);
      assert.match(late.json().error, /busy with other searches \(600 settings waiting\)/);
    }
    const { rows: [q] } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM backtests WHERE optimization_run_id IS NOT NULL AND status IN ('queued', 'running')");
    assert.equal(q!.n, 600);
  });
});
