/**
 * OWNER17:CMP-02 — the native simulation runs on a worker thread.
 *
 * `executeBacktest` ran the simulation on the API's own event loop, so a long
 * run froze every request, the backtest worker's heartbeat and its cancel.
 * These tests pin what moving it must not change and what it must change:
 *
 *   - the result is bit-identical (`deepStrictEqual`: every number compared
 *     with Object.is) to the same input simulated on this thread;
 *   - this thread keeps ticking while a run is in progress;
 *   - a cancel terminates the thread; a wall clock stops a runaway; a failure
 *     keeps the words it had on this thread.
 *
 * DATA: every bar here is a SYNTHETIC FIXTURE — deterministic generated series
 * (the RESBT-01 recorded-fixture approach for the Coinbase runs), never market
 * data and never a network read.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { executeBacktest } from "../src/engine/backtester";
import { MODULES, NativeEngineChangedError, nativeEngineFingerprint, simulateNative } from "../src/engine/nativeRun";
import { BASE, H, synthetic, syntheticInput } from "./support/nativeSynthetic";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS,
  type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";
import os from "node:os";
import {
  BACKTEST_MAX_CONCURRENT, NativeRunAborted, backtestPoolState, envInt, nativeWorkerEntry, poolState, runNativeInWorker,
  workerBudget,
} from "../src/pine/runInWorker";
import { pool } from "../src/db/pool";
import type { BacktestRow } from "../src/types/backtest";
import { INTERVAL_MS, type Candle } from "../src/types/market";

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;

function fixtureRegistry(): ProviderRegistry {
  const deps: OfficialSpotDependencies = {
    list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 }],
    candles: async (providerSymbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let t = Math.max(BASE, Math.ceil(startMs / step) * step); t <= endMs; t += step) {
        rows.push(synthetic(providerSymbol, interval, t));
      }
      return rows;
    },
    tickers: async () => [],
  };
  const registry = new ProviderRegistry();
  registry.register(createOfficialSpotAdapter(coinbase, deps));
  return registry;
}

/** The strategy lookup only; any other query fails the test. */
function strategyOnlyDatabase(t: TestContext, key: string): void {
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM strategies WHERE id/.test(sql)) {
      return { rows: [{ id: 7, key, name: key, description: null, pine_source: null }] };
    }
    throw new Error(`unexpected database read: ${sql.slice(0, 60)}`);
  });
  t.after(() => t.mock.restoreAll());
}

function row(over: Partial<BacktestRow> = {}): BacktestRow {
  return {
    id: "00000000-0000-4000-8000-000000000002", strategyId: 7, configId: null, symbol: COINBASE, timeframe: "1h",
    startTime: new Date(BASE + 3000 * H).toISOString(), endTime: new Date(BASE + 3400 * H).toISOString(),
    params: { qty_cash: 100 }, initialCapital: 1000, commissionPct: 0.6, slippageTicks: 2, holdoutFraction: 0.2,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null,
    ...over,
  } as BacktestRow;
}

// ── Financial accounting: the same numbers on either thread ──────────────────

const traded: string[] = [];
for (const key of Object.keys(MODULES).sort()) {
  test(`SYNTHETIC FIXTURE parity: ${key} on Coinbase gives a bit-identical result in the worker and on this thread`, async (t) => {
    strategyOnlyDatabase(t, key);
    const registry = fixtureRegistry();
    const options = { registry, nowMs: BASE + 3500 * H };
    const params = { qty_cash: 100, btcEnable: false };
    const settle = (p: Promise<unknown>) => p.then((value) => ({ value }), (e: Error) => ({ error: e.message }));
    const inThread = await settle(executeBacktest(row({ params }), () => {}, { ...options, inThread: true }));
    const worker = await settle(executeBacktest(row({ params }), () => {}, options));
    assert.deepStrictEqual(worker, inThread);
    if ("value" in inThread) {
      const out = inThread.value as Awaited<ReturnType<typeof executeBacktest>>;
      assert.ok(out.executionTruth.barsProcessed > 0, "the fixture was simulated");
      if (out.metrics.totalTrades > 0) traded.push(key);
    }
  });
}

