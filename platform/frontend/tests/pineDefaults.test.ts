/*
 * PINEOPT-02: Save writes the values the Pine editor shows into the script as
 * its defaults, rewriting only each default literal at the place the compile
 * reported (`defvalAt`), or refuses when a default is not a plain value.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PineInputDef } from "@/lib/api";
import { writePineDefaults } from "@/lib/pineSearch";

/** An input whose default literal `text` is found on `line` of `source` (first match). */
function at(source: string, line: number, text: string, def: Omit<PineInputDef, "defvalAt">): PineInputDef {
  const col = source.split("\n")[line - 1]!.indexOf(text) + 1;
  assert.ok(col > 0, `"${text}" is on line ${line}`);
  return { ...def, defvalAt: { line, col, len: text.length } };
}

test("each kind of literal is rewritten in place; the rest of the source is untouched", () => {
  const source = [
    'strategy("S")',
    "a = input.int(-5, 'A'), b = input.float(1.5, \"B\")",
    'c = input.bool(true, "C")',
    "d = input.string('x\\'y', \"D\", options=['x\\'y', 'q\"r'])",
    'e = input.color(#ff0000, "E")',
    'f = input.source(close, "F")',
  ].join("\r\n");
  const inputs = [
    at(source, 2, "-5", { key: "a", title: "A", type: "int", defval: -5 }),
    at(source, 2, "1.5", { key: "b", title: "B", type: "float", defval: 1.5 }),
    at(source, 3, "true", { key: "c", title: "C", type: "bool", defval: true }),
    at(source, 4, "'x\\'y'", { key: "d", title: "D", type: "string", defval: "x'y", options: ["x'y", 'q"r'] }),
    at(source, 5, "#ff0000", { key: "e", title: "E", type: "color", defval: "#ff0000" }),
    at(source, 6, "close", { key: "f", title: "F", type: "source", defval: "close" }),
  ];
  const plan = writePineDefaults(source, inputs, { a: 12, b: 2, c: false, d: 'q"r', e: "#00ff00aa", f: "hl2" });
  assert.equal(plan.kind, "write");
  assert.equal(plan.kind === "write" && plan.source, [
    'strategy("S")',
    "a = input.int(12, 'A'), b = input.float(2.0, \"B\")",
    'c = input.bool(false, "C")',
    "d = input.string(\"q\\\"r\", \"D\", options=['x\\'y', 'q\"r'])",
    'e = input.color(#00ff00aa, "E")',
    'f = input.source(hl2, "F")',
  ].join("\r\n"));
});

test("values equal to the defaults change nothing; a number sent as text is the same number", () => {
  const source = 'fast = input.int(10, "Fast")';
  const inputs = [at(source, 1, "10", { key: "fast", title: "Fast", type: "int", defval: 10 })];
  assert.deepEqual(writePineDefaults(source, inputs, { fast: "10" }), { kind: "none" });
  assert.deepEqual(writePineDefaults(source, inputs, {}), { kind: "none" });
});

test("refused, in a sentence: a computed default, a value its kind cannot hold, a place that no longer holds the default", () => {
  const source = 'fast = input.int(BASE * 2, "Fast")\nslow = input.int(40, "Slow")';
  const computed: PineInputDef = { key: "fast", title: "Fast", type: "int", defval: 14 };
  const slow = at(source, 2, "40", { key: "slow", title: "Slow", type: "int", defval: 40 });
  const r1 = writePineDefaults(source, [computed, slow], { fast: 20, slow: 60 });
  assert.equal(r1.kind, "refuse");
  assert.match(r1.kind === "refuse" ? r1.reason : "", /^Save cannot make 20 the default of Fast: the script does not write that default as one plain value of its own\. Set Fast back to 14 and Save/);
  assert.equal(writePineDefaults(source, [slow], { slow: 2.5 }).kind, "refuse", "an int input cannot take 2.5");
  const stale = { ...slow, defvalAt: { line: 2, col: 1, len: 2 } };
  assert.equal(writePineDefaults(source, [stale], { slow: 60 }).kind, "refuse", "the place must still hold the default");
});

test("one literal that is the default of two inputs is never rewritten (review M1)", () => {
  // `f(t) => input.int(5, t)` called as f("A") and f("B"): two inputs, one literal.
  const source = 'f(t) => input.int(5, t)\nplot(f("A") + f("B"))';
  const place = { line: 1, col: 19, len: 1 };
  assert.equal(source.split("\n")[0]!.slice(18, 19), "5");
  const inputs: PineInputDef[] = [
    { key: "A", title: "A", type: "int", defval: 5, defvalAt: place },
    { key: "B", title: "B", type: "int", defval: 5, defvalAt: { ...place } },
  ];
  for (const params of [{ A: 12, B: 130 }, { A: 12 }] as Record<string, number>[]) {
    const plan = writePineDefaults(source, inputs, params);
    assert.equal(plan.kind, "refuse", JSON.stringify(params));
    assert.match(plan.kind === "refuse" ? plan.reason : "", /^Save cannot make 12 the default of A: the script does not write that default as one plain value of its own\./);
  }
  // Overlapping places (never reported by the compile, but never written either).
  const overlap: PineInputDef[] = [
    { key: "A", title: "A", type: "int", defval: 55, defvalAt: { line: 1, col: 1, len: 2 } },
    { key: "B", title: "B", type: "int", defval: 5, defvalAt: { line: 1, col: 2, len: 1 } },
  ];
  assert.equal(writePineDefaults("55", overlap, { A: 1, B: 2 }).kind, "refuse");
});

test("a value the input itself refuses is not written as its default (review M2)", () => {
  const source = 'a = input.int(5, "A", minval=2, maxval=10)\nm = input.string("x", "Mode", options=["x", "y"])\nf = input.float(1.5, "F", minval=0)';
  const inputs = [
    at(source, 1, "5", { key: "a", title: "A", type: "int", defval: 5, minval: 2, maxval: 10 }),
    at(source, 2, '"x"', { key: "m", title: "Mode", type: "string", defval: "x", options: ["x", "y"] }),
    at(source, 3, "1.5", { key: "f", title: "F", type: "float", defval: 1.5, minval: 0 }),
  ];
  const reason = (params: Record<string, number | string | boolean>) => {
    const plan = writePineDefaults(source, inputs, params);
    return plan.kind === "refuse" ? plan.reason : plan.kind;
  };
  assert.equal(reason({ a: 50 }), "Save cannot make 50 the default of A: it is above its maximum 10. Nothing was saved.");
  assert.equal(reason({ a: 1 }), "Save cannot make 1 the default of A: it is below its minimum 2. Nothing was saved.");
  assert.equal(reason({ a: 7.5 }), "Save cannot make 7.5 the default of A: expected a whole number. Nothing was saved.");
  assert.equal(reason({ m: "zzz" }), "Save cannot make zzz the default of Mode: it is not one of its options x, y. Nothing was saved.");
  assert.equal(reason({ f: -0.5 }), "Save cannot make -0.5 the default of F: it is below its minimum 0. Nothing was saved.");
  assert.equal(reason({ a: 10, m: "y", f: 0 }), "write");
});
