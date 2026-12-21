/**
 * R26 perf — one native backtest and one settings search's trials, timed the
 * way the queue runs them, with a digest of every result for before/after.
 *
 * For each case it records wall ms (and allocation, peak RSS) for
 *   - `inproc`: `simulateNative` on this thread (first run = cold, then --repeat warm);
 *   - `worker`: `runNativeInWorker`, the queue's path — `coldMs` is the first run after an
 *               idle period (a new thread: on R26 builds the kept threads are ended first),
 *               `warmMs` the median of --repeat runs right after it (R26: on the kept thread);
 *   - `grid`:   one search: --grid trials over the same feeds, one tunable stepped, its own reuse
 *               scope. Search 1 starts cold (as above); searches 2..repeat+1 follow at once, each a
 *               NEW search (new scope: nothing kept from the previous one) → `warm*` = their median;
 * and a sha256 over the complete `NativeSimulationResult` JSON (metrics, trades,
 * equity, windows, logs) of each run, so two builds can be compared exactly.
 *
 * DATA: SYNTHETIC deterministic fixture (the tests' generator, inlined): never
 * market data, never a network or database read.
 *
 * Run what a built server runs — plain node on a compiled build, no TypeScript loader anywhere:
 *   npx esbuild scripts/bench_native_trials.ts --format=cjs --platform=node --outfile=<tmp>/bench.cjs
 *   BENCH_DIST=<a tsc build, e.g. dist> node --no-maglev <tmp>/bench.cjs [--repeat 5] [--grid 8] [--only a,b] [--modes inproc,worker,grid]
 * (`node --import tsx scripts/bench_native_trials.ts` runs from source; its worker threads load tsx too.)
 */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import v8 from "node:v8";
import path from "node:path";
import type { NativeSimulationInput } from "../src/engine/nativeRun";
import type { Bars } from "../src/engine/mtf";
import type { maRrV9Module } from "../src/engine/strategies/ma_rr_v9";
import type { Interval } from "../src/types/market";

const INTERVAL_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
const SYNTH_BASE = Date.UTC(2026, 5, 1);
/** The tests' generator (tests/support/nativeSynthetic.ts `synthetic`), inlined so this file compiles to plain JS. */
const noise = (x: number) => { const s = Math.sin(x * 12.9898) * 43758.5453; return s - Math.floor(s); };
function synthetic(_symbol: string, _interval: string, openTime: number) {
  const i = (openTime - SYNTH_BASE) / INTERVAL_MS["1h"]!;
  const close = 100 + 10 * Math.sin(i / 25) + 3 * Math.sin(i / 3.7) + 1.5 * (noise(i) - 0.5) + i * 0.01;
  const open = close - 0.8 * (noise(i + 0.5) - 0.5);
  return { open, high: Math.max(open, close) + 0.6 * noise(i + 0.25), low: Math.min(open, close) - 0.6 * noise(i + 0.75),
    close, volume: 10 + 50 * noise(i + 0.33) };
}

/*
 * BENCH_DIST=<dir>: the engine, worker pool and worker threads from a compiled build (`npm run build`'s
 * dist/, or `tsc --outDir <dir>`) — what a built server runs — instead of the TypeScript source.
 */
const LIB = process.env.BENCH_DIST ? path.resolve(process.env.BENCH_DIST) : path.join(__dirname, "../src");
/* eslint-disable @typescript-eslint/no-require-imports */
const { MODULES, nativeEngineIdentity, simulateNative } = require(path.join(LIB, "engine/nativeRun")) as typeof import("../src/engine/nativeRun");
const { runNativeInWorker, endIdleNativeThreads } = require(path.join(LIB, "pine/runInWorker")) as
  Partial<typeof import("../src/pine/runInWorker")> & Pick<typeof import("../src/pine/runInWorker"), "runNativeInWorker">;
/** End kept idle threads (R26 builds), so the next run starts a thread as after an idle period. Before R26 every run did. */
const coldStart = async (): Promise<void> => { await endIdleNativeThreads?.(); };
const mtf = require(path.join(LIB, "engine/mtf")) as typeof import("../src/engine/mtf");

/** R26: mark the fixture's feeds shared, as the prepared-feed cache marks its entries (absent before R26). */
const markShared = (feeds: Bars[]): void => {
  const mark = (mtf as unknown as { markSharedFeed?: (b: Bars) => void }).markSharedFeed;
  for (const f of feeds) mark?.(f);
};
/** Every search gets a scope of its own: nothing kept from an earlier search is reused. */
let searchNo = 0;
const newSearchScope = () => ({ scope: `bench:search-${++searchNo}` });

