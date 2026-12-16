/**
 * WFLA-01 — no bar is in both a training (selection) window and the window
 * that follows it.
 *
 * REVIEW-RESPY-01 F1: the research walk-forward trees ran their TRAINING jobs
 * through a strategy's `runBars` with `range.endMs = trainEnd`. `runBars` treats
 * `range.endMs` as INCLUSIVE (a backtest ends on its last closed bar, and that
 * stays so), so the bar opening exactly at `trainEnd` — the first TEST bar —
 * was scored in training. The research trees now pass `trainEnd - 1`, i.e. the
 * half-open window `[trainStart, trainEnd)`.
 *
 * Pinned here, for the Platform side of the same boundary:
 *  1. the Platform's own split (`splitWindows` + `computeSegmentMetrics`, as
 *     `computeSegments` scores a backtest) — a hand-computed case, and the
 *     reviewer's probe: prices changed from the in-sample/out-of-sample split
 *     bar on leave the in-sample figures byte-identical;
 *  2. the `runBars` range contract the research trees rely on, for the two
 *     strategy modules their walk-forward trees run: `endMs: trainEnd - 1` is
 *     blind to every bar from `trainEnd` on; `endMs: trainEnd` scores that bar.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { feedsFor, FIXTURE_SYMBOL, minuteSeries } from "./support/marketFixture";
import { splitWindows, windowOf } from "../src/engine/holdout";
import { computeMetrics, computeSegmentMetrics } from "../src/engine/metrics";
import { noCorrections } from "../src/engine/corrections";
import { maRrV9Module } from "../src/engine/strategies/ma_rr_v9";
import { mtfLeanModule } from "../src/engine/strategies/mtf_lean";
import type { Bars } from "../src/engine/mtf";
import type { ClosedLeg } from "../src/engine/broker";
import type { EquityPoint } from "../src/types/backtest";
import type { Interval } from "../src/types/market";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// ── 1a. Hand-computed: 101 hourly bars, holdout 20% ─────────────────────────

test("splitWindows on 101 hourly bars: each bar is in exactly one window (hand-computed)", () => {
  const T0 = Date.parse("2025-01-01T00:00:00Z");
  // covered = first..last simulated bar: T0 .. T0+100h.
  const split = splitWindows({ startMs: T0, endMs: T0 + 100 * HOUR }, { holdoutFraction: 0.2 });
  // holdoutStart = end - floor(100h * 0.2) = T0+80h; IS/OOS = T0 + floor(80h / 2) = T0+40h.
  assert.deepEqual(split, {
    inSample: { startMs: T0, endMs: T0 + 40 * HOUR },
    outOfSample: { startMs: T0 + 40 * HOUR, endMs: T0 + 80 * HOUR },
    holdout: { startMs: T0 + 80 * HOUR, endMs: T0 + 100 * HOUR },
  });
  const count = { inSample: 0, outOfSample: 0, holdout: 0 };
  for (let k = 0; k <= 100; k++) {
    // The last window closes at its end (computeSegments scores it inclusive).
    const w = k === 100 ? "holdout" : windowOf(split, T0 + k * HOUR);
    assert.ok(w, `bar ${k} is in no window`);
    count[w] += 1;
  }
  assert.deepEqual(count, { inSample: 40, outOfSample: 40, holdout: 21 });
  assert.equal(windowOf(split, T0 + 39 * HOUR), "inSample", "the last in-sample bar opens at 39h");
  assert.equal(windowOf(split, T0 + 40 * HOUR), "outOfSample", "the bar opening AT the split is out-of-sample only");
  assert.equal(windowOf(split, T0 + 80 * HOUR), "holdout");

  // A trade exiting on the 39h bar is in-sample; one exiting on the 40h bar is not.
  const curve: EquityPoint[] = Array.from({ length: 101 }, (_, k) => ({ t: T0 + k * HOUR, equity: 1_000, drawdownPct: 0, low: 1_000 }));
  const leg = (exitK: number, pnl: number) => ({
    tradeNo: 1, direction: "long", entryTime: T0 + 30 * HOUR, entryPrice: 100, exitTime: T0 + exitK * HOUR,
    exitPrice: 100 + pnl, qty: 1, pnl, pnlPct: pnl, exitReason: "signal", runUpPct: 0, drawdownPct: 0, cumProfit: null,
  }) as unknown as ClosedLeg;
  const is = (legs: ClosedLeg[]) => computeSegmentMetrics(legs, curve, 1_000, split.inSample.startMs, split.inSample.endMs, { qtyPctEquity: 0 });
  const oos = (legs: ClosedLeg[]) => computeSegmentMetrics(legs, curve, 1_000, split.outOfSample.startMs, split.outOfSample.endMs, { qtyPctEquity: 0 });
  assert.equal(is([leg(39, 10)]).totalTrades, 1);
  assert.equal(is([leg(40, 10)]).totalTrades, 0);
  assert.equal(oos([leg(40, 10)]).totalTrades, 1, "an IS-opened trade closing at the split is scored out-of-sample (exit attribution)");
});

// ── shared fixture ──────────────────────────────────────────────────────────

const GOLDEN_PARAMS = JSON.parse(
  fs.readFileSync(path.join(__dirname, "support", "goldenParams.json"), "utf8"),
) as Record<string, Record<string, unknown>>;

const BROKER = {
  initialCapital: 10_000, commissionPct: 0.1, slippageTicks: 2,
  tickSize: 0.01, qtyCash: 1000, qtyPctEquity: 0, corrections: noCorrections(),
};

/** Every 1-minute bar opening at or after `fromMs` rescaled (open, high, low, close). */
function perturbFrom(base: Bars, fromMs: number): Bars {
  const k = (i: number) => (base.time[i]! >= fromMs ? 1.05 + 0.15 * Math.sin(i / 97) : 1);
  const scale = (xs: number[]) => xs.map((x, i) => x * k(i));
  return { ...base, open: scale(base.open), high: scale(base.high), low: scale(base.low), close: scale(base.close) };
}

