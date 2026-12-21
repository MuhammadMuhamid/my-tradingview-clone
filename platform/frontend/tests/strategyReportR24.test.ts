/**
 * R24 tester (owner round 2): the streak chart draws EVERY run of consecutive
 * winning / losing entries, by the same rule as the longest-streak figures.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { streakRuns, streaks, type Outcome, type ReportEntry } from "@/lib/strategyReport";

const entry = (i: number, outcome: Outcome, netPnl: number): ReportEntry => ({
  side: "long", entryTime: i * 10, exitTime: i * 10 + 5, entryPrice: 100, exitPrice: 100, qty: 1, netPnl, fees: null,
  notional: 100, returnPct: netPnl, outcome, legs: 1, exitReasons: [], runUpPct: null, adversePct: null,
});

test("every winning and losing run, in exit order; a breakeven ends a run and is none itself", () => {
  const xs = [entry(0, "win", 2), entry(1, "win", 3), entry(2, "loss", -1), entry(3, "breakeven", 0),
    entry(4, "loss", -2), entry(5, "loss", -4), entry(6, "win", 1)];
  const runs = streakRuns(xs);
  assert.deepEqual(runs.map((r) => [r.kind, r.count, r.amount]), [["win", 2, 5], ["loss", 1, -1], ["loss", 2, -6], ["win", 1, 1]]);
  assert.equal(runs[0]!.from, 5);
  assert.equal(runs[0]!.to, 15);
  const longest = streaks(xs)!;
  assert.equal(Math.max(...runs.filter((r) => r.kind === "win").map((r) => r.count)), longest.longestWin!.count);
  assert.equal(Math.max(...runs.filter((r) => r.kind === "loss").map((r) => r.count)), longest.longestLoss!.count);
});

test("no entries, no runs; only breakevens, no runs", () => {
  assert.deepEqual(streakRuns([]), []);
  assert.deepEqual(streakRuns([entry(0, "breakeven", 0), entry(1, "breakeven", 0)]), []);
});
