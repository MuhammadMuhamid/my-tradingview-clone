/**
 * TP / SL research for `msb_st`, with a train/test split so the "best"
 * settings are not just the ones that happened to fit the data.
 *
 *   node --import tsx scripts/research_msb_st.ts --coins-file coins.txt \
 *     --train 2024-11-17:2025-11-17 --test 2025-11-17:2026-11-17 --out reports/research
 *
 * For every entry setup (ZigZag 10/20 × confirmed / early entry × closed / live
 * 4h Supertrend) and every exit combination (stop type, TP1 level and size,
 * trailing EMA, the 50 EMA entry filter) it runs every coin in both periods.
 * Settings are ranked on the TRAIN period only; the TEST period is what they
 * would have earned afterwards.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FeedStore } from "../src/engine/mtf";
import { klines, tickSizes } from "./lib/binanceCandles";
import { computeSignals, msbStModule, resolveParams, type MsbStParams, type MsbStSignals } from "../src/engine/strategies/msb_st";
import type { Interval } from "../src/types/market";
import type { ClosedLeg } from "../src/engine/broker";

const CHART_TF: Interval = "15m";
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const span = (s: string): [number, number] => {
  const [a, b] = s.split(":");
  return [Date.parse(a!), Date.parse(b!)];
};

const ENTRY_SETUPS: { name: string; p: Partial<MsbStParams> }[] = [];
for (const zz of [10, 20]) {
  ENTRY_SETUPS.push({ name: `zz${zz} confirmed`, p: { zigzag_len: zz, entry_mode: "confirmed", st_live: false } });
  ENTRY_SETUPS.push({ name: `zz${zz} early`, p: { zigzag_len: zz, entry_mode: "early", st_live: false } });
  ENTRY_SETUPS.push({ name: `zz${zz} early live4h`, p: { zigzag_len: zz, entry_mode: "early", st_live: true } });
}

const STOPS: { name: string; p: Partial<MsbStParams> }[] = [
  { name: "50 EMA", p: { sl_mode: "stop" } },
  { name: "50 EMA-1ATR", p: { sl_mode: "ema_atr", sl_atr_mult: 1 } },
  { name: "50 EMA-2ATR", p: { sl_mode: "ema_atr", sl_atr_mult: 2 } },
  { name: "MSB line", p: { sl_mode: "msb_line", sl_atr_mult: 0 } },
  { name: "MSB line-0.5ATR", p: { sl_mode: "msb_line", sl_atr_mult: 0.5 } },
  { name: "MSB line-1ATR", p: { sl_mode: "msb_line", sl_atr_mult: 1 } },
  { name: "2%", p: { sl_mode: "pct", sl_pct: 2 } },
  { name: "3%", p: { sl_mode: "pct", sl_pct: 3 } },
  { name: "5%", p: { sl_mode: "pct", sl_pct: 5 } },
];
const TPS: { name: string; p: Partial<MsbStParams> }[] = [];
for (const tp of [1.5, 2.5, 4, 6]) {
  TPS.push({ name: `all at +${tp}%`, p: { tp1_pct: tp, tp1_size: 100 } });
  for (const trail of [21, 50]) {
    TPS.push({ name: `50% at +${tp}% + rest ${trail} EMA`, p: { tp1_pct: tp, tp1_size: 50, trail_ema_len: trail } });
  }
}
const FILTERS = [
  { name: "", p: { entry_above_ema: false } },
  { name: "close>50EMA", p: { entry_above_ema: true } },
];

/** Everything measured for one setting, summed over coins (or for one coin). */
interface Agg {
  net: number; entries: number; wins: number; losses: number;
  grossWin: number; grossLoss: number;
  /** Entries whose last exit was the stop: before TP1, or after TP1 on the runner. */
  slHits: number; slBeforeTp1: number; slAfterTp1: number;
  tp1Hits: number;
  /** Entries closed entirely at the target (TP1 sized 100%). */
  fullTp: number;
  /** Runners closed by the trailing EMA. */
  trailExits: number;
  openAtEnd: number;
  fees: number; barsHeld: number;
  bestTrade: number; worstTrade: number; maxLossStreak: number;
  coins: number; coinsUp: number; worstDd: number;
}
const blank = (): Agg => ({
  net: 0, entries: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0,
  slHits: 0, slBeforeTp1: 0, slAfterTp1: 0, tp1Hits: 0, fullTp: 0, trailExits: 0, openAtEnd: 0,
  fees: 0, barsHeld: 0, bestTrade: -Infinity, worstTrade: Infinity, maxLossStreak: 0,
  coins: 0, coinsUp: 0, worstDd: 0,
});

