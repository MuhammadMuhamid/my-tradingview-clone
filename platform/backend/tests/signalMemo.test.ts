/**
 * R26 perf — a strategy's signal arrays reused within one search
 * (`engine/signalMemo.ts`). Cached ≡ uncached, bit for bit, and reuse only on
 * the very same feeds and the same value of every setting the computation read.
 *
 * DATA: SYNTHETIC FIXTURE (tests/support/nativeSynthetic.ts) — generated bars,
 * never market data.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SignalMemo, memoSignals, withSignalMemo } from "../src/engine/signalMemo";
import { FeedStore, type Bars } from "../src/engine/mtf";
import { syntheticInput } from "./support/nativeSynthetic";
import fs from "node:fs";
import path from "node:path";
import { MODULES, nativeEngineIdentity, simulateNative, type NativeSimulationInput } from "../src/engine/nativeRun";
import { feedsFor, FIXTURE_SYMBOL, minuteSeries } from "./support/marketFixture";
import type { maRrV9Module } from "../src/engine/strategies/ma_rr_v9";

/** ma_rr_v9 takes no trade on the sine fixture; the golden fixture and parameters (strategyGolden) do. */
function goldenMaRr(): { input: NativeSimulationInput; base: Record<string, unknown> } {
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "support/goldenParams.json"), "utf8"))["ma_rr_v9_15m"];
  const module = MODULES.ma_rr_v9 as typeof maRrV9Module;
  const intervals = module.requiredFeeds(module.resolveParams(golden), "15m").map((f) => f.interval);
  const store = feedsFor(minuteSeries(120 * 1440, 20240101), intervals);
  const feeds = store.list();
  const chart = store.get(FIXTURE_SYMBOL, "15m");
  const input: NativeSimulationInput = {
    strategyKey: "ma_rr_v9",
    row: { symbol: FIXTURE_SYMBOL, timeframe: "15m", params: golden, initialCapital: 10_000, commissionPct: 0.1, slippageTicks: 2, holdoutFraction: 0.2 },
    feeds, magnifierInterval: "1m", startMs: chart.time[0]! + 30 * 86_400_000, endMs: chart.closeTime[chart.length - 1]!,
    tickSize: 0.01, qtyStep: 0, minNotional: 0, entryQtyStep: null, halfSpread: null, entryUnit: "unit", minHoldoutBars: 0,
    engine: nativeEngineIdentity(),
  };
  return { input, base: golden };
}

const bars = (n: number, k = 1): Bars => {
  const col = (f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));
  return { symbol: "S", interval: "1h", length: n, time: col((i) => i * 3_600_000), closeTime: col((i) => i * 3_600_000 + 3_599_999),
    open: col((i) => 100 + i * k), high: col((i) => 101 + i * k), low: col((i) => 99 + i * k), close: col((i) => 100.5 + i * k),
    volume: col(() => 10) };
};
const store = (...b: Bars[]): FeedStore => { const s = new FeedStore(); for (const x of b) s.set(x); return s; };

interface P { len: number; useB: boolean; bLen: number; exitOnly: number }
let computed = 0;
const compute = (feeds: FeedStore, symbol: string, _tf: string, p: P) => {
  computed += 1;
  const c = feeds.get(symbol, "1h").close;
  const a = c.map((v, i) => v * p.len + i);
  const b = p.useB ? c.map((v) => v + p.bLen) : [];
  return { a, b, n: a.length, nested: [[1, 2], null] as (number[] | null)[] };
};
const run = (memo: SignalMemo | null, feeds: FeedStore, p: P) =>
  withSignalMemo(memo, () => memoSignals("t", feeds, "S", "1h", p, compute));

test("off by default: every call computes", () => {
  const feeds = store(bars(50));
  computed = 0;
  memoSignals("t", feeds, "S", "1h", { len: 2, useB: false, bLen: 3, exitOnly: 1 }, compute);
  memoSignals("t", feeds, "S", "1h", { len: 2, useB: false, bLen: 3, exitOnly: 1 }, compute);
  assert.equal(computed, 2);
});

