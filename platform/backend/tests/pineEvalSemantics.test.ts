/**
 * PINE-04 interpreter fixes found by the correctness corpus
 * (tests/pineCorrectness.test.ts): v5 `and`/`or` evaluate both operands,
 * ta.hma's warm-up window, ta.stoch's warm-up, and user methods dispatched on
 * built-in receiver types.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import * as ta from "../src/engine/ta";
import { PineInterpreter } from "../src/pine/interpreter";

function bars(n = 80): Bars {
  const time = Array.from({ length: n }, (_, i) => Date.UTC(2024, 0, 1) + i * 3_600_000);
  const close = time.map((_, i) => 100 + 10 * Math.sin(i / 4) + i * 0.1);
  return {
    symbol: "TESTUSDT", interval: "1h", time, closeTime: time.map((t) => t + 3_599_999),
    open: close.map((c, i) => (i ? close[i - 1]! : c)), high: close.map((c) => c + 1), low: close.map((c) => c - 1),
    close, volume: time.map((_, i) => 100 + i), length: n,
  };
}
const B = bars();
const run = (src: string): Record<string, (number | null)[]> => Object.fromEntries(
  new PineInterpreter(src).run({ bars: B, startIdx: 0, endIdx: B.length - 1 }).plots.map((p) => [p.title, p.data as (number | null)[]]));

test("v5 evaluates both operands of and/or, so a stateful call on the right sees every bar", () => {
  const body = `
gate = bar_index % 3 == 0
a = gate and ta.crossover(close, ta.sma(close, 5))
b = ta.crossover(close, ta.sma(close, 5))
plot(a ? 1 : 0, "a")
plot(gate and b ? 1 : 0, "ref")
var cnt = array.new_int()
bump() =>
    array.push(cnt, 1)
    true
o = gate or bump()
plot(array.size(cnt), "n")
`;
  const v5 = run(`//@version=5\nindicator("x")${body}`);
  assert.deepEqual(v5.a, v5.ref, "crossover state advances on bars where the gate is false");
  assert.equal(v5.n!.at(-1), 80, "the right operand of `or` ran on every bar");
  // v6 is lazy (v6 migration guide): the right operand is skipped when the left decides.
  const v6 = run(`//@version=6\nindicator("x")${body}`);
  assert.equal(v6.n!.at(-1), 80 - 27, "skipped on the 27 bars where the gate decides");
});

test("v5: an error in a right operand whose value is already decided does not abort the run", () => {
  const out = run(`//@version=5
indicator("x")
a = array.new_float()
plot(a.size() > 0 and a.first() > 0 ? 1 : 0, "p")`);
  assert.equal(out.p!.at(-1), 0);
});

test("ta.hma uses n + floor(sqrt(n)) − 1 bars, matching the full-series HMA", () => {
  const out = run(`//@version=5\nindicator("x")\nplot(ta.hma(close, 16), "h")`);
  const want = ta.hma(B.close, 16);
  assert.equal(out.h![17], null);
  for (let i = 18; i < B.length; i++) assert.ok(Math.abs((out.h![i] as number) - want[i]!) < 1e-9, `bar ${i}`);
});

test("ta.stoch is na until `length` bars exist", () => {
  const out = run(`//@version=5\nindicator("x")\nplot(ta.stoch(close, high, low, 14), "k")`);
  assert.deepEqual(out.k!.slice(0, 13), new Array(13).fill(null));
  const i = 13;
  const hh = Math.max(...B.high.slice(0, 14)), ll = Math.min(...B.low.slice(0, 14));
  assert.ok(Math.abs((out.k![i] as number) - (100 * (B.close[i]! - ll)) / (hh - ll)) < 1e-9);
});

test("user methods dispatch on built-in receivers and by the first parameter's type", () => {
  const out = run(`//@version=5
indicator("x")
type Box2
    float v
method push_cap(array<float> a, float v, int cap) =>
    a.push(v)
    if a.size() > cap
        a.shift()
    a
method twice(float x) => x * 2
method twice(Box2 b) => b.v * 3
var arr = array.new_float()
arr.push_cap(close, 5)
plot(arr.size(), "size")
plot(close.twice(), "f")
plot(Box2.new(2).twice(), "obj")`);
  assert.equal(out.size!.at(-1), 5);
  assert.ok(Math.abs((out.f!.at(-1) as number) - B.close.at(-1)! * 2) < 1e-9);
  assert.equal(out.obj!.at(-1), 6);
});