// `probe`: the strategy trades across the boundary on this fixture, so the
// perturbation demonstrably moves the run. mtf_lean's gates are strict enough
// that it trades once here (strategyGolden.test.ts), so for it only the range
// contract (which bars are processed) is meaningful.
interface Case { key: string; module: typeof maRrV9Module; chartTf: Interval; params: Record<string, unknown>; seed: number; probe: boolean }
const CASES: Case[] = [
  { key: "ma_rr_v9", module: maRrV9Module, chartTf: "15m", params: { ...GOLDEN_PARAMS.ma_rr_v9_15m }, seed: 20240101, probe: true },
  {
    key: "mtf_lean", module: mtfLeanModule as unknown as typeof maRrV9Module, chartTf: "15m",
    params: { ...GOLDEN_PARAMS.mtf_lean_base, ...GOLDEN_PARAMS.mtf_lean_recommended_DEXEUSDT }, seed: 2468, probe: false,
  },
];

const MINUTES = 60 * 24 * 400;
// A day boundary, so every feed interval (up to 1d) has a bar opening exactly here.
const BOUNDARY = Date.UTC(2024, 0, 1) + 300 * DAY;

function run(c: Case, base: Bars, range: { startMs: number; endMs: number }) {
  const corrections = noCorrections();
  const p = (c.module.resolveParams as unknown as (x: unknown, k?: unknown) => never)(c.params, corrections);
  const needs = (c.module.requiredFeeds as unknown as (p: never, tf: Interval, k?: unknown) => { interval: Interval }[])(
    p, c.chartTf, corrections);
  const feeds = feedsFor(base, needs.map((n) => n.interval));
  return (c.module.runBars as unknown as (...a: never[]) => never)(
    feeds as never, FIXTURE_SYMBOL as never, c.chartTf as never, p, BROKER as never, range as never,
  ) as { broker: { closed: ClosedLeg[]; commissionPaid: number }; equityCurve: EquityPoint[]; barsProcessed: number };
}

const fingerprint = (r: ReturnType<typeof run>) => JSON.stringify({
  closed: r.broker.closed, curve: r.equityCurve, bars: r.barsProcessed,
  metrics: computeMetrics(r.broker.closed, r.equityCurve, BROKER.initialCapital, r.broker.commissionPaid),
});

for (const c of CASES) {
  const base = minuteSeries(MINUTES, c.seed);
  const moved = perturbFrom(base, BOUNDARY);
  const startMs = Date.UTC(2024, 0, 1) + 140 * DAY;

  // ── 1b. The Platform's own split, under the reviewer's probe ─────────────
  if (c.probe) test(`${c.key}: prices changed from the in-sample/out-of-sample split bar on leave in-sample byte-identical`, () => {
    const full = { startMs, endMs: Date.UTC(2024, 0, 1) + MINUTES * 60_000 - 1 };
    const a = run(c, base, full), b = run(c, moved, full);
    const covered = { startMs: a.equityCurve[0]!.t, endMs: a.equityCurve.at(-1)!.t };
    assert.ok(a.broker.closed.some((t) => t.exitTime! < BOUNDARY) && a.broker.closed.some((t) => t.exitTime! >= BOUNDARY),
      "the fixture trades on both sides of the split");
    const split = splitWindows(covered, { splitMs: BOUNDARY, holdoutFraction: 0.2 });
    const seg = (r: ReturnType<typeof run>, w: { startMs: number; endMs: number }) =>
      JSON.stringify(computeSegmentMetrics(r.broker.closed, r.equityCurve, BROKER.initialCapital, w.startMs, w.endMs, { qtyPctEquity: 0 }));
    assert.equal(seg(b, split.inSample), seg(a, split.inSample), "an in-sample figure read a bar at or after the split");
    assert.ok(seg(b, split.outOfSample) !== seg(a, split.outOfSample), "the probe must move the out-of-sample window, or this proves nothing");
  });

  // ── 2. The runBars range contract the research walk-forward trees use ─────
  test(`${c.key}: a training run on [trainStart, trainEnd) is blind to every bar from trainEnd on`, () => {
    const halfOpen = { startMs, endMs: BOUNDARY - 1 };
    const a = run(c, base, halfOpen), b = run(c, moved, halfOpen);
    assert.ok(fingerprint(b) === fingerprint(a), "a training result changed with prices from the first test bar on");
    assert.equal(a.equityCurve.at(-1)!.t, BOUNDARY - 15 * 60_000, "the last training bar is the one before trainEnd");

    // Why the trees subtract 1: endMs is inclusive, so `endMs: trainEnd` scores the first test bar.
    const inclusive = run(c, moved, { startMs, endMs: BOUNDARY });
    assert.equal(inclusive.equityCurve.at(-1)!.t, BOUNDARY, "runBars' end is inclusive (unchanged backtest semantics)");
    assert.equal(inclusive.barsProcessed, a.barsProcessed + 1);
    if (c.probe) {
      assert.ok(fingerprint(run(c, moved, halfOpen)) !== fingerprint(run(c, moved, { startMs, endMs: BOUNDARY + 5 * DAY })),
        "the probe reaches a run whose window extends past trainEnd");
    }
  });
}