test("the parity runs above compared real trades, not empty results", () => {
  assert.ok(traded.length >= 3, `strategies that traded on the fixture: ${traded.join(", ")}`);
});

test("SYNTHETIC FIXTURE parity: the bar magnifier's 1m walk, trades and windows match bit for bit", async (t) => {
  // srtrend_v10 on 1h reads a 1m feed, so the bar magnifier walks it.
  strategyOnlyDatabase(t, "srtrend_v10");
  const registry = fixtureRegistry();
  const logs: string[][] = [[], []];
  const r = row({ params: { qty_cash: 100, btcEnable: false } });
  const options = { registry, nowMs: BASE + 3500 * H };
  const a = await executeBacktest(r, (m) => logs[0]!.push(m), { ...options, inThread: true });
  const b = await executeBacktest(r, (m) => logs[1]!.push(m), options);
  assert.deepStrictEqual(b, a);
  assert.deepStrictEqual(logs[1], logs[0], "the same log lines, in the same order");
  assert.ok(a.trades.length > 0, "the fixture produced trades to compare");
  assert.ok(logs[0]!.some((l) => /bar magnifier: resolving intrabar order with the 1m feed/.test(l)), "the magnifier ran");
  assert.equal(a.segments.available, true, "the windows were scored");
});

test("SYNTHETIC FIXTURE parity: a spread, a whole-unit step and a session holdout cross the thread unchanged", async () => {
  const input = syntheticInput("srtrend_v10", "1h", 3000, { qty_cash: 500, btcEnable: false });
  const chart = input.feeds.find((f) => f.interval === "1h")!;
  input.halfSpread = { times: [...chart.time], values: chart.time.map((_, i) => 0.01 + (i % 7) * 0.003) };
  input.entryQtyStep = 1;
  input.entryUnit = "share";
  input.minHoldoutBars = 50;
  input.magnifierInterval = input.feeds.some((f) => f.interval === "1m") ? "1m" : null;
  const here = simulateNative(input);
  const there = await runNativeInWorker(input);
  assert.deepStrictEqual(there, here);
  assert.ok(here.metrics.totalTrades > 0, "the fixture traded");
  assert.ok(here.spreadPaid > 0, "the spread was charged");
});

test("a simulation error is an ordinary failure with the same words on either thread", async () => {
  const input = syntheticInput("ma_rr_v9", "1h", 200, { btcEnable: false });
  input.feeds = input.feeds.filter((f) => f.interval !== "1h");
  const here = (() => { try { simulateNative(input); return null; } catch (e) { return (e as Error).message; } })();
  assert.ok(here, "the missing chart feed fails on this thread");
  await assert.rejects(runNativeInWorker(input), (e: Error) => e.message === here);
});

test("a worker whose engine configuration differs refuses rather than compute", async () => {
  const input = syntheticInput("ma_rr_v9", "1h", 200, { btcEnable: false });
  input.engine = { ...input.engine, merge: "chartOpen" };
  await assert.rejects(runNativeInWorker(input), NativeEngineChangedError);
});

test("review M1: a worker whose loaded engine code is not the server's fingerprint refuses, on either thread", async () => {
  // The server's fingerprint is cached at its start; a deploy or edit since then means the
  // freshly loaded worker code hashes differently. Simulated by handing a stale fingerprint.
  const input = syntheticInput("msb_sr", "1h", 500, { qty_cash: 100 });
  assert.equal(input.engine.code, nativeEngineFingerprint(), "the input carries the server's own fingerprint");
  await runNativeInWorker(input); // matching code: runs
  input.engine = { ...input.engine, code: "native:stale-engine-from-before-a-deploy" };
  await assert.rejects(runNativeInWorker(input), (e: Error) => e instanceof NativeEngineChangedError
    && /Restart the server/.test(e.message));
  assert.throws(() => simulateNative(input), NativeEngineChangedError);
});

