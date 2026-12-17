/**
 * PINEXS-01 part 2: a Pine strategy sized with
 * `default_qty_type=strategy.percent_of_equity` in a settings search.
 *
 * Before: the search refused it, because its windows were rebased by
 * subtraction, which has no meaning for an order size that compounds. Now the
 * Pine worker scores each window PROPORTIONALLY (every amount × starting
 * capital ÷ the equity the window opened with). Under percent-of-equity sizing
 * that is exactly the window started fresh with the starting capital.
 *
 * Fixture, computed by hand. Hourly bars in 30-bar cycles; the script enters
 * at phase 5 and closes at phase 15, so (process_orders_on_close off) it buys
 * at the open of phase 6 and sells at the open of phase 16. Each open equals
 * the previous close. In cycle c the close is 100 through phase 5, climbs
 * linearly to 100 + a[c] at phase 15 and returns linearly to 100 at phase 29.
 * With 50 % of equity per entry, no fee and no slippage:
 *   qty = 0.5 × E / 100, pnl = qty × a[c], E' = E × (1 + 0.005 × a[c]).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { executePine } from "../src/pine/runner.worker";
import { computeSegments } from "../src/engine/segments";

const H = 3_600_000;
// A multiple of 30 hours, so `time / 1h % 30` is the phase of the bar index.
const BASE = 30 * H * 16_000;
const A = [10, -5, 8, 4, -6, 12, 6, -4, 10, 5];
const N = 30 * A.length;

function closeAt(i: number): number {
  const c = Math.floor(i / 30), m = i % 30, a = A[c]!;
  if (m <= 5) return 100;
  if (m <= 15) return 100 + (a * (m - 5)) / 10;
  return 100 + (a * (29 - m)) / 14;
}

function bars(): Bars {
  const b: Bars = { symbol: "TESTUSD", interval: "1h", time: [], open: [], high: [], low: [], close: [], volume: [],
    closeTime: [], length: N };
  for (let i = 0; i < N; i++) {
    const close = closeAt(i), open = i === 0 ? close : closeAt(i - 1);
    b.time.push(BASE + i * H); b.closeTime.push(BASE + (i + 1) * H - 1);
    b.open.push(open); b.close.push(close);
    b.high.push(Math.max(open, close)); b.low.push(Math.min(open, close)); b.volume.push(1);
  }
  return b;
}

const SOURCE = `//@version=5
strategy("pct cycles", initial_capital=1000, default_qty_type=strategy.percent_of_equity, default_qty_value=50, commission_value=0, slippage=0)
m = math.round(time / 3600000) % 30
if m == 5
    strategy.entry("L", strategy.long)
if m == 15
    strategy.close("L")
`;

/** The hand model: equity at each bar's close, and each cycle's pnl. */
function handModel() {
  const equity: number[] = [];
  const pnl: number[] = [];
  let E = 1000;
  for (let i = 0; i < N; i++) {
    const c = Math.floor(i / 30), m = i % 30;
    if (m >= 6 && m <= 15) {
      const qty = (0.5 * E) / 100;
      equity.push(E + qty * (closeAt(i) - 100));
    } else {
      if (m === 16) { const p = ((0.5 * E) / 100) * A[c]!; pnl[c] = p; E += p; }
      equity.push(E);
    }
  }
  return { equity, pnl, exitBar: (c: number) => 30 * c + 16 };
}

type Run = {
  metrics: { netProfit: number; netProfitPct: number; totalTrades: number };
  trades: { qty: number; entryPrice: number; exitPrice: number }[];
  strategySettings: { qtyType: string; qtyValue: number };
  segments: { available: true; rebase?: string; split: Record<"inSample" | "outOfSample" | "holdout", { startMs: number; endMs: number }>;
    inSample: { netProfit: number; netProfitPct: number; totalTrades: number };
    outOfSample: { netProfit: number; netProfitPct: number; totalTrades: number };
    holdout: { netProfit: number; netProfitPct: number; totalTrades: number } } | { available: false; reason: string };
};

function run(startIdx: number, endIdx: number, segments = true): Run {
  const out = executePine({
    source: SOURCE, bars: bars(), startIdx, endIdx, timeBudgetMs: 10_000,
    broker: { initialCapital: 1000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 1000, qtyPctEquity: 0 },
    ...(segments ? { segments: { holdoutFraction: 0.25, minHoldoutBars: 0 } } : {}),
  });
  assert.equal(out.kind, "ok", JSON.stringify(out));
  return (out as { kind: "ok"; run: Run }).run;
}

const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);

