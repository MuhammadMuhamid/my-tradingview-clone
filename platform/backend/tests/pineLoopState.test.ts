/**
 * PINE-03: stateful calls inside loops commit once per bar.
 *
 * TradingView's Execution model ("Time series in scopes") and warning CW10003:
 * the runtime commits a call's data once per bar; "each entry in the time
 * series corresponds to a single bar", and during rollback the runtime "reverts
 * the internal data of the ta.rsi() call to its last committed state". So a
 * call evaluated several times on one bar sees the previous bar's committed
 * state each time, and its history holds one value per bar.
 *
 * Before PINE-03 every loop iteration advanced the call: `ta.ema` stepped once
 * per iteration and `ta.sma`'s source window filled with one entry per
 * iteration. The invariant tested here: a loop whose body calls a function
 * with a loop-invariant source gives exactly the global call's value.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { PineInterpreter } from "../src/pine/interpreter";

function makeBars(n: number): Bars {
  const time: number[] = [], open: number[] = [], high: number[] = [], low: number[] = [],
    close: number[] = [], volume: number[] = [], closeTime: number[] = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const o = px;
    px *= 1 + Math.sin(i / 5) * 0.011 + Math.cos(i / 11) * 0.006;
    time.push(1_700_000_000_000 + i * 3_600_000);
    closeTime.push(1_700_000_000_000 + (i + 1) * 3_600_000 - 1);
    open.push(o); close.push(px);
    high.push(Math.max(o, px) * 1.003); low.push(Math.min(o, px) * 0.997);
    volume.push(1000 + 200 * Math.sin(i / 3));
  }
  return { symbol: "TESTUSDT", interval: "1h", time, open, high, low, close, volume, closeTime, length: n };
}
const BARS = makeBars(300);

function plots(source: string): Record<string, (number | null)[]> {
  const out = new PineInterpreter(source).run({ bars: BARS, startIdx: 0, endIdx: BARS.length - 1 });
  return Object.fromEntries(out.plots.map((p) => [p.title, p.data]));
}

function assertSame(got: (number | null)[], ref: (number | null)[], label: string): void {
  assert.equal(got.length, ref.length);
  let defined = 0;
  for (let i = 0; i < ref.length; i++) {
    const r = ref[i] ?? null, g = got[i] ?? null;
    if (r === null) { assert.equal(g, null, `${label} bar ${i}: expected na, got ${g}`); continue; }
    defined++;
    assert.ok(g !== null && Math.abs(g - r) <= 1e-9 * Math.max(1, Math.abs(r)), `${label} bar ${i}: ${g} vs ${r}`);
  }
  assert.ok(defined > 200, `${label}: only ${defined} defined bars`);
}

test("ta.sma / ta.ema / ta.rsi in a for loop equal the global call on every bar", () => {
  const p = plots(`//@version=5
indicator("loop")
s = 0.0
e = 0.0
r = 0.0
for i = 0 to 2
    s += ta.sma(close, 3)
    e += ta.ema(close, 5)
    r += ta.rsi(close, 7)
plot(s / 3, "loop_sma")
plot(e / 3, "loop_ema")
plot(r / 3, "loop_rsi")
plot(ta.sma(close, 3), "sma")
plot(ta.ema(close, 5), "ema")
plot(ta.rsi(close, 7), "rsi")
`);
  assertSame(p.loop_sma!, p.sma!, "sma");
  assertSame(p.loop_ema!, p.ema!, "ema");
  assertSame(p.loop_rsi!, p.rsi!, "rsi");
  // The bug this replaces: ta.ema stepping per iteration was defined on bar 1.
  assert.equal(p.loop_ema![1], null);
});

test("a window over a builtin-call source in a loop commits one value per bar", () => {
  // Reviewer's case (CLAUDE-REVIEW-PINE-MCP02 P2-3): 3 × sma(|close|, 3), not na,5,8,11…
  const p = plots(`//@version=5
indicator("loop2")
s = 0.0
for i = 0 to 2
    s += ta.sma(math.abs(close), 3)
plot(s, "loop")
plot(3 * ta.sma(math.abs(close), 3), "ref")
`);
  assertSame(p.loop!, p.ref!, "sma(abs)");
});

test("while loops and user functions called from a loop also commit once per bar", () => {
  const p = plots(`//@version=5
indicator("loop3")
smooth(x) => ta.ema(x, 4)
k = 0
t = 0.0
c = 0
while k < 4
    t += smooth(close)
    if ta.crossover(close, ta.sma(close, 10))
        c += 1
    k += 1
plot(t / 4, "loop")
plot(ta.ema(close, 4), "ref")
plot(c, "cross_loop")
plot(ta.crossover(close, ta.sma(close, 10)) ? 4 : 0, "cross_ref")
`);
  assertSame(p.loop!, p.ref!, "user fn ema");
  assert.deepEqual(p.cross_loop, p.cross_ref);
  assert.ok(p.cross_ref!.some((v) => v === 4), "fixture has at least one crossover");
});

test("a loop that skips the call on some iterations still sees committed history", () => {
  // One evaluation on even bars, three on odd bars: the value is the global one either way.
  const p = plots(`//@version=5
indicator("loop4")
v = 0.0
n = bar_index % 2 == 0 ? 0 : 2
for i = 0 to n
    v := ta.ema(close, 6)
plot(v, "loop")
plot(ta.ema(close, 6), "ref")
`);
  assertSame(p.loop!, p.ref!, "variable iteration count");
});