test("review L4: an env value that is not a number, or is negative, is the default; others are clamped", () => {
  const env = { A: "abc", B: "-3", C: "", D: "0", E: "7.9", F: "99999", G: "Infinity" };
  assert.equal(envInt("A", 8, 0, 100, env), 8);
  assert.equal(envInt("B", 8, 0, 100, env), 8);
  assert.equal(envInt("C", 8, 0, 100, env), 8);
  assert.equal(envInt("UNSET", 8, 0, 100, env), 8);
  assert.equal(envInt("D", 2, 1, 100, env), 1, "zero lanes is one lane, as PINE_MAX_CONCURRENT_RUNS=0 was");
  assert.equal(envInt("D", 8, 0, 100, env), 0, "a zero queue stays zero");
  assert.equal(envInt("E", 8, 0, 100, env), 7);
  assert.equal(envInt("F", 8, 0, 100, env), 100);
  assert.equal(envInt("G", 8, 0, 100, env), 8);
});

test("review M2: the stated budget — lanes leave a core free, heap and threads bounded", () => {
  const b = workerBudget();
  assert.ok(b.backtestLanes >= 1 && b.backtestLanes <= Math.max(1, os.availableParallelism() - 1));
  assert.ok(b.nativeHeapMb >= 256 && b.nativeHeapMb <= 8192);
  assert.ok(b.backtestLanes * b.nativeHeapMb <= Math.max(256 * b.backtestLanes, os.totalmem() / 1024 / 1024 / 2));
  assert.equal(b.maxThreads, b.pineInteractiveRuns + b.pineCompiles + b.backtestLanes);
  assert.ok(b.nativeTimeBudgetMs <= 2 ** 31 - 1 - 2_000, "review L1: never past the timer's ceiling");
});

// ── The API thread stays responsive, and the bounds hold ─────────────────────

/** Big enough that simulating it on this thread blocks for a measurable time. */
const HEAVY = syntheticInput("msb_sr", "1h", 150_000, { qty_cash: 100 });
let inThreadMs = 0;

test("the heavy fixture really blocks this thread when simulated here (the contrast)", () => {
  const started = performance.now();
  simulateNative(HEAVY);
  inThreadMs = performance.now() - started;
  assert.ok(inThreadMs > 250, `the heavy fixture must take a while on this thread to mean anything: ${inThreadMs.toFixed(0)}ms`);
});

test("THE POINT OF CMP-02: this thread keeps ticking while a native run is in progress", async () => {
  const gaps: number[] = [];
  let last = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
  }, 10);
  const started = performance.now();
  const sim = await runNativeInWorker(HEAVY);
  const tookMs = performance.now() - started;
  clearInterval(ticker);
  assert.ok(sim.executionTruth.barsProcessed > 0);
  assert.ok(gaps.length >= 10, `expected this loop to keep ticking during a ${tookMs.toFixed(0)}ms run, got ${gaps.length} ticks`);
  const worst = Math.max(...gaps);
  assert.ok(worst < Math.max(200, inThreadMs / 2),
    `this thread stalled for ${worst.toFixed(0)}ms (the run blocks ${inThreadMs.toFixed(0)}ms when on this thread)`);
});

test("two runs on the queue's pool overlap in time (real threads, not interleaved promises)", async () => {
  if (BACKTEST_MAX_CONCURRENT < 2) return; // a one-core box: nothing to overlap
  // R26: threads are kept between runs, so start both first — otherwise the pair pays a thread start
  // the solo run (on a kept thread) does not, and the comparison is not like for like.
  await Promise.all([runNativeInWorker(HEAVY), runNativeInWorker(HEAVY)]);
  const started = performance.now();
  await Promise.all([runNativeInWorker(HEAVY), runNativeInWorker(HEAVY)]);
  const pairMs = performance.now() - started;
  const soloStart = performance.now();
  await runNativeInWorker(HEAVY);
  const soloMs = performance.now() - soloStart;
  assert.ok(pairMs < soloMs * 1.8, `two runs took ${pairMs.toFixed(0)}ms, one took ${soloMs.toFixed(0)}ms`);
});

