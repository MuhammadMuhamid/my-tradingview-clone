/**
 * R25 perf — a clean compile is kept by source + inputs and handed out as a copy.
 *
 * Every Pine run compiles first (a fresh worker thread); a chart re-runs each of
 * its studies on every symbol or timeframe switch. The declaration pass is a
 * pure function of the text and the inputs, so a repeat answers from memory —
 * equal to a fresh compile, never shared, and never for a result with errors.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { compilePineInWorker } from "../src/pine/runInWorker";
import { PineInterpreter } from "../src/pine/interpreter";

/** A fresh compile can be stopped by its 2 s declaration budget on a loaded machine; that answer is not kept, so ask again. */
async function cleanCompile(source: string, params?: Record<string, number>) {
  for (let i = 0; ; i++) {
    const r = await compilePineInWorker(source, params);
    if ((r && r.errors.length === 0) || i >= 4) return r;
  }
}

const SOURCE = readFileSync(path.join(__dirname, "../../../alphatrendscalping.pine"), "utf8");

test("a repeated clean compile equals a fresh one and does not start a worker", async () => {
  const t0 = performance.now();
  const first = await cleanCompile(SOURCE, { atPeriod: 14 });
  const cold = performance.now() - t0;
  assert.ok(first && first.errors.length === 0, JSON.stringify(first?.errors));
  const t1 = performance.now();
  const again = await compilePineInWorker(SOURCE, { atPeriod: 14 });
  const warm = performance.now() - t1;
  assert.deepEqual(again, first);
  assert.deepEqual(again, PineInterpreter.compile(SOURCE, { atPeriod: 14 }), "equal to the declaration pass itself");
  assert.ok(warm < cold / 4, `kept compile ${warm.toFixed(1)} ms vs fresh ${cold.toFixed(1)} ms`);
  // A copy: a caller changing what it got changes nothing for the next one.
  again!.meta.inputs.length = 0;
  again!.meta.title = "changed";
  const third = await compilePineInWorker(SOURCE, { atPeriod: 14 });
  assert.deepEqual(third, first);
});

test("other inputs are a different compile", async () => {
  const a = await cleanCompile(SOURCE);
  const b = await cleanCompile(SOURCE, { atPeriod: 21 });
  assert.deepEqual(a, PineInterpreter.compile(SOURCE));
  assert.deepEqual(b, PineInterpreter.compile(SOURCE, { atPeriod: 21 }));
});

test("a compile with errors is never kept", async () => {
  const bad = `//@version=6\nindicator("x")\nplot(close +)\n`;
  const a = await compilePineInWorker(bad);
  assert.ok(a && a.errors.length > 0);
  const t0 = performance.now();
  const b = await compilePineInWorker(bad);
  assert.deepEqual(b, a);
  assert.ok(performance.now() - t0 > 1, "answered by a worker again");
});
