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

test("input metadata: positional bounds/step/options, generic source inputs, v4 type=, int step 1", () => {
  const { meta, errors } = PineInterpreter.compile(`//@version=5
strategy("x")
len = input.int(14, "Length", 1, 100)
mult = input.float(2.0, "Mult", 0.5, 5.0, 0.25)
mode = input.string("A", "Mode", ["A", "B"])
k = input.int(3, "K", [1, 3, 5])
src = input(close, "Source")
n = input(10, "N")
v4 = input(title = "V4", type = input.integer, minval = 2, defval = 11)
plot(src)`);
  assert.deepEqual(errors, []);
  const by = Object.fromEntries(meta.inputs.map((i) => [i.key, i]));
  assert.deepEqual([by.len!.type, by.len!.minval, by.len!.maxval, by.len!.step], ["int", 1, 100, 1]);
  assert.deepEqual([by.mult!.minval, by.mult!.maxval, by.mult!.step], [0.5, 5, 0.25]);
  assert.deepEqual(by.mode!.options, ["A", "B"]);
  assert.deepEqual([by.k!.options, by.k!.minval], [[1, 3, 5], undefined]);
  assert.deepEqual([by.src!.type, by.src!.defval], ["source", "close"]);
  assert.deepEqual([by.n!.type, by.n!.step], ["int", 1]);
  assert.deepEqual([by.v4!.type, by.v4!.defval, by.v4!.minval], ["int", 11, 2]);
  // The generic source input follows an override to another series.
  const out = new PineInterpreter(`//@version=5
indicator("x")
src = input(close, "Source")
plot(src, "p")`).run({ bars: B, startIdx: 0, endIdx: B.length - 1, params: { src: "high" } });
  assert.equal(out.plots[0]!.data.at(-1), B.high.at(-1));
});

test("input overrides outside what the input accepts are refused by name, never truncated", () => {
  const src = `//@version=5
indicator("x")
len = input.int(14, "Length", minval = 2, maxval = 50)
mode = input.string("A", "Mode", options = ["A", "B"])
on = input.bool(true, "On")
plot(on ? ta.sma(close, len) : na)`;
  for (const [params, why] of [
    [{ len: 51 }, /Length.*above its maximum 50/],
    [{ len: 1 }, /below its minimum 2/],
    [{ len: 14.5 }, /whole number/],
    [{ mode: "C" }, /not one of its options/],
  ] as const) {
    const r = PineInterpreter.compile(src, params);
    assert.match(r.errors[0]?.message ?? "", why);
    assert.equal(r.errors[0]?.line, why.source.includes("options") ? 4 : 3);
  }
  // Strings from a form are accepted when they are valid values.
  const out = new PineInterpreter(src).run({ bars: B, startIdx: 0, endIdx: B.length - 1, params: { len: "20", on: "false" } });
  assert.equal(out.plots[0]!.data.at(-1), null);
});

test("maps: new/put/get/contains/remove/keys/values/size/copy, methods, for [k, v] in m", () => {
  const out = run(`//@version=5
indicator("m")
var map<string, float> m = map.new<string, float>()
prev = m.put("last", close)
if bar_index % 2 == 0
    map.put(m, "even", close)
var counts = map.new<int, int>()
d = bar_index % 3
counts.put(d, nz(counts.get(d)) + 1)
float total = 0.0
for [k, v] in counts
    total += k * v
c = m.copy()
c.remove("last")
plot(m.get("last"), "last")
plot(prev, "prev")
plot(m.get("even"), "even")
plot(m.size(), "size")
plot(c.size(), "copy_size")
plot(counts.contains(2) ? 1 : 0, "has2")
plot(total, "total")
plot(array.sum(counts.keys()), "ksum")
plot(array.sum(counts.values()), "vsum")
plot(m.get("missing"), "missing")`);
  const last = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.at(-1)]));
  assert.deepEqual(last, {
    last: B.close.at(-1), prev: B.close.at(-2), even: B.close.at(-2), size: 2, copy_size: 1,
    has2: 1, total: 0 * 27 + 1 * 27 + 2 * 26, ksum: 3, vsum: 80, missing: null,
  });
});

test("a history reference that deepens every bar reads real values (buffer re-sized and the script re-run)", () => {
  // src[i] with i up to bar_index: the oldest bar is needed one bar after the
  // buffer would have dropped it. TradingView answers with the real value.
  const out = run(`//@version=5
indicator("x")
f(series float src) =>
    float s = 0.0
    for i = 0 to bar_index
        s += nz(src[i])
    s
plot(f(close), "sum")
plot(close[bar_index], "first")`);
  let acc = 0;
  B.close.forEach((c, i) => {
    acc += c;
    assert.ok(Math.abs((out.sum![i] as number) - acc) < 1e-6, `sum at bar ${i}`);
    assert.equal(out.first![i], B.close[0]);
  });
});