test("percent-of-equity sizing compounds exactly as computed by hand", () => {
  const r = run(0, N - 1);
  const { pnl } = handModel();
  assert.equal(r.strategySettings.qtyType, "percent_of_equity");
  assert.equal(r.strategySettings.qtyValue, 50);
  assert.equal(r.metrics.totalTrades, A.length);
  // Each entry is 50 % of the equity at that moment: 5 coins, then 5.25 after a +5 % trade, …
  let E = 1000;
  A.forEach((a, c) => {
    const t = r.trades[c]!;
    close(t.qty, (0.5 * E) / 100, `trade ${c} qty`);
    close(t.entryPrice, 100, `trade ${c} entry`);
    close(t.exitPrice, 100 + a, `trade ${c} exit`);
    E *= 1 + 0.005 * a;
  });
  close(r.metrics.netProfit, E - 1000, "net profit");
  close(r.metrics.netProfit, pnl.reduce((s, p) => s + p, 0), "net profit = Σ hand pnl");
});

test("a search scores each window of a percent-of-equity run, scaled to the starting capital", () => {
  const r = run(0, N - 1);
  const s = r.segments;
  assert.equal(s.available, true, s.available ? "" : s.reason);
  if (!s.available) return;
  assert.equal(s.rebase, "proportional");
  const { equity, pnl, exitBar } = handModel();
  for (const name of ["inSample", "outOfSample", "holdout"] as const) {
    const w: { startMs: number; endMs: number } = s.split[name];
    const last = name === "holdout";
    const inW = (t: number): boolean => t >= w.startMs && (last ? t <= w.endMs : t < w.endMs);
    // The equity just before the window: the close of the last bar before it (or the capital).
    let prior = 1000;
    for (let i = 0; i < N && BASE + i * H < w.startMs; i++) prior = equity[i]!;
    const cycles: number[] = A.map((_, c) => c).filter((c) => inW(BASE + exitBar(c) * H));
    const sum = cycles.reduce((acc: number, c: number) => acc + pnl[c]!, 0);
    assert.equal(s[name].totalTrades, cycles.length, name);
    close(s[name].netProfit, (sum * 1000) / prior, `${name} net profit`);
    close(s[name].netProfitPct, (sum / prior) * 100, `${name} net %`);
  }
  // The holdout opens while a position is held (bar 224 is phase 14): its base is the
  // marked-to-market equity, which this fixture makes differ from the last flat equity.
  const holdoutStartBar = Math.ceil((s.split.holdout.startMs - BASE) / H);
  assert.ok(holdoutStartBar % 30 >= 6 && holdoutStartBar % 30 <= 16, `holdout starts at phase ${holdoutStartBar % 30}`);
});

test("scale invariance: the out-of-sample window equals the strategy started fresh there with the starting capital", () => {
  const r = run(0, N - 1);
  assert.equal(r.segments.available, true);
  if (!r.segments.available) return;
  const oos = r.segments.split.outOfSample;
  const from = bars().time.findIndex((t) => t >= oos.startMs);
  let to = from;
  while (to + 1 < N && BASE + (to + 1) * H < oos.endMs) to++;
  // The window opens flat (phase 22), the precondition for a fresh start to match.
  assert.ok(from % 30 > 16, `out-of-sample starts at phase ${from % 30}`);
  const fresh = run(from, to, false);
  assert.ok(fresh.metrics.totalTrades > 0);
  assert.equal(r.segments.outOfSample.totalTrades, fresh.metrics.totalTrades);
  close(r.segments.outOfSample.netProfit, fresh.metrics.netProfit, "window vs fresh net profit");
  close(r.segments.outOfSample.netProfitPct, fresh.metrics.netProfitPct, "window vs fresh net %");
  // By hand: the product of the window's cycle factors (cycles 4, 5, 6 exit inside it).
  close(fresh.metrics.netProfit, 1000 * ((1 - 0.03) * (1 + 0.06) * (1 + 0.03) - 1), "hand");
});

test("the native engine's default still refuses to divide a compounding run", () => {
  const curve = [{ t: 0, equity: 1000, drawdownPct: 0 }, { t: 10, equity: 1100, drawdownPct: 0 }];
  const out = computeSegments({ startMs: 0, endMs: 10 }, [], curve, 1000, 10, 0.25);
  assert.equal(out.available, false);
  assert.match((out as { reason: string }).reason, /percentage of equity/);
  const fixed = computeSegments({ startMs: 0, endMs: 10 }, [], curve, 1000, 0, 0.25, 0, "proportional");
  assert.equal(fixed.available, true);
  assert.equal((fixed as { rebase?: string }).rebase, undefined, "fixed cash keeps the additive rebase even when asked");
});