const args = process.argv.slice(2);
const opt = (n: string): string | undefined => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const REPEAT = Number(opt("repeat") ?? 3);
const GRID = Number(opt("grid") ?? 12);
const ONLY = opt("only")?.split(",") ?? null;
const MODES = (opt("modes") ?? "inproc,worker,grid").split(",");

const H = INTERVAL_MS["1h"]!;
const BASE = Date.UTC(2020, 0, 1);

/** SYNTHETIC: `n` chart bars of `tf` plus every feed the strategy reads, with its warm-up. */
function input(key: string, tf: Interval, n: number, params: Record<string, unknown>): NativeSimulationInput {
  const module = MODULES[key] as typeof maRrV9Module;
  const resolved = module.resolveParams(params as never);
  const startMs = BASE + 2000 * H;
  const endMs = startMs + n * INTERVAL_MS[tf]!;
  const feeds: Bars[] = module.requiredFeeds(resolved, tf).map((need) => {
    const symbol = need.symbol ?? "SYNTHUSD";
    const step = INTERVAL_MS[need.interval]!;
    const from = Math.ceil((startMs - module.warmupMs(need)) / step) * step;
    const b: Bars = { symbol, interval: need.interval, time: [], open: [], high: [], low: [], close: [], volume: [],
      closeTime: [], length: 0 };
    for (let t = from; t <= endMs; t += step) {
      // Shifted so the fixture's 1h-periodic generator gives each case the same shape.
      const c = synthetic(symbol, need.interval, t - BASE + Date.UTC(2026, 5, 1));
      b.time.push(t); b.open.push(c.open); b.high.push(c.high); b.low.push(c.low);
      b.close.push(c.close); b.volume.push(c.volume); b.closeTime.push(t + step - 1);
    }
    b.length = b.time.length;
    return b;
  });
  return {
    strategyKey: key,
    row: { symbol: "SYNTHUSD", timeframe: tf, params: params as never, initialCapital: 10_000, commissionPct: 0.1,
      slippageTicks: 2, holdoutFraction: 0.2 },
    feeds, magnifierInterval: feeds.some((f) => f.interval === "1m") ? "1m" : null, startMs, endMs,
    tickSize: 0.01, qtyStep: 0, minNotional: 0, entryQtyStep: null, halfSpread: null, entryUnit: "unit",
    minHoldoutBars: 0, engine: nativeEngineIdentity(),
  };
}

interface Case { name: string; key: string; tf: Interval; n: number; params: Record<string, unknown>; tune: string; steps: number[] }
const CASES: Case[] = [
  { name: "ma_rr_v9-15m-10k", key: "ma_rr_v9", tf: "15m", n: 10_000, params: { qty_cash: 1000 }, tune: "", steps: [] },
  { name: "ma_rr_v9-15m-100k", key: "ma_rr_v9", tf: "15m", n: 100_000, params: { qty_cash: 1000 }, tune: "", steps: [] },
  { name: "srtrend_v10-1h-10k", key: "srtrend_v10", tf: "1h", n: 10_000, params: { qty_cash: 1000 }, tune: "", steps: [] },
  { name: "msb_sr-15m-100k", key: "msb_sr", tf: "15m", n: 100_000, params: { qty_cash: 1000 }, tune: "", steps: [] },
  { name: "msb_st-1h-10k", key: "msb_st", tf: "1h", n: 10_000, params: { qty_cash: 1000 }, tune: "", steps: [] },
  { name: "mtf_lean-15m-100k", key: "mtf_lean", tf: "15m", n: 100_000, params: { qty_cash: 1000 }, tune: "", steps: [] },
];

const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const spread = (xs: number[]): string => `${Math.round(Math.min(...xs))}–${Math.round(Math.max(...xs))}`;
const alloc = (): number => (v8.getHeapStatistics() as unknown as { total_allocated_bytes: number }).total_allocated_bytes;

async function measure<T>(f: () => Promise<T> | T): Promise<{ wall: number; cpu: number; mb: number; out: T }> {
  const a0 = alloc(), c0 = process.cpuUsage(), t0 = performance.now();
  const out = await f();
  const cu = process.cpuUsage(c0);
  return { wall: performance.now() - t0, cpu: (cu.user + cu.system) / 1000, mb: (alloc() - a0) / 2 ** 20, out };
}