test("same feeds and same read settings: reused as an equal, separate copy; an unread setting does not matter", () => {
  const memo = new SignalMemo(8, 64 * 1024 * 1024);
  const b1 = bars(50);
  computed = 0;
  const first = run(memo, store(b1), { len: 2, useB: false, bLen: 3, exitOnly: 1 });
  // bLen is not read while useB is false, exitOnly never: both may differ.
  const second = run(memo, store(b1), { len: 2, useB: false, bLen: 99, exitOnly: 7 });
  assert.equal(computed, 1);
  assert.deepStrictEqual(second, first);
  assert.notEqual(second.a, first.a, "a copy, never the stored arrays");
  assert.notEqual(second.nested[0], first.nested[0], "nested arrays copied too");
  assert.deepEqual(memo.stats(), { entries: 1, bytes: memo.stats().bytes, hits: 1, misses: 1, uncacheable: 0 });
});

test("a read setting that differs, other feed objects with equal values, another strategy or symbol: computed again", () => {
  const memo = new SignalMemo(8, 64 * 1024 * 1024);
  const b1 = bars(50);
  computed = 0;
  run(memo, store(b1), { len: 2, useB: false, bLen: 3, exitOnly: 1 });
  run(memo, store(b1), { len: 3, useB: false, bLen: 3, exitOnly: 1 });          // len read
  run(memo, store(b1), { len: 2, useB: true, bLen: 3, exitOnly: 1 });           // useB read
  run(memo, store(bars(50)), { len: 2, useB: false, bLen: 3, exitOnly: 1 });    // same values, other arrays
  withSignalMemo(memo, () => memoSignals("other", store(b1), "S", "1h", { len: 2, useB: false, bLen: 3, exitOnly: 1 }, compute));
  assert.equal(computed, 5);
  // Now with useB true, bLen IS read: a different bLen must not reuse.
  run(memo, store(b1), { len: 2, useB: true, bLen: 4, exitOnly: 1 });
  assert.equal(computed, 6);
  run(memo, store(b1), { len: 2, useB: true, bLen: 4, exitOnly: 9 });
  assert.equal(computed, 6, "…and the same bLen does");
});

test("shared structure stays shared in the copy (one array referenced from many bars)", () => {
  const memo = new SignalMemo(8, 64 * 1024 * 1024);
  const day = [1, 2, 3];
  const shared = () => ({ pivots: [day, day, null, day] as (number[] | null)[] });
  const p = { len: 1 };
  withSignalMemo(memo, () => memoSignals("sh", store(bars(5)), "S", "1h", p, shared));
  const b5 = bars(5);
  const first = withSignalMemo(memo, () => memoSignals("sh2", store(b5), "S", "1h", p, shared));
  const again = withSignalMemo(memo, () => memoSignals("sh2", store(b5), "S", "1h", p, shared));
  assert.notEqual(again, first);
  assert.equal(again.pivots[0], again.pivots[1], "the same array, as in the original");
  assert.notEqual(again.pivots[0], day, "but not the original's array");
  assert.deepStrictEqual(again, first);
});

test("a run that writes into its signal arrays cannot change what a later run is given", () => {
  const memo = new SignalMemo(8, 64 * 1024 * 1024);
  const b1 = bars(20);
  const p = { len: 2, useB: false, bLen: 3, exitOnly: 1 };
  const clean = run(null, store(b1), p);
  const first = run(memo, store(b1), p);
  first.a.fill(-1);
  first.nested[0]![0] = -1;
  const second = run(memo, store(b1), p);
  second.a[3] = 12345;
  assert.deepStrictEqual(run(memo, store(b1), p), clean);
});

