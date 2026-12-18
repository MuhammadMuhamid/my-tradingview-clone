/**
 * OWNER17:CMP-10 review F3 — script checks made for research (a Pine search
 * setting's declaration pass, on this server's queue or for a computer's
 * claim) take at most one compile slot, so the editor's checks stay available
 * however many settings are being prepared.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePineInWorker, compilePoolState, researchCompileState } from "../src/pine/runInWorker";

/** A declaration pass with a long loop: it holds its thread while the editor's check is made. */
const SLOW = '//@version=5\nindicator("slow")\nvar float x = 0\nfor i = 0 to 200000000\n    x := x + 1\nplot(x)\n';
const QUICK = '//@version=5\nindicator("quick")\nlen = input.int(14, "Length")\nplot(ta.sma(close, len))\n';

test("research script checks hold one compile slot; the editor's check runs at once beside them", { timeout: 60_000 }, async () => {
  const research = [1, 2, 3].map(() => compilePineInWorker(SLOW, undefined, undefined, "research"));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(researchCompileState().running, 1, "one research check at a time");
  assert.equal(researchCompileState().queued, 2, "the others wait for the research slot, not for the editor's");
  assert.equal(compilePoolState().running, 1, "so the compile pool keeps a slot for the editor");
  const started = Date.now();
  const editor = await compilePineInWorker(QUICK);
  const ms = Date.now() - started;
  assert.ok(editor, "the editor's check answered");
  assert.deepEqual(editor.errors, []);
  assert.ok(ms < 1_500, `the editor's check did not wait behind research (${ms} ms)`);
  assert.equal(researchCompileState().running, 1, "research checks were still running meanwhile");
  await Promise.all(research);
  assert.deepEqual([researchCompileState().running, researchCompileState().queued, compilePoolState().running], [0, 0, 0]);
});
