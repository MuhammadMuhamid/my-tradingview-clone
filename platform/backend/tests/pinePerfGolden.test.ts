/**
 * R25 perf — the Pine interpreter's speed-ups change no output.
 *
 * The interpreter now keeps a parsed program by source text, returns an
 * input call's first value on later bars when it can only ever be the same,
 * caches each node's call path and the user-function frame key, throws one
 * shared break/continue signal, and lets a max_bars_back re-execution reuse
 * the higher-timeframe passes when only the chart pass ran short.
 *
 * Each digest below was produced by the interpreter BEFORE those changes
 * (platform 7f6c4eb3) over the same synthetic fixture and is pinned here:
 * every plot, shape, trade, metric and equity point of the response must stay
 * byte-identical. The fixture is generated (tests/support/marketFixture.ts),
 * not market data.
 *
 * WHEN ONE OF THESE FAILS: a Pine result moved. Do not update the digest
 * unless the change was meant to change results.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { aggregate, minuteSeries } from "./support/marketFixture";
import { executePine } from "../src/pine/runner.worker";
import type { Bars } from "../src/engine/mtf";

const BROKER = { initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, tickSize: 0.01, qtyCash: 930 };

/** Inputs (literal, expression, source, inside a function), loops with break/continue, user functions, HTF tuples, a deep late history read. */
const MIXED = `//@version=6
strategy("perf mixed", overlay=true, initial_capital=1000, default_qty_type=strategy.cash, default_qty_value=930)
fastLen = input.int(9, "Fast", minval=2)
slowLen = input.int(21, "Slow", minval=3)
src = input.source(close, "Source")
mult = input.float(1.5, "Mult", step=0.1)
useHtf = input.bool(true, "Use HTF")
htfTf = input.timeframe("60", "HTF")
lenX2 = input.int(fastLen * 2, "Expr default")
f(x, n) =>
    k = input.int(3, "In function")
    ta.ema(x, n) + k * 0
countUp(n) =>
    c = 0
    for i = 0 to n
        if i % 2 == 0
            continue
        if i > 7
            break
        c += 1
    c
[hc, hh] = request.security(syminfo.tickerid, htfTf, [close, ta.highest(high, 5)])
fast = f(src, fastLen)
slow = f(src, slowLen)
deep = bar_index > 400 ? fast[300] : fast
var int odd = 0
odd := countUp(12)
longOk = ta.crossover(fast, slow) and (not useHtf or close > hc) and odd > 0
if longOk
    strategy.entry("L", strategy.long)
if ta.crossunder(fast, slow) or close < hh - ta.atr(14) * mult * 4
    strategy.close("L")
plot(fast)
plot(slow)
plot(deep)
plot(lenX2)
plotshape(longOk, style=shape.triangleup)
`;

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

const minute = minuteSeries(1440 * 20, 7);
const bars: Bars = aggregate(minute, "5m");
const htf = { "60": aggregate(minute, "1h") };

function digestOf(source: string, params?: Record<string, number | string | boolean>): { kind: string; digest: string } {
  const res = executePine({ source, bars, startIdx: 0, endIdx: bars.length - 1, params, broker: BROKER,
    timeBudgetMs: 120_000, htf });
  const run = res.kind === "ok" ? res.run : res;
  return { kind: res.kind, digest: createHash("sha256").update(JSON.stringify(run)).digest("hex").slice(0, 16) };
}

test("a mixed script (inputs, loops, functions, HTF tuple, late deep history) is byte-identical", () => {
  assert.deepEqual(digestOf(MIXED), { kind: "ok", digest: "d2ecf956e606b7f1" });
});

test("the same script with overridden inputs is byte-identical", () => {
  assert.deepEqual(digestOf(MIXED, { fastLen: 5, slowLen: 34, mult: 2, useHtf: false }),
    { kind: "ok", digest: "c6fb39c5d3318f90" });
});

test("a simple crossover strategy is byte-identical, and the same on a second run in one process", () => {
  const first = digestOf(SMA_CROSS);
  assert.deepEqual(first, { kind: "ok", digest: "fa1bd7ac46a2b54c" });
  assert.deepEqual(digestOf(SMA_CROSS), first);
});

test("an out-of-range input override is still refused by name", () => {
  const res = executePine({ source: MIXED, bars, startIdx: 0, endIdx: bars.length - 1, params: { fastLen: 1 },
    broker: BROKER, timeBudgetMs: 60_000, htf });
  assert.equal(res.kind, "script-error");
  assert.match(JSON.stringify(res), /below its minimum 2/);
});

test("break and continue outside a loop are still reported as script errors", () => {
  const res = executePine({ source: `//@version=6\nindicator("x")\nbreak\nplot(close)\n`, bars, startIdx: 0,
    endIdx: 10, broker: null, timeBudgetMs: 10_000 });
  assert.equal(res.kind, "script-error");
  assert.match(JSON.stringify(res), /can only be used inside a for or while loop/);
});
