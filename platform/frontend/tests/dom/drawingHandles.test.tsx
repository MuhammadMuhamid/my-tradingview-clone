/**
 * OWNER17 CH-04 — drawing edit handles, verified on the rendered chart.
 *
 * The owner's 10:09:35 capture showed a selected drawing wearing many handles.
 * A multi-point drawing (path, polyline, brush) has one handle per anchor
 * while it is SELECTED — that is how its anchors are edited, and it is not a
 * defect. What would be a defect is a handle that outlives the selection. So
 * this records what the drawing layer actually asks its canvas to paint — the
 * 4.5px handle rings — through select → deselect, by every deselection route.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { advance, closeBrowser, compactSeries, resetBrowser, server } from "./harness/env";
import { clickAt, drag, mountChart, press, rightClickAt, selectTool } from "./harness/chart";
import { drawingStore } from "@/lib/drawingStore";
import type { Drawing } from "@/lib/drawings";

const SYMBOL = "SOLUSDT";
const HANDLE_PX = 4.5;

/**
 * Handle rings in the drawing layer's CURRENT picture: every repaint starts
 * with `clearRect`, so the count restarts there. The layer repaints only when
 * something it draws changes, so this is what is on screen, not what was
 * painted most recently by accident.
 */
let handleRings = 0;
const proto = window.HTMLCanvasElement.prototype as unknown as {
  getContext: (this: HTMLCanvasElement, id: string) => unknown;
};
const originalGetContext = proto.getContext;
proto.getContext = function getContext(this: HTMLCanvasElement, id: string): unknown {
  const ctx = originalGetContext.call(this, id) as Record<string, unknown> | null;
  // The drawing layer's own canvas: absolutely placed over the plot, above it.
  if (!ctx || !this.classList.contains("z-10") || !this.classList.contains("pointer-events-none")) return ctx;
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === "arc") {
        return (_x: number, _y: number, r: number) => { if (r === HANDLE_PX) handleRings += 1; };
      }
      if (prop === "clearRect") return () => { handleRings = 0; };
      return Reflect.get(target, prop);
    },
    set(target, prop, value) { return Reflect.set(target, prop, value); },
  });
};

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(600));
});
after(() => { proto.getContext = originalGetContext; closeBrowser(); });

/**
 * Handles in the drawing layer's picture once it has caught up with
 * `expected`, or what it shows after a generous wait (the layer repaints on
 * animation frames, which a loaded test process delivers late).
 */
async function paintedHandles(expected: number): Promise<number> {
  for (let i = 0; i < 20 && handleRings !== expected; i += 1) await advance(50);
  return handleRings;
}

const FROM: [number, number] = [300, 380];
const TO: [number, number] = [520, 260];

test("a selected drawing shows its handles; every deselection removes them", async () => {
  const chart = await mountChart();
  await selectTool(chart.container, "Trendline");
  await drag(chart.plot, FROM, TO);
  const [line] = drawingStore.get(SYMBOL);
  assert.ok(line, "the line exists");
  assert.ok(chart.container.querySelector("[data-drawing-style-bar]"), "a new line is selected");
  assert.equal(await paintedHandles(2), 2, "selected: one ring per anchor");

  // Escape deselects.
  await press("Escape");
  assert.equal(chart.container.querySelector("[data-drawing-style-bar]"), null);
  assert.equal(await paintedHandles(0), 0, "deselected by Escape: no handles left behind");

  // Clicking the line selects it again; clicking empty chart deselects.
  await selectTool(chart.container, "Cross");
  await clickAt(chart.plot, ...FROM);
  assert.ok(chart.container.querySelector("[data-drawing-style-bar]"), "a click on the line selects it");
  assert.equal(await paintedHandles(2), 2);
  await clickAt(chart.plot, 900, 120);
  assert.equal(chart.container.querySelector("[data-drawing-style-bar]"), null);
  assert.equal(await paintedHandles(0), 0, "deselected by an empty click: no handles");

  // A right-click on empty chart deselects too (the chart menu opens instead).
  await clickAt(chart.plot, ...FROM);
  assert.equal(await paintedHandles(2), 2);
  await rightClickAt(chart.plot, 900, 120);
  // Asserted BEFORE anything closes the menu (review L11): Escape would
  // deselect on its own and hide whether the right-click did.
  assert.equal(chart.container.querySelector("[data-drawing-style-bar]"), null);
  assert.equal(await paintedHandles(0), 0, "deselected by a right-click elsewhere: no handles");
  await press("Escape");
});

