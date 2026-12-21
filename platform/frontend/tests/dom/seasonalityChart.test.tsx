/**
 * R25 review A2-2/A2-3: the seasonal readout on touch (a tap pins it, a lift does not clear it, a tap
 * outside does) and by keyboard (arrow keys move a focusable crosshair, Escape clears); the history
 * start is only called inception after an older read came back empty.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { SeasonalityView, clearSeasonalityMemo } from "@/components/analysis/SeasonalityView";

const D = 86_400_000;
beforeEach(() => {
  resetBrowser();
  clearSeasonalityMemo();
  server.setCandles("BTCUSDT", "1d", compactSeries(1500, { intervalMs: D, base: 100 }));
});
after(closeBrowser);

const tip = () => document.querySelector("[data-seasonal-tooltip]");

test("touch: a tap pins the readout, lifting keeps it, a tap outside clears it", async () => {
  const view = render(<SeasonalityView symbol="BTCUSDT" />);
  await settle(8);
  const svg = view.container.querySelector("[data-seasonal-chart]")!;
  assert.ok(svg, "the chart renders");
  fireEvent.pointerDown(svg, { pointerType: "touch", clientX: 300 });
  fireEvent.pointerUp(svg, { pointerType: "touch", clientX: 300 });
  fireEvent.pointerLeave(svg, { pointerType: "touch" });
  assert.ok(tip(), "the readout stays after the finger lifts");
  fireEvent.pointerDown(document.body, { pointerType: "touch" });
  assert.equal(tip(), null, "a tap outside clears it");
});

test("keyboard: arrows move the crosshair one day (Shift: a week), Escape clears", async () => {
  const view = render(<SeasonalityView symbol="BTCUSDT" />);
  await settle(8);
  const svg = view.container.querySelector<SVGElement>("[data-seasonal-chart]")!;
  assert.equal(svg.getAttribute("tabindex"), "0");
  fireEvent.keyDown(svg, { key: "Home" });
  assert.match(tip()?.textContent ?? "", /^Jan 1/);
  fireEvent.keyDown(svg, { key: "ArrowRight" });
  assert.match(tip()?.textContent ?? "", /^Jan 2/);
  fireEvent.keyDown(svg, { key: "ArrowRight", shiftKey: true });
  assert.match(tip()?.textContent ?? "", /^Jan 9/);
  fireEvent.keyDown(svg, { key: "Escape" });
  assert.equal(tip(), null);
});

test("history start: inception is claimed only once an older read came back empty", async () => {
  const view = render(<SeasonalityView symbol="BTCUSDT" />);
  await settle(10);
  const line = view.container.querySelector("[data-seasonality-start]")?.textContent ?? "";
  assert.match(line, /History starts .* the first daily bar this listing's provider has \(a read before it came back empty\)/);
});

test("seasonality-2: a badge per shown year (+ Average) on the scale; the range window moves as a whole by its grip", async () => {
  server.setCandles("BTCUSDT", "1d", compactSeries(3000, { intervalMs: D, base: 100 }));
  const view = render(<SeasonalityView symbol="BTCUSDT" />);
  await settle(10);
  const paths = view.container.querySelectorAll("[data-seasonal-chart] path[data-year]").length;
  const badges = [...view.container.querySelectorAll("[data-year-badge]")].map((b) => b.getAttribute("data-year-badge"));
  assert.equal(badges.filter((b) => b !== "average").length, paths, "every drawn year has its badge");
  const sliders = view.getAllByRole("slider");
  const before = sliders.map((s) => Number(s.getAttribute("aria-valuenow")));
  const grip = view.container.querySelector<HTMLElement>("[data-range-grip]")!;
  assert.ok(grip, "a narrower window than the history has a grip");
  fireEvent.keyDown(grip, { key: "ArrowLeft" });
  const after = view.getAllByRole("slider").map((s) => Number(s.getAttribute("aria-valuenow")));
  assert.deepEqual(after, [before[0]! - 1, before[1]! - 1], "both ends move together");
});

test("seasonality-3: the % scale stays readable — 0.00% always labelled, several labels, none hidden unless a badge covers it", async () => {
  server.setCandles("BTCUSDT", "1d", compactSeries(3000, { intervalMs: D, base: 100 }));
  const view = render(<SeasonalityView symbol="BTCUSDT" />);
  await settle(10);
  const ticks = [...view.container.querySelectorAll("[data-axis-tick]")];
  assert.ok(ticks.some((t) => t.getAttribute("data-axis-tick") === "0"), "0.00% is always on the scale");
  assert.ok(ticks.length >= 4, `at least four scale labels (got ${ticks.length})`);
  // No badge covers the 0.00% label: a badge on the zero row (a year near 0 %) sits in its own column, right of
  // the scale's labels (R26: the year tags have their own column, as in the reference — "−100.00%" is ≤ 64px at 14px).
  const zeroTick = ticks.find((t) => t.getAttribute("data-axis-tick") === "0")!;
  const zero = Number(zeroTick.getAttribute("y")) - 4, labelRight = Number(zeroTick.getAttribute("x")) + 64;
  for (const b of view.container.querySelectorAll("[data-year-badge] rect:first-of-type")) {
    const mid = Number(b.getAttribute("y")) + 9;
    assert.ok(Math.abs(mid - zero) >= 10 || Number(b.getAttribute("x")) >= labelRight, "the zero label is not covered by a badge");
  }
  fireEvent.change(view.container.querySelector<HTMLSelectElement>('select[aria-label="Scale"]')!, { target: { value: "log" } });
  await settle(2);
  const logTicks = [...view.container.querySelectorAll("[data-axis-tick]")];
  assert.ok(logTicks.some((t) => t.getAttribute("data-axis-tick") === "0") && logTicks.length >= 3, "Log %: 0 and several labels");
});