/** One coin's run, measured. */
function measure(closed: readonly ClosedLeg[], net: number, dd: number, open: boolean, fees: number): Agg {
  const a = blank();
  const byEntry = new Map<number, ClosedLeg[]>();
  for (const l of closed) {
    const list = byEntry.get(l.entryTime) ?? [];
    list.push(l);
    byEntry.set(l.entryTime, list);
  }
  let streak = 0;
  for (const legs of [...byEntry.values()].sort((x, y) => x[0]!.entryTime - y[0]!.entryTime)) {
    const pnl = legs.reduce((s, l) => s + (l.pnl ?? 0), 0);
    const tp1 = legs.some((l) => l.exitReason === "TP1");
    const last = legs.reduce((x, y) => ((y.exitTime ?? 0) >= (x.exitTime ?? 0) ? y : x));
    const sl = (last.exitReason ?? "").startsWith("SL");
    a.entries++;
    if (pnl > 0) { a.wins++; a.grossWin += pnl; streak = 0; } else { a.losses++; a.grossLoss -= pnl; streak++; }
    a.maxLossStreak = Math.max(a.maxLossStreak, streak);
    if (tp1) a.tp1Hits++;
    if (sl) { a.slHits++; if (tp1) a.slAfterTp1++; else a.slBeforeTp1++; }
    if (tp1 && legs.every((l) => l.exitReason === "TP1")) a.fullTp++;
    if ((last.exitReason ?? "").startsWith("TP2")) a.trailExits++;
    a.barsHeld += Math.max(...legs.map((l) => l.exitBar)) - legs[0]!.entryBar;
    a.bestTrade = Math.max(a.bestTrade, pnl);
    a.worstTrade = Math.min(a.worstTrade, pnl);
  }
  a.net = net; a.fees = fees; a.worstDd = dd; a.openAtEnd = open ? 1 : 0;
  a.coins = 1; a.coinsUp = net > 0 ? 1 : 0;
  return a;
}

function merge(into: Agg, x: Agg): void {
  for (const k of ["net", "entries", "wins", "losses", "grossWin", "grossLoss", "slHits", "slBeforeTp1", "slAfterTp1",
    "tp1Hits", "fullTp", "trailExits", "openAtEnd", "fees", "barsHeld", "coins", "coinsUp"] as const) into[k] += x[k];
  into.bestTrade = Math.max(into.bestTrade, x.bestTrade);
  into.worstTrade = Math.min(into.worstTrade, x.worstTrade);
  into.maxLossStreak = Math.max(into.maxLossStreak, x.maxLossStreak);
  into.worstDd = Math.max(into.worstDd, x.worstDd);
}

