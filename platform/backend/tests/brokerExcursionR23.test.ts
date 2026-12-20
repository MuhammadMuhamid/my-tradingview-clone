/**
 * R23 review HIGH — a native leg's run-up / adverse excursion must include the
 * path walked on its EXIT bar up to the fill, as the Pine engine's does
 * (`src/pine/strategy.ts` trackExcursion(cur, ev.at) before the fill). The
 * exit bar was skipped, so a +5% TP stored run-up 0% and a −5% stop stored an
 * adverse move smaller than the loss. Only excursion fields change: fills,
 * prices, P&L and fees are the same as before (asserted beside each case).
 *
 * The path is the engine's own OHLC assumption, nothing finer: green bar
 * open → low → high, red bar open → high → low; a gap fills at the open.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Broker } from "../src/engine/broker";
import type { Bars } from "../src/engine/mtf";
import { allCorrections, noCorrections } from "../src/engine/corrections";

const approx = (a: number, b: number, eps = 1e-9): void => assert.ok(Math.abs(a - b) < eps, `expected ${a} ≈ ${b}`);
function makeBars(rows: [number, number, number, number][]): Bars {
  return {
    symbol: "TESTUSDT", interval: "5m", time: rows.map((_, i) => i * 300_000),
    open: rows.map((r) => r[0]), high: rows.map((r) => r[1]), low: rows.map((r) => r[2]), close: rows.map((r) => r[3]),
    volume: rows.map(() => 1000), closeTime: rows.map((_, i) => (i + 1) * 300_000 - 1), length: rows.length,
  };
}
const OPTS = { initialCapital: 1000, commissionPct: 0.05, slippageTicks: 2, tickSize: 0.01, qtyCash: 930, corrections: noCorrections() };
const REASONS = { tp: { "RR X": "TP" }, sl: "SL" };
const ENTRY = 100.02; // next open 100 + 2 ticks
const pct = (px: number): number => ((px - ENTRY) / ENTRY) * 100;

function run(exitBar: [number, number, number, number], opts = OPTS) {
  const bars = makeBars([[100, 100, 100, 100], [100, 100, 100, 100], exitBar]);
  const b = new Broker(opts);
  b.queueEntry("entry");
  b.processOpen(bars, 1);
  b.setExitLeg("RR X", null, 105, 95, 1);
  b.processIntrabar(bars, 2, REASONS);
  assert.equal(b.closed.length, 1);
  return b.closed[0]!;
}

test("a TP on a green exit bar: run-up reaches the target, adverse includes the low walked first", () => {
  const t = run([100, 110, 99.5, 109]);
  assert.equal(t.exitReason, "TP");
  approx(t.exitPrice!, 105);                 // fill unchanged
  approx(t.runUpPct!, pct(105));             // was 0: the exit bar was skipped
  approx(t.drawdownPct!, -pct(99.5));        // open → low first on a green bar
  assert.ok(t.runUpPct! >= t.pnlPct!, "a winner's run-up is never below its realized move");
});

test("a stop on a red exit bar: adverse reaches the stop, run-up includes the high walked first; never past the fill", () => {
  const t = run([100, 103, 90, 91]);
  assert.equal(t.exitReason, "SL");
  approx(t.exitPrice!, 95 - 0.02);           // fill unchanged
  approx(t.drawdownPct!, -pct(95));          // to the trigger, not the bar's 90 low (after the exit)
  approx(t.runUpPct!, pct(103));             // open → high first on a red bar
  assert.ok(t.drawdownPct! >= -pct(95) - 1e-9);
});

test("a gap through the stop fills at the open: adverse is to the open, not the later low", () => {
  const t = run([90, 92, 89, 91]);
  approx(t.exitPrice!, 90 - 0.02);
  approx(t.drawdownPct!, -pct(90));
  approx(t.runUpPct!, pct(100));
});

test("a signal close at the next open includes that open in the excursion", () => {
  const bars = makeBars([[100, 100, 100, 100], [100, 100, 100, 100], [100, 101, 99, 100], [108, 109, 107, 108]]);
  const b = new Broker(OPTS);
  b.queueEntry("entry");
  b.processOpen(bars, 1);
  b.processIntrabar(bars, 2, REASONS);
  b.queueClose("exit");
  b.processOpen(bars, 3);
  const t = b.closed[0]!;
  approx(t.exitPrice!, 108 - 0.02);
  approx(t.runUpPct!, pct(108));
  approx(t.drawdownPct!, -pct(99));
});

test("executable close fills (corrected engine): the whole candle was walked before its close fill", () => {
  const t = run([100, 110, 99.5, 109], { ...OPTS, corrections: allCorrections() });
  approx(t.exitPrice!, 109 - 0.02);
  approx(t.runUpPct!, pct(110));
  approx(t.drawdownPct!, -pct(99.5));
});