test("a computation that lists its settings depends on all of them; a result holding a function is not kept", () => {
  const memo = new SignalMemo(8, 64 * 1024 * 1024);
  const b1 = bars(20);
  let n = 0;
  const spread = (_f: FeedStore, _s: string, _t: string, p: P) => { n += 1; return { all: { ...p } }; };
  const p0 = { len: 1, useB: false, bLen: 0, exitOnly: 0 };
  const a = withSignalMemo(memo, () => memoSignals("s", store(b1), "S", "1h", p0, spread));
  const b = withSignalMemo(memo, () => memoSignals("s", store(b1), "S", "1h", { ...p0 }, spread));
  assert.deepStrictEqual(b, a);
  assert.equal(n, 1, "identical settings: reused");
  withSignalMemo(memo, () => memoSignals("s", store(b1), "S", "1h", { ...p0, exitOnly: 5 }, spread));
  assert.equal(n, 2, "a spread reads every setting");
  const fn = (_f: FeedStore, _s: string, _t: string, p: P) => { n += 1; return { f: () => p.len }; };
  withSignalMemo(memo, () => memoSignals("f", store(b1), "S", "1h", p0, fn));
  withSignalMemo(memo, () => memoSignals("f", store(b1), "S", "1h", p0, fn));
  assert.equal(n, 4);
  assert.equal(memo.stats().uncacheable, 2);
});

test("settings with other keys (one absent, one added) are never served an entry", () => {
  const memo = new SignalMemo(8, 64 * 1024 * 1024);
  const b1 = bars(20);
  let n = 0;
  const opt = (_f: FeedStore, _s: string, _t: string, p: Record<string, unknown>) => { n += 1; return { v: [(p.extra as number | undefined) ?? 7] }; };
  const without = withSignalMemo(memo, () => memoSignals("o", store(b1), "S", "1h", { len: 1 }, opt));
  const withExtra = withSignalMemo(memo, () => memoSignals("o", store(b1), "S", "1h", { len: 1, extra: 9 }, opt));
  assert.deepStrictEqual(without, { v: [7] });
  assert.deepStrictEqual(withExtra, { v: [9] });
  assert.equal(n, 2);
});

test("computeSignals may not change its settings", () => {
  const memo = new SignalMemo(8, 64 * 1024 * 1024);
  const bad = (_f: FeedStore, _s: string, _t: string, p: P) => { (p as { len: number }).len = 5; return {}; };
  assert.throws(() => withSignalMemo(memo, () => memoSignals("x", store(bars(5)), "S", "1h",
    { len: 1, useB: false, bLen: 0, exitOnly: 0 }, bad)), TypeError);
});

test("bounded: entries and bytes, least recently used out first", () => {
  const memo = new SignalMemo(2, 64 * 1024 * 1024);
  const b1 = bars(20);
  computed = 0;
  for (const len of [1, 2, 3]) run(memo, store(b1), { len, useB: false, bLen: 0, exitOnly: 0 });
  assert.equal(memo.stats().entries, 2);
  run(memo, store(b1), { len: 1, useB: false, bLen: 0, exitOnly: 0 });
  assert.equal(computed, 4, "len 1 was evicted");
  const tiny = new SignalMemo(8, 100);
  run(tiny, store(b1), { len: 1, useB: false, bLen: 0, exitOnly: 0 });
  assert.equal(tiny.stats().entries, 0, "larger than the byte budget: not kept");
});

// ── Every strategy: a search's sequence of settings, memo on ≡ memo off ─────