async function main(): Promise<void> {
  const coinsFile = arg("coins-file");
  if (!coinsFile) throw new Error("--coins-file is required");
  const coins = readFileSync(coinsFile, "utf8").split(/[\s,]+/).filter((s) => s && !s.startsWith("#"));
  const train = span(arg("train") ?? "2024-11-17:2025-11-17");
  const test = span(arg("test") ?? "2025-11-17:2026-11-17");
  const stake = 1000;
  const fee = Number(arg("fee") ?? 0.1);
  const outDir = resolve(arg("out") ?? "reports/research_msb_st");
  const cacheDir = resolve(arg("cache") ?? ".cache/klines");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  const from = Math.min(train[0], test[0]);
  const to = Math.max(train[1], test[1]);
  const ticks = await tickSizes(coins).catch(() => new Map<string, number>());

  // key = entry | stop | tp | filter | period → totals, and the same per coin.
  const results = new Map<string, Agg>();
  const perCoin = new Map<string, Map<string, Agg>>();
  const usedCoins: string[] = [];

  const t0 = Date.now();
  for (const [ci, symbol] of coins.entries()) {
    const feeds = new FeedStore();
    const needs = msbStModule.requiredFeeds(resolveParams({}), CHART_TF);
    try {
      for (const need of needs) {
        feeds.set(await klines(symbol, need.interval, from - msbStModule.warmupMs(need) * 2, to, cacheDir));
      }
    } catch (e) {
      console.warn(`${symbol}: skipped — ${(e as Error).message}`);
      continue;
    }
    const chart = feeds.get(symbol, CHART_TF);
    usedCoins.push(symbol);
    for (const entry of ENTRY_SETUPS) {
      for (const filter of FILTERS) {
        const sigParams = resolveParams({ ...entry.p, ...filter.p });
        const sig: MsbStSignals = computeSignals(feeds, symbol, CHART_TF, sigParams);
        for (const stop of STOPS) for (const tp of TPS) {
          const p = resolveParams({ ...entry.p, ...filter.p, ...stop.p, ...tp.p, qty_cash: stake });
          for (const [period, [s, e]] of [["train", train], ["test", test]] as const) {
            if (chart.time[chart.length - 1]! < s || chart.time[0]! > e) continue;
            if (chart.time.findIndex((t) => t >= s) < 0) continue;
            const run = msbStModule.runBars(feeds, symbol, CHART_TF, p, {
              initialCapital: stake * 100, commissionPct: fee, slippageTicks: 0,
              tickSize: ticks.get(symbol) ?? 1e-8, qtyCash: stake, qtyPctEquity: 0,
            }, { startMs: s, endMs: e }, sig);
            const curve = run.equityCurve;
            const net = (curve.at(-1)?.equity ?? stake * 100) - stake * 100;
            let peak = stake * 100, dd = 0;
            for (const pt of curve) { peak = Math.max(peak, pt.equity); dd = Math.max(dd, peak - Math.min(pt.equity, pt.low ?? pt.equity)); }
            const m = measure(run.broker.closed, net, dd, run.broker.positionQty > 0, run.broker.commissionPaid);
            const key = [entry.name, stop.name, tp.name, filter.name, period].join("|");
            const total = results.get(key) ?? blank();
            merge(total, m);
            results.set(key, total);
            const coinMap = perCoin.get(key) ?? new Map<string, Agg>();
            coinMap.set(symbol, m);
            perCoin.set(key, coinMap);
          }
        }
      }
    }
    console.log(`${ci + 1}/${coins.length} ${symbol} done (${Math.round((Date.now() - t0) / 1000)}s)`);
  }

  // ── One row per setting, train and test side by side ────────────────────
  type Row = { entry: string; stop: string; tp: string; filter: string; train: Agg; test: Agg };
  const rows = new Map<string, Row>();
  for (const [key, agg] of results) {
    const [entry, stop, tp, filter, period] = key.split("|") as [string, string, string, string, "train" | "test"];
    const id = [entry, stop, tp, filter].join("|");
    const row = rows.get(id) ?? { entry, stop, tp, filter, train: blank(), test: blank() };
    row[period] = agg;
    rows.set(id, row);
  }
  const all = [...rows.values()];
  const r2 = (v: number) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  const figures = (a: Agg) => ({
    netPct: r2(a.coins ? (a.net / (a.coins * stake)) * 100 : 0),
    netUsd: r2(a.net),
    coins: a.coins, coinsUp: a.coinsUp,
    trades: a.entries, wins: a.wins, losses: a.losses,
    winPct: r2(a.entries ? (a.wins / a.entries) * 100 : 0),
    pf: a.grossLoss > 0 ? r2(a.grossWin / a.grossLoss) : null,
    avgWin: r2(a.wins ? a.grossWin / a.wins : 0),
    avgLoss: r2(a.losses ? -a.grossLoss / a.losses : 0),
    expectancy: r2(a.entries ? a.net / a.entries : 0),
    slHits: a.slHits, slBeforeTp1: a.slBeforeTp1, slAfterTp1: a.slAfterTp1,
    tp1Hits: a.tp1Hits, fullTp: a.fullTp, trailExits: a.trailExits, openAtEnd: a.openAtEnd,
    slPct: r2(a.entries ? (a.slHits / a.entries) * 100 : 0),
    tp1Pct: r2(a.entries ? (a.tp1Hits / a.entries) * 100 : 0),
    fees: r2(a.fees),
    avgHoldHours: r2(a.entries ? (a.barsHeld / a.entries) / 4 : 0),
    bestTrade: r2(a.bestTrade), worstTrade: r2(a.worstTrade),
    maxLossStreak: a.maxLossStreak,
    worstCoinDdPct: r2((a.worstDd / stake) * 100),
  });
  type Fig = ReturnType<typeof figures>;
  const cols = Object.keys(figures(blank())) as (keyof Fig)[];
  const header = ["entry", "stop", "tp", "filter", ...cols.map((c) => `train_${c}`), ...cols.map((c) => `test_${c}`)].join(",");
  const csvRows = all.map((r) => {
    const t = figures(r.train), u = figures(r.test);
    return [r.entry, r.stop, r.tp, r.filter, ...cols.map((c) => t[c] ?? ""), ...cols.map((c) => u[c] ?? "")].join(",");
  });
  writeFileSync(join(outDir, "all_settings.csv"), [header, ...csvRows].join("\n") + "\n");

  // The leaderboard page reads this: totals plus a compact per-coin table.
  const coinCols = ["netPct", "trades", "winPct", "slHits", "tp1Hits", "trailExits", "worstCoinDdPct"] as const;
  const json = {
    meta: {
      generated: new Date().toISOString(),
      train: [new Date(train[0]).toISOString().slice(0, 10), new Date(train[1]).toISOString().slice(0, 10)],
      test: [new Date(test[0]).toISOString().slice(0, 10), new Date(test[1]).toISOString().slice(0, 10)],
      stake, feePct: fee, coins: usedCoins, coinCols,
    },
    settings: all.map((r) => {
      const id = [r.entry, r.stop, r.tp, r.filter].join("|");
      const coinRows = (period: "train" | "test") => {
        const m = perCoin.get(`${id}|${period}`);
        return usedCoins.map((c) => {
          const a = m?.get(c);
          if (!a) return null;
          const f = figures(a);
          return coinCols.map((k) => f[k]);
        });
      };
      return { entry: r.entry, stop: r.stop, tp: r.tp, filter: r.filter || "none",
        train: figures(r.train), test: figures(r.test), coinsTrain: coinRows("train"), coinsTest: coinRows("test") };
    }),
  };
  writeFileSync(join(outDir, "leaderboard.json"), JSON.stringify(json));
  console.log(`\n${all.length} settings written to ${outDir} (all_settings.csv, leaderboard.json)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
