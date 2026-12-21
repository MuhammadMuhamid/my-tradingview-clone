/**
 * R25 COMPAT — the owner comparison recipe's worked example, pinned.
 *
 * docs/INDICATOR_STRATEGY_COMPATIBILITY.md §C tells the owner how to reproduce
 * one of our backtests on another platform and lists the trades our engine
 * produces. This test IS that run, so the published trade list cannot drift
 * from what the engine does:
 *
 *   Pine built-in "EMA Crossover Strategy" (library.ts), real Binance
 *   BTCUSDT 4h bars (frontend/tests/fixtures/binance-btcusdt-4h.json),
 *   1500 warm-up bars (the production WARMUP_BARS), trading the last 500
 *   bars, script-declared properties (10,000 capital, 50 % of equity, 0.1 %
 *   commission) and the platform's 2-tick slippage default.
 *
 * The constants mirror src/pine/strategyRun.ts (that module imports config and
 * the database pool, so it is not imported here); a test below would fail on
 * a changed WARMUP_BARS only through the trade list — keep them in step.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { INDICATOR_LIBRARY } from "../src/pine/library";
import { PineInterpreter } from "../src/pine/interpreter";
import { Broker } from "../src/engine/broker";
import type { Bars } from "../src/engine/mtf";

const WARMUP_BARS = 1500;
const DEFAULT_PINE_QTY_CASH = 930;
const DEFAULT_PINE_INITIAL_CAPITAL = 1000;
const DEFAULT_PINE_SLIPPAGE_TICKS = 2;

const FIXTURE = path.join(__dirname, "..", "..", "frontend", "tests", "fixtures", "binance-btcusdt-4h.json");
const rows = (JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as { rows: number[][] }).rows;
const H4 = 4 * 3_600_000;
const bars: Bars = {
  symbol: "BINANCE:BTCUSDT", interval: "4h",
  time: rows.map((r) => r[0]!), closeTime: rows.map((r) => r[0]! + H4 - 1),
  open: rows.map((r) => r[1]!), high: rows.map((r) => r[2]!), low: rows.map((r) => r[3]!),
  close: rows.map((r) => r[4]!), volume: rows.map((r) => r[5]!), length: rows.length,
} as Bars;
const iso = (ms: number | null | undefined) => new Date(ms!).toISOString().slice(0, 16).replace("T", " ");

function run(name: string, slippageTicks: number) {
  const src = INDICATOR_LIBRARY.find((e) => e.name === name)!.source;
  const broker = new Broker({
    initialCapital: DEFAULT_PINE_INITIAL_CAPITAL, commissionPct: 0.1, slippageTicks,
    tickSize: 0.01, qtyCash: DEFAULT_PINE_QTY_CASH,
  });
  const startIdx = Math.min(WARMUP_BARS, rows.length - 200);
  return new PineInterpreter(src).run({
    bars, startIdx, endIdx: bars.length - 1, broker, tickSize: 0.01, timezone: "Etc/UTC",
  }).strategy!;
}

/** entry time, entry px, exit time, exit px, P&L — as published in the ledger §C. */
const EMA_CROSS_TRADES: [string, number, string, number, number][] = [
  ["2026-06-22 08:00", 64211.22, "2026-06-23 08:00", 62886.02, -113.0876],
  ["2026-07-02 04:00", 61058.01, "2026-07-08 16:00", 61703.99, 42.3614],
  ["2026-07-10 00:00", 63230.03, "2026-07-13 08:00", 62985.51, -29.1091],
  ["2026-07-14 20:00", 64569.61, "2026-07-17 08:00", 62828.09, -143.2764],
  ["2026-07-18 20:00", 64552.82, "2026-07-23 20:00", 64846.91, 12.4461],
  ["2026-07-27 04:00", 65284.02, "2026-07-28 00:00", 63755.84, -123.9962],
  ["2026-07-30 16:00", 64730.31, "2026-07-31 12:00", 63805.48, -78.48],
  ["2026-08-04 04:00", 63800.03, "2026-08-10 20:00", 64045.68, 8.8324],
  ["2026-08-17 12:00", 63631.13, "2026-08-29 00:00", 77845.86, 1058.925],
  ["2026-08-31 20:00", 78898.08, "2026-09-01 16:00", 77919.05, -76.55],
  ["2026-09-03 16:00", 81348.02, "2026-09-07 16:00", 78821.98, -174.3201],
];

test("R25 worked example — EMA Crossover Strategy on BINANCE:BTCUSDT 4h reproduces the published trade list", () => {
  const s = run("EMA Crossover Strategy", DEFAULT_PINE_SLIPPAGE_TICKS);
  assert.equal(s.settings.initialCapital, 10000, "the script's declared capital wins over the route default");
  assert.equal(s.settings.qtyType, "percent_of_equity");
  assert.equal(s.settings.qtyValue, 50);
  assert.equal(s.settings.commissionValue, 0.1);
  assert.equal(s.settings.slippageTicks, 2);
  assert.equal(s.closed.length, EMA_CROSS_TRADES.length);
  for (const [k, [et, ep, xt, xp, pnl]] of EMA_CROSS_TRADES.entries()) {
    const t = s.closed[k]!;
    assert.equal(t.direction, "long", `#${k + 1} long-only`);
    assert.equal(iso(t.entryTime), et, `#${k + 1} entry time`);
    assert.equal(iso(t.exitTime), xt, `#${k + 1} exit time`);
    assert.ok(Math.abs(t.entryPrice - ep) < 1e-6, `#${k + 1} entry ${t.entryPrice}`);
    assert.ok(Math.abs(t.exitPrice! - xp) < 1e-6, `#${k + 1} exit ${t.exitPrice}`);
    assert.ok(Math.abs(t.pnl! - pnl) < 5e-4, `#${k + 1} P&L ${t.pnl}`);
  }
  assert.ok(Math.abs(s.netProfit - 383.7456) < 5e-4, `net ${s.netProfit}`);
  assert.equal(s.positionSize, 0);
});

test("R25 worked example — slippage 0 (TradingView's default) moves every fill by exactly 2 ticks, same trades", () => {
  const a = run("EMA Crossover Strategy", 2);
  const b = run("EMA Crossover Strategy", 0);
  assert.equal(b.closed.length, a.closed.length);
  for (const [k, t] of b.closed.entries()) {
    const u = a.closed[k]!;
    assert.equal(t.entryTime, u.entryTime);
    assert.equal(t.exitTime, u.exitTime);
    assert.ok(Math.abs(u.entryPrice - t.entryPrice - 0.02) < 1e-6, "buy fills 2 ticks worse");
    assert.ok(Math.abs(t.exitPrice! - u.exitPrice! - 0.02) < 1e-6, "sell fills 2 ticks worse");
  }
});