test("a cancel terminates the running thread at once and frees its slot", async (t) => {
  const controller = new AbortController();
  const started = performance.now();
  const run = runNativeInWorker(HEAVY, controller.signal);
  // Well after the thread has started and is simulating (start-up is about 150 ms here).
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(run, NativeRunAborted);
  const tookMs = performance.now() - started;
  assert.ok(tookMs < 300 + 150, `stopped ${(tookMs - 300).toFixed(0)}ms after the cancel`);
  assert.ok(tookMs < inThreadMs, `stopped after ${tookMs.toFixed(0)}ms, a full run takes about ${inThreadMs.toFixed(0)}ms`);
  // R22: by design (CMP-02) the slot is released when the terminated thread has EXITED, not when the
  // caller's promise settles; under machine load that exit lands a few ms later. Bounded wait, same contract.
  const rejectedAt = performance.now();
  const freeBy = rejectedAt + 2_000;
  while (backtestPoolState().running !== 0 && performance.now() < freeBy) await new Promise((r) => setTimeout(r, 10));
  assert.equal(backtestPoolState().running, 0, "the slot is free again (within 2 s of the cancel)");
  t.diagnostic(`slot freed ${(performance.now() - rejectedAt).toFixed(0)} ms after the caller's rejection (thread exit)`);
});

test("a cancel that arrives while the thread is still starting answers at once and never takes the process down", async () => {
  const small = syntheticInput("msb_sr", "1h", 2_000, { qty_cash: 100 });
  for (let i = 0; i < 25; i++) {
    const controller = new AbortController();
    const run = runNativeInWorker(small, controller.signal);
    setTimeout(() => controller.abort(), i % 5 === 0 ? 0 : (i * 7) % 60);
    await run.then(() => undefined, (e: Error) => assert.ok(e instanceof NativeRunAborted, e.message));
  }
  for (let i = 0; i < 100 && backtestPoolState().running > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(backtestPoolState().running, 0, "every deferred termination landed and freed its slot");
});

test("review L2: a cancelled thread that is still loading keeps its slot until it has really gone", async () => {
  const small = syntheticInput("msb_sr", "1h", 2_000, { qty_cash: 100 });
  const controller = new AbortController();
  const run = runNativeInWorker(small, controller.signal);
  setTimeout(() => controller.abort(), 0); // long before the thread has loaded its modules
  await assert.rejects(run, NativeRunAborted);
  assert.equal(backtestPoolState().running, 1, "answered at once, but the loading thread still holds its slot");
  for (let i = 0; i < 150 && backtestPoolState().running > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(backtestPoolState().running, 0, "released once the thread exited");
});

test("a run past its wall clock is stopped by terminating its thread, and says so", async () => {
  // Budget 0: the parent's 2-second grace is the whole clock, and this run needs several seconds.
  const long = syntheticInput("msb_sr", "1h", 700_000, { qty_cash: 100 });
  const started = performance.now();
  const outcome = await runNativeInWorker(long, undefined, 0).then(() => "finished", (e: Error) => e.message);
  assert.match(outcome, /^Stopped: this backtest's simulation ran longer than 1 second, the limit for one run\. Nothing was saved\./);
  assert.ok(performance.now() - started < 4_000, "stopped at the clock, not when the run would have ended");
  assert.equal(backtestPoolState().running, 0, "the slot is free again");
});

test("a native run never takes a slot from a chart's or the editor's Pine run", async () => {
  const run = runNativeInWorker(HEAVY);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(poolState().running, 0, "the interactive Pine pool is untouched");
  assert.equal(backtestPoolState().running, 1);
  await run;
});

test("the native entry is the shared TypeScript bootstrap from source", () => {
  assert.match(nativeWorkerEntry(), /runner\.worker\.bootstrap\.cjs$/);
});