test("a many-point drawing has a handle per anchor while selected, and none once deselected", async () => {
  const chart = await mountChart();
  await selectTool(chart.container, "Trendline");
  await drag(chart.plot, FROM, TO);
  const [line] = drawingStore.get(SYMBOL) as [Drawing];
  const [a, b] = line.points as [Drawing["points"][number], Drawing["points"][number]];
  // The same drawing (same id, still selected) as a twelve-anchor polyline.
  const points = Array.from({ length: 12 }, (_, i) => ({
    time: a.time + ((b.time - a.time) * i) / 11, price: a.price + ((b.price - a.price) * i) / 11,
  }));
  drawingStore.set(SYMBOL, [{ ...line, tool: "polyline", points }]);
  assert.equal(await paintedHandles(12), 12, "selected: twelve anchors, twelve handles — by design");
  await press("Escape");
  assert.equal(await paintedHandles(0), 0, "deselected: the twelve handles go with the selection");
});

/*
 * R22-03 — a freehand stroke (owner screenshot 01: a brush wearing dozens of
 * rings) shows handles at its two ENDS only. Its stored samples are not
 * simplified: selecting it, saving it and reopening it keep every one. The
 * body still moves it whole; an end reshapes it and keeps the other end; each
 * gesture is one undo step.
 */
test("a selected brush shows two end handles and keeps every stored sample", async () => {
  const chart = await mountChart();
  await selectTool(chart.container, "Trendline");
  await drag(chart.plot, FROM, TO);
  const [line] = drawingStore.get(SYMBOL) as [Drawing];
  const [a, b] = line.points as [Drawing["points"][number], Drawing["points"][number]];
  const count = 40;
  // A dense arc between the trendline's two anchors: forty samples.
  const samples = Array.from({ length: count }, (_, i) => {
    const t = i / (count - 1);
    return { time: Math.round(a.time + (b.time - a.time) * t), price: a.price + (b.price - a.price) * t + Math.sin(Math.PI * t) * Math.abs(b.price - a.price) * 0.3 };
  });
  drawingStore.set(SYMBOL, [{ ...line, tool: "brush", points: samples }]);
  assert.equal(await paintedHandles(2), 2, "selected: two end handles, not forty rings");
  assert.deepEqual(drawingStore.get(SYMBOL)[0]!.points, samples, "selecting changes no stored sample");

  // The body moves the whole stroke, sample for sample, as one gesture. The
  // arc's middle is at x = 300 + 220·½, y = 380 − 120·½ − 36 (its bulge).
  await selectTool(chart.container, "Cross");
  await drag(chart.plot, [410, 284], [410, 314]);
  const moved = drawingStore.get(SYMBOL)[0]!.points;
  assert.equal(moved.length, count);
  const shift = samples[0]!.price - moved[0]!.price;
  assert.ok(shift > 0, "dragged down: the stroke is lower");
  assert.ok(moved.every((p, i) => Math.abs((samples[i]!.price - p.price) - shift) < Math.abs(shift) * 1e-6),
    "a body drag translates every sample by the same amount");
  assert.deepEqual(drawingStore.undo(SYMBOL)?.[0]?.points, samples, "the move is one undo step");
  await advance(50);

  // Grab the stroke at its end handle: the END reshapes it.
  await drag(chart.plot, TO, [TO[0] + 60, TO[1] - 40]);
  const reshaped = drawingStore.get(SYMBOL)[0]!;
  assert.equal(reshaped.points.length, count, "an end drag keeps every sample");
  assert.deepEqual(reshaped.points[0], samples[0], "the other end stays where it was");
  assert.notDeepEqual(reshaped.points[count - 1], samples[count - 1], "the dragged end moved");
  assert.ok(reshaped.points.slice(1, -1).some((p, i) => p.price !== samples[i + 1]!.price),
    "the stroke reshapes as a whole, not one sample into a spike");
  // One undo restores every sample exactly.
  assert.deepEqual(drawingStore.undo(SYMBOL)?.[0]?.points, samples, "one undo step restores the stroke");
  drawingStore.redo(SYMBOL);
  assert.equal(drawingStore.get(SYMBOL)[0]!.points.length, count);

  await press("Escape");
  assert.equal(await paintedHandles(0), 0, "deselected: no handles");
});
