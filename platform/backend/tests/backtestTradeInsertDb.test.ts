/**
 * E-01 — a run with more trade legs than one INSERT can bind (65,535 parameters,
 * 4,681 trades at 14 columns) is saved whole, and a failure part-way leaves no
 * trades behind (the chunks share one transaction).
 *
 * Against a real PostgreSQL (its own database, derived from DATABASE_URL).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_trade_insert`;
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

test("finishBacktest stores > 5,000 trade legs, transactionally", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const repo = await import("../src/repositories/backtests");
  after(() => closePool());
  await migrate();

  const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
  const create = () => repo.createBacktest({
    strategyId: strategy!.id, symbol: "BTCUSDT", timeframe: "1m",
    startTime: Date.parse("2025-01-01T00:00:00Z"), endTime: Date.parse("2025-06-01T00:00:00Z"),
    params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2,
  });

  const N = 9_001; // three chunks; > 4,681 (the old single-statement ceiling)
  const t0 = Date.parse("2025-01-01T00:00:00Z");
  let cum = 0;
  const trades = Array.from({ length: N }, (_, i) => {
    const pnl = i % 3 === 0 ? -1 : 2;
    cum += pnl;
    return {
      tradeNo: i + 1, direction: "long", entryTime: t0 + i * 60_000, entryPrice: 100,
      exitTime: t0 + i * 60_000 + 30_000, exitPrice: 100 + pnl, qty: 1, pnl, pnlPct: pnl,
      exitReason: i % 3 === 0 ? "SL" : `TP${(i % 3)}`, runUpPct: 1, drawdownPct: 0.5, cumProfit: cum,
    };
  }) as unknown as Parameters<typeof repo.finishBacktest>[1]["trades"];
  const result = {
    metrics: { totalTrades: N } as never, equityCurve: [], trades, engine: "test-engine",
  };

  const row = await create();
  await repo.finishBacktest(row.id, result);
  const { rows: [stored] } = await query<{ n: string; last: string; status: string }>(
    `SELECT count(*) AS n, max(cum_profit)::text AS last,
            (SELECT status FROM backtests WHERE id = $1) AS status
       FROM backtest_trades WHERE backtest_id = $1`, [row.id]);
  assert.equal(Number(stored!.n), N, "every leg is stored");
  assert.equal(stored!.status, "done");
  const { rows: [lastLeg] } = await query<{ cum_profit: number }>(
    "SELECT cum_profit FROM backtest_trades WHERE backtest_id = $1 ORDER BY entry_time DESC LIMIT 1", [row.id]);
  assert.equal(Number(lastLeg!.cum_profit), cum, "the last chunk's last leg carries the final cumulative");

  // A failure in a later chunk rolls back the earlier chunks and the status update.
  const bad = await create();
  const broken = [...trades];
  broken[N - 1] = { ...broken[N - 1]!, entryTime: Number.NaN } as never; // invalid timestamp in the last chunk
  await assert.rejects(repo.finishBacktest(bad.id, { ...result, trades: broken }));
  const { rows: [after_] } = await query<{ n: string; status: string }>(
    `SELECT count(*) AS n, (SELECT status FROM backtests WHERE id = $1) AS status
       FROM backtest_trades WHERE backtest_id = $1`, [bad.id]);
  assert.equal(Number(after_!.n), 0, "no partial trades survive a failed save");
  assert.notEqual(after_!.status, "done");
});
