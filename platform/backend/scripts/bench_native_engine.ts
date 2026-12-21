/**
 * R25 perf — native strategy engine benchmark + golden digest (no database, no network).
 *
 * DATA: SYNTHETIC deterministic fixture (tests/support/marketFixture.ts); the
 * parameters are the frozen golden ones (tests/support/goldenParams.json).
 * Not market data and not evidence about the strategies.
 *
 * For each strategy × window it times `module.runBars` — the bar loop one
 * backtest or one optimizer trial runs — and prints CPU ms (median of
 * --repeat), wall ms and a digest of trades + metrics, so a before/after
 * comparison proves identical output. `--grid N` also runs N parameter
 * variants (one numeric tunable stepped) to give the per-trial cost of a
 * settings search over the same feeds.
 *
 * Run (from platform/backend):
 *   node --no-maglev --import tsx scripts/bench_native_engine.ts [--repeat 3] [--grid 20] [--only key,key]
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { feedsFor, FIXTURE_SYMBOL, minuteSeries } from "../tests/support/marketFixture";
import type { Interval } from "../src/types/market";
import { noCorrections } from "../src/engine/corrections";
import { computeMetrics, toTradeRecords } from "../src/engine/metrics";
import { maRrV9Module } from "../src/engine/strategies/ma_rr_v9";
import { srTrendV10Module } from "../src/engine/strategies/srtrend_v10";
import { mtfLeanModule } from "../src/engine/strategies/mtf_lean";

const args = process.argv.slice(2);
const opt = (n: string): string | undefined => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const REPEAT = Number(opt("repeat") ?? 3);
const GRID = Number(opt("grid") ?? 0);
const ONLY = opt("only")?.split(",") ?? null;

const GOLDEN = JSON.parse(fs.readFileSync(path.join(process.env.NATIVE_BENCH_BACKEND ?? path.join(__dirname, ".."), "tests/support/goldenParams.json"), "utf8")) as
  Record<string, Record<string, unknown>>;
const BROKER = { initialCapital: 10_000, commissionPct: 0.1, slippageTicks: 2, tickSize: 0.01, qtyCash: 1000,
  qtyPctEquity: 0, corrections: noCorrections() };

type Mod = typeof maRrV9Module;
interface Case { key: string; module: Mod; tf: Interval; params: () => Record<string, unknown>; days: number }
const ma = (tfKey: string) => () => ({ ...GOLDEN[tfKey]! });
const lean = () => ({ ...GOLDEN["ma_rr_v9_15m"]!, ...GOLDEN["mtf_lean_recommended_DEXEUSDT"]! });
const CASES: Case[] = [
  { key: "ma_rr_v9-15m-1m", module: maRrV9Module, tf: "15m", params: ma("ma_rr_v9_15m"), days: 30 },
  { key: "ma_rr_v9-15m-1y", module: maRrV9Module, tf: "15m", params: ma("ma_rr_v9_15m"), days: 365 },
  { key: "ma_rr_v9-5m-1y", module: maRrV9Module, tf: "5m", params: ma("ma_rr_v9_15m"), days: 365 },
  { key: "srtrend-1h-1y", module: srTrendV10Module as unknown as Mod, tf: "1h", params: ma("ma_rr_v9_1h"), days: 365 },
  { key: "mtf_lean-15m-1y", module: mtfLeanModule as unknown as Mod, tf: "15m", params: lean, days: 365 },
  { key: "mtf_lean-5m-1y", module: mtfLeanModule as unknown as Mod, tf: "5m", params: lean, days: 365 },
];

const WARMUP_DAYS = 60;
const h = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);

function runCase(c: Case, raw: Record<string, unknown>, feeds: ReturnType<typeof feedsFor>) {
  const corrections = noCorrections();
  const p = (c.module.resolveParams as unknown as (x: unknown, k?: unknown) => never)(raw, corrections);
  const chart = feeds.get(FIXTURE_SYMBOL, c.tf);
  const from = chart.time.findIndex((t) => t >= chart.time[0]! + WARMUP_DAYS * 86_400_000);
  const range = { startMs: chart.time[from]!, endMs: chart.closeTime[chart.length - 1]! };
  const c0 = process.cpuUsage(), t0 = performance.now();
  const res = (c.module.runBars as unknown as (...a: never[]) => never)(
    feeds as never, FIXTURE_SYMBOL as never, c.tf as never, p, BROKER as never, range as never,
  ) as { broker: { closed: never[]; commissionPaid: number }; equityCurve: never[]; barsProcessed: number };
  const trades = toTradeRecords(res.broker.closed);
  const metrics = computeMetrics(res.broker.closed, res.equityCurve, BROKER.initialCapital, res.broker.commissionPaid);
  const cu = process.cpuUsage(c0);
  return { cpuMs: (cu.user + cu.system) / 1000, wallMs: performance.now() - t0, bars: res.barsProcessed,
    trades: trades.length, digest: h({ trades, metrics, eq: res.equityCurve }) };
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

for (const c of CASES) {
  if (ONLY && !ONLY.includes(c.key)) continue;
  const raw = c.params();
  const needs = (c.module.requiredFeeds as unknown as (p: never, tf: Interval, k?: unknown) => { interval: Interval }[])(
    (c.module.resolveParams as unknown as (x: unknown, k?: unknown) => never)(raw, noCorrections()), c.tf, noCorrections());
  const feeds = feedsFor(minuteSeries((c.days + WARMUP_DAYS) * 1440, 20240101), needs.map((n) => n.interval));
  const runs = Array.from({ length: REPEAT }, () => runCase(c, raw, feeds));
  if (new Set(runs.map((r) => r.digest)).size !== 1) throw new Error(`${c.key}: non-deterministic`);
  const row: Record<string, unknown> = { key: c.key, bars: runs[0]!.bars, trades: runs[0]!.trades,
    cpuMs: Math.round(median(runs.map((r) => r.cpuMs))), wallMs: Math.round(median(runs.map((r) => r.wallMs))),
    digest: runs[0]!.digest };
  if (GRID > 0) {
    // One numeric tunable stepped GRID times: a settings search's trials over the same feeds.
    const numeric = Object.entries(raw).find(([, v]) => typeof v === "number" && Number.isInteger(v) && (v as number) > 3);
    const digests: string[] = [];
    let cpu = 0;
    const c0 = performance.now();
    for (let g = 0; g < GRID; g++) {
      const variant = numeric ? { ...raw, [numeric[0]]: (numeric[1] as number) + (g % 7) - 3 } : raw;
      const r = runCase(c, variant, feeds);
      cpu += r.cpuMs; digests.push(r.digest);
    }
    Object.assign(row, { grid: GRID, gridParam: numeric?.[0] ?? null, gridCpuMs: Math.round(cpu),
      gridWallMs: Math.round(performance.now() - c0), gridDigest: h(digests) });
  }
  console.log(JSON.stringify(row));
}
