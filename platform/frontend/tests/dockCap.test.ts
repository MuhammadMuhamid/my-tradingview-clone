import test from "node:test";
import assert from "node:assert/strict";
import { dockCap } from "../components/tv/ChartBottomPanel";

test("R24: a maximized dock always leaves the chart a usable height", () => {
  for (const h of [700, 800, 900, 1080, 1440]) {
    const cap = dockCap(h);
    assert.ok(h - cap >= 260 + 120, `window ${h}: chart+chrome keep ${h - cap}px`);
    assert.ok(cap <= Math.round(h * 0.8), `window ${h}: never more than 80 %`);
  }
  assert.equal(dockCap(400), 140, "a tiny window keeps the dock's own minimum");
});
