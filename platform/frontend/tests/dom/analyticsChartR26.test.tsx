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

test("R26 stacked panel: each venue a band on the ones before it, only on days every layer reports; the readout keeps each venue's own value", async () => {
  const stacked: Panel = { key: "oi_breakdown", title: "Exchanges breakdown", description: "", definition: "x", logAllowed: false, scale: "linear",
    defaultRange: "All", sources: [], stacked: true, series: [
      { key: "oi_okx", label: "OKX", unit: "USD", axis: "left", kind: "area", role: "metric", t0: 0, values: [1, 1, 1, 1] },
      { key: "oi_gate", label: "Gate", unit: "USD", axis: "left", kind: "area", role: "metric", t0: 0, values: [2, null, 2, 2] },
    ] };
  const view = render(<AnalyticsChart panel={stacked} />);
  const bands = view.container.querySelectorAll('path[fill-opacity="0.32"]');
  assert.equal(bands.length, 2, "one filled band per venue");
  // Day 1 has no Gate value: both bands break there (two runs → two closed sub-paths in the OKX band would need ≥2 days each).
  assert.equal((bands[0]!.getAttribute("d")!.match(/Z/g) ?? []).length, 1, "days 2–3 form the one run of ≥2 common days");
  assert.equal(view.container.querySelector("[data-panel-description]"), null, "an empty description draws no line");
  const svg = view.container.querySelector<SVGElement>("svg[role=img]")!;
  fireEvent.keyDown(svg, { key: "ArrowLeft" });
  assert.match(view.container.querySelector("[data-chart-tooltip]")!.textContent!, /Gate\$2/, "the layer's own value, not the stacked height");
});

test("R26 DivergingBars: short to the left, long to the right of one zero line; a missing side says so", async () => {
  const { DivergingBars } = await import("@/components/analysis/charts");
  const view = render(<DivergingBars label="Liquidations by venue" format={(v) => String(v)}
    rows={[{ key: "OKX", label: "OKX", left: 5, right: 10 }, { key: "Gate", label: "Gate", left: null, right: 2 }]}
    left={{ label: "Short", colour: "var(--ts-negative)" }} right={{ label: "Long", colour: "var(--ts-positive)" }} />);
  const img = view.container.querySelector("svg[role=img]")!;
  assert.match(img.getAttribute("aria-label")!, /OKX Short 5, Long 10; Gate Short not reported, Long 2/);
  assert.equal(view.container.querySelectorAll('rect[fill="var(--ts-negative)"]').length, 1, "no bar drawn for the missing side");
  assert.match(view.container.textContent!, /not reported/);
});
