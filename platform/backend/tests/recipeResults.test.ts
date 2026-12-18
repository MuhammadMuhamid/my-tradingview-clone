/**
 * OWNER17:RES-02 — what an account's own recipe run summary reads from its
 * run directory, and nothing else (no tree files, no paths, bounded).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { allResultFiles, MAX_RESULT_FILES, resultFiles, summarise } from "../src/research/recipeResults";

test("only the run's own output files of its kind are read, bounded", () => {
  const records = [
    { relativeToRun: "artifacts/effective-config.json" },
    { relativeToTree: "best/SOLUSDT.json" },                       // the owner's leaderboard: never
    { relativeToRun: "artifacts/output/best/SOLUSDT.json" },
    { relativeToRun: "artifacts/output/results/SOLUSDT.jsonl" },
    { relativeToRun: "artifacts/output/../output/best/X.json" },
    { relativeToRun: "artifacts/output/folds/F1/SOLUSDT.json" },
    { relativeToRun: "artifacts/output/folds/F1/SOLUSDT.jsonl" },
    { relativeToRun: "artifacts/output/out/SOLUSDT.jsonl" },
    { relativeToRun: "artifacts/output/out/ALLOUSDT.skipped.json" },
  ];
  assert.deepEqual(resultFiles("search", records), ["artifacts/output/best/SOLUSDT.json"]);
  assert.deepEqual(resultFiles("walk-forward", records), ["artifacts/output/folds/F1/SOLUSDT.json"]);
  assert.deepEqual(resultFiles("replay", records), ["artifacts/output/out/ALLOUSDT.skipped.json", "artifacts/output/out/SOLUSDT.jsonl"]);
  assert.deepEqual(resultFiles("stress", records), []);
  const many = Array.from({ length: 500 }, (_, i) => ({ relativeToRun: `artifacts/output/best/C${i}.json` }));
  assert.equal(resultFiles("search", many).length, MAX_RESULT_FILES);
});

test("walk-forward folds keep training, out-of-sample test and skipped folds as written", () => {
  const files = ["artifacts/output/folds/F1/SOLUSDT.json", "artifacts/output/folds/F2/SOLUSDT.json"];
  const r = summarise("walk-forward", false, files, (p) => ({
    format: "json",
    content: p.includes("F1")
      ? { fold: "F1", symbol: "SOLUSDT", train: { start: "2025-01-01", end: "2025-06-01", evals: 400, valid: 380 }, test: { start: "2025-06-01", end: "2025-09-01" },
        rules: { peak: { train_score: 3.2, train_metrics: { net_pct: 9 }, test_metrics: { net_pct: -2, dd_pct: 5, trades: 12 }, inputs_to_apply: { len: 20 } } } }
      : { fold: "F2", symbol: "SOLUSDT", skipped: "insufficient_history" },
  }));
  assert.equal(r.provisional, false);
  assert.deepEqual(r.folds!.map((f) => [f.fold, f.skipped, f.rules.map((x) => [x.rule, x.trainScore, x.train.netPct, x.test?.netPct, x.inputs])]),
    [["F1", null, [["peak", 3.2, 9, -2, { len: 20 }]]], ["F2", "insufficient_history", []]]);
});

test("a re-test counts only whole lines of a truncated file and keeps the first ten by rank", () => {
  const rows = Array.from({ length: 15 }, (_, i) => JSON.stringify({ rank: 15 - i, in_sample: { score: 15 - i, net: 1, dd: 1, trades: 50 }, holdout: { net_pct: i } }));
  const r = summarise("holdout", true, ["artifacts/output/out/SOLUSDT.jsonl", "artifacts/output/out/ALLOUSDT.skipped.json"], (p) => (p.endsWith(".jsonl")
    ? { format: "text", content: rows.join("\n") + '\n{"rank": 99, "in_sa', truncated: true }
    : { format: "json", content: { coin: "ALLOUSDT", reason: "insufficient_holdout" } }));
  const sol = r.retests!.find((x) => x.symbol === "SOLUSDT")!;
  assert.equal(sol.retested, 15);
  assert.equal(sol.truncated, true);
  assert.deepEqual(sol.rows.map((x) => x.rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(r.retests!.find((x) => x.symbol === "ALLOUSDT")!.skipped, "insufficient_holdout");
});

test("review H1: the Research service's .jsonl preview is a LIST of parsed rows, and its truncation is said", () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ rank: i + 1, in_sample: { score: 1, net: 1, dd: 1, trades: 9 }, holdout: { net_pct: i } }));
  const r = summarise("replay", false, ["artifacts/output/out/SOLUSDT.jsonl"], () => ({ format: "jsonl", content: rows, truncated: true }));
  const sol = r.retests![0]!;
  assert.equal(sol.retested, 500, "the old string-only read gave 0 here");
  assert.deepEqual(sol.rows.map((x) => x.rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.match(r.incomplete!, /SOLUSDT: only the first 500 re-tested settings could be read/);
  const whole = summarise("replay", false, ["artifacts/output/out/SOLUSDT.jsonl"], () => ({ format: "jsonl", content: rows.slice(0, 3), truncated: false }));
  assert.equal(whole.incomplete, null);
});

test("review L1: more result files than are read is said, never silent", () => {
  const files = Array.from({ length: MAX_RESULT_FILES + 7 }, (_, i) => ({ relativeToRun: `artifacts/output/folds/F${i}/SOLUSDT.json` }));
  const all = allResultFiles("walk-forward", files);
  const r = summarise("walk-forward", false, resultFiles("walk-forward", files), () => ({ format: "json", content: { fold: "F", rules: {} } }), all.length);
  assert.match(r.incomplete!, new RegExp(`${MAX_RESULT_FILES} of its ${MAX_RESULT_FILES + 7} result files are shown`));
});
