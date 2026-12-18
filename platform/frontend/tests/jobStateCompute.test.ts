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
