/*
 * R22-03: a freehand stroke's edit handles are its two ends; an end drag
 * reshapes the stroke without dropping, adding or resampling a single point.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { drawingHandleIndices, loadDrawings, saveDrawings, stretchStroke, type Anchor } from "../lib/drawings";

const arc: Anchor[] = Array.from({ length: 30 }, (_, i) => ({
  time: 1_000_000 + i * 60, price: 100 + Math.sin((Math.PI * i) / 29) * 10,
}));

test("a brush or highlighter has end handles; vertex tools keep one per vertex", () => {
  assert.deepEqual(drawingHandleIndices({ tool: "brush", points: arc }), [0, 29]);
  assert.deepEqual(drawingHandleIndices({ tool: "highlighter", points: arc }), [0, 29]);
  assert.equal(drawingHandleIndices({ tool: "polyline", points: arc }).length, 30);
  assert.equal(drawingHandleIndices({ tool: "path", points: arc }).length, 30);
  assert.deepEqual(drawingHandleIndices({ tool: "brush", points: arc.slice(0, 2) }), [0, 1]);
});

test("dragging an end keeps every sample, holds the other end and lands the dragged end", () => {
  const to = { time: arc[29]!.time + 600, price: 130 };
  const out = stretchStroke(arc, 29, to);
  assert.equal(out.length, arc.length);
  assert.deepEqual(out[0], arc[0]);
  assert.deepEqual(out[29], to);
  // Time spans the stroke: stretched about the fixed end, order preserved.
  for (let i = 1; i < out.length; i += 1) assert.ok(out[i]!.time > out[i - 1]!.time);
  // Price: the ends nearly coincide on an arc, so the arc is tilted, never blown up.
  const heights = out.map((p, i) => p.price - (arc[i]!.price + (130 - arc[29]!.price) * (i / 29)));
  assert.ok(heights.every((h) => Math.abs(h) < 1e-9), "each sample shifted by its share of the stroke");
  // The first end, symmetrically.
  const back = stretchStroke(arc, 0, { time: arc[0]!.time - 300, price: 95 });
  assert.deepEqual(back[29], arc[29]);
  assert.deepEqual(back[0], { time: arc[0]!.time - 300, price: 95 });
  // The input is never mutated.
  assert.equal(arc[29]!.price, 100 + Math.sin(Math.PI) * 10);
});

test("a dense brush is saved and reopened with every sample", () => {
  const cells = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: {
      getItem: (k: string) => cells.get(k) ?? null,
      setItem: (k: string, v: string) => { cells.set(k, v); },
      removeItem: (k: string) => { cells.delete(k); },
    } },
  });
  const brush = { id: "b1", tool: "brush" as const, points: arc, style: { color: "#4f8cff", width: 2 } };
  saveDrawings("BTCUSDT", [brush]);
  const [reopened] = loadDrawings("BTCUSDT");
  assert.deepEqual(reopened?.points, arc);
  assert.deepEqual(drawingHandleIndices(reopened!), [0, 29]);
});

test("a freehand stroke's menu does not lead with an alert it can never carry", async () => {
  const { drawingMenu } = await import("../lib/menuPayloads");
  const base = { toolName: "brush", locked: false, hidden: false, alertable: false, replayActive: false,
    canReorder: true, mac: true };
  const brush = drawingMenu({ ...base, freehand: true });
  assert.equal(brush.some((e) => e.id === "drawing:add-alert"), false);
  assert.notEqual((brush[0] as { separator?: boolean } | undefined)?.separator, true, "no orphaned separator at the top");
  for (const id of ["drawing:clone", "drawing:copy", "drawing:toggle-lock", "drawing:toggle-hidden", "drawing:remove", "drawing:template", "drawing:visibility", "drawing:object-tree", "drawing:settings"]) {
    assert.ok(brush.some((e) => e.id === id), `${id} is kept`);
  }
  // A trendline keeps its alert row (disabled, with the reason).
  const trend = drawingMenu({ ...base, toolName: "trendline" });
  assert.equal(trend[0]?.id, "drawing:add-alert");
  assert.equal((trend[0] as { disabled?: boolean } | undefined)?.disabled, true);
});
