/*
 * R22-03 → R24 C (owner): no permanent pattern chip; details on demand from the
 * legend row. The panel the legend row's settings opens says the scan state in
 * its header ("none found", "could not scan", "scanning…") and steps back when
 * nothing was found; the counts are its first line; a failed scan keeps the
 * actionable message inside; every control is reachable in it.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, screen } from "@testing-library/react";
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
  return render(<ClassicalPatternControls onClose={() => {}} overlay={classicalOverlay} symbol="SOLUSDT" timeframe="5m" shown={shown}
    result={{ analysis: null, loading: false, error: null, ...result }} />);
}

test("nothing found: the panel's header says so, and the panel is marked empty", async () => {
  const view = classical({ analysis: { patterns: [] } as unknown as ClassicalAnalysisState["analysis"] });
  await settle();
  const panel = view.container.querySelector<HTMLElement>("[data-pattern-panel=chart]")!;
  assert.equal(panel.getAttribute("role"), "dialog");
  assert.equal(panel.getAttribute("aria-label"), "Chart patterns settings");
  assert.equal(view.container.querySelector("details:not([data-pattern-about]), summary:not([data-pattern-about] > summary)"), null, "no chip");
  assert.ok(panel.hasAttribute("data-pattern-dock-empty"));
  assert.equal(panel.querySelector("[data-pattern-state]")!.textContent, "none found");
  // R23 A6: no bare "· 0" count anywhere; the title is the kind alone.
  assert.equal(panel.querySelector("h2")!.textContent, "Chart patterns");
  assert.equal(panel.querySelector("[data-pattern-counts]"), null, "no counts line when nothing was found");
  // The panel still reaches the controls.
  assert.ok(screen.getByRole("button", { name: "Manage in Indicators" }));
});

test("found patterns: counts in the panel; a failed scan says so and keeps the message inside", async () => {
  const analysis = { patterns: [{ status: "awaiting" }, { status: "reached" }] } as unknown as ClassicalAnalysisState["analysis"];
  const view = classical({ analysis }, 1);
  await settle();
  const panel = view.container.querySelector<HTMLElement>("[data-pattern-panel=chart]")!;
  assert.equal(panel.hasAttribute("data-pattern-dock-empty"), false);
  assert.equal(panel.querySelector("[data-pattern-state]"), null, "nothing to report beside the title");
  assert.equal(screen.queryByText(/Chart patterns ·/), null, "no count beside the title");
  assert.equal(screen.queryByText(/shown ·/), null, "no bare 'N shown · N awaiting'");
  // R23 A6: the 2 / 1 / 1 are explained in words, as the panel's first line.
  assert.equal(panel.querySelector("[data-pattern-counts]")!.textContent,
    "2 found in the loaded bars · 1 drawn in the Active view with the patterns switched on · 1 awaiting a breakout or invalidation");
  cleanup();

  classical({ error: "The pattern service did not answer. Try again." });
  await settle();
  const state = document.querySelector<HTMLElement>("[data-pattern-state]")!;
  assert.equal(state.textContent, "could not scan");
  assert.match(state.className, /text-warn/);
  assert.equal(screen.getByRole("alert").textContent, "The pattern service did not answer. Try again.");
  cleanup();

  classical({ loading: true });
  await settle();
  assert.equal(document.querySelector("[data-pattern-state]")!.textContent, "scanning…");
});

test("candle patterns: the same panel header states and empty marker", async () => {
  const view = render(<PatternOverlayControls onClose={() => {}} overlay={candleOverlay} symbol="SOLUSDT" timeframe="5m" shown={0}
    result={{ analysis: { patterns: [] } as unknown as PatternAnalysisState["analysis"], loading: false, error: null }} />);
  await settle();
  const panel = view.container.querySelector<HTMLElement>("[data-pattern-panel=candle]")!;
  assert.equal(panel.getAttribute("aria-label"), "Candle patterns settings");
  assert.equal(view.container.querySelector("details:not([data-pattern-about]), summary:not([data-pattern-about] > summary)"), null, "no chip");
  assert.ok(panel.hasAttribute("data-pattern-dock-empty"));
  assert.equal(panel.querySelector("[data-pattern-state]")!.textContent, "none found");
  assert.ok(screen.getByRole("button", { name: "Close candle patterns settings" }));
  cleanup();

  render(<PatternOverlayControls onClose={() => {}} overlay={candleOverlay} symbol="SOLUSDT" timeframe="5m"
    result={{ analysis: null, loading: true, error: null }} />);
  await settle();
  assert.equal(document.querySelector("[data-pattern-state]")!.textContent, "analyzing…");
  cleanup();

  render(<PatternOverlayControls onClose={() => {}} overlay={candleOverlay} symbol="SOLUSDT" timeframe="5m"
    result={{ analysis: null, loading: false, error: "No answer." }} />);
  await settle();
  assert.equal(document.querySelector("[data-pattern-state]")!.textContent, "could not analyze");
});
