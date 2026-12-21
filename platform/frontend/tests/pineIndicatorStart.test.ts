import { test } from "node:test";
import assert from "node:assert/strict";
import { expectedFirstBar, pineDeclaresStrategy, startShouldMove } from "../lib/pineIndicatorStart";
import { runContextFor } from "../lib/useIndicators";

const H = 3_600_000;

test("the start moves only earlier, and only by more than one bar", () => {
  const start = expectedFirstBar("1h", 100, Date.UTC(2026, 0, 10, 12, 30));
  assert.equal(start, Date.UTC(2026, 0, 6, 8));
  assert.equal(startShouldMove(start, null, "1h"), false, "nothing loaded yet");
  assert.equal(startShouldMove(start, start - H, "1h"), false, "within one bar of the estimate: no re-run");
  assert.equal(startShouldMove(start, start + 50 * H, "1h"), false, "a later first bar never narrows the run");
  assert.equal(startShouldMove(start, start - 2 * H, "1h"), true, "a deeper window moves it back");
});

test("strategy detection ignores comments; strategies keep the backtest window", () => {
  assert.equal(pineDeclaresStrategy('//@version=5\nstrategy("x")'), true);
  assert.equal(pineDeclaresStrategy('//@version=5\n// strategy("not this")\nindicator("RSI")'), false);
  assert.equal(pineDeclaresStrategy('/* strategy("x") */\nindicator("RSI")'), false);
  const ctx = { symbol: "SOLUSDT", timeframe: "1h" as const, startTime: "2025-11-01T00:00:00.000Z",
    endTime: "2026-12-21T23:59:59.999Z", indicatorStartTime: "2018-01-01T00:00:00.000Z" };
  assert.equal(runContextFor({ kind: "indicator", source: 'indicator("RSI")' }, ctx).startTime, ctx.indicatorStartTime);
  assert.equal(runContextFor({ kind: "indicator", source: 'strategy("S")' }, ctx).startTime, ctx.startTime);
  assert.equal(runContextFor({ kind: "strategy", source: "" }, ctx).startTime, ctx.startTime);
});
