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
import { readFileSync } from "node:fs";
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
  assert.deepEqual(rows[0]!.outOfSample, { netPct: -25, trades: 10 });
  assert.deepEqual(rows[0]!.holdout, { netPct: -25, trades: 5 });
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

// ── RES-01 completion ───────────────────────────────────────────────────────

test("form defaults that differ from the engine's Pine-source defaults are exactly the known ones", async () => {
  // A search sends the form's defaults and records every resolved setting, so
  // a difference cannot change a stored run silently — but a NEW difference
  // should be a decision, not drift. Update this list deliberately.
  const { SCHEMAS } = await import(path.resolve(__dirname, "../../frontend/lib/paramSchema.ts")) as {
    SCHEMAS: Record<string, { fields: { key: string; default: unknown }[] }[]>;
  };
  const diffs: string[] = [];
  for (const [key, groups] of Object.entries(SCHEMAS)) {
    const defaults = engineDefaultParams(key)!;
    for (const f of groups.flatMap((g) => g.fields)) {
      if (defaults[f.key] !== f.default) diffs.push(`${key}.${f.key}: form ${String(f.default)}, engine ${String(defaults[f.key])}`);
    }
  }
  assert.deepEqual(diffs, [
    "ma_rr_v9.useMaTrend: form true, engine false",
    "ma_rr_v9.maPrimary: form true, engine false",
    "ma_rr_v9.useRR: form true, engine false",
  ]);
});

test("objective choices: net result, profit factor, and a worst-drop limit — all in-sample", () => {
  const varied: VariedParam[] = [{ key: "rrRatio", values: [1, 2, 3] }];
  const withPf = (c: ChildResult, pf: number | null): ChildResult => {
    const seg = c.segments as { inSample: BacktestMetrics };
    return { ...c, segments: { ...(c.segments as object), inSample: { ...seg.inSample, profitFactor: pf } } };
  };
  const kids = [
    withPf(child("a", 1, 10, 2, 40, 0), 1.5),
    withPf(child("b", 2, 12, 8, 40, 0), 1.2),
    withPf(child("c", 3, 5, 1, 40, 0), null),
  ];
  const byNet = rankResults(kids, varied, { metric: "netPct", minTrades: 10, ddWeight: 1 });
  assert.deepEqual(byNet.map((r) => r.backtestId), ["b", "a", "c"]);
  assert.equal(byNet[0]!.score, 12);
  const byPf = rankResults(kids, varied, { metric: "profitFactor", minTrades: 10, ddWeight: 1 });
  assert.deepEqual(byPf.map((r) => [r.backtestId, r.rank]), [["c", 1], ["a", 2], ["b", 3]]);
  assert.equal(byPf[0]!.infinite, true);
  assert.equal(byPf[0]!.score, null, "infinity is explicit and JSON-safe");
  const limited = rankResults(kids, varied, { metric: "score", minTrades: 10, ddWeight: 1, maxDrawdownPct: 5 });
  assert.deepEqual(limited.map((r) => [r.backtestId, r.rank]), [["a", 1], ["c", 2], ["b", null]]);
  assert.match(limited[2]!.unscored!, /worst drop 8\.0 % is above the 5 % limit/);
  assert.equal(objectiveText({ metric: "profitFactor", minTrades: 10, ddWeight: 1, maxDrawdownPct: 5 }),
    "Ranked by in-sample profit factor (gross profit ÷ gross loss). Settings with fewer than 10 in-sample trades, "
    + "or with an in-sample worst drop above 5 %, are not scored. A setting with wins and no losses ranks first, shown as ∞.");
});

test("ties keep plan order, so the same inputs always rank the same way", () => {
  const varied: VariedParam[] = [{ key: "rrRatio", values: [1, 2, 3] }];
  const rows = rankResults([child("x", 1, 5, 1, 40, 0), child("y", 2, 5, 1, 40, 0), child("z", 3, 5, 1, 40, 0)],
    varied, DEFAULT_OBJECTIVE);
  assert.deepEqual(rows.map((r) => r.backtestId), ["x", "y", "z"]);
});

