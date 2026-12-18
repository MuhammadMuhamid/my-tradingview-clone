/**
 * OWNER17:CMP-03 — one native settings search, run with 1, 2 and 4 queue
 * workers, with the prepared-feed cache off and on.
 *
 * DATA: every candle here is a SYNTHETIC FIXTURE (symbol `SYNTHBENCHUSDT`):
 * a deterministic minute series generated in SQL and folded to 5m/15m/1h/4h,
 * written only to its own database `<DATABASE_URL db>_cmp03_bench`. It is not
 * market data. No provider is ever called: `fetch` throws in every process.
 *
 * What one configuration records (`--child`, one process per configuration):
 *   wall time; completed useful evaluations (combinations that ended `done`
 *   with metrics) and evaluations per second; process CPU (user + system,
 *   every thread); peak RSS (whole process, worker threads included); peak
 *   main-thread heap; event-loop delay; the cache's hits, misses and bytes;
 *   a digest of every combination's financial output (metrics, windows,
 *   dataset fingerprint, trades) and the ranking.
 * The parent (no flag) samples, while each child runs: the latency of the
 * child's `/health` over real loopback HTTP every 100 ms, and the machine's
 * swap use and memory-pressure level (`sysctl`, `vm_stat`: read-only).
 *
 * Run (from platform/backend; on a shared machine, through its heavy-command wrapper):
 *   node --env-file=tests/test.env --import tsx scripts/bench_search_workers.ts \
 *     [--workers 1,2,4] [--repeat 2] [--budget 12] [--out <dir>]
 * DATABASE_URL must name the test server (127.0.0.1:5433); the bench database
 * is created from it and dropped and re-seeded on every invocation.
 *
 * `--stages` instead times each step one combination's run repeats on the
 * API thread (store reads, gap check, fingerprints, columns, worker start).
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Pool } from "pg";

const SYMBOL = "SYNTHBENCHUSDT";
const DAY = 86_400_000;
/** The searched period (120 days of 1h) and the history the fixture holds before it, for warm-up. */
const START = Date.parse("2025-01-01T00:00:00Z");
const END = Date.parse("2025-05-01T00:00:00Z");
const HISTORY_FROM = START - 60 * DAY;

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};

let bench: URL | null = null;
function benchUrl(): URL {
  if (bench) return bench;
  const base = new URL(process.env.DATABASE_URL ?? "");
  if (base.hostname !== "127.0.0.1" || base.port !== "5433") {
    throw new Error("bench: DATABASE_URL must be the local test server 127.0.0.1:5433");
  }
  const url = new URL(base.toString());
  url.pathname = `/${base.pathname.replace(/^\//, "")}_cmp03_bench`;
  bench = url;
  return url;
}

/** The search every configuration runs: the same request, so the same plan, seed and sizing. */
function searchRequest(budget: number, variant: string): Record<string, unknown> {
  const varied = variant === "warmup"
    // MA 1 is on the 1m feed: its length changes that feed's warm-up, so only the other feeds can be shared.
    ? [{ key: "ma1_len", values: [150, 200, 250] }, { key: "useExitBelowSt", values: [true, false] },
      { key: "useExitBelowLinReg", values: [true, false] }]
    // Exit rules only: every combination loads exactly the same candles.
    : [{ key: "trailAtrMult", values: [1.4, 1.8, 2.2] }, { key: "useExitBelowSt", values: [true, false] },
      { key: "useExitBelowLinReg", values: [true, false] }];
  return {
    strategyKey: "srtrend_v10", symbol: SYMBOL, timeframe: "1h",
    startTime: new Date(START).toISOString(), endTime: new Date(END).toISOString(),
    baseParams: { qty_cash: 500, qty_pct_equity: 0, btcEnable: false, useVolumeFilter: false },
    varied, budget, objective: { metric: "netPct", minTrades: 0, ddWeight: 1 },
  };
}

// ── Fixture ──────────────────────────────────────────────────────────────────

