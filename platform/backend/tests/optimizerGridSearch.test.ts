/**
 * RES-01 — the bounded settings search: what it queues and how it ranks.
 * Pure: no database, no engine.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_OBJECTIVE, MAX_BUDGET, gridSize, objectiveText, planCombinations, rankResults, variedProblem,
  type ChildResult, type VariedParam,
} from "../src/optimizer/gridSearch";
import { engineDefaultParams } from "../src/engine/backtester";
import path from "node:path";
import type { BacktestMetrics } from "../src/types/backtest";

const DEFAULTS = engineDefaultParams("ma_rr_v9");

test("the grid is the product of the value lists, and a grid that fits is tested whole, in order", () => {
  const varied: VariedParam[] = [{ key: "rrRatio", values: [1, 2, 3] }, { key: "useRR", values: [true, false] }];
  assert.equal(gridSize(varied), 6);
  const plan = planCombinations(varied, 50);
  assert.equal(plan.total, 6);
  assert.equal(plan.sampled, false);
  assert.deepEqual(plan.combinations[0], { rrRatio: 1, useRR: true });
  assert.deepEqual(plan.combinations[5], { rrRatio: 3, useRR: false });
  assert.equal(new Set(plan.combinations.map((c) => JSON.stringify(c))).size, 6, "no duplicates");
});

test("a grid larger than the budget is sampled: exactly the budget, distinct, and the same each time", () => {
  const varied: VariedParam[] = [
    { key: "rrRatio", values: [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5] },
    { key: "rrSwingLb", values: [5, 10, 15, 20, 25, 30, 35, 40, 45, 50] },
    { key: "atrLenExit", values: [5, 7, 9, 11, 13, 15, 17, 19, 21, 23] },
  ];
  assert.equal(gridSize(varied), 1000);
  const a = planCombinations(varied, 50, 7);
  const b = planCombinations(varied, 50, 7);
  assert.equal(a.total, 50);
  assert.equal(a.sampled, true);
  assert.equal(a.seed, 7);
  assert.equal(new Set(a.combinations.map((c) => JSON.stringify(c))).size, 50);
  assert.deepEqual(a.combinations, b.combinations, "a recorded seed reproduces the sample");
  assert.ok(MAX_BUDGET <= 200);
});

test("only the strategy's own settings may be varied, with values of the right kind", () => {
  assert.equal(variedProblem([{ key: "rrRatio", values: [1, 2] }], DEFAULTS, "MA"), null);
  assert.match(variedProblem([{ key: "notASetting", values: [1] }], DEFAULTS, "MA")!, /has no setting called "notASetting"/);
  assert.match(variedProblem([{ key: "rrRatio", values: ["two"] }], DEFAULTS, "MA")!, /takes numbers/);
  assert.match(variedProblem([{ key: "useRR", values: [1] }], DEFAULTS, "MA")!, /true or false/);
  assert.match(variedProblem([{ key: "qty_cash", values: [100, 200] }], DEFAULTS, "MA")!, /Order size is fixed/);
  assert.match(variedProblem([], DEFAULTS, "MA")!, /at least one/);
  assert.match(variedProblem([{ key: "rrRatio", values: [1, 1] }], DEFAULTS, "MA")!, /twice/);
  assert.match(variedProblem([{ key: "rrRatio", values: [1] }], null, "Ghost")!, /no engine/);
});

test("every setting the form offers is one the engine knows, with the same kind of value", async () => {
  // Read from the frontend's own schema (outside this package's rootDir, so imported by path).
  const { SCHEMAS } = await import(path.resolve(__dirname, "../../frontend/lib/paramSchema.ts")) as {
    SCHEMAS: Record<string, { fields: { key: string; default: unknown }[] }[]>;
  };
  for (const [key, groups] of Object.entries(SCHEMAS)) {
    const defaults = engineDefaultParams(key);
    assert.ok(defaults, `${key} has an engine`);
    for (const field of groups.flatMap((g) => g.fields)) {
      assert.ok(field.key in defaults!, `${key}.${field.key} is offered but unknown to the engine`);
      assert.equal(typeof defaults![field.key], typeof field.default, `${key}.${field.key} kind`);
    }
  }
});

function m(net: number, dd: number, entries: number): BacktestMetrics {
  return { netProfitPct: net, maxDrawdownPct: dd, totalTrades: entries, entries, profitFactor: 1.2 } as BacktestMetrics;
}
function child(id: string, rr: number, isNet: number, isDd: number, isTrades: number, laterNet: number): ChildResult {
  return {
    backtestId: id, params: { rrRatio: rr, other: 1 }, status: "done", endReason: null, metrics: m(isNet, isDd, isTrades),
    segments: { available: true, inSample: m(isNet, isDd, isTrades), outOfSample: m(laterNet / 2, 1, 10), holdout: m(laterNet / 2, 1, 5) },
  };
}

test("ranking reads the in-sample part only: net minus worst drop, too-few-trade rows unscored", () => {
  const varied: VariedParam[] = [{ key: "rrRatio", values: [1, 2, 3, 4, 5] }];
  const rows = rankResults([
    child("a", 1, 10, 2, 40, -50),   // score 8, later part terrible: still ranked first
    child("b", 2, 12, 8, 40, 30),    // score 4
    child("c", 3, 30, 1, 5, 99),     // 5 trades < 10: not scored, whatever the later part says
    { backtestId: "d", params: { rrRatio: 4 }, status: "error", endReason: "cancelled", metrics: null, segments: null },
    { backtestId: "e", params: { rrRatio: 5 }, status: "queued", endReason: null, metrics: null, segments: null },
  ], varied, DEFAULT_OBJECTIVE);
  assert.deepEqual(rows.map((r) => r.backtestId), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, null, null, null]);
  assert.equal(rows[0]!.score, 8);
  assert.equal(rows[0]!.later.netPct, -50, "the later part is reported");
  assert.equal(rows[0]!.later.trades, 15);
  assert.equal(rows[0]!.heldUp, "no");
  assert.equal(rows[1]!.heldUp, "yes");
  assert.deepEqual(rows[0]!.settings, { rrRatio: 1 }, "only the varied settings are listed");
  assert.match(rows[2]!.unscored!, /Fewer than 10 in-sample trades/);
  assert.equal(rows[0]!.fewTrades, false);
  assert.equal(rows[2]!.fewTrades, true);
  assert.match(rows[3]!.unscored!, /Cancelled/);
  assert.match(rows[4]!.unscored!, /Not tested yet/);
});

test("the objective is stated in words", () => {
  assert.equal(objectiveText(DEFAULT_OBJECTIVE),
    "Overall score = in-sample net result % − worst drop %. Settings with fewer than 10 in-sample trades are not scored.");
});
