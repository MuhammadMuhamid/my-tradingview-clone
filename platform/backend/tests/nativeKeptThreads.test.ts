/**
 * R26 perf — native engine threads kept between runs, and the feeds a search
 * leaves on them (`runNativeInWorker`, `engine/native.worker.ts`).
 *
 * What must hold, and is pinned here:
 *   - the result of every run is bit-identical (`deepStrictEqual`, Object.is
 *     on every number) to the same input simulated on this thread, whether the
 *     thread is fresh or kept, its feeds sent or reused, in any order;
 *   - no strategy changes the feeds it reads (the premise of keeping them);
 *   - a feed is reused only within one scope, only when marked shared, and a
 *     feed with other values is never served as the kept one;
 *   - a changed engine is refused, and the refusing thread is never kept;
 *   - a cancel terminates a kept thread; the next run starts a new one.
 *
 * DATA: SYNTHETIC FIXTURE (tests/support/nativeSynthetic.ts) — generated bars,
 * never market data, never a network or database read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MODULES, NativeEngineChangedError, simulateNative, type NativeSimulationInput } from "../src/engine/nativeRun";
import { BACKTEST_MAX_CONCURRENT } from "../src/pine/runInWorker";
import { markSharedFeed, type Bars } from "../src/engine/mtf";
import {
  NativeRunAborted, backtestPoolState, endIdleNativeThreads, feedContentHash, nativeThreadState, runNativeInWorker,
  setBeforeNativePost,
} from "../src/pine/runInWorker";
import { syntheticInput } from "./support/nativeSynthetic";
import type { Interval } from "../src/types/market";

const feedDigest = (feeds: readonly Bars[]): string => {
  const h = createHash("sha256");
  for (const f of feeds) {
    h.update(`${f.symbol}|${f.interval}|${f.length}\n`);
    for (const col of ["time", "open", "high", "low", "close", "volume", "closeTime"] as const) {
      h.update(Float64Array.from(f[col]));
    }
  }
  return h.digest("hex");
};

/** Every registered strategy, two settings each (the second moves an indicator or a risk input). */
const CASES: { key: string; tf: Interval; n: number; a: Record<string, unknown>; b: Record<string, unknown> }[] = [
  { key: "ma_rr_v9", tf: "1h", n: 1500, a: { btcEnable: false, qty_cash: 100 }, b: { btcEnable: false, qty_cash: 100, ma1_len: 150 } },
  { key: "srtrend_v10", tf: "1h", n: 1500, a: { btcEnable: false, qty_cash: 100 }, b: { btcEnable: false, qty_cash: 100, choppyPauseBars: 5 } },
  { key: "mtf_lean", tf: "15m", n: 3000, a: { qty_cash: 100 }, b: { qty_cash: 100, g2_len: 40 } },
  { key: "msb_st", tf: "1h", n: 2000, a: { qty_cash: 100 }, b: { qty_cash: 100, zigzag_len: 14 } },
  { key: "msb_sr", tf: "1h", n: 2000, a: { qty_cash: 100 }, b: { qty_cash: 100, zigzag_len: 7 } },
];

for (const key of Object.keys(MODULES)) {
  test(`every registered strategy is covered here: ${key}`, () => {
    assert.ok(CASES.some((c) => c.key === key), `add ${key} to CASES`);
  });
}

/** Input `b` on the same feed objects as `a` (one search: the same prepared feeds, other settings). */
const sameFeeds = (a: NativeSimulationInput, params: Record<string, unknown>): NativeSimulationInput =>
  ({ ...a, row: { ...a.row, params: params as never } });

for (const c of CASES) {
  test(`SYNTHETIC: ${c.key} — kept thread, feeds reused across settings and in any order, equals this thread bit for bit`, async () => {
    const a = syntheticInput(c.key, c.tf, c.n, c.a);
    const b = sameFeeds(a, c.b);
    const before = feedDigest(a.feeds);
    const expectA = simulateNative(a);
    const expectB = simulateNative(b);
    assert.equal(feedDigest(a.feeds), before, `${c.key} changed a feed it read`);
    for (const f of a.feeds) markSharedFeed(f);
    const reuse = { scope: `test:${c.key}` };
    const s0 = nativeThreadState();
    const got = [
      await runNativeInWorker(a, undefined, undefined, reuse),
      await runNativeInWorker(b, undefined, undefined, reuse),
      await runNativeInWorker(a, undefined, undefined, reuse),
      await runNativeInWorker(b, undefined, undefined, reuse),
    ];
    const s1 = nativeThreadState();
    assert.deepStrictEqual(got[0], expectA);
    assert.deepStrictEqual(got[1], expectB);
    assert.deepStrictEqual(got[2], expectA);
    assert.deepStrictEqual(got[3], expectB);
    assert.ok(s1.feedsReused - s0.feedsReused >= 3 * a.feeds.length, "later runs reused the kept feeds");
    assert.equal(feedDigest(a.feeds), before, "the caller's feeds are unchanged");
  });
}

