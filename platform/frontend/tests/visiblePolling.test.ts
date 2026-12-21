/**
 * R26 E-17: the shared poller stops while the tab is hidden and reads once,
 * at once, when it becomes visible again. Fake timers and a fake document,
 * so this runs as a unit test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { startVisiblePolling, type PollTimers } from "../lib/visiblePolling";

function fakeEnv() {
  const listeners = new Set<() => void>();
  let state: "visible" | "hidden" = "visible";
  (globalThis as unknown as { document: unknown }).document = {
    get visibilityState() { return state; },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  };
  const intervals = new Map<number, () => void>();
  let next = 1;
  const timers: PollTimers = {
    setInterval: (fn) => { const id = next++; intervals.set(id, fn); return id; },
    clearInterval: (id) => { intervals.delete(id as number); },
  };
  return {
    timers, listeners, intervals,
    tick: () => { for (const fn of [...intervals.values()]) fn(); },
    setState: (s: "visible" | "hidden") => { state = s; for (const fn of [...listeners]) fn(); },
  };
}

test("polls while visible, stops while hidden, reads at once on return, cleans up exactly", () => {
  const env = fakeEnv();
  let runs = 0;
  const stop = startVisiblePolling(() => { runs += 1; }, 1000, env.timers);
  assert.equal(runs, 0, "no read at start — the caller does its own first read");
  env.tick(); env.tick();
  assert.equal(runs, 2);
  env.setState("hidden");
  assert.equal(env.intervals.size, 0, "hidden: the timer is stopped");
  env.tick(); env.tick(); env.tick();
  assert.equal(runs, 2, "hidden: no reads");
  env.setState("visible");
  assert.equal(runs, 3, "visible again: one read at once");
  assert.equal(env.intervals.size, 1, "visible again: the timer restarts");
  env.setState("visible");
  assert.equal(runs, 3, "a repeated visible event does not read twice");
  stop(); stop();
  assert.equal(env.intervals.size, 0);
  assert.equal(env.listeners.size, 0, "cleanup removes the listener");
});

test("starting while hidden schedules nothing until visible", () => {
  const env = fakeEnv();
  env.setState("hidden");
  let runs = 0;
  const stop = startVisiblePolling(() => { runs += 1; }, 1000, env.timers);
  assert.equal(env.intervals.size, 0);
  env.setState("visible");
  assert.equal(runs, 1);
  stop();
});
