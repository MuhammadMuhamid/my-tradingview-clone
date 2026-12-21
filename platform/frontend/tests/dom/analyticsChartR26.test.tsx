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

/*
 * R26 polish: a log price axis over a wide history ($0.05 → $50 K, BTC-like) thinned its decade ticks from the
 * BOTTOM, so the labels stopped at $1,000 while the latest-value tag read $46.3 K. The top tick is always kept,
 * on the price axis and on a log metric axis alike.
 */
test("log axes keep their top ticks across magnitudes ($10 K), price and metric alike", () => {
  const n = 400;
  const grow = (from: number, to: number) => Array.from({ length: n }, (_, i) => from * (to / from) ** (i / (n - 1)));
  const wide: Panel = { key: "wide", title: "Wide history", description: "d", definition: "x", logAllowed: true, scale: "log",
    defaultRange: "All", sources: [], series: [
      { key: "metric", label: "Market cap", unit: "USD", axis: "left", kind: "line", role: "metric", t0: 0, values: grow(0.05, 1_800_000) },
      { key: "price", label: "Price", unit: "USD", axis: "right", kind: "line", role: "price", t0: 0, values: grow(0.05, 30_000) },
    ] };
  const view = render(<AnalyticsChart panel={wide} />);
  const labels = [...view.container.querySelectorAll("svg[role=img] text")].map((t) => t.textContent ?? "");
  const compact = labels.map((l) => l.replace(/\s/g, ""));
  assert.equal(compact.filter((l) => l === "$10K").length, 2, `a $10 K tick on BOTH axes (price and metric): ${labels.join(" | ")}`);
  assert.ok(!compact.includes("$1,000") || compact.includes("$10K"), "the ticks do not stop at $1,000");
});
