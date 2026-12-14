import assert from "node:assert/strict";
import test from "node:test";
import { studyById } from "../lib/native/catalog";
import { computeWindow } from "../lib/native/compute";
import { normalizeParams } from "../lib/native/registry";
import { connorsRsi, stochasticMomentumIndex, ulcerIndex, volatilityStop } from "../lib/ta/core";
import type { Candle } from "../lib/types";

/** Hand-worked vectors; assert alignment, exact gaps/zeros and relative error. */
function series(actual: readonly number[], expected: readonly number[]): void {
  assert.equal(actual.length, expected.length);
  for (const [i, want] of expected.entries()) {
    const got = actual[i]!;
    if (Number.isNaN(want) || want === 0) {
      assert.equal(got, want, `bar ${i}`);
    } else {
      assert.ok(Math.abs(got - want) <= Math.abs(want) * 1e-10, `bar ${i}: ${got} vs ${want}`);
    }
  }
}

function bars(close: number[]): Candle[] {
  return close.map((c, i) => ({
    symbol: "FIXTURE", interval: "1m", openTime: i * 60_000, closeTime: (i + 1) * 60_000 - 1,
    open: c, high: c + 1, low: c - 1, close: c, volume: 1,
  }));
}

test("Volatility Stop initializes on the first usable chained source and ratchets thereafter", () => {
  const def = studyById("volatility_stop")!;
  const source = "study:fixture:average";
  const out = def.compute({
    candles: bars([100, 100, 110, 104, 105]), interval: "1m",
    params: normalizeParams(def, { source, length: 3, factor: 2 }),
    sources: { [source]: [NaN, 100, 110, 104, 105] },
  });
  // TR fallback 2 on bar 1, then Wilder ATR = 5, 17/3, 40/9.
  series(out.plots.stop!, [NaN, 98, 100, 100, 910 / 9]);
  assert.equal(out.colors!.stop![0], null);
  assert.deepEqual(out.colors!.stop!.slice(1), Array(4).fill(out.colors!.stop![1]));
  assert.notEqual(out.colors!.stop![1], null);
});

test("Volatility Stop seeds a negative source without a false flip and carries state over gaps", () => {
  const close = [-10, -8, -12, -12, -20, -19, -1];
  const src = [-10, -8, -12, NaN, -20, -19, -1];
  // Band = 2×TR, starting with 4, 6, 10. After the gap the stop is still
  // -14, so -20 flips short (stop -20+18=-2). At -1 it flips long again.
  for (const offset of [0, 100]) {
    const shifted = (xs: number[]) => xs.map((x) => x + offset);
    const price = bars(shifted(close));
    const out = volatilityStop(shifted(src), price.map((c) => c.high), price.map((c) => c.low),
      shifted(close), 1, 2);
    series(out.stop, shifted([-14, -14, -14, NaN, -2, -16, -39]));
    series(out.trend, [1, 1, 1, NaN, -1, -1, 1]);
  }
});

test("Connors RSI does not manufacture losses at a source gap or on re-entry", () => {
  const x = [10, 9, 8, NaN, 10, 11, 10, 9, 11];
  const out = connorsRsi(x, 1, 2, 1);
  // On bar 8, price RSI and rank = 100; streak RSI = 100*1.5/(1.5+0.625).
  series(out.crsi, [NaN, NaN, 0, NaN, NaN, NaN, 0, 0, 4600 / 51]);
  series(out.streak, [-1, -2, -3, NaN, NaN, 1, -1, -2, 1]);
  series(connorsRsi([NaN, 10, 10, 11, 12], 1, 2, 1).streak, [NaN, NaN, 0, 1, 2]);
});

test("SMI does not advance only the denominator on an incomplete HLC bar", () => {
  const high = [10, 10, 40, 10, 10, 10, 10];
  const low = high.map(() => 0);
  const close = [10, 10, NaN, 10, 10, 0, 0];
  const out = stochasticMomentumIndex(high, low, close, 1, 2, 2);
  // Only complete bars enter the averages: denominator = 10, numerator =
  // 5 at the second EMA seed, then 5/9 and -65/27 (EMA alpha = 2/3).
  series(out.smi, [NaN, NaN, NaN, NaN, 100, 100 / 9, -1300 / 27]);
  series(out.signal, [NaN, NaN, NaN, NaN, NaN, 500 / 9, -1100 / 81]);
  // A missing range endpoint is also a gap even when highest/lowest can
  // return a finite value from the other bar in the K window.
  const rangeGap = stochasticMomentumIndex([10, 10, NaN, 8, 10], [0, 0, 0, 0, 0],
    [10, 10, 4, 8, 10], 2, 1, 1);
  series(rangeGap.smi, [NaN, 100, NaN, 100, 100]);
  series(rangeGap.signal, rangeGap.smi);
});