async function prepare(): Promise<void> {
  const url = benchUrl();
  const db = url.pathname.slice(1);
  const admin = new Pool({ connectionString: Object.assign(new URL(url.toString()), { pathname: "/postgres" }).toString(), max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(db)} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${JSON.stringify(db)}`);
  await admin.end();
  process.env.DATABASE_URL = url.toString();
  const { migrate } = await import("../src/db/migrate");
  const { pool, closePool } = await import("../src/db/pool");
  await migrate();
  await pool.query(
    `INSERT INTO symbols (symbol, base_asset, quote_asset, price_tick, qty_step, min_notional)
     VALUES ($1, 'SYNTHBENCH', 'USDT', 0.01, 0.00001, 0) ON CONFLICT (symbol) DO NOTHING`, [SYMBOL]);
  // SYNTHETIC FIXTURE: deterministic swings plus deterministic noise per minute.
  await pool.query(
    `INSERT INTO candles (symbol, interval, open_time, open, high, low, close, volume, close_time)
     SELECT $1, '1m', t, round((c - 0.04 * (f2 - 0.5))::numeric, 2),
            round((greatest(c, c - 0.04 * (f2 - 0.5)) + 0.05 * f3)::numeric, 2),
            round((least(c, c - 0.04 * (f2 - 0.5)) - 0.05 * f4)::numeric, 2),
            round(c::numeric, 2), round((1 + 5 * f5)::numeric, 4), t + interval '59.999 seconds'
       FROM (
         SELECT t, i,
                100 + 10 * sin(i / 1500.0) + 3 * sin(i / 222.0) + 0.6 * sin(i / 17.0) + i * 0.00002
                  + 0.3 * ((sin(i * 12.9898) * 43758.5453) - floor(sin(i * 12.9898) * 43758.5453) - 0.5) AS c,
                (sin((i + 0.5) * 12.9898) * 43758.5453) - floor(sin((i + 0.5) * 12.9898) * 43758.5453) AS f2,
                (sin((i + 0.25) * 12.9898) * 43758.5453) - floor(sin((i + 0.25) * 12.9898) * 43758.5453) AS f3,
                (sin((i + 0.75) * 12.9898) * 43758.5453) - floor(sin((i + 0.75) * 12.9898) * 43758.5453) AS f4,
                (sin((i + 0.33) * 12.9898) * 43758.5453) - floor(sin((i + 0.33) * 12.9898) * 43758.5453) AS f5
           FROM (SELECT t, (extract(epoch FROM t - $2::timestamptz) / 60)::bigint AS i
                   FROM generate_series($2::timestamptz, $3::timestamptz, interval '1 minute') AS t) g
       ) s`,
    [SYMBOL, new Date(HISTORY_FROM), new Date(END + DAY - 60_000)]);
  for (const [interval, minutes] of [["5m", 5], ["15m", 15], ["1h", 60], ["4h", 240]] as const) {
    await pool.query(
      `INSERT INTO candles (symbol, interval, open_time, open, high, low, close, volume, close_time)
       SELECT $1, $2, b, (array_agg(open ORDER BY open_time))[1], max(high), min(low),
              (array_agg(close ORDER BY open_time DESC))[1], sum(volume), b + make_interval(mins => $3) - interval '1 millisecond'
         FROM (SELECT *, date_bin(make_interval(mins => $3), open_time, timestamptz 'epoch') AS b
                 FROM candles WHERE symbol = $1 AND interval = '1m') m
        GROUP BY b`,
      [SYMBOL, interval, minutes]);
  }
  await pool.query("ANALYZE candles");
  const { rows } = await pool.query<{ interval: string; n: number }>(
    "SELECT interval, count(*)::int AS n FROM candles WHERE symbol = $1 GROUP BY 1 ORDER BY 2 DESC", [SYMBOL]);
  console.error(`bench: SYNTHETIC FIXTURE ${SYMBOL} seeded in ${db}: ${rows.map((r) => `${r.interval}=${r.n}`).join(" ")}`);
  await closePool();
}

function forbidNetwork(): void {
  globalThis.fetch = async () => { throw new Error("bench: no provider calls (SYNTHETIC FIXTURE only)"); };
}

// ── One configuration (child process) ────────────────────────────────────────

async function child(): Promise<void> {
  forbidNetwork();
  const budget = Number(flag("budget") ?? 12);
  const variant = flag("variant") ?? "same-warmup";
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutes } = await import("../src/api/routes/optimizerRuns");
  const { registerHealthRoutes } = await import("../src/api/routes/health");
  const { startBacktestWorker } = await import("../src/engine/worker");
  const { BACKTEST_MAX_CONCURRENT } = await import("../src/pine/runInWorker");
  const { feedCacheStats } = await import("../src/engine/feedCache");
  const { pool, closePool } = await import("../src/db/pool");

  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  await registerHealthRoutes(app);
  await app.register(optimizerRunRoutes);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as { port: number }).port;

  const created = await app.inject({ method: "POST", url: "/api/optimizer/runs", payload: searchRequest(budget, variant) });
  if (created.statusCode !== 201) throw new Error(`bench: search refused: ${created.body}`);
  const runId = created.json().run.id as string;

  const quiet = { info: () => {}, warn: () => {}, error: (o: unknown, m?: string) => console.error("worker:", m, o),
    child: () => quiet } as never;
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  let heapPeak = 0;
  const heapTimer = setInterval(() => { heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed); }, 50);
  process.stdout.write(`READY ${port}\n`);

  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const worker = startBacktestWorker(quiet, { pollMs: 100 });
  for (;;) {
    await new Promise((r) => setTimeout(r, 100));
    const { rows } = await pool.query<{ open: number }>(
      "SELECT count(*)::int AS open FROM backtests WHERE optimization_run_id = $1 AND status IN ('queued', 'running')", [runId]);
    if (rows[0]!.open === 0) break;
  }
  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  worker.stop();
  clearInterval(heapTimer);
  loop.disable();

  const { rows } = await pool.query<{
    id: string; ordinal: number; status: string; error: string | null; params: unknown; metrics: unknown;
    segments: unknown; dataset: unknown; equity: string | null; tradeCount: number; trades: string | null;
  }>(
    `SELECT b.id, b.optimization_ordinal AS ordinal, b.status, b.error, b.params, b.metrics, b.segments,
            b.result_provenance->'dataset' AS dataset,
            md5(b.equity_curve::text) AS equity,
            (SELECT count(*)::int FROM backtest_trades WHERE backtest_id = b.id) AS "tradeCount",
            (SELECT md5(string_agg(row_to_json(t)::text, '|' ORDER BY t.trade_no))
               FROM (SELECT trade_no, direction, entry_time, entry_price, exit_time, exit_price, qty, pnl, pnl_pct,
                            exit_reason, run_up_pct, drawdown_pct, cum_profit
                       FROM backtest_trades WHERE backtest_id = b.id) t) AS trades
       FROM backtests b WHERE b.optimization_run_id = $1 ORDER BY b.optimization_ordinal`, [runId]);
  const ordinalOf = new Map(rows.map((r) => [r.id, r.ordinal]));
  const financial = rows.map((r) => ({ ordinal: r.ordinal, status: r.status, error: r.error, params: r.params,
    metrics: r.metrics, segments: r.segments, dataset: r.dataset, equity: r.equity, tradeCount: r.tradeCount,
    trades: r.trades }));
  const detail = (await app.inject({ method: "GET", url: `/api/optimizer/runs/${runId}` })).json() as {
    rows: { backtestId: string; rank: number | null; score: number | null }[];
  };
  const ranking = detail.rows.map((r) => ({ ordinal: ordinalOf.get(r.backtestId), rank: r.rank, score: r.score }));
  const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const useful = rows.filter((r) => r.status === "done" && r.metrics !== null).length;
  const result = {
    lanes: BACKTEST_MAX_CONCURRENT, cacheMb: process.env.BACKTEST_FEED_CACHE_MB ?? "default", variant, budget,
    combinations: rows.length, useful, failed: rows.filter((r) => r.status !== "done").map((r) => r.error),
    wallMs: Math.round(wallMs), evalsPerSec: +(useful / (wallMs / 1000)).toFixed(3),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    cpuCoresAvg: +((cpu.user + cpu.system) / 1000 / wallMs).toFixed(2),
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    peakMainHeapMb: Math.round(heapPeak / 1024 / 1024),
    eventLoopDelayMs: { p50: +(loop.percentile(50) / 1e6).toFixed(1), p99: +(loop.percentile(99) / 1e6).toFixed(1),
      max: +(loop.max / 1e6).toFixed(1) },
    cache: feedCacheStats(),
    financialDigest: digest(financial), rankingDigest: digest(ranking),
    ranking, tradeCounts: rows.map((r) => r.tradeCount),
  };
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
  await app.close();
  await closePool();
}

// ── Stage timings (one combination, on this thread) ──────────────────────────

async function stages(): Promise<void> {
  forbidNetwork();
  process.env.DATABASE_URL = benchUrl().toString();
  const { MODULES, nativeEngineIdentity, packFeeds } = await import("../src/engine/nativeRun");
  const { ensureCandles } = await import("../src/data/binanceRest");
  const candleRepo = await import("../src/repositories/candles");
  const { assertNoInternalCandleGaps } = await import("../src/data/candleSeries");
  const { feedFingerprint } = await import("../src/optimizer/nativeInputs");
  const { toBars } = await import("../src/engine/mtf");
  const { runNativeInWorker } = await import("../src/pine/runInWorker");
  const { closePool } = await import("../src/db/pool");
  const module = MODULES.srtrend_v10 as typeof import("../src/engine/strategies/ma_rr_v9").maRrV9Module;
  const params = module.resolveParams({ qty_cash: 500, btcEnable: false, useVolumeFilter: false });
  const timings: Record<string, number> = {};
  const time = async <T>(name: string, f: () => T | Promise<T>): Promise<T> => {
    const t = performance.now();
    const v = await f();
    timings[name] = (timings[name] ?? 0) + performance.now() - t;
    return v;
  };
  const feeds: import("../src/engine/mtf").Bars[] = [];
  let bars = 0;
  for (const need of module.requiredFeeds(params, "1h")) {
    const from = START - module.warmupMs(need);
    await time("rangeVersion (the cache's check on a hit)", () => candleRepo.rangeVersion(SYMBOL, need.interval, from, END));
    await time("ensureCandles (store read #1)", () => ensureCandles(SYMBOL, need.interval, from, END));
    const candles = await time("getCandles (store read #2)", () => candleRepo.getCandles(SYMBOL, need.interval, { from, to: END }));
    bars += candles.length;
    await time("gap check", () => assertNoInternalCandleGaps(candles, need.interval, need.interval));
    await time("dataset fingerprint (sha256)", () => feedFingerprint(candles));
    await time("window fingerprint (sha256)", () => feedFingerprint(candles.filter((c) => c.openTime >= START)));
    feeds.push(await time("toBars (columns)", () => toBars(candles)));
  }
  const { packed } = await time("packFeeds (Float64Array copy)", () => packFeeds(feeds));
  void packed;
  const input = {
    strategyKey: "srtrend_v10",
    row: { symbol: SYMBOL, timeframe: "1h" as const, params: { qty_cash: 500, btcEnable: false, useVolumeFilter: false }, initialCapital: 1000,
      commissionPct: 0.1, slippageTicks: 2, holdoutFraction: 0.2 },
    feeds, magnifierInterval: "1m" as const, startMs: START, endMs: END, tickSize: 0.01, qtyStep: 0.00001, minNotional: 0,
    entryQtyStep: null, halfSpread: null, entryUnit: "unit" as const, minHoldoutBars: 0, engine: nativeEngineIdentity(),
  };
  await time("worker: start + unpack + simulate", () => runNativeInWorker(input));
  const out = { bars, timingsMs: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, Math.round(v)])) };
  process.stdout.write(`STAGES ${JSON.stringify(out)}\n`);
  await closePool();
}

// ── Parent: run every configuration and sample from outside ──────────────────

function sh(cmd: string, a: string[]): string {
  try { return execFileSync(cmd, a, { encoding: "utf8", timeout: 5_000 }); } catch { return ""; }
}

function machine(): { swapUsedMb: number; pressureLevel: number; pageouts: number; swapouts: number } {
  const swap = /used = ([\d.]+)M/.exec(sh("sysctl", ["vm.swapusage"]));
  const level = Number(sh("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).trim() || NaN);
  const vm = sh("vm_stat", []);
  const field = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(vm)?.[1] ?? NaN);
  return { swapUsedMb: swap ? Number(swap[1]) : NaN, pressureLevel: level, pageouts: field("Pageouts"), swapouts: field("Swapouts") };
}

const pct = (xs: number[], p: number): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!.toFixed(1);
};

async function runConfig(lanes: number, cacheMb: string, budget: number, variant: string): Promise<Record<string, unknown>> {
  const env = { ...process.env, DATABASE_URL: benchUrl().toString(), BACKTEST_MAX_CONCURRENT_RUNS: String(lanes),
    BACKTEST_FEED_CACHE_MB: cacheMb };
  // OWNER17:CMP-09: the child runs the engine; a spawned node does not inherit the parent's --no-maglev (CMP-06 H1).
  const proc = spawn(process.execPath, ["--no-maglev", "--env-file=tests/test.env", "--import", "tsx", "scripts/bench_search_workers.ts",
    "--child", "--budget", String(budget), "--variant", variant], { env, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  const latencies: number[] = [];
  let failures = 0;
  const m0 = machine();
  let swapPeak = m0.swapUsedMb;
  let pressurePeak = m0.pressureLevel;
  let sampling = false;
  const samplers: NodeJS.Timeout[] = [];
  proc.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
    const ready = /READY (\d+)/.exec(out);
    if (ready && !sampling) {
      sampling = true;
      const url = `http://127.0.0.1:${ready[1]}/health`;
      samplers.push(setInterval(() => {
        const t = performance.now();
        fetch(url).then((r) => r.text()).then(() => latencies.push(performance.now() - t), () => { failures += 1; });
      }, 100));
      samplers.push(setInterval(() => {
        const m = machine();
        swapPeak = Math.max(swapPeak, m.swapUsedMb);
        pressurePeak = Math.max(pressurePeak, m.pressureLevel);
      }, 1_000));
    }
  });
  const code = await new Promise<number | null>((resolve) => proc.on("exit", resolve));
  samplers.forEach(clearInterval);
  const m1 = machine();
  const line = /RESULT (.*)/.exec(out);
  if (code !== 0 || !line) throw new Error(`bench child (lanes ${lanes}, cache ${cacheMb}) exited ${code}`);
  return {
    ...JSON.parse(line[1]!),
    apiLatencyMs: { samples: latencies.length, failures, p50: pct(latencies, 50), p95: pct(latencies, 95),
      p99: pct(latencies, 99), max: pct(latencies, 100) },
    machine: { swapUsedMbStart: m0.swapUsedMb, swapUsedMbPeak: swapPeak, pressureLevelPeak: pressurePeak,
      pageoutsDelta: m1.pageouts - m0.pageouts, swapoutsDelta: m1.swapouts - m0.swapouts },
  };
}