/** A tunable to step for the grid: the case's own, else the first integer one above 3. */
function variants(c: Case, base: NativeSimulationInput): NativeSimulationInput[] {
  const module = MODULES[c.key] as typeof maRrV9Module;
  const resolved = module.resolveParams(c.params as never) as unknown as Record<string, unknown>;
  let name = c.tune;
  let values = c.steps;
  if (!name) {
    const found = Object.entries(resolved).find(([k, v]) => typeof v === "number" && Number.isInteger(v) && v > 3 && !k.startsWith("qty"));
    name = found?.[0] ?? "";
    values = found ? [-3, -2, -1, 0, 1, 2, 3].map((d) => (found[1] as number) + d) : [];
  }
  const out: NativeSimulationInput[] = [];
  for (let g = 0; g < GRID; g++) {
    const params = name ? { ...c.params, [name]: values[g % values.length] } : c.params;
    out.push({ ...base, row: { ...base.row, params: params as never } });
  }
  return out;
}

/** Peak resident memory of the whole process (every worker thread included), sampled every 20 ms. */
let peakRss = 0;
setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 20).unref();

async function main(): Promise<void> {
  console.log(JSON.stringify({ node: process.version, execArgv: process.execArgv, lib: LIB, repeat: REPEAT, grid: GRID }));
  for (const c of CASES) {
    if (ONLY && !ONLY.includes(c.name)) continue;
    const base = input(c.key, c.tf, c.n, c.params);
    const row: Record<string, unknown> = { case: c.name, feeds: base.feeds.map((f) => `${f.interval}:${f.length}`).join(" ") };
    const digests = new Set<string>();
    if (MODES.includes("inproc")) {
      const runs = [];
      for (let r = 0; r < REPEAT + 1; r++) runs.push(await measure(() => simulateNative(base)));
      for (const r of runs) digests.add(sha(r.out));
      const warm = runs.slice(1);
      row.trades = runs[0]!.out.trades.length;
      row.inproc = { coldMs: Math.round(runs[0]!.wall), warmMs: Math.round(median(warm.map((r) => r.wall))),
        warmSpread: spread(warm.map((r) => r.wall)), cpuMs: Math.round(median(warm.map((r) => r.cpu))),
        allocMb: Math.round(median(warm.map((r) => r.mb))) };
    }
    if (MODES.includes("worker")) {
      // Cold: the first run after an idle period (a new thread, cold JIT). Warm: --repeat runs right after it.
      await coldStart();
      const cold = await measure(() => runNativeInWorker(base));
      const runs = [];
      for (let r = 0; r < REPEAT; r++) runs.push(await measure(() => runNativeInWorker(base)));
      for (const r of [cold, ...runs]) digests.add(sha(r.out));
      row.worker = { coldMs: Math.round(cold.wall), warmMs: Math.round(median(runs.map((r) => r.wall))),
        warmSpread: spread(runs.map((r) => r.wall)) };
    }
    if (MODES.includes("grid") && GRID > 0) {
      markShared(base.feeds);
      const trials = variants(c, base);
      const reps = [];
      const gridDigests: string[][] = [];
      // Search 1 starts cold (after an idle period); searches 2..repeat+1 follow at once. Each is a new search:
      // its own scope, so no feed or signal of an earlier search is reused.
      await coldStart();
      for (let r = 0; r < REPEAT + 1; r++) {
        const ds: string[] = [];
        const scope = newSearchScope();
        reps.push(await measure(async () => { for (const t of trials) ds.push(sha(await runNativeInWorker(t, undefined, undefined, scope))); }));
        gridDigests.push(ds);
      }
      if (new Set(gridDigests.map((d) => d.join())).size !== 1) throw new Error(`${c.name}: grid not deterministic`);
      const warm = reps.slice(1).map((r) => r.wall);
      row.grid = { trials: GRID, coldMs: Math.round(reps[0]!.wall), warmMs: Math.round(median(warm)), warmSpread: spread(warm),
        coldTrialsPerS: +(GRID / (reps[0]!.wall / 1000)).toFixed(2), warmTrialsPerS: +(GRID / (median(warm) / 1000)).toFixed(2),
        peakRssMb: Math.round(peakRss / 2 ** 20), digest: sha(gridDigests[0]) };
    }
    if (digests.size > 1) throw new Error(`${c.name}: in-process / worker results differ (${[...digests].join(", ")})`);
    if (digests.size === 1) row.digest = [...digests][0];
    console.log(JSON.stringify(row));
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
