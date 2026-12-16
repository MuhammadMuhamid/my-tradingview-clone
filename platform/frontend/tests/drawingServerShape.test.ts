/**
 * CHARTFIX-01: a drawing that reaches the chart from the SERVER (another
 * device, the REST API, an MCP client) without a style used to throw in the
 * axis-tag pass ("Cannot read properties of undefined (reading 'priceLabels')")
 * and replace the whole chart page with "Something went wrong" — found by the
 * J-ISOLATION browser journey on preview 2a6b1d4.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { renderableDrawings, type Drawing } from "../lib/drawings";
import { drawingAxisTags } from "../lib/drawingAxisLabels";

// Exactly what the journey stored through PUT /api/chart-state/drawings: `type`, no `tool`, no style.
const FROM_API = { id: "e2e-iso", type: "horizontal_line", points: [{ time: 1765000000, price: 54321 }], text: "e2e-iso" };
const VALID = { id: "ok", tool: "hline", points: [{ time: 1765000000, price: 100 }],
  style: { color: "#2962ff", width: 1 } } as unknown as Drawing;

test("server drawings the canvas cannot render are left out, valid ones kept", () => {
  assert.deepEqual(renderableDrawings([FROM_API, VALID, null, 5, { id: "x" }]).map((d) => d.id), ["ok"]);
});

test("the axis-tag pass never throws on a drawing without a style", () => {
  assert.doesNotThrow(() => drawingAxisTags([{ ...VALID, style: undefined } as unknown as Drawing], "15m"));
});

test("every server list syncDrawings / saveDrawingsEdit hands to the chart goes through renderableDrawings", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "chartStateSync.ts"), "utf8");
  // Server lists come back as pushed.drawings, adopted, saved.drawings-derived `drawings`, and `next`.
  for (const site of ["renderableDrawings(pushed.drawings)", "renderableDrawings(adopted)",
    "drawings: renderableDrawings(drawings)", "renderableDrawings(next)"]) {
    assert.ok(src.includes(site), `missing ${site}`);
  }
  assert.ok(!/drawings: adopted,/.test(src) && !/drawings: next,/.test(src), "an unfiltered server list reaches the chart");
});
