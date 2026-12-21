/**
 * R25 perf — what one poll of a settings search's page costs (GET /api/optimizer/runs/:id).
 *
 * The Optimize page polls this every 2.5 s while a search runs. Against the
 * TEST PostgreSQL only: its own database `<DATABASE_URL db>_search_poll`
 * (dropped and re-created), one SYNTHETIC search with --children combinations
 * whose metrics/segments are a real engine result's shape (a native run over
 * the synthetic fixture), half finished. Prints handler latency (p50/max of
 * --polls) and the response size, for the search's own page and for the
 * search list (GET /api/optimizer/runs), which reads every listed search's progress.
 *
 * Run (from platform/backend):
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5433/<test db> \
 *     node --no-maglev --env-file=tests/test.env --import tsx scripts/bench_search_poll.ts [--children 1000] [--polls 15]
 */
import { Pool } from "pg";

const args = process.argv.slice(2);
const arg = (n: string, d: number): number => { const i = args.indexOf(`--${n}`); return i >= 0 ? Number(args[i + 1]) : d; };
const CHILDREN = arg("children", 1000);
const POLLS = arg("polls", 15);
/** --reuse: keep the database seeded by an earlier run (to compare two builds on the same rows); --dump <file>: write both responses. */
const REUSE = args.includes("--reuse");
const DUMP = args.includes("--dump") ? args[args.indexOf("--dump") + 1] : undefined;
const base = new URL(process.env.DATABASE_URL ?? "");
if (!/^(127\.0\.0\.1|localhost):5433$/.test(base.host)) throw new Error("DATABASE_URL must name the test server 127.0.0.1:5433");
const target = `${base.pathname.replace(/^\//, "")}_search_poll`;
const own = new URL(base.toString());
own.pathname = `/${target}`;
process.env.DATABASE_URL = own.toString();

