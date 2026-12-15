/**
 * Syntax that real (MIT-corpus) scripts use and the parser used to reject.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { PineInterpreter } from "../src/pine/interpreter";

function bars(n: number): Bars {
  const time = Array.from({ length: n }, (_, i) => 1_700_000_000_000 + i * 60_000);
  const close = time.map((_, i) => 100 + i);
  return {
    symbol: "TESTUSDT", interval: "1m", time, closeTime: time.map((t) => t + 59_999),
    open: close, high: close.map((c) => c + 1), low: close.map((c) => c - 1), close,
    volume: close.map(() => 10), length: n,
  };
}

function plotsOf(src: string): Record<string, (number | null)[]> {
  const b = bars(5);
  const out = new PineInterpreter(src).run({ bars: b, startIdx: 0, endIdx: b.length - 1 });
  return Object.fromEntries(out.plots.map((p) => [p.title, p.data]));
}

test("`method` is an ordinary name outside a method declaration", () => {
  // mihakralj adr.pine / ccv.pine: `adr(simple int length, simple int method = 1) =>`
  const p = plotsOf(`//@version=6
indicator("m")
f(simple int length, simple int method = 1) =>
    method == 1 ? length : -length
int method = 2
plot(f(3), "a")
plot(f(3, method), "b")
`);
  assert.deepEqual(p.a, [3, 3, 3, 3, 3]);
  assert.deepEqual(p.b, [-3, -3, -3, -3, -3]);
});

test("method declarations still parse and dispatch", () => {
  const p = plotsOf(`//@version=6
indicator("m")
type Box2
    float v = 0.0
method double(Box2 self) =>
    self.v * 2
b = Box2.new(close)
plot(b.double(), "d")
`);
  assert.deepEqual(p.d, [200, 202, 204, 206, 208]);
});

test("a wrapped line may start with its operator (non-multiple-of-4 indent)", () => {
  // mihakralj sine.pine: `float Q = 0.0962 * … + 0.5769 * …` wrapped before `-`.
  const p = plotsOf(`//@version=6
indicator("wrap")
f(x) =>
    float q =  2 * x + 1
             - x
             + 10
    q
float r = close
     * 2
plot(f(close), "q")
plot(r, "r")
`);
  assert.deepEqual(p.q, [111, 112, 113, 114, 115]);
  assert.deepEqual(p.r, [200, 202, 204, 206, 208]);
});
