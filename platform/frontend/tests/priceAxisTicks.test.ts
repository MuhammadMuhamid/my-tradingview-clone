import test from "node:test";
import assert from "node:assert/strict";
import { linearTicks, logTicks, niceStep } from "../lib/priceAxisTicks";

test("R25 C3: nice steps are 1-2-2.5-5 × 10^k and round values are major", () => {
  assert.deepEqual(niceStep(87), { step: 100, majorEvery: 5 });
  assert.deepEqual(niceStep(180), { step: 200, majorEvery: 5 });
  assert.deepEqual(niceStep(240), { step: 250, majorEvery: 4 });
  assert.deepEqual(niceStep(0.00031), { step: 0.0005, majorEvery: 2 });
  const ticks = linearTicks(43_520, 47_810, 760);
  const values = ticks.map((t) => t.value);
  const step = values[1]! - values[0]!;
  assert.ok(values.every((v, i) => i === 0 || Math.abs(v - values[i - 1]! - step) < 1e-6), "one regular step");
  assert.ok(ticks.filter((t) => t.major).every((t) => t.value % (step * 4) === 0 || t.value % (step * 5) === 0));
  assert.ok(ticks.some((t) => t.value === 45_000 && t.major), "45,000 is a round (major) value");
});

test("R25 C3: a low-priced asset gets a readable 1-2-5 axis on a log scale (DOGE ≈ 0.045–0.052)", () => {
  const height = 800, low = 0.045, high = 0.0515;
  // A log mapping onto 0..height (top = high).
  const toY = (p: number) => ((Math.log(high) - Math.log(p)) / (Math.log(high) - Math.log(low))) * height;
  const ticks = logTicks(low, high, height, toY);
  assert.ok(ticks.length >= 8, `enough labels: ${ticks.length}`);
  const ys = ticks.map((t) => toY(t.value));
  for (let i = 1; i < ys.length; i += 1) assert.ok(Math.abs(ys[i]! - ys[i - 1]!) >= 30, "labels keep their gap");
  const values = ticks.map((t) => t.value);
  const step = Number((values[1]! - values[0]!).toFixed(8));
  assert.ok(values.every((v, i) => i === 0 || Math.abs(Number((v - values[i - 1]!).toFixed(8)) - step) < 1e-9), "regular step");
});

test("R25 C3: across decades the log axis uses 1-2-5 mantissas", () => {
  const height = 600, low = 0.5, high = 120;
  const toY = (p: number) => ((Math.log(high) - Math.log(p)) / (Math.log(high) - Math.log(low))) * height;
  const values = logTicks(low, high, height, toY).map((t) => t.value);
  assert.ok(values.includes(1) && values.includes(10) && values.includes(100));
  for (const v of values) assert.ok([1, 1.5, 2, 3, 4, 5, 6, 8].some((m) => Math.abs(v / 10 ** Math.floor(Math.log10(v)) - m) < 1e-9), `${v} is a nice mantissa`);
});