test("input fingerprints: candles by value, manifests independent of key order", async () => {
  const { feedFingerprint, datasetFingerprint, datasetAgreement, digest, buildManifest } =
    await import("../src/optimizer/nativeInputs");
  const c = (t: number, close: number) => ({
    symbol: "BTCUSDT", interval: "1h" as const, openTime: t, closeTime: t + 3_599_999,
    open: 1, high: 2, low: 0.5, close, volume: 10,
  });
  const a = feedFingerprint([c(0, 1.5), c(3_600_000, 1.6)]);
  assert.equal(a.bars, 2);
  assert.equal(a.firstOpenMs, 0);
  assert.equal(a.lastOpenMs, 3_600_000);
  assert.equal(feedFingerprint([c(0, 1.5), c(3_600_000, 1.6)]).sha256, a.sha256, "same candles, same hash");
  assert.notEqual(feedFingerprint([c(0, 1.5), c(3_600_000, 1.61)]).sha256, a.sha256, "one changed close changes it");
  assert.equal(datasetFingerprint({ "BTCUSDT 1h": a }).fingerprint, datasetFingerprint({ "BTCUSDT 1h": { ...a } }).fingerprint);
  assert.equal(digest({ b: 1, a: [{ y: 2, x: 1 }] }), digest({ a: [{ x: 1, y: 2 }], b: 1 }));
  const chart = "BTCUSDT 1h";
  assert.deepEqual(datasetAgreement([{ [chart]: "f", "BTCUSDT 1m": "x" }, { [chart]: "f" }, null], chart),
    { fingerprint: "f", consistent: true, recorded: 2 });
  assert.deepEqual(datasetAgreement([{ [chart]: "f" }, { [chart]: "g" }], chart),
    { fingerprint: null, consistent: false, recorded: 2 });
  assert.deepEqual(datasetAgreement([{ [chart]: "f", "BTCUSDT 1m": "x" }, { [chart]: "f", "BTCUSDT 1m": "y" }], chart),
    { fingerprint: null, consistent: false, recorded: 2 });
  assert.deepEqual(datasetAgreement([], chart), { fingerprint: null, consistent: true, recorded: 0 });
  const base = {
    engine: { version: "v", fingerprint: "e" },
    dataset: { provider: "p", symbol: "S", timeframe: "1h", requested: { startMs: 0, endMs: 9 }, startMs: 0, endMs: 9,
      holdoutFraction: 0.2, inSample: { startMs: 0, endMs: 3 }, outOfSample: { startMs: 3, endMs: 9 } },
    config: { strategyKey: "k", baseParams: { b: 1, a: 2 }, varied: [], objective: {}, budget: 1, gridSize: 1, total: 1,
      sampled: false, seed: null, initialCapital: 1, commissionPct: 0, slippageTicks: 0 },
  };
  const m1 = buildManifest(base);
  const m2 = buildManifest({ ...base, config: { ...base.config, baseParams: { a: 2, b: 1 } } });
  assert.equal(m1.configDigest, m2.configDigest);
  assert.notEqual(m1.configDigest, buildManifest({ ...base, engine: { version: "v", fingerprint: "other" } }).configDigest,
    "a different engine is a different input");
});

test("a native backtest records the fingerprint of the candles it simulated", () => {
  const src = readFileSync(path.resolve(__dirname, "../src/engine/backtester.ts"), "utf8") as string;
  // OWNER17:CMP-03: the fingerprint and the simulated columns are made from the same candles in
  // `prepareFeed` (cached as one prepared feed; tests/feedCacheDb proves a hit is bit-identical).
  assert.match(src, /datasetFeeds\[`\$\{symbol\} \$\{need\.interval\}`\] = prepared\.dataset/);
  assert.match(src, /dataset: feedFingerprint\(candles\),[\s\S]{0,160}bars: toBars\(candles\)/);
  assert.match(src, /dataset: datasetFingerprint\(datasetFeeds, row\.optimizationRunId \? windowFeeds : undefined\)/);
});
