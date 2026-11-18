/**
 * Research for `msb_sr` (MSB + VWAP/50 EMA, optional validated support, daily
 * pivot targets) with a train/test split.
 *
 *   node --import tsx scripts/research_msb_sr.ts --coins-file coins.txt \
 *     [--train 2024-11-17:2025-11-17] [--test 2025-11-17:2026-11-17] [--out reports/research_msb_sr]
 *
 * `--grid msb` (default) — ZigZag 5/10 × confirmed/early × every MSB / only after a validated
 * support test × candles allowed for the VWAP+EMA close (1 or 8) × target type
 * (fixed %, daily pivots, whichever is nearer) × 7 stops. Writes
 * all_settings.csv and leaderboard.json. `--grid support` instead buys the
 * validated support test itself: support timeframes × earlier tests needed ×
 * confirmation on the test candle × target type × 4 stops. `--grid strong`
 * repeats that for 4h-only supports and for supports with 3 earlier tests. (totals and per coin, both periods).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FeedStore } from "../src/engine/mtf";
import { klines, tickSizes } from "./lib/binanceCandles";
import { blank, figures, measure, merge, type Agg, type Fig } from "./lib/researchStats";
import { computeSignals, msbSrModule, resolveParams, type MsbSrParams } from "../src/engine/strategies/msb_sr";
import type { Interval } from "../src/types/market";

const CHART_TF: Interval = "15m";
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const span = (s: string): [number, number] => {
  const [a, b] = s.split(":");
  return [Date.parse(a!), Date.parse(b!)];
};

/** Each dimension: its column name, and its options as [value, params]. */
const MSB_SIGNAL_DIMS = {
  zigzag: [["5", { zigzag_len: 5 }], ["10", { zigzag_len: 10 }]],
  timing: [["confirmed", { entry_mode: "confirmed" }], ["early", { entry_mode: "early" }]],
  entry: [["every MSB", { entry_type: "msb" }], ["after support test", { entry_type: "sr" }]],
} as const;
const MSB_RUN_DIMS = {
  arm: [["same candle", { arm_bars: 1 }], ["within 8 candles", { arm_bars: 8 }]],
  tp: [["fixed %", { tp_mode: "pct" }], ["daily pivots", { tp_mode: "pivot" }], ["nearer of the two", { tp_mode: "nearest" }]],
  sl: [
    ["0.5% below VWAP", { sl_mode: "vwap" }],
    ["0.5% below 50 EMA", { sl_mode: "ema50" }],
    ["0.5% below lower of VWAP / 50 EMA", { sl_mode: "lower" }],
    ["0.5% below closest daily pivot", { sl_mode: "pivot" }],
    ["0.5% below last swing low", { sl_mode: "swing" }],
    ["MSB line − 1 ATR", { sl_mode: "msb_atr" }],
    ["1.5 ATR below entry", { sl_mode: "atr" }],
  ],
} as const;

/** `--grid support`: buy the validated support test itself, no MSB. */
const SUPPORT_SIGNAL_DIMS = {
  support_tfs: [["15m+1h+4h", { entry_type: "support", sr_use_15m: true }], ["1h+4h", { entry_type: "support", sr_use_15m: false }]],
  support_tests: [["1 earlier test", { sr_min_prior_tests: 1 }], ["2 earlier tests", { sr_min_prior_tests: 2 }]],
} as const;
/** `--grid strong`: stricter supports only (4h only, or 3 earlier tests). */
const STRONG_SIGNAL_DIMS = {
  support_tfs: [
    ["1h+4h", { entry_type: "support", sr_use_15m: false, sr_use_1h: true, sr_use_4h: true }],
    ["4h only", { entry_type: "support", sr_use_15m: false, sr_use_1h: false, sr_use_4h: true }],
  ],
  support_tests: [["2 earlier tests", { sr_min_prior_tests: 2 }], ["3 earlier tests", { sr_min_prior_tests: 3 }]],
} as const;
/** Combinations `--grid support` already covered. */
const STRONG_SKIP = (d: Record<string, string>) => d.support_tfs === "1h+4h" && d.support_tests === "2 earlier tests";
const SUPPORT_RUN_DIMS = {
  confirm: [["no confirmation", { support_confirm: "none" }], ["green candle", { support_confirm: "bullish" }], ["close above VWAP", { support_confirm: "vwap" }]],
  tp: MSB_RUN_DIMS.tp,
  sl: [
    ["0.5% below the support", { sl_mode: "support" }],
    ["support − 1 ATR", { sl_mode: "support_atr", sl_atr_mult: 1 }],
    ["1.5 ATR below entry", { sl_mode: "atr" }],
    ["0.5% below closest daily pivot", { sl_mode: "pivot" }],
  ],
} as const;

type Choice = { dims: Record<string, string>; p: Partial<MsbSrParams> };
function product(dims: Record<string, readonly (readonly [string, object])[]>): Choice[] {
  let out: Choice[] = [{ dims: {}, p: {} }];
  for (const [name, opts] of Object.entries(dims)) {
    out = out.flatMap((c) => opts.map(([v, p]) => ({ dims: { ...c.dims, [name]: v }, p: { ...c.p, ...(p as Partial<MsbSrParams>) } })));
  }
  return out;
}

