/**
 * R25 perf — how long a queued backtest waits before a free worker lane claims it.
 *
 * Against the TEST PostgreSQL only: creates (drops and re-creates) its own
 * database `<DATABASE_URL db>_queue_latency`, migrates it, and runs the real
 * worker loop (`startBacktestWorker`, production poll interval) with the
 * simulation replaced by a stand-in, so no market data is read. For each of
 * --runs runs it queues one row (as the routes do) and records the time until
 * the worker's execute is called — once relying on the poll alone (before
 * R25) and once calling `wakeBacktestWorker()` after the insert (as the
 * routes now do after their COMMIT).
 *
 * Run (from platform/backend):
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5433/<test db> \
 *     node --no-maglev --env-file=tests/test.env --import tsx scripts/bench_queue_latency.ts [--runs 10]
 */
import { Pool } from "pg";

const args = process.argv.slice(2);
const RUNS = Number(args[args.indexOf("--runs") + 1] || 10);
const base = new URL(process.env.DATABASE_URL ?? "");
if (!/^(127\.0\.0\.1|localhost):5433$/.test(base.host)) throw new Error("DATABASE_URL must name the test server 127.0.0.1:5433");
const target = `${base.pathname.replace(/^\//, "")}_queue_latency`;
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
  const worker = await import("../src/engine/worker");
  await migrate();
  const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
  const output = { metrics: { totalTrades: 0, netProfitPct: 0 }, equityCurve: [], trades: [], openTrade: null,
    engine: "bench-stand-in" } as never;
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };

  let claimed: (() => void) | null = null;
  const lanes = worker.startBacktestWorker(quiet as never, {
    lanes: 1, execute: async () => { claimed?.(); return output; },
  });
  await new Promise((r) => setTimeout(r, 500));

  const measure = async (wake: boolean): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      // Queue at a random phase of the poll, as a user would.
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 3000)));
      const done = new Promise<void>((resolve) => { claimed = resolve; });
      await repo.createBacktest({ strategyId: strategy!.id, symbol: "BTCUSDT", timeframe: "1h",
        startTime: Date.parse("2025-01-01T00:00:00Z"), endTime: Date.parse("2025-02-01T00:00:00Z"),
        params: {}, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2 });
      const t0 = performance.now();
      if (wake) worker.wakeBacktestWorker();
      await done;
      out.push(Math.round(performance.now() - t0));
      await new Promise((r) => setTimeout(r, 100));
    }
    return out;
  };
  const summary = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return { n: s.length, p50: s[Math.floor(s.length / 2)], max: s[s.length - 1], mean: Math.round(s.reduce((a, b) => a + b, 0) / s.length), all: xs };
  };
  const pollOnly = await measure(false);
  const woken = await measure(true);
  console.log(JSON.stringify({ pollMs: 3000, pollOnly: summary(pollOnly), woken: summary(woken) }));
  lanes.stop();
  await closePool();
}

void main().catch((e) => { console.error(e); process.exit(1); });