test("the trades compared above are real trades, not empty results", () => {
  const traded = CASES.filter((c) => simulateNative(syntheticInput(c.key, c.tf, c.n, c.a)).trades.length > 0);
  assert.ok(traded.length >= 3, `only ${traded.map((c) => c.key).join(", ")} traded`);
});

test("a kept thread is reused: consecutive runs start no new thread", async () => {
  const input = syntheticInput("msb_sr", "1h", 800, { qty_cash: 100 });
  await runNativeInWorker(input);
  const s0 = nativeThreadState();
  for (let i = 0; i < 4; i++) await runNativeInWorker(input);
  assert.equal(nativeThreadState().started, s0.started, "four more runs, no new thread");
});

test("feeds are reused only within one scope, only when marked shared, and never without a scope", async () => {
  const shared = syntheticInput("msb_st", "1h", 800, { qty_cash: 100 });
  for (const f of shared.feeds) markSharedFeed(f);
  const unshared = syntheticInput("msb_st", "1h", 800, { qty_cash: 100 });
  const reused = async (input: NativeSimulationInput, reuse?: { scope: string }): Promise<number> => {
    const s0 = nativeThreadState();
    await runNativeInWorker(input, undefined, undefined, reuse);
    return nativeThreadState().feedsReused - s0.feedsReused;
  };
  await endIdleNativeThreads(); // one thread from here on (runs are sequential)
  await reused(shared, { scope: "account-1:search-1" });
  assert.equal(await reused(shared, { scope: "account-1:search-1" }), shared.feeds.length, "same scope: reused");
  assert.equal(await reused(shared, { scope: "account-2:search-9" }), 0, "another scope (another account): sent again");
  assert.equal(await reused(shared, { scope: "account-1:search-1" }), 0, "the other scope cleared what was kept");
  assert.equal(await reused(shared), 0, "no scope: nothing reused");
  await reused(unshared, { scope: "s" });
  assert.equal(await reused(unshared, { scope: "s" }), 0, "a feed not marked shared is never kept");
});

test("different data is never served as the kept feed: same shape, other values, own result", async () => {
  const a = syntheticInput("msb_sr", "1h", 1500, { qty_cash: 100 });
  for (const f of a.feeds) markSharedFeed(f);
  const reuse = { scope: "test:different-data" };
  await runNativeInWorker(a, undefined, undefined, reuse);
  // The same symbol, intervals, lengths and times; every price 3% higher after bar 500.
  const moved: NativeSimulationInput = { ...a, feeds: a.feeds.map((f) => {
    const scale = (col: number[]) => col.map((v, i) => (i > 500 ? v * 1.03 : v));
    return { ...f, open: scale(f.open), high: scale(f.high), low: scale(f.low), close: scale(f.close) };
  }) };
  for (const f of moved.feeds) markSharedFeed(f);
  const expected = simulateNative(moved);
  assert.notDeepStrictEqual(expected.metrics, simulateNative(a).metrics, "the moved data really changes the result");
  assert.deepStrictEqual(await runNativeInWorker(moved, undefined, undefined, reuse), expected);
});

