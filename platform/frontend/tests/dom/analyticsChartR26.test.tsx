/**
 * R26 §2: the analysis chart's keyboard readout — arrows read a day; the first Escape clears the readout and is
 * consumed (so it does not also close the view); with nothing to clear, Escape passes through to the view's
 * Escape → chart. A drawdown draws in the loss colour, and a two-axis chart names both axes.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act, fireEvent } from "@testing-library/react";
import { closeBrowser, render, resetBrowser } from "./harness/env";
import { AnalyticsChart } from "@/components/analysis/AnalyticsChart";
import type { Panel } from "@/lib/analysis/types";

beforeEach(resetBrowser);
after(closeBrowser);
const D = 86_400_000;
const panel: Panel = { key: "drawdown", title: "Drawdown from all-time high", description: "d", definition: "x", logAllowed: false, scale: "linear",
  defaultRange: "All", sources: [], series: [
    { key: "drawdown", label: "Drawdown from high", unit: "%", axis: "left", kind: "area", role: "metric", tone: "loss", t0: 0, values: Array.from({ length: 60 }, (_, i) => -i) },
    { key: "price", label: "Price", unit: "USD", axis: "right", kind: "line", role: "price", t0: 0, values: Array.from({ length: 60 }, (_, i) => 100 - i) },
  ] };

test("Escape clears the readout first (consumed), then passes through; loss colour; both axes named", () => {
  const view = render(<AnalyticsChart panel={panel} />);
  const svg = view.container.querySelector<SVGElement>("svg[role=img]")!;
  fireEvent.keyDown(svg, { key: "ArrowLeft" });
  assert.ok(view.container.querySelector("[data-chart-tooltip]"), "arrow key opens the day readout");
  const first = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { svg.dispatchEvent(first); });
  assert.equal(first.defaultPrevented, true, "the Escape that clears the readout is consumed");
  assert.equal(view.container.querySelector("[data-chart-tooltip]"), null);
  const second = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { svg.dispatchEvent(second); });
  assert.equal(second.defaultPrevented, false, "nothing to clear: Escape reaches the view (back to chart)");
  assert.ok(view.container.querySelector('path[stroke="var(--ts-negative)"]'), "the drawdown line wears the loss token");
  assert.match(view.container.querySelector('[data-axis-caption="left"]')!.textContent!, /Drawdown from high, %/);
  assert.match(view.container.querySelector('[data-axis-caption="right"]')!.textContent!, /Price, USD/);
  void D;
});
