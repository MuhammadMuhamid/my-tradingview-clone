/*
 * R22-03: the pattern dock is unobtrusive. Closed it is a chip as wide as its
 * own words, not a 320px panel; with nothing found it says "none found" and
 * steps back (muted, no shadow); a failed scan says so on the chip and keeps
 * the actionable message inside; and opening it still reaches every control.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { render, settle } from "./harness/env";
import { ClassicalPatternControls } from "@/components/tv/ClassicalPatternControls";
import { PatternOverlayControls } from "@/components/tv/PatternOverlayControls";
import type { ClassicalOverlayState, ClassicalAnalysisState } from "@/lib/useClassicalPatterns";
import type { CandleOverlayState, PatternAnalysisState } from "@/lib/useCandleOverlay";

afterEach(cleanup);

const noop = () => {};
const classicalOverlay = {
  catalog: null, view: "active", setView: noop, status: "all", setStatus: noop, showTargets: true,
  setShowTargets: noop, includeDeveloping: false, setIncludeDeveloping: noop, selectedIds: null, setSelectedIds: noop,
} as unknown as ClassicalOverlayState;
const candleOverlay = {
  catalog: null, view: "recent", setView: noop, direction: "both", setDirection: noop,
  selectedIds: null, setSelectedIds: noop,
} as unknown as CandleOverlayState;

function classical(result: Partial<ClassicalAnalysisState>, shown = 0) {
  return render(<ClassicalPatternControls overlay={classicalOverlay} symbol="SOLUSDT" timeframe="5m" shown={shown}
    result={{ analysis: null, loading: false, error: null, ...result }} />);
}

test("nothing found: a closed, muted chip that says so", async () => {
  const view = classical({ analysis: { patterns: [] } as unknown as ClassicalAnalysisState["analysis"] });
  await settle();
  const dock = view.container.querySelector("details")!;
  assert.equal(dock.open, false, "closed by default");
  assert.ok(dock.hasAttribute("data-pattern-dock-empty"));
  assert.match(dock.className, /sm:w-auto/, "closed it is as wide as its words");
  assert.match(dock.className, /sm:open:w-80/, "it widens only when opened");
  assert.doesNotMatch(dock.className, /sm:shadow-xl/, "an empty dock does not float a shadow over the plot");
  assert.ok(screen.getByText("none found"));
  // R23 A6: no bare "· 0" count on the chip.
  assert.ok(screen.getByText(/^Chart patterns$/));
  // Opening it still reaches the controls.
  fireEvent.click(screen.getByText(/^Chart patterns$/));
  assert.ok(screen.getByRole("button", { name: "Manage in Indicators" }));
});

test("found patterns: counts on the chip; a failed scan says so and keeps the message inside", async () => {
  const analysis = { patterns: [{ status: "awaiting" }, { status: "reached" }] } as unknown as ClassicalAnalysisState["analysis"];
  const view = classical({ analysis }, 1);
  await settle();
  assert.equal(view.container.querySelector("details")!.hasAttribute("data-pattern-dock-empty"), false);
  // R23 A6: the chip counts what is DRAWN; the 2 / 1 / 1 are explained on demand, not on the chip.
  assert.ok(screen.getByText(/^Chart patterns · 1$/));
  assert.equal(screen.queryByText(/shown ·/), null, "no bare 'N shown · N awaiting' over the plot");
  const summary = view.container.querySelector("summary")!;
  assert.equal(summary.getAttribute("title"),
    "2 found in the loaded bars · 1 drawn in the Active view with the patterns switched on · 1 awaiting a breakout or invalidation");
  fireEvent.click(summary);
  assert.equal(view.container.querySelector("[data-pattern-counts]")!.textContent, summary.getAttribute("title"));
  cleanup();

  classical({ error: "The pattern service did not answer. Try again." });
  await settle();
  assert.ok(screen.getByText("could not scan"));
  fireEvent.click(screen.getByText(/^Chart patterns/));
  assert.equal(screen.getByRole("alert").textContent, "The pattern service did not answer. Try again.");
});

test("candle patterns: the same compact, muted empty chip", async () => {
  const view = render(<PatternOverlayControls overlay={candleOverlay} symbol="SOLUSDT" timeframe="5m" shown={0}
    result={{ analysis: { patterns: [] } as unknown as PatternAnalysisState["analysis"], loading: false, error: null }} />);
  await settle();
  const dock = view.container.querySelector("details")!;
  assert.equal(dock.open, false);
  assert.ok(dock.hasAttribute("data-pattern-dock-empty"));
  assert.match(dock.className, /w-auto/);
  assert.ok(screen.getByText("none found"));
});