test("an engine change is refused on a kept thread, and that thread is not kept", async () => {
  const input = syntheticInput("msb_sr", "1h", 500, { qty_cash: 100 });
  await runNativeInWorker(input);
  const s0 = nativeThreadState();
  const stale = { ...input, engine: { ...input.engine, code: "native:stale-engine-from-before-a-deploy" } };
  await assert.rejects(runNativeInWorker(stale), NativeEngineChangedError);
  assert.equal(nativeThreadState().idle, s0.idle - 1, "the refusing thread was not kept");
  // Wait for that thread to go, then the next run is computed normally.
  for (let i = 0; i < 100 && backtestPoolState().running > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(await runNativeInWorker(input), simulateNative(input));
});

test("a cancel terminates a kept thread; the next run starts a new thread and is correct", async () => {
  const heavy = syntheticInput("msb_sr", "1h", 150_000, { qty_cash: 100 });
  await runNativeInWorker(syntheticInput("msb_sr", "1h", 300, { qty_cash: 100 })); // a thread is idle now
  const s0 = nativeThreadState();
  const controller = new AbortController();
  const run = runNativeInWorker(heavy, controller.signal);
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(run, NativeRunAborted);
  for (let i = 0; i < 100 && backtestPoolState().running > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(backtestPoolState().running, 0, "its slot is free once the thread has gone");
  assert.equal(nativeThreadState().started, s0.started, "the cancelled run used the idle kept thread");
  const small = syntheticInput("msb_st", "1h", 600, { qty_cash: 100 });
  assert.deepStrictEqual(await runNativeInWorker(small), simulateNative(small));
  assert.equal(nativeThreadState().started, s0.started + 1, "the terminated thread was replaced, not reused");
});

test("a kept thread reuses a search's signal arrays when only bar-loop settings change, with the same results", async () => {
  const a = syntheticInput("msb_st", "1h", 2000, { qty_cash: 100 });
  for (const f of a.feeds) markSharedFeed(f);
  const exitOnly = [{ tp1_pct: 2.5 }, { tp1_pct: 4 }, { tp1_pct: 1.5, tp1_size: 30 }, { sl_pct: 2 }];
  const inputs = exitOnly.map((p) => sameFeeds(a, { qty_cash: 100, ...p }));
  const reuse = { scope: "test:signal-reuse" };
  const s0 = nativeThreadState();
  for (const input of inputs) assert.deepStrictEqual(await runNativeInWorker(input, undefined, undefined, reuse), simulateNative(input));
  const s1 = nativeThreadState();
  assert.ok(s1.signalHits - s0.signalHits >= inputs.length - 1, `signals reused: ${s1.signalHits - s0.signalHits}`);
  // A setting the signals are built from changes: computed, never reused.
  const zig = sameFeeds(a, { qty_cash: 100, zigzag_len: 12 });
  assert.deepStrictEqual(await runNativeInWorker(zig, undefined, undefined, reuse), simulateNative(zig));
  assert.equal(nativeThreadState().signalMisses - s1.signalMisses, 1);
  // No scope: no memo at all.
  const s2 = nativeThreadState();
  await runNativeInWorker(inputs[0]!);
  assert.equal(nativeThreadState().signalHits + nativeThreadState().signalMisses, s2.signalHits + s2.signalMisses);
});

test("review F2: a throw while sending a run to its kept thread fails that run at once, frees the slot, and the next run is fine", async () => {
  const input = syntheticInput("msb_st", "1h", 600, { qty_cash: 100 });
  await runNativeInWorker(input); // a kept thread is idle
  setBeforeNativePost(() => { throw new RangeError("injected: cannot allocate"); });
  const started = performance.now();
  try {
    await assert.rejects(runNativeInWorker(input), /worker thread failed/);
  } finally {
    setBeforeNativePost(null);
  }
  assert.ok(performance.now() - started < 5_000, "answered at once, not at the wall clock");
  for (let i = 0; i < 100 && backtestPoolState().running > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(backtestPoolState().running, 0);
  assert.deepStrictEqual(await runNativeInWorker(input), simulateNative(input));
});

test("review F5: a kept thread that dies of memory is retried once on a fresh thread; a fresh thread's is reported", async () => {
  const input = syntheticInput("msb_sr", "1h", 800, { qty_cash: 100 });
  await endIdleNativeThreads();
  await runNativeInWorker(input); // one kept thread that has run
  const s0 = nativeThreadState();
  let killed = 0;
  // Terminating the thread exits it with code 1: exactly what a heap-limit death reports.
  setBeforeNativePost((w) => { if (killed++ === 0) void w.terminate(); });
  try {
    assert.deepStrictEqual(await runNativeInWorker(input), simulateNative(input));
  } finally {
    setBeforeNativePost(null);
  }
  const s1 = nativeThreadState();
  assert.equal(s1.oomRetries - s0.oomRetries, 1, "retried once");
  assert.equal(s1.started - s0.started, 1, "on a new thread");
  // A thread with no history: its memory death is the run's own, reported, not retried.
  await endIdleNativeThreads();
  setBeforeNativePost((w) => { void w.terminate(); });
  try {
    await assert.rejects(runNativeInWorker(input), /needed more than \d+ MB of memory/);
  } finally {
    setBeforeNativePost(null);
  }
  assert.equal(nativeThreadState().oomRetries, s1.oomRetries, "no retry for a fresh thread");
});

test("review F4: two searches alternating on idle threads each keep their own thread's feeds", async () => {
  if (BACKTEST_MAX_CONCURRENT < 2) return;
  const a = syntheticInput("msb_st", "1h", 800, { qty_cash: 100 });
  const b = syntheticInput("msb_st", "1h", 800, { qty_cash: 100 });
  for (const f of [...a.feeds, ...b.feeds]) markSharedFeed(f);
  await endIdleNativeThreads();
  // Two threads, one per search.
  await Promise.all([runNativeInWorker(a, undefined, undefined, { scope: "search-A" }),
    runNativeInWorker(b, undefined, undefined, { scope: "search-B" })]);
  const s0 = nativeThreadState();
  for (let i = 0; i < 3; i++) {
    await runNativeInWorker(a, undefined, undefined, { scope: "search-A" });
    await runNativeInWorker(b, undefined, undefined, { scope: "search-B" });
  }
  const s1 = nativeThreadState();
  assert.equal(s1.feedsSent - s0.feedsSent, 0, "nothing re-sent: each search found its own thread");
  assert.equal(s1.feedsReused - s0.feedsReused, 6 * a.feeds.length);
});

test("review F3: a shared feed changed in place is never served from a kept copy", async () => {
  const input = syntheticInput("msb_sr", "1h", 1500, { qty_cash: 100 });
  for (const f of input.feeds) markSharedFeed(f);
  const reuse = { scope: "test:mutated-in-place" };
  await endIdleNativeThreads();
  assert.deepStrictEqual(await runNativeInWorker(input, undefined, undefined, reuse), simulateNative(input));
  const chart = input.feeds.find((f) => f.interval === "1h")!;
  // The defect F3 guards against: someone writes into a cached feed. One value, then a whole column.
  for (const mutate of [
    () => { chart.close[900] = chart.close[900]! * 1.2; },
    () => { for (let i = 700; i < chart.length; i++) { chart.high[i] = chart.high[i]! * 1.05; chart.close[i] = chart.close[i]! * 1.04; } },
  ]) {
    mutate();
    const s0 = nativeThreadState();
    const expected = simulateNative(input);
    assert.deepStrictEqual(await runNativeInWorker(input, undefined, undefined, reuse), expected);
    const s1 = nativeThreadState();
    assert.equal(s1.staleFeedsRefused - s0.staleFeedsRefused, 1, "the changed feed was detected");
    assert.equal(s1.feedsReused - s0.feedsReused, input.feeds.length - 1, "the unchanged ones were still reused");
    // And from then on the new content is the kept one.
    assert.deepStrictEqual(await runNativeInWorker(input, undefined, undefined, reuse), expected);
    assert.equal(nativeThreadState().feedsReused - s1.feedsReused, input.feeds.length);
  }
});

test("review F3: the content hash changes for any single changed value, in any column, including 0 → -0", () => {
  const f = syntheticInput("msb_st", "1h", 400, { qty_cash: 100 }).feeds[0]!;
  const base = feedContentHash(f);
  const cols = ["time", "open", "high", "low", "close", "volume", "closeTime"] as const;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  for (let k = 0; k < 400; k++) {
    const col = f[cols[k % cols.length]!];
    const i = Math.floor(rnd() * col.length);
    const was = col[i]!;
    const tiny = was === 0 ? Number.MIN_VALUE : was * (1 + Number.EPSILON);
    for (const v of [tiny, -was, was + 1, NaN]) {
      if (Object.is(v, was)) continue;
      col[i] = v;
      assert.notEqual(feedContentHash(f), base, `${cols[k % cols.length]}[${i}] ${was} → ${v}`);
    }
    col[i] = was;
  }
  assert.equal(feedContentHash(f), base, "restored: same hash");
  f.volume[3] = 0; const z = feedContentHash(f); f.volume[3] = -0;
  assert.notEqual(feedContentHash(f), z, "0 and -0 differ");
});
