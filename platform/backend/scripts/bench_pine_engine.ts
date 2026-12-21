/**
 * R25 perf — Pine engine benchmark + golden digest (no database, no network).
 *
 * DATA: a SYNTHETIC deterministic fixture (tests/support/marketFixture.ts,
 * seeded LCG minute series folded to 5m). Not market data; it exercises the
 * interpreter and the order emulator, nothing more.
 *
 * Each workload runs `executePine` exactly as the Pine worker thread does for
 * `POST /api/pine/run` and for one settings-search combination, and prints:
 *   wall ms (median of --repeat), bars/s, and a SHA-256 digest of the whole
 *   response (trades, metrics, equity curve, plots, shapes, drawings) so a
 *   before/after comparison proves the output is byte-identical.
 *
 * Run (from platform/backend; on the shared machine through C/bin/heavy):
 *   node --no-maglev --import tsx scripts/bench_pine_engine.ts [--repeat 3] [--only name,name] [--json out.json]
 *
 * tsx keeps function names with esbuild's `__name` helper, which costs a call
 * every time a closure is created and distorts an interpreter profile. To
 * measure what production runs (tsc output, no helper), bundle first:
 *   npx esbuild scripts/bench_pine_engine.ts --bundle --platform=node --format=cjs \
 *     --sourcemap --external:pg --outfile=<tmp>/bench.cjs
 *   PINE_BENCH_ROOT=<repo>/platform node --no-maglev --enable-source-maps <tmp>/bench.cjs ...
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { aggregate, minuteSeries } from "../tests/support/marketFixture";
import { executePine } from "../src/pine/runner.worker";
import type { BrokerOptions } from "../src/engine/broker";
import type { Bars } from "../src/engine/mtf";
import { PineInterpreter } from "../src/pine/interpreter";
import { INTERVAL_MS, isInterval, type Interval } from "../src/types/market";

/** `normaliseTimeframe` from src/pine/strategyRun.ts (that module opens the database pool on import). */
function normaliseTimeframe(raw: string): Interval | null {
  const t = raw.trim();
  if (t === "") return null;
  const upper = t.toUpperCase();
  if (upper === "D" || upper === "1D") return "1d";
  if (/^\d+$/.test(t)) {
    const byMinutes: Record<number, Interval> = {
      1: "1m", 3: "3m", 5: "5m", 15: "15m", 30: "30m", 60: "1h", 120: "2h", 240: "4h", 360: "6h", 720: "12h", 1440: "1d",
    };
    return byMinutes[Number(t)] ?? null;
  }
  return isInterval(t) ? t : null;
}

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const REPEAT = Number(opt("repeat") ?? 3);
const ONLY = opt("only")?.split(",") ?? null;
const ROOT = process.env.PINE_BENCH_ROOT ?? path.resolve(__dirname, "../../..");

const SMA_CROSS = `//@version=6
strategy("SMA cross", overlay=true, initial_capital=1000, default_qty_type=strategy.cash, default_qty_value=930)
fast = input.int(10, "Fast")
slow = input.int(30, "Slow")
f = ta.sma(close, fast)
s = ta.sma(close, slow)
if ta.crossover(f, s)
    strategy.entry("L", strategy.long)
if ta.crossunder(f, s)
    strategy.close("L")
plot(f)
plot(s)
`;

const RSI_ATR = `//@version=6
strategy("RSI ATR", overlay=true, initial_capital=1000, default_qty_type=strategy.cash, default_qty_value=930)
len = input.int(14, "RSI length")
lo = input.int(30, "Oversold")
mult = input.float(2.0, "ATR mult")
r = ta.rsi(close, len)
a = ta.atr(14)
[macdLine, sig, hist] = ta.macd(close, 12, 26, 9)
var float stopPx = na
if ta.crossover(r, lo) and hist > 0 and strategy.position_size == 0
    strategy.entry("L", strategy.long)
    stopPx := close - a * mult
if strategy.position_size > 0
    strategy.exit("X", "L", stop=stopPx, limit=close + a * mult * 2)
plot(r)
plot(ta.ema(close, 50))
`;

interface Feed { bars: Bars; minute: Bars; folded: Map<string, Bars> }
function fiveMinute(days: number): Feed {
  const minute = minuteSeries(days * 1440, 7);
  return { bars: aggregate(minute, "5m"), minute, folded: new Map() };
}
/**
 * The higher-timeframe feeds the run route loads (`loadPineStrategyMarket`):
 * one per `meta.securityTimeframes` entry coarser than the chart, keyed as the
 * script spells it, folded from the same minute series.
 */
