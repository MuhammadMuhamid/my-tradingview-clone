/**
 * PINE-03: format.volume unit step-up, format.mintick / syminfo.mintick from the
 * symbol's tick in indicators (RunOptions.tickSize), and ta.ema / ta.rma na
 * handling ("na values in the source series are ignored; the function
 * calculates on the length quantity of non-na values" — Pine reference).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { formatVolume } from "../src/pine/format";
import { PineInterpreter } from "../src/pine/interpreter";
import { RecursiveMa, emaState, rmaState } from "../src/pine/streamTa";
import { executePine } from "../src/pine/runner.worker";

function bars(closes: number[]): Bars {
  const time = closes.map((_, i) => 1_700_000_000_000 + i * 60_000);
  return {
    symbol: "TESTUSDT", interval: "1m", time, closeTime: time.map((t) => t + 59_999),
    open: closes.slice(), high: closes.map((c) => c + 1), low: closes.map((c) => c - 1),
    close: closes.slice(), volume: closes.map(() => 1500), length: closes.length,
  };
}

test("format.volume steps up a unit when rounding reaches 1000 (review P2-1)", () => {
  assert.equal(formatVolume(999_999.6), "1M");
  assert.equal(formatVolume(999.9996), "1K");
  assert.equal(formatVolume(-999_999.6), "-1M");
  assert.equal(formatVolume(999_999_999.9999), "1B");
  assert.equal(formatVolume(999.9994), "999.999");
  assert.equal(formatVolume(1234), "1.234K");
  assert.equal(formatVolume(2_500_000), "2.5M");
  assert.equal(formatVolume(999), "999");
  assert.equal(formatVolume(5e15), "5000T"); // no unit above T
});

function labels(src: string, opts: { tickSize?: number } = {}): string[] {
  const b = bars([100.123456, 100.123456]);
  const out = new PineInterpreter(src).run({ bars: b, startIdx: 0, endIdx: 1, ...opts });
  return out.drawings.labels.map((x) => x.text);
}

const MINTICK = `//@version=5
indicator("fmt", overlay=true)
if barstate.islast
    label.new(bar_index, close, str.tostring(close, format.mintick))
    label.new(bar_index, close, str.tostring(syminfo.mintick))
    label.new(bar_index, close, str.tostring(math.round_to_mintick(close)))
`;

test("format.mintick in an indicator uses the symbol's tick (RunOptions.tickSize)", () => {
  assert.deepEqual(labels(MINTICK, { tickSize: 0.01 }), ["100.12", "0.01", "100.12"]);
  assert.deepEqual(labels(MINTICK, { tickSize: 0.5 }), ["100.0", "0.5", "100"]);
});

test("format.mintick with no known tick keeps the documented fallback", () => {
  // Default number format; syminfo.mintick is na; round_to_mintick passes the value through.
  assert.deepEqual(labels(MINTICK), ["100.123456", "NaN", "100.123456"]);
});

test("the worker passes the tick size through to the interpreter", () => {
  const b = bars([100.123456, 100.123456]);
  const res = executePine({ source: MINTICK, bars: b, startIdx: 0, endIdx: 1, broker: null, timeBudgetMs: 5_000, tickSize: 0.01 });
  assert.equal(res.kind, "ok");
  const run = (res as unknown as { run: { drawings: { labels: { text: string }[] } } }).run;
  assert.equal(run.drawings.labels[0]!.text, "100.12");
});

test("ema/rma: na during warm-up is skipped, not a reset; seed = SMA of the first `length` non-na values", () => {
  const ema = emaState(3);
  const got = [1, Number.NaN, 2, 3, Number.NaN, 4].map((v) => ema.next(v));
  // non-na values 1,2,3 seed at their mean (2) on the 4th bar; na bars answer na.
  assert.ok(Number.isNaN(got[0]!) && Number.isNaN(got[1]!) && Number.isNaN(got[2]!));
  assert.equal(got[3], 2);
  assert.ok(Number.isNaN(got[4]!), "a gap bar after seeding is na");
  assert.equal(got[5], 0.5 * 4 + 0.5 * 2, "state carries over the gap");

  // Pineify's worked ta.rma example: length 3 over 100, na, 102, 104 → 102 on the 4th bar.
  const rma = rmaState(3);
  const r = [100, Number.NaN, 102, 104].map((v) => rma.next(v));
  assert.equal(r[3], 102);

  // na-free input is unchanged: SMA seed then recursion.
  const m = new RecursiveMa(2, 0.5);
  assert.deepEqual([4, 6, 10].map((v) => m.next(v)).slice(1), [5, 7.5]);
});

test("interpreter: ta.ema over a gappy source counts only non-na values", () => {
  const out = new PineInterpreter(`//@version=5
indicator("gap")
src = bar_index % 2 == 1 ? na : close
plot(ta.ema(src, 3), "ema")
`).run({ bars: bars([1, 50, 2, 50, 3, 50, 4]), startIdx: 0, endIdx: 6 });
  const data = out.plots[0]!.data;
  // Defined sources: bars 0,2,4,6 = 1,2,3,4. Seed (mean 2) at bar 4, na at bar 5, 0.5·4+0.5·2 at bar 6.
  assert.deepEqual(data, [null, null, null, null, 2, null, 3]);
});