async function main(): Promise<void> {
  if (args.includes("--child")) return child();
  if (args.includes("--stages")) return stages();
  if (args.includes("--prepare")) return prepare();
  const workers = (flag("workers") ?? "1,2,4").split(",").map(Number);
  const repeat = Number(flag("repeat") ?? 1);
  const budget = Number(flag("budget") ?? 12);
  const variant = flag("variant") ?? "same-warmup";
  const caches = (flag("cache") ?? "0,default").split(",");
  const outDir = flag("out");
  await prepare();
  const results: Record<string, unknown>[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const cacheMb of caches) {
      for (const lanes of workers) {
        const res = await runConfig(lanes, cacheMb === "default" ? "" : cacheMb, budget, variant);
        res.repeat = r;
        results.push(res);
        const c = res as { lanes: number; wallMs: number; useful: number; evalsPerSec: number; cpuCoresAvg: number;
          peakRssMb: number; apiLatencyMs: { p99: number }; financialDigest: string; cache: { hits: number; misses: number } };
        console.error(`bench: lanes=${c.lanes} cache=${cacheMb} wall=${c.wallMs}ms useful=${c.useful} `
          + `evals/s=${c.evalsPerSec} cpu=${c.cpuCoresAvg} cores rss=${c.peakRssMb}MB api p99=${c.apiLatencyMs.p99}ms `
          + `cache ${c.cache.hits}/${c.cache.misses} digest=${c.financialDigest.slice(0, 12)}`);
      }
    }
  }
  const digests = new Set(results.map((r) => `${r.financialDigest as string}/${r.rankingDigest as string}`));
  const summary = {
    label: "SYNTHETIC FIXTURE (SYNTHBENCHUSDT, generated in SQL); shared machine — other agents' work ran concurrently",
    host: { cores: os.availableParallelism(), totalMemGb: +(os.totalmem() / 2 ** 30).toFixed(1), platform: `${os.platform()} ${os.release()}`,
      node: process.version, loadavg1mAtEnd: +os.loadavg()[0]!.toFixed(2) },
    search: searchRequest(budget, variant),
    identicalFinancialOutputs: digests.size === 1,
    results,
  };
  const text = JSON.stringify(summary, null, 2);
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `bench-${variant}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(file, `${text}\n`);
    console.error(`bench: wrote ${file}`);
  }
  process.stdout.write(`${text}\n`);
  if (digests.size !== 1) process.exitCode = 1;
}

void main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
