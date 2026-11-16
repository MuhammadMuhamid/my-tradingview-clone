/**
 * Batch backtest of `msb_st` (MSB + 4h Supertrend) across many coins, for both
 * systems: ZigZag 20 and ZigZag 10. Runs the same engine module the platform's
 * backtester runs, but needs no database: candles come from Binance's public
 * market-data API and are cached on disk.
 *
 *   node --import tsx scripts/backtest_msb_st.ts \
 *     --coins BTCUSDT,ETHUSDT,... | --coins-file coins.txt \
 *     [--from 2025-11-17] [--to 2026-11-17] [--stake 1000] [--fee 0.1] \
 *     [--slippage-ticks 0] [--sl-mode stop|close|ema_atr|msb_line] [--sl-atr-mult 1] [--entry-above-ema] [--out reports/msb_st] \
 *     [--cache .cache/klines]
 *
 * Every coin is traded with its own fixed stake (no compounding), so the coin
 * results add up: "net %" is profit over that one stake.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { FeedStore, type Bars } from "../src/engine/mtf";
import { computeMetrics, entryFigures } from "../src/engine/metrics";
import { describeCorrections } from "../src/engine/corrections";
import { INTERVAL_MS, type Interval } from "../src/types/market";
import {
  msbStModule, MSB_ST_PRESETS, resolveParams, type MsbStParams,
} from "../src/engine/strategies/msb_st";
import type { ClosedLeg } from "../src/engine/broker";

const API = "https://data-api.binance.vision";
const CHART_TF: Interval = "15m";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.json();
    if (attempt >= 4 || (res.status !== 429 && res.status < 500)) {
      throw new Error(`${res.status} ${res.statusText} for ${url.replace(API, "")}`);
    }
    await sleep(1000 * 2 ** attempt);
  }
}

type Kline = [number, string, string, string, string, string, number];

async function klines(symbol: string, interval: Interval, from: number, to: number, cacheDir: string): Promise<Bars> {
  const file = join(cacheDir, `${encodeURIComponent(symbol)}_${interval}_${from}_${to}.json`);
  let rows: Kline[];
  if (existsSync(file)) {
    rows = JSON.parse(readFileSync(file, "utf8")) as Kline[];
  } else {
    rows = [];
    let cursor = from;
    while (cursor < to) {
      const url = `${API}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}` +
        `&startTime=${cursor}&endTime=${to}&limit=1000`;
      const page = (await getJson(url)) as Kline[];
      if (page.length === 0) break;
      rows.push(...page);
      cursor = page[page.length - 1]![0] + INTERVAL_MS[interval];
      if (page.length < 1000) break;
    }
    writeFileSync(file, JSON.stringify(rows));
  }
  // Only closed candles: a still-forming bar would be a lookahead.
  const now = Date.now();
  rows = rows.filter((k) => k[6] < now);
  const n = rows.length;
  const bars: Bars = {
    symbol, interval, length: n,
    time: rows.map((k) => k[0]), open: rows.map((k) => +k[1]), high: rows.map((k) => +k[2]),
    low: rows.map((k) => +k[3]), close: rows.map((k) => +k[4]), volume: rows.map((k) => +k[5]),
    closeTime: rows.map((k) => k[6]),
  };
  for (let i = 1; i < n; i++) {
    const step = bars.time[i]! - bars.time[i - 1]!;
    if (step !== INTERVAL_MS[interval]) {
      console.warn(`  ${symbol} ${interval}: gap of ${step / INTERVAL_MS[interval]} bars at ${new Date(bars.time[i]!).toISOString()}`);
    }
  }
  return bars;
}

async function tickSizes(symbols: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const info = (await getJson(`${API}/api/v3/exchangeInfo?symbols=${encodeURIComponent(JSON.stringify(symbols))}`)) as {
    symbols: { symbol: string; filters: { filterType: string; tickSize?: string }[] }[];
  };
  for (const s of info.symbols) {
    const f = s.filters.find((x) => x.filterType === "PRICE_FILTER");
    if (f?.tickSize) out.set(s.symbol, Number(f.tickSize));
  }
  return out;
}

interface CoinResult {
  system: string;
  symbol: string;
  firstBar: string;
  entries: number;
  winRate: number;
  netPct: number;
  netUsd: number;
  profitFactor: number | null;
  maxDdPct: number;
  avgTradePct: number;
  tp1HitPct: number;
  stopOuts: number;
  trailExits: number;
  buyHoldPct: number;
  openAtEnd: boolean;
}

const fmt = (v: number | null, d = 2) => (v === null || !Number.isFinite(v) ? "–" : v.toFixed(d));

async function main(): Promise<void> {
  const coinsArg = arg("coins");
  const coinsFile = arg("coins-file");
  const coins = (coinsFile ? readFileSync(coinsFile, "utf8") : coinsArg ?? "")
    .split(/[\s,]+/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
  if (coins.length === 0) throw new Error("pass --coins A,B,C or --coins-file");

  const to = arg("to") ? Date.parse(arg("to")!) : Date.now();
  const from = arg("from") ? Date.parse(arg("from")!) : to - 365 * 86_400_000;
  const stake = Number(arg("stake") ?? 1000);
  const fee = Number(arg("fee") ?? 0.1);
  const slippageTicks = Number(arg("slippage-ticks") ?? 0);
  const slMode = arg("sl-mode") ?? "stop";
  const slAtrMult = Number(arg("sl-atr-mult") ?? 1);
  const entryAboveEma = process.argv.includes("--entry-above-ema");
  const stopLabel = (slMode === "ema_atr" || slMode === "msb_line" ? `${slMode} − ${slAtrMult}×ATR` : slMode)
    + (entryAboveEma ? ", entry only on a close above the 50 EMA" : "");
  const outDir = resolve(arg("out") ?? "reports/msb_st");
  const cacheDir = resolve(arg("cache") ?? ".cache/klines");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  console.log(describeCorrections());
  console.log(`${coins.length} coins, ${new Date(from).toISOString().slice(0, 10)} → ${new Date(to).toISOString().slice(0, 10)}, ` +
    `stake ${stake} per coin, fee ${fee}% per side, SL ${stopLabel}`);

  const ticks = await tickSizes(coins).catch((e) => {
    console.warn(`exchangeInfo failed (${(e as Error).message}); using 1e-8 ticks`);
    return new Map<string, number>();
  });

  const results: CoinResult[] = [];
  const tradeLines: string[] = ["system,symbol,entry_time,exit_time,entry_price,exit_price,qty,pnl,pnl_pct,exit_reason"];

  for (const symbol of coins) {
    const params0 = resolveParams({ sl_mode: slMode, sl_atr_mult: slAtrMult, entry_above_ema: entryAboveEma });
    const needs = msbStModule.requiredFeeds(params0, CHART_TF);
    const feeds = new FeedStore();
    try {
      for (const need of needs) {
        // The ZigZag-20 preset has the longest warmup; load once for both.
        const warm = msbStModule.warmupMs(need) * 2;
        feeds.set(await klines(symbol, need.interval, from - warm, to, cacheDir));
      }
    } catch (e) {
      console.warn(`${symbol}: skipped — ${(e as Error).message}`);
      continue;
    }
    const chart = feeds.get(symbol, CHART_TF);
    if (chart.length === 0 || chart.time[chart.length - 1]! < from) {
      console.warn(`${symbol}: no 15m data in range — skipped`);
      continue;
    }
    const firstIn = chart.time.findIndex((t) => t >= from);
    const lastIdx = chart.length - 1;
    const buyHoldPct = (chart.close[lastIdx]! / chart.open[firstIn]! - 1) * 100;

    for (const [system, preset] of Object.entries(MSB_ST_PRESETS)) {
      /*
       * Every signal trades the same fixed stake. The account behind it is
       * much larger so a losing streak never makes the next entry
       * unaffordable; profit and drawdown are then expressed against the
       * stake, not the account.
       */
      const orderCash = stake;
      const account = stake * 100;
      const p: MsbStParams = resolveParams({ ...preset, sl_mode: slMode, sl_atr_mult: slAtrMult, entry_above_ema: entryAboveEma, qty_cash: orderCash });
      const run = msbStModule.runBars(feeds, symbol, CHART_TF, p, {
        initialCapital: account,
        commissionPct: fee,
        slippageTicks,
        tickSize: ticks.get(symbol) ?? 1e-8,
        qtyCash: orderCash,
        qtyPctEquity: 0,
      }, { startMs: from, endMs: to });

      const closed = run.broker.closed as ClosedLeg[];
      const m = computeMetrics(closed, run.equityCurve, account, run.broker.commissionPaid);
      const ef = entryFigures(closed);
      const entryKeys = new Set(closed.map((l) => `${l.entryTime}`));
      const tp1Entries = new Set(closed.filter((l) => l.exitReason === "TP1").map((l) => `${l.entryTime}`));
      const openAtEnd = run.broker.positionQty > 0;
      if (run.broker.rejectedEntries.length > 0) {
        console.warn(`  ${symbol} ${system}: ${run.broker.rejectedEntries.length} entries rejected as unaffordable`);
      }
      const finalEquity = run.equityCurve.at(-1)?.equity ?? account;
      // Drawdown in stake terms: the deepest fall from a running equity peak.
      let peak = account;
      let maxDdUsd = 0;
      for (const pt of run.equityCurve) {
        peak = Math.max(peak, pt.equity);
        maxDdUsd = Math.max(maxDdUsd, peak - Math.min(pt.equity, pt.low ?? pt.equity));
      }
      const netUsd = finalEquity - account;
      const r: CoinResult = {
        system, symbol,
        firstBar: new Date(chart.time[firstIn]!).toISOString().slice(0, 10),
        entries: entryKeys.size,
        winRate: ef.entryWinRatePct ?? 0,
        netPct: (netUsd / stake) * 100,
        netUsd,
        profitFactor: ef.entryProfitFactor ?? null,
        maxDdPct: (maxDdUsd / stake) * 100,
        avgTradePct: entryKeys.size ? (netUsd / entryKeys.size / stake) * 100 : 0,
        tp1HitPct: entryKeys.size ? (tp1Entries.size / entryKeys.size) * 100 : 0,
        stopOuts: closed.filter((l) => l.exitReason?.startsWith("SL")).length,
        trailExits: closed.filter((l) => l.exitReason === "TP2 21 EMA").length,
        buyHoldPct,
        openAtEnd,
      };
      results.push(r);
      for (const l of closed) {
        tradeLines.push([system, symbol, new Date(l.entryTime).toISOString(),
          l.exitTime ? new Date(l.exitTime).toISOString() : "", l.entryPrice, l.exitPrice ?? "",
          l.qty, fmt(l.pnl, 4), fmt(l.pnlPct, 3), JSON.stringify(l.exitReason ?? "")].join(","));
      }
      console.log(`${system} ${symbol.padEnd(12)} entries ${String(r.entries).padStart(4)}  win ${fmt(r.winRate, 1).padStart(5)}%  ` +
        `net ${fmt(r.netPct).padStart(8)}%  PF ${fmt(r.profitFactor).padStart(5)}  DD ${fmt(r.maxDdPct).padStart(6)}%`);
    }
  }

  // ── Reports ────────────────────────────────────────────────────────────────
  const header = "system,symbol,first_bar,entries,win_rate_pct,net_pct,net_usd,profit_factor,max_dd_pct,avg_trade_pct,tp1_hit_pct,stop_outs,trail_exits,buy_hold_pct,open_at_end";
  const csv = [header, ...results.map((r) => [r.system, r.symbol, r.firstBar, r.entries, fmt(r.winRate), fmt(r.netPct),
    fmt(r.netUsd), fmt(r.profitFactor), fmt(r.maxDdPct), fmt(r.avgTradePct, 3), fmt(r.tp1HitPct), r.stopOuts,
    r.trailExits, fmt(r.buyHoldPct), r.openAtEnd].join(","))].join("\n");
  writeFileSync(join(outDir, "per_coin.csv"), csv + "\n");
  writeFileSync(join(outDir, "trades.csv"), tradeLines.join("\n") + "\n");

  const md: string[] = [
    `# MSB + 4h Supertrend backtest`,
    "",
    `Period ${new Date(from).toISOString().slice(0, 10)} to ${new Date(to).toISOString().slice(0, 10)}, 15m chart, ` +
      `${stake} USDT fixed stake per coin, ${fee}% fee per side, ${slippageTicks} ticks slippage, SL \`${stopLabel}\`.`,
    `Engine: ${describeCorrections()}.`,
    "",
  ];
  for (const system of Object.keys(MSB_ST_PRESETS)) {
    const rows = results.filter((r) => r.system === system).sort((a, b) => b.netPct - a.netPct);
    if (rows.length === 0) continue;
    const totalNet = rows.reduce((s, r) => s + r.netUsd, 0);
    const totalEntries = rows.reduce((s, r) => s + r.entries, 0);
    const winners = rows.filter((r) => r.netUsd > 0).length;
    const wAvgWin = totalEntries ? rows.reduce((s, r) => s + r.winRate * r.entries, 0) / totalEntries : 0;
    md.push(`## ${system === "zz20" ? "System 1 — ZigZag 20" : system === "zz10" ? "System 2 — ZigZag 10" : system}`, "",
      `- Coins profitable: **${winners} / ${rows.length}**`,
      `- Total net: **${fmt(totalNet)} USDT** on ${rows.length * stake} USDT staked (${fmt((totalNet / (rows.length * stake)) * 100)}%)`,
      `- Trades: ${totalEntries}, win rate ${fmt(wAvgWin, 1)}%`,
      `- Median coin max drawdown: ${fmt(rows.map((r) => r.maxDdPct).sort((a, b) => a - b)[Math.floor(rows.length / 2)]!)}%`,
      "",
      "| Coin | From | Trades | Win % | Net % | PF | Max DD % | TP1 hit % | Buy & hold % |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|",
      ...rows.map((r) => `| ${r.symbol}${r.openAtEnd ? " *" : ""} | ${r.firstBar} | ${r.entries} | ${fmt(r.winRate, 1)} | ${fmt(r.netPct)} | ` +
        `${fmt(r.profitFactor)} | ${fmt(r.maxDdPct)} | ${fmt(r.tp1HitPct, 0)} | ${fmt(r.buyHoldPct)} |`),
      "", "`*` a trade was still open at the end; marked to the last close.", "");
  }
  writeFileSync(join(outDir, "summary.md"), md.join("\n"));
  console.log(`\nreports written to ${outDir}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