const SEARCHES: { key: string; tf: "1h" | "15m"; n: number; base: Record<string, unknown>; steps: Record<string, unknown>[] }[] = [
  { key: "ma_rr_v9", tf: "15m", n: 0, base: {},
    steps: [{}, { choppyPauseBars: 5 }, { ma1_len: 150 }, { choppyPauseBars: 5 }, {}, { useMaTrend: false }, { maxConsecLoss: 3 }] },
  { key: "srtrend_v10", tf: "1h", n: 1500, base: { btcEnable: false, qty_cash: 100 },
    steps: [{}, { choppyPauseBars: 5 }, { pivLen60: 7 }, {}, { choppyPauseBars: 5 }, { useLinReg: false }] },
  { key: "mtf_lean", tf: "15m", n: 3000, base: { qty_cash: 100 },
    steps: [{}, { choppyPauseBars: 5 }, { g2_len: 40 }, {}, { atrLenRisk: 9 }, { useG3: false }] },
  { key: "msb_st", tf: "1h", n: 2000, base: { qty_cash: 100 },
    steps: [{}, { tp1_pct: 4 }, { zigzag_len: 14 }, {}, { trail_ema_len: 30 }, { sl_ema_len: 40, tp1_pct: 4 }] },
  { key: "msb_sr", tf: "1h", n: 2000, base: { qty_cash: 100 },
    steps: [{}, { tp1_pct_below: 3 }, { zigzag_len: 7 }, {}, { sr_window_bars: 20 }, { be_after_tp1: false }] },
];

for (const s of SEARCHES) {
  test(`SYNTHETIC: ${s.key} — a search's settings in sequence give the same results with the signal memo as without`, () => {
    const golden = s.key === "ma_rr_v9" ? goldenMaRr() : null;
    const base = golden?.input ?? syntheticInput(s.key, s.tf, s.n, s.base);
    const params = golden?.base ?? s.base;
    const inputs: NativeSimulationInput[] = s.steps.map((step) => ({ ...base, row: { ...base.row, params: { ...params, ...step } as never } }));
    const memo = new SignalMemo(6, 192 * 1024 * 1024);
    const withMemo = inputs.map((input) => withSignalMemo(memo, () => simulateNative(input)));
    const without = inputs.map((input) => simulateNative(input));
    withMemo.forEach((r, i) => assert.deepStrictEqual(r, without[i], `${s.key} step ${i} ${JSON.stringify(s.steps[i])}`));
    assert.ok(memo.stats().hits >= 1, `${s.key}: the repeated settings reused signals (${JSON.stringify(memo.stats())})`);
    assert.ok(without.some((r) => r.trades.length > 0), `${s.key}: the fixture trades`);
  });
}

test("review F6: the memo's byte count is at least the heap its entries really retain (every strategy)", () => {
  const v8 = require("node:v8") as typeof import("node:v8");
  const vm = require("node:vm") as typeof import("node:vm");
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  // GC until the heap stops shrinking, so garbage from the run is gone before either reading.
  const settle = (): number => {
    let prev = Infinity, now = v8.getHeapStatistics().used_heap_size;
    for (let k = 0; k < 10 && now < prev; k++) { gc(); prev = now; now = v8.getHeapStatistics().used_heap_size; }
    return now;
  };
  for (const s of SEARCHES) {
    const golden = s.key === "ma_rr_v9" ? goldenMaRr() : null;
    const input = golden?.input ?? syntheticInput(s.key, s.tf, 20_000, s.base);
    const params = golden?.base ?? s.base;
    // What one entry retains: the heap with it minus the heap once it is dropped. Unrelated memory V8 frees
    // at the same moment (code, feedback) can only ADD to that difference, so the least of 3 readings is
    // the entry's own size.
    let retained = Infinity;
    let bytes = 0;
    for (let r = 0; r < 3; r++) {
      const memo = new SignalMemo(6, 4 * 1024 ** 3);
      withSignalMemo(memo, () => simulateNative({ ...input, row: { ...input.row, params: params as never } }));
      const withEntry = settle();
      bytes = memo.stats().bytes;
      memo.clear();
      retained = Math.min(retained, withEntry - settle());
    }
    assert.ok(retained > 0, `${s.key}: the entry retained something`);
    assert.ok(bytes >= retained, `${s.key}: counted ${bytes} B, retained ${retained} B`);
  }
});
