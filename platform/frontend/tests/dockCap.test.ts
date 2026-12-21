import test from "node:test";
import assert from "node:assert/strict";
import { dockCap, maximizedHeight } from "../components/tv/ChartBottomPanel";

test("R24: a dragged dock always leaves the chart a usable height", () => {
  for (const h of [700, 800, 900, 1080, 1440]) {
    const cap = dockCap(h);
    assert.ok(h - cap >= 260 + 120, `window ${h}: chart+chrome keep ${h - cap}px`);
    assert.ok(cap <= Math.round(h * 0.8), `window ${h}: never more than 80 %`);
  }
  assert.equal(dockCap(400), 140, "a tiny window keeps the dock's own minimum");
});

test("R25: maximize gives the report the window and leaves the chart a strip with its status line", () => {
  for (const h of [700, 800, 900, 1080, 1440]) {
    const max = maximizedHeight(h);
    assert.ok(max >= dockCap(h), `window ${h}: maximize is never smaller than a drag`);
    assert.ok(h - max >= 150 + 120, `window ${h}: chart strip + chrome keep ${h - max}px`);
  }
  assert.equal(maximizedHeight(900), 630);
  assert.equal(maximizedHeight(400), 140);
});