function htfFor(source: string, feed: Feed): Record<string, Bars> {
  const { meta } = PineInterpreter.compile(source);
  const htf: Record<string, Bars> = {};
  for (const raw of meta.securityTimeframes) {
    const tf = normaliseTimeframe(raw);
    if (!tf || INTERVAL_MS[tf] <= INTERVAL_MS["5m"]) continue;
    let b = feed.folded.get(tf);
    if (!b) { b = aggregate(feed.minute, tf); feed.folded.set(tf, b); }
    htf[raw] = b;
  }
  return htf;
}

const BROKER: BrokerOptions = {
  initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, tickSize: 0.01, qtyCash: 930,
};

interface Workload { name: string; source: string; days: number; params?: Record<string, number> }

function workloads(): Workload[] {
  const real = (f: string): string => readFileSync(path.join(ROOT, f), "utf8");
  return [
    { name: "sma-cross-1m-5m", source: SMA_CROSS, days: 30 },
    { name: "sma-cross-1y-5m", source: SMA_CROSS, days: 365 },
    { name: "rsi-atr-1m-5m", source: RSI_ATR, days: 30 },
    { name: "rsi-atr-1y-5m", source: RSI_ATR, days: 365 },
    { name: "alphatrend-3d-5m", source: real("alphatrendscalping.pine"), days: 3 },
    { name: "alphatrend-9d-5m", source: real("alphatrendscalping.pine"), days: 9 },
    { name: "alphatrend-1m-5m", source: real("alphatrendscalping.pine"), days: 30 },
    { name: "alphatrend-1y-5m", source: real("alphatrendscalping.pine"), days: 365 },
    { name: "master-3d-5m", source: real("master-trading-strategy.pine"), days: 3 },
    { name: "master-9d-5m", source: real("master-trading-strategy.pine"), days: 9 },
    { name: "master-1m-5m", source: real("master-trading-strategy.pine"), days: 30 },
    { name: "master-1y-5m", source: real("master-trading-strategy.pine"), days: 365 },
  ];
}

const digestOf = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);

function runOnce(w: Workload, bars: Bars, htf: Record<string, Bars>): { ms: number; cpuMs: number; digest: string; kind: string; trades: number } {
  const t0 = performance.now();
  const c0 = process.cpuUsage();
  const res = executePine({
    source: w.source, bars, startIdx: 0, endIdx: bars.length - 1, params: w.params,
    broker: BROKER, timeBudgetMs: 600_000, htf,
  });
  const ms = performance.now() - t0;
  const c = process.cpuUsage(c0);
  const cpuMs = (c.user + c.system) / 1000;
  const run = res.kind === "ok" ? res.run : res;
  const trades = res.kind === "ok" && Array.isArray(res.run.trades) ? (res.run.trades as unknown[]).length : -1;
  return { ms, cpuMs, digest: digestOf(run), kind: res.kind, trades };
}

const out: Record<string, unknown>[] = [];
const barsCache = new Map<number, Feed>();
for (const w of workloads()) {
  if (ONLY && !ONLY.includes(w.name)) continue;
  let feed = barsCache.get(w.days);
  if (!feed) { feed = fiveMinute(w.days); barsCache.set(w.days, feed); }
  const bars = feed.bars;
  const htf = htfFor(w.source, feed);
  const times: number[] = [];
  const cpus: number[] = [];
  let last = runOnce(w, bars, htf);
  times.push(last.ms);
  cpus.push(last.cpuMs);
  for (let i = 1; i < REPEAT; i += 1) {
    const r = runOnce(w, bars, htf);
    if (r.digest !== last.digest) throw new Error(`${w.name}: non-deterministic output`);
    times.push(r.ms);
    cpus.push(r.cpuMs);
    last = r;
  }
  times.sort((a, b) => a - b);
  cpus.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)]!;
  const row = { name: w.name, bars: bars.length, kind: last.kind, trades: last.trades,
    medianMs: Math.round(median), medianCpuMs: Math.round(cpus[Math.floor(cpus.length / 2)]!), minMs: Math.round(times[0]!), barsPerSec: Math.round(bars.length / (median / 1000)),
    digest: last.digest };
  out.push(row);
  console.log(JSON.stringify(row));
}
const file = opt("json");
if (file) {
  writeFileSync(file, JSON.stringify({ node: process.version, cpus: os.cpus().length, cpu: os.cpus()[0]?.model,
    at: new Date().toISOString(), repeat: REPEAT, results: out }, null, 2));
}
