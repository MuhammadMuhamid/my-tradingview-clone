import test from "node:test";
import assert from "node:assert/strict";
import {
  linearTicks, logTicks, niceStep, plateCovers, PRICE_LABEL_MIN_GAP_PX,
} from "../lib/priceAxisTicks";

test("R25 C3: nice steps are 1-2-2.5-5 × 10^k and round values are major", () => {
  assert.deepEqual(niceStep(87), { step: 100, majorEvery: 5 });
  assert.deepEqual(niceStep(180), { step: 200, majorEvery: 5 });
  assert.deepEqual(niceStep(240), { step: 250, majorEvery: 2 });
  assert.deepEqual(niceStep(0.00031), { step: 0.0005, majorEvery: 2 });
  const ticks = linearTicks(43_520, 47_810, 760);
  const values = ticks.map((t) => t.value);
  const step = values[1]! - values[0]!;
  assert.ok(values.every((v, i) => i === 0 || Math.abs(v - values[i - 1]! - step) < 1e-6), "one regular step");
  assert.ok(ticks.filter((t) => t.major).every((t) => t.value % (step * 2) === 0 || t.value % (step * 5) === 0));
  assert.ok(ticks.some((t) => t.value === 45_000 && t.major), "45,000 is a round (major) value");
});

test("R25 C3: a low-priced asset gets a readable 1-2-5 axis on a log scale (DOGE ≈ 0.045–0.052)", () => {
  const height = 800, low = 0.045, high = 0.0515;
  // A log mapping onto 0..height (top = high).
  const toY = (p: number) => ((Math.log(high) - Math.log(p)) / (Math.log(high) - Math.log(low))) * height;
  const ticks = logTicks(low, high, height, toY);
  assert.ok(ticks.length >= 8, `enough labels: ${ticks.length}`);
  const ys = ticks.map((t) => toY(t.value));
  for (let i = 1; i < ys.length; i += 1) assert.ok(Math.abs(ys[i]! - ys[i - 1]!) >= PRICE_LABEL_MIN_GAP_PX * 0.85, "labels keep their gap");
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

/** Linear spacing (px) between consecutive ticks over an axis `h` tall. */
function spacing(low: number, high: number, h: number): { step: number; px: number; majors: number[] } {
  const ticks = linearTicks(low, high, h);
  const step = ticks[1]!.value - ticks[0]!.value;
  return { step: Number(step.toFixed(10)), px: (step / (high - low)) * h, majors: ticks.filter((t) => t.major).map((t) => t.value) };
}

test("R25 owner C2: BTC at the owner's 03/04 view gets a 250 step with every 500 bold (was 500 / 62px)", () => {
  // 04's axis: 42,000–48,100 over ≈770 CSS px (calibrated on the 38px toolbar).
  const { step, px, majors } = spacing(42_000, 48_100, 770);
  assert.equal(step, 250);
  assert.ok(px >= 28 && px <= 36, `${px}px apart`);
  assert.ok(majors.includes(47_000) && majors.includes(47_500) && !majors.includes(47_250));
});

test("R25 owner C2: every magnitude and height lands 22–48px apart (no BTC constant)", () => {
  const cases: Array<[string, number, number]> = [
    ["BTC", 42_000, 48_100], ["SOL", 118.2, 131.9], ["DOGE", 0.04412, 0.05218], ["AAPL", 247.1, 259.8],
    ["EURUSD", 1.0412, 1.0533], ["SHIB", 0.00001102, 0.00001291],
  ];
  for (const [name, low, high] of cases) {
    for (const h of [260, 420, 640, 770, 900]) {
      const { px } = spacing(low, high, h);
      assert.ok(px >= PRICE_LABEL_MIN_GAP_PX - 1e-9 && px <= 48, `${name} @${h}: ${px.toFixed(1)}px`);
    }
  }
});

test("R25 owner C2/C3: a tick under the two-row plate (with the countdown) is cleared, one beyond it is not", () => {
  const fs = 11;
  assert.equal(plateCovers(300, 312, fs, 1), true);
  assert.equal(plateCovers(300, 318, fs, 1), false);
  assert.equal(plateCovers(300, 318, fs, 2), true, "the countdown row is the plate's too");
  assert.equal(plateCovers(300, 340, fs, 2), false);
  assert.equal(plateCovers(300, 285, fs, 2), false, "nothing reserved ABOVE the price row");
});

test("R25 owner 0713 #2: a ~2,000 range over ~290px takes 250 steps with every 500 bold (was 200 with bold 1,000s)", () => {
  // The owner's screenshot-03 zoom; the range and height are inputs — nothing here is BTC-specific in the code.
  for (const [low, high, h] of [[45_000, 47_000, 290], [44_120, 46_090, 288], [45_310, 47_330, 294]] as const) {
    const { step, px, majors } = spacing(low, high, h);
    assert.equal(step, 250, `${low}–${high} @${h}`);
    assert.ok(px >= PRICE_LABEL_MIN_GAP_PX, `${px}px apart`);
    assert.ok(majors.length > 0 && majors.every((v) => v % 500 === 0), `majors ${majors.join(",")}`);
    assert.ok(linearTicks(low, high, h).filter((t) => !t.major).every((t) => t.value % 500 !== 0), "every multiple of 500 is major");
  }
});