async function main(): Promise<void> {
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), max: 1 });
  if (!REUSE) {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
  }
  await admin.end();

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutes } = await import("../src/api/routes/optimizerRuns");
  const { ADMIN_USER_ID } = await import("../src/repositories/users");
  const { nativeEngineFingerprint } = await import("../src/engine/nativeRun");
  const { computeMetrics } = await import("../src/engine/metrics");
  const { maRrV9Module } = await import("../src/engine/strategies/ma_rr_v9");
  const { feedsFor, minuteSeries, FIXTURE_SYMBOL } = await import("../tests/support/marketFixture");
  const { noCorrections } = await import("../src/engine/corrections");
  await migrate();

  // A real metrics object (shape and size), from one native run on the synthetic fixture.
  const golden = JSON.parse((await import("node:fs")).readFileSync("tests/support/goldenParams.json", "utf8"));
  const p = maRrV9Module.resolveParams(golden.ma_rr_v9_15m, noCorrections() as never);
  const feeds = feedsFor(minuteSeries(200 * 1440, 1), maRrV9Module.requiredFeeds(p, "15m", noCorrections() as never).map((n) => n.interval));
  const chart = feeds.get(FIXTURE_SYMBOL, "15m");
  const res = maRrV9Module.runBars(feeds, FIXTURE_SYMBOL, "15m", p,
    { initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, tickSize: 0.01, qtyCash: 100, corrections: noCorrections() } as never,
    { startMs: chart.time[Math.floor(chart.length / 3)]!, endMs: chart.closeTime[chart.length - 1]! });
  const metrics = computeMetrics(res.broker.closed, res.equityCurve, 1000, res.broker.commissionPaid);
  const segments = { available: true, inSample: metrics, outOfSample: metrics, holdout: metrics,
    split: { inSampleEndMs: 1, outOfSampleEndMs: 2, holdoutStartMs: 2 } };

  const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
  const existing = REUSE ? (await query<{ id: string }>("SELECT id FROM optimization_runs LIMIT 1")).rows[0] : undefined;
  const varied = [{ key: "rrRatio", values: [1, 1.5, 2, 2.5, 3] }, { key: "hhPivotLen", values: [3, 5, 7, 9] }];
  const { rows: [run] } = existing ? { rows: [existing] } : await query<{ id: string }>(
    `INSERT INTO optimization_runs (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied,
       objective, budget, grid_size, total, sampled, initial_capital, commission_pct, slippage_ticks,
       holdout_fraction, input_manifest, owner_user_id, status)
     VALUES ($1, 'BTCUSDT', '15m', now() - interval '365 days', now(), '{}', $2, '{"metric":"score"}', $3::int, $3::int, $3::int, false,
       1000, 0.1, 2, 0.2, jsonb_build_object('engine', jsonb_build_object('fingerprint', $4::text)), $5, 'running')
     RETURNING id`, [strategy!.id, JSON.stringify(varied), CHILDREN, nativeEngineFingerprint(), ADMIN_USER_ID]);
  if (!existing) await query(
    `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
       slippage_ticks, holdout_fraction, optimization_run_id, optimization_ordinal, owner_user_id, status, metrics, segments,
       engine_fingerprint, finished_at)
     SELECT $1, 'BTCUSDT', '15m', now() - interval '365 days', now(),
            jsonb_build_object('rrRatio', 1 + (g % 5) * 0.5, 'hhPivotLen', 3 + (g % 4) * 2), 1000, 0.1, 2, 0.2, $2, g, $3,
            CASE WHEN g % 2 = 0 THEN 'done' ELSE 'queued' END,
            CASE WHEN g % 2 = 0 THEN $4::jsonb END, CASE WHEN g % 2 = 0 THEN $5::jsonb END,
            CASE WHEN g % 2 = 0 THEN $6 END, CASE WHEN g % 2 = 0 THEN now() END
       FROM generate_series(0, $7 - 1) g`,
    [strategy!.id, run!.id, ADMIN_USER_ID, JSON.stringify(metrics), JSON.stringify(segments), nativeEngineFingerprint(), CHILDREN]);

  const app = Fastify({ logger: false });
  await app.register(optimizerRunRoutes);
  const times: number[] = [];
  let bytes = 0;
  let status = 0;
  for (let i = 0; i < POLLS; i++) {
    const t0 = performance.now();
    const r = await app.inject({ method: "GET", url: `/api/optimizer/runs/${run!.id}` });
    times.push(performance.now() - t0);
    bytes = r.body.length; status = r.statusCode;
  }
  times.sort((a, b) => a - b);
  // The search list (Optimize page / run history): every listed search's progress.
  const listTimes: number[] = [];
  let listBytes = 0;
  for (let i = 0; i < POLLS; i++) {
    const t0 = performance.now();
    const r = await app.inject({ method: "GET", url: "/api/optimizer/runs" });
    listTimes.push(performance.now() - t0);
    listBytes = r.body.length;
  }
  listTimes.sort((a, b) => a - b);
  if (DUMP) {
    const detail = (await app.inject({ method: "GET", url: `/api/optimizer/runs/${run!.id}` })).json();
    const list = (await app.inject({ method: "GET", url: "/api/optimizer/runs" })).json();
    (await import("node:fs")).writeFileSync(DUMP, JSON.stringify({ detail, list }, null, 1));
  }
  const plan = await query<{ "QUERY PLAN": string }>(
    `EXPLAIN ANALYZE SELECT id, params, status, end_reason, metrics, segments FROM backtests
      WHERE optimization_run_id = $1 ORDER BY optimization_ordinal ASC NULLS LAST, created_at, id`, [run!.id]);
  console.log(JSON.stringify({ children: CHILDREN, status, bytes, metricsBytes: JSON.stringify(metrics).length,
    p50Ms: Math.round(times[Math.floor(times.length / 2)]!), maxMs: Math.round(times[times.length - 1]!),
    listP50Ms: Math.round(listTimes[Math.floor(listTimes.length / 2)]!), listMaxMs: Math.round(listTimes[listTimes.length - 1]!), listBytes,
    plan: plan.rows.map((r) => r["QUERY PLAN"]) }, null, 1));
  await app.close();
  await closePool();
}

void main().catch((e) => { console.error(e); process.exit(1); });
