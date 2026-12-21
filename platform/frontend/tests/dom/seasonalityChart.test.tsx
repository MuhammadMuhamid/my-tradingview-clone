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