test("KST keeps the first and second ROC+SMA legs when either is longest", () => {
  const def = studyById("kst")!;
  const candles = bars(Array.from({ length: 90 }, (_, i) => i % 2 ? 200 : 100));
  for (const [longest, expectedKst] of [["roc1", 100], ["roc2", 200]] as const) {
    const params = normalizeParams(def, {
      roc1: longest === "roc1" ? 21 : 2, roc2: longest === "roc2" ? 21 : 2, roc3: 2, roc4: 2,
      sma1: 1, sma2: 1, sma3: 1, sma4: 1, signal: 3,
    });
    for (const i of [65, 89]) {
      const window = computeWindow(candles, def.warmup(params), { firstVisibleIndex: i, visibleBars: 1 }, false);
      assert.ok(window.length < i + 1, "still uses a bounded window");
      assert.equal(window.at(-1)!.openTime, candles[i]!.openTime);
      // On odd bars the long ROC is +100%; on even bars it's −50%.
      // Short (even) ROCs are 0%. SMA(3) of [100,-50,100] is 50.
      const full = def.compute({ candles, params, interval: "1m" });
      const partial = def.compute({ candles: window, params, interval: "1m" });
      for (const [id, want] of [["kst", expectedKst], ["signal", expectedKst / 2]] as const) {
        assert.equal(full.plots[id]![i], want);
        assert.equal(partial.plots[id]!.at(-1), want, `${id} at bar ${i}`);
      }
    }
  }
});

test("KST over a panned multi-bar viewport matches the full history on every visible bar", () => {
  const def = studyById("kst")!;
  const candles = bars(Array.from({ length: 90 }, (_, i) => i % 2 ? 200 : 100));
  // roc2 = 21 dominates (weight 2); the other ROCs are 2 bars (0%).
  // Odd bar: ROC21 = +100 → KST 200, signal SMA3(200,-100,200) = 100.
  // Even bar: ROC21 = -50 → KST -100, signal SMA3(-100,200,-100) = 0.
  const params = normalizeParams(def, {
    roc1: 2, roc2: 21, roc3: 2, roc4: 2, sma1: 1, sma2: 1, sma3: 1, sma4: 1, signal: 3,
  });
  const viewport = { firstVisibleIndex: 70, visibleBars: 8 };
  const window = computeWindow(candles, def.warmup(params), viewport, false);
  assert.equal(window[0]!.openTime, candles[70 - def.warmup(params)]!.openTime, "panned, bounded window");
  assert.equal(window.at(-1)!.openTime, candles[77]!.openTime);
  const partial = def.compute({ candles: window, params, interval: "1m" });
  const visible = partial.plots.kst!.length - 8;
  for (let k = 0; k < 8; k++) {
    const odd = (70 + k) % 2 === 1;
    assert.equal(partial.plots.kst![visible + k], odd ? 200 : -100, `kst bar ${70 + k}`);
    assert.equal(partial.plots.signal![visible + k], odd ? 100 : 0, `signal bar ${70 + k}`);
  }
});

test("Ulcer Index returns zero at a high-water mark and keeps a small remaining drawdown", () => {
  const mixed = Math.sqrt((4.9 ** 2 + 8 ** 2) / 3);
  series(ulcerIndex([100, 100, 100, 95.1, 92, 100, 100, 100, 100], 3),
    [NaN, NaN, NaN, NaN, mixed, mixed, 8 / Math.sqrt(3), 0, 0]);
  // A 1e-16 squared drawdown must survive the 9801 one leaving the window,
  // whichever position in the window the large one occupies.
  const tiny = 99.99999999;
  const tinyRms = (100 - tiny) / Math.sqrt(3);
  for (const pad of [0, 1, 2]) {
    const lead = Array<number>(pad).fill(100);
    const out = ulcerIndex([...lead, 100, 100, 100, 1, 100, tiny, 100, 100, 100], 3);
    series(out.slice(6 + pad), [tinyRms, tinyRms, 0]);
    // The window still holding both carries both: sqrt((99² + tiny²)/3).
    assert.ok(Math.abs(out[5 + pad]! - Math.sqrt((99 ** 2 + (100 - tiny) ** 2) / 3)) < 1e-9);
  }
  series(ulcerIndex([100, 100, 100, 90, NaN, 100, 90, 100, 100], 2),
    [NaN, NaN, 0, Math.sqrt(50), NaN, NaN, Math.sqrt(50), Math.sqrt(50), 0]);
});
