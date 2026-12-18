/**
 * OWNER17:CMP-06: a run waiting for, or running on, one of the account's own
 * computers says so at once, in the server's words — not the generic
 * "the backtest worker may not be running" note after a minute.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { WAITING_NOTE_AFTER_MS, waitingNote } from "../components/research/jobState";

const createdAt = "2026-12-18T10:00:00.000Z";
const t0 = Date.parse(createdAt);
const run = (over: Record<string, unknown>) => ({ status: "queued", error: null, createdAt, startedAt: null, ...over }) as never;

test("waiting for one of the account's computers is said at once", () => {
  const sentence = "Waiting for one of your computers. Research runs only on computers you have connected to this account; none has taken this run yet. It starts as soon as one does.";
  assert.equal(waitingNote(run({ computeWaiting: sentence }), t0 + 1_000), sentence);
});

test("a run on a computer names it", () => {
  assert.equal(waitingNote(run({ status: "running", computeDevice: "Ada's Mac" }), t0), 'Running on your computer "Ada\'s Mac".');
});

test("on a server that runs research itself nothing changes", () => {
  assert.equal(waitingNote(run({}), t0 + 1_000), null);
  assert.match(waitingNote(run({}), t0 + WAITING_NOTE_AFTER_MS + 60_000) ?? "", /backtest worker may not be running/);
  assert.equal(waitingNote(run({ status: "running" }), t0), null);
});

// Review L2: a stored result computed on one of the account's computers says so where its settings are listed.
test("a result computed on one of the account's computers says so, and that its engine was the computer's statement", async () => {
  const { runSettings } = await import("../lib/backtestFigures");
  const base = {
    id: "8f6d2c1e-3b4a-4f5e-9a7b-1c2d3e4f5a6b", strategyId: 3, configId: null, symbol: "SOLUSDT", timeframe: "1h",
    startTime: "2026-06-01T00:00:00.000Z", endTime: "2026-09-01T23:59:59.000Z", params: { qty_cash: 930 },
    initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, status: "done", error: null,
    metrics: { totalTrades: 0 }, equityCurve: [], holdoutFraction: null, segments: null, executionTruth: null,
    stressRunId: null, engineFingerprint: "corrections:v7:abc123", semanticsStatus: "reproducible",
    createdAt: "2026-09-02T08:15:00.000Z",
  };
  const strategies = [{ id: 3, key: "srtrend_v10", name: "SR Trend v10", description: null, pineSource: null }];
  const onDevice = runSettings({ ...base, resultProvenance: { engineVersion: "v2-corrected",
    computedOn: { where: "device", deviceId: "d", deviceName: "Ada's Mac", engineCheck: "reported by the computer" } } } as never,
  strategies as never);
  const row = onDevice.find((r) => r.label === "Computed on");
  assert.equal(row?.value, 'your computer "Ada\'s Mac"');
  assert.match(row?.title ?? "", /that computer's own statement/);
  const here = runSettings({ ...base, resultProvenance: { engineVersion: "v2-corrected" } } as never, strategies as never);
  assert.equal(here.find((r) => r.label === "Computed on"), undefined, "a run computed by the server has no such row");
});