async function main(): Promise<void> {
  const coinsFile = arg("coins-file");
  if (!coinsFile) throw new Error("--coins-file is required");
  const coins = readFileSync(coinsFile, "utf8").split(/[\s,]+/).filter((s) => s && !s.startsWith("#"));
  const train = span(arg("train") ?? "2024-11-17:2025-11-17");
  const test = span(arg("test") ?? "2025-11-17:2026-11-17");
  const stake = 1000;
  const fee = Number(arg("fee") ?? 0.1);
  const outDir = resolve(arg("out") ?? "reports/research_msb_sr");
  const cacheDir = resolve(arg("cache") ?? ".cache/klines");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  const from = Math.min(train[0], test[0]);
  const to = Math.max(train[1], test[1]);
  const ticks = await tickSizes(coins).catch(() => new Map<string, number>());

  const grid = arg("grid") ?? "msb";
  if (grid !== "msb" && grid !== "support" && grid !== "strong") throw new Error("--grid must be msb, support or strong");
  const SIGNAL_DIMS = grid === "msb" ? MSB_SIGNAL_DIMS : grid === "support" ? SUPPORT_SIGNAL_DIMS : STRONG_SIGNAL_DIMS;
  const RUN_DIMS = grid === "msb" ? MSB_RUN_DIMS : SUPPORT_RUN_DIMS;
  const signalSets = product(SIGNAL_DIMS as never).filter((c) => grid !== "strong" || !STRONG_SKIP(c.dims));
  const runSets = product(RUN_DIMS as never);
  const settingKey = (s: Choice, r: Choice) => JSON.stringify({ ...s.dims, ...r.dims });

  const totals = new Map<string, { train: Agg; test: Agg }>();
  const perCoin = new Map<string, Map<string, { train?: Agg; test?: Agg }>>();
  const usedCoins: string[] = [];
  const t0 = Date.now();

  for (const [ci, symbol] of coins.entries()) {
    const feeds = new FeedStore();
    try {
      for (const need of msbSrModule.requiredFeeds(resolveParams({}), CHART_TF)) {
        feeds.set(await klines(symbol, need.interval, from - msbSrModule.warmupMs(need), to, cacheDir));
      }
    } catch (e) {
      console.warn(`${symbol}: skipped — ${(e as Error).message}`);
      continue;
    }
    const chart = feeds.get(symbol, CHART_TF);
    usedCoins.push(symbol);
    for (const s of signalSets) {
      const sig = computeSignals(feeds, symbol, CHART_TF, resolveParams(s.p));
      for (const r of runSets) {
        const p = resolveParams({ ...s.p, ...r.p, qty_cash: stake });
        const key = settingKey(s, r);
        for (const [period, [a, b]] of [["train", train], ["test", test]] as const) {
          if (chart.time[chart.length - 1]! < a || chart.time[0]! > b || chart.time.findIndex((t) => t >= a) < 0) continue;
          const run = msbSrModule.runBars(feeds, symbol, CHART_TF, p, {
            initialCapital: stake * 100, commissionPct: fee, slippageTicks: 0,
            tickSize: ticks.get(symbol) ?? 1e-8, qtyCash: stake, qtyPctEquity: 0,
          }, { startMs: a, endMs: b }, sig);
          const curve = run.equityCurve;
          const net = (curve.at(-1)?.equity ?? stake * 100) - stake * 100;
          let peak = stake * 100, dd = 0;
          for (const pt of curve) { peak = Math.max(peak, pt.equity); dd = Math.max(dd, peak - Math.min(pt.equity, pt.low ?? pt.equity)); }
          const m = measure(run.broker.closed, net, dd, run.broker.positionQty > 0, run.broker.commissionPaid);
          m.below200 = run.regimeCounts.below;
          m.above200 = run.regimeCounts.above;
          const tot = totals.get(key) ?? { train: blank(), test: blank() };
          merge(tot[period], m);
          totals.set(key, tot);
          const coinMap = perCoin.get(key) ?? new Map();
          const entry = coinMap.get(symbol) ?? {};
          entry[period] = m;
          coinMap.set(symbol, entry);
          perCoin.set(key, coinMap);
        }
      }
    }
    console.log(`${ci + 1}/${coins.length} ${symbol} done (${Math.round((Date.now() - t0) / 1000)}s)`);
  }

  const dimNames = [...Object.keys(SIGNAL_DIMS), ...Object.keys(RUN_DIMS)];
  const cols = Object.keys(figures(blank(), stake)) as (keyof Fig)[];
  const csv = [[...dimNames, ...cols.map((c) => `train_${c}`), ...cols.map((c) => `test_${c}`)].join(",")];
  const coinCols = ["netPct", "trades", "winPct", "slHits", "tp1Hits", "trailExits", "worstCoinDdPct"] as const;
  const settings = [...totals.entries()].map(([key, t]) => {
    const dims = JSON.parse(key) as Record<string, string>;
    const tr = figures(t.train, stake), te = figures(t.test, stake);
    csv.push([...dimNames.map((d) => `"${dims[d]}"`), ...cols.map((c) => tr[c] ?? ""), ...cols.map((c) => te[c] ?? "")].join(","));
    const coinRows = (period: "train" | "test") => usedCoins.map((c) => {
      const a = perCoin.get(key)?.get(c)?.[period];
      if (!a) return null;
      const f = figures(a, stake);
      return coinCols.map((k) => f[k]);
    });
    return { dims, train: tr, test: te, coinsTrain: coinRows("train"), coinsTest: coinRows("test") };
  });
  writeFileSync(join(outDir, "all_settings.csv"), csv.join("\n") + "\n");
  writeFileSync(join(outDir, "leaderboard.json"), JSON.stringify({
    meta: {
      strategy: "msb_sr", grid, generated: new Date().toISOString(),
      train: train.map((v) => new Date(v).toISOString().slice(0, 10)),
      test: test.map((v) => new Date(v).toISOString().slice(0, 10)),
      stake, feePct: fee, coins: usedCoins, coinCols, dims: dimNames,
    },
    settings,
  }));
  console.log(`\n${settings.length} settings written to ${outDir}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
