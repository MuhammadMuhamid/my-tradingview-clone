/**
 * R25 perf — the cost of claiming the next queued run while a large settings search waits.
 *
 * Against the TEST PostgreSQL only: its own database `<DATABASE_URL db>_claim`
 * (dropped and re-created). Seeds one SYNTHETIC search with --queued waiting
 * combinations (plus a few ordinary runs of two accounts), then times
 * `claimNextQueued()` --claims times (each claimed row is marked done, as a
 * finished run would be) and records the claimed order, so two builds can be
 * compared for the SAME order.
 *
 * Run (from platform/backend):
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5433/<test db> \
 *     node --no-maglev --env-file=tests/test.env --import tsx scripts/bench_claim.ts [--queued 5000] [--claims 20] [--order out.json]
 */
import { Pool } from "pg";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (n: string, d: number): number => { const i = args.indexOf(`--${n}`); return i >= 0 ? Number(args[i + 1]) : d; };
const QUEUED = arg("queued", 5000);
const CLAIMS = arg("claims", 20);
const ORDER = args.includes("--order") ? args[args.indexOf("--order") + 1] : undefined;
const base = new URL(process.env.DATABASE_URL ?? "");
if (!/^(127\.0\.0\.1|localhost):5433$/.test(base.host)) throw new Error("DATABASE_URL must name the test server 127.0.0.1:5433");
const target = `${base.pathname.replace(/^\//, "")}_claim`;
const own = new URL(base.toString());
own.pathname = `/${target}`;
process.env.DATABASE_URL = own.toString();

async function main(): Promise<void> {
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
  await admin.end();
  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const repo = await import("../src/repositories/backtests");
  const { ADMIN_USER_ID } = await import("../src/repositories/users");
  await migrate();
  const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
  const { rows: [other] } = await query<{ id: string }>(
    "INSERT INTO users (email, password_hash) VALUES ('bench-claim@example.test', 'x') RETURNING id").catch(() => ({ rows: [{ id: ADMIN_USER_ID }] }));
  const { rows: [run] } = await query<{ id: string }>(
    `INSERT INTO optimization_runs (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied,
       objective, budget, grid_size, total, sampled, initial_capital, commission_pct, slippage_ticks, holdout_fraction,
       owner_user_id, status)
     VALUES ($1, 'BTCUSDT', '15m', now() - interval '365 days', now(), '{}', '[]', '{}', $2::int, $2::int, $2::int, false,
       1000, 0.1, 2, 0.2, $3, 'running') RETURNING id`, [strategy!.id, QUEUED, ADMIN_USER_ID]);
  await query(
    `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
       slippage_ticks, holdout_fraction, optimization_run_id, optimization_ordinal, owner_user_id, status, created_at)
     SELECT $1, 'BTCUSDT', '15m', now() - interval '365 days', now(), '{}', 1000, 0.1, 2, 0.2, $2, g, $3, 'queued',
            now() - interval '1 hour' + g * interval '1 millisecond'
       FROM generate_series(0, $4 - 1) g`, [strategy!.id, run!.id, ADMIN_USER_ID, QUEUED]);
  // A second, smaller search of the other account, part of it already started (so turns differ).
  const { rows: [run2] } = await query<{ id: string }>(
    `INSERT INTO optimization_runs (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied,
       objective, budget, grid_size, total, sampled, initial_capital, commission_pct, slippage_ticks, holdout_fraction,
       owner_user_id, status)
     VALUES ($1, 'ETHUSDT', '1h', now() - interval '365 days', now(), '{}', '[]', '{}', 40, 40, 40, false,
       1000, 0.1, 2, 0.2, $2, 'running') RETURNING id`, [strategy!.id, other!.id]);
  await query(
    `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
       slippage_ticks, holdout_fraction, optimization_run_id, optimization_ordinal, owner_user_id, status, created_at,
       started_at, finished_at)
     SELECT $1, 'ETHUSDT', '1h', now() - interval '365 days', now(), '{}', 1000, 0.1, 2, 0.2, $2, g, $3,
            CASE WHEN g < 10 THEN 'done' ELSE 'queued' END, now() - interval '2 hours' + g * interval '1 millisecond',
            CASE WHEN g < 10 THEN now() - interval '30 minutes' END, CASE WHEN g < 10 THEN now() - interval '29 minutes' END
       FROM generate_series(0, 39) g`, [strategy!.id, run2!.id, other!.id]);
  // An earlier ordinary run of the admin account (it has had a turn; the other account has not).
  await query(
    `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
       slippage_ticks, holdout_fraction, owner_user_id, status, started_at, finished_at)
     VALUES ($1, 'BTCUSDT', '1h', now() - interval '30 days', now(), '{}', 1000, 0.1, 2, 0.2, $2, 'done',
       now() - interval '10 minutes', now() - interval '9 minutes')`, [strategy!.id, ADMIN_USER_ID]);
  // A few ordinary runs of two accounts, queued after the search.
  for (const [i, owner] of [ADMIN_USER_ID, other!.id, ADMIN_USER_ID, other!.id].entries()) {
    const r = await repo.createBacktest({ strategyId: strategy!.id, symbol: "BTCUSDT", timeframe: "1h",
      startTime: Date.parse("2025-01-01T00:00:00Z"), endTime: Date.parse("2025-02-01T00:00:00Z") + i,
      params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2 });
    await query("UPDATE backtests SET owner_user_id = $2 WHERE id = $1", [r.id, owner]);
  }
  await query("ANALYZE backtests");

  const times: number[] = [];
  const order: string[] = [];
  for (let i = 0; i < CLAIMS; i++) {
    const t0 = performance.now();
    const row = await repo.claimNextQueued();
    times.push(performance.now() - t0);
    if (!row) break;
    const { rows: [o] } = await query<{ tag: string }>(
      `SELECT CASE WHEN optimization_run_id = $2 THEN 'searchA:' || optimization_ordinal
                   WHEN optimization_run_id = $3 THEN 'searchB:' || optimization_ordinal
                   ELSE 'run:' || CASE WHEN owner_user_id = $4 THEN 'admin' ELSE 'other' END || ':' || end_time::text END AS tag
         FROM backtests WHERE id = $1`, [row.id, run!.id, run2!.id, ADMIN_USER_ID]);
    order.push(o!.tag);
    await query("UPDATE backtests SET status = 'done', finished_at = now() WHERE id = $1", [row.id]);
  }
  const sorted = [...times].sort((a, b) => a - b);
  console.log(JSON.stringify({ queued: QUEUED, claims: times.length,
    p50Ms: Math.round(sorted[Math.floor(sorted.length / 2)]! * 10) / 10, maxMs: Math.round(sorted[sorted.length - 1]! * 10) / 10,
    first: order.slice(0, 8) }));
  if (ORDER) writeFileSync(ORDER, JSON.stringify(order));
  await closePool();
  const cleanup = new Pool({ connectionString: maintenance.toString(), max: 1 });
  await cleanup.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
  await cleanup.end();
}

void main().catch((e) => { console.error(e); process.exit(1); });
