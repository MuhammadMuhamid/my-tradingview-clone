/**
 * PINE-03 batch 3 (most frequent blockers left in the MIT corpus after 1a–1e):
 * Pine v6 negative array indices (dchannel, mmchannel, crsi, theil) and
 * time(<higher timeframe>) on a UTC exchange (vwap, twap, vwapbands, vwapsd).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { PineInterpreter } from "../src/pine/interpreter";

function bars(n = 200, stepMs = 3_600_000): Bars {
  const t0 = Date.UTC(2024, 0, 1, 0);
  const time = Array.from({ length: n }, (_, i) => t0 + i * stepMs);
  const close = time.map((_, i) => 100 + 5 * Math.sin(i / 6) + i * 0.05);
  return {
    symbol: "TESTUSDT", interval: stepMs === 3_600_000 ? "1h" : "1m", time, closeTime: time.map((t) => t + stepMs - 1),
    open: close.map((c, i) => (i ? close[i - 1]! : c)), high: close.map((c) => c + 1), low: close.map((c) => c - 1),
    close, volume: time.map((_, i) => 100 + (i % 7) * 10), length: n,
  };
}
const B = bars();
const run = (src: string, opts: { timezone?: string } = {}) =>
  new PineInterpreter(src).run({ bars: B, startIdx: 0, endIdx: B.length - 1, ...opts });

test("array.get/set/remove/insert accept negative indices counting from the end (Pine v6)", () => {
  const out = run(`//@version=6
indicator("neg")
a = array.from(10.0, 20.0, 30.0)
array.set(a, -1, 31.0)
first = array.get(a, -3)
lastv = array.get(a, -1)
removed = array.remove(a, -2)
array.insert(a, -1, 25.0)
plot(first, "first")
plot(lastv, "last")
plot(removed, "removed")
plot(array.get(a, 1), "inserted")
plot(array.size(a), "size")
`);
  const last = Object.fromEntries(out.plots.map((p) => [p.title, p.data.at(-1)]));
  assert.deepEqual(last, { first: 10, last: 31, removed: 20, inserted: 25, size: 3 });
  // Bounded by the size, like positive indices.
  assert.throws(() => run(`indicator("x")\na = array.from(1.0, 2.0)\nplot(array.get(a, -3))`),
    (err: Error & { line?: number }) => /index -3 is out of bounds for an array of size 2/.test(err.message) && err.line === 3);
});

test("time('1D') on an hourly UTC chart is the day's open, so a daily-reset VWAP equals ta.vwap", () => {
  const out = run(`//@version=6
indicator("v")
newDay = ta.change(time("1D")) != 0
var float pv = 0.0
var float vv = 0.0
if newDay or bar_index == 0
    pv := 0.0
    vv := 0.0
pv += hlc3 * volume
vv += volume
plot(pv / vv, "manual")
plot(ta.vwap(hlc3), "ref")
plot(time("1D"), "day_open")
plot(time("240"), "h4_open")
plot(time("1W"), "week_open")
plot(time("1M"), "month_open")
`);
  const p = Object.fromEntries(out.plots.map((x) => [x.title, x.data]));
  for (let i = 0; i < B.length; i++) {
    assert.ok(Math.abs(p.manual![i]! - p.ref![i]!) < 1e-9, `bar ${i}`);
    const t = B.time[i]!;
    assert.equal(p.day_open![i], Math.floor(t / 86_400_000) * 86_400_000);
    assert.equal(p.h4_open![i], Math.floor(t / 14_400_000) * 14_400_000);
  }
  // 2024-01-01 was a Monday; bar 199 is 2024-01-09 07:00 UTC.
  assert.equal(p.week_open!.at(-1), Date.UTC(2024, 0, 8));
  assert.equal(p.month_open!.at(-1), Date.UTC(2024, 0, 1));
});

test("time() still refuses what it cannot answer honestly", () => {
  // A lower timeframe than the chart.
  assert.throws(() => run(`indicator("x")\nplot(time("15"))`), /lower timeframe than the chart's \('1h'\)/);
  // A session filter on another timeframe.
  assert.throws(() => run(`indicator("x")\nplot(time("1D", "0930-1600"))`), /supports only the chart timeframe/);
  // An exchange with its own trading day (not UTC): daily boundaries are not UTC midnights.
  assert.throws(() => run(`indicator("x")\nplot(time("1D"))`, { timezone: "America/New_York" }), /supports only the chart timeframe/);
});

test("input.source with an expression default evaluates that expression (atan2.pine)", () => {
  const out = run(`//@version=6
indicator("src")
y = input.source(high - low, "Y")
c = input.source(close, "C")
rng = high - low
u = input.source(rng, "U")
plot(y, "y")
plot(c, "c")
plot(u, "u")
`);
  const p = Object.fromEntries(out.plots.map((x) => [x.title, x.data]));
  assert.ok(p.y!.every((v) => v === 2), "high - low is 2 on every fixture bar");
  assert.ok(p.u!.every((v) => v === 2), "a user series default is that series");
  assert.deepEqual(p.c, B.close);
});

test("a script that only fails on the all-na declaration bar compiles; a real error still does not", () => {
  // theil.pine's shape: every na value is skipped, then the empty array is indexed.
  const ok = PineInterpreter.compile(`//@version=6
indicator("t")
f(src) =>
    float[] vals = array.new_float()
    if not na(src)
        array.push(vals, src)
    n = array.size(vals)
    float s = 0.0
    for i = 0 to n - 1
        s += array.get(vals, i)
    s
plot(f(close))
`);
  assert.deepEqual(ok.errors, []);
  const bad = PineInterpreter.compile(`indicator("x")\na = array.new_float(2)\nv = array.get(a, 5)`);
  assert.match(bad.errors[0]!.message, /out of bounds/);
  assert.equal(bad.errors[0]!.line, 3);
});

test("review F1: input.source with a stateful default advances it once per bar", () => {
  const out = run(`//@version=6
indicator("s")
s = input.source(ta.cum(1.0), "S")
e = input.source(ta.ema(close, 9), "E")
plot(s, "s")
plot(e, "e")
plot(ta.ema(close, 9), "ref")
`);
  const p = Object.fromEntries(out.plots.map((x) => [x.title, x.data]));
  assert.equal(p.s!.at(-1), B.length);
  assert.deepEqual(p.e, p.ref);
});

test("review F2: time() refuses timeframe_bars_back instead of ignoring it", () => {
  assert.throws(() => run(`//@version=6\nindicator("x")\nplot(time("D", timeframe_bars_back = 1))`),
    (err: Error & { line?: number }) => /timeframe_bars_back are not supported/.test(err.message) && err.line === 3);
});

test("review F3: negative array indices only for //@version=6; v5 keeps TradingView's error", () => {
  const v6 = run(`//@version=6\nindicator("x")\na = array.from(1.0, 2.0, 3.0)\nplot(array.get(a, -1))`);
  assert.equal(v6.plots[0]!.data.at(-1), 3);
  for (const call of ["array.get(a, -1)", "array.set(a, -1, 0.0)", "array.remove(a, -1)", "array.insert(a, -1, 0.0)"]) {
    assert.throws(() => run(`//@version=5\nindicator("x")\na = array.from(1.0, 2.0, 3.0)\n${call}\nplot(1)`),
      /index -1 is out of bounds/, call);
  }
});
