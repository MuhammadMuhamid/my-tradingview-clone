import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import React from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render } from "./harness/env";
import { ClassicalPatternControls } from "@/components/tv/ClassicalPatternControls";
import type { ClassicalCatalog } from "@/lib/classicalPatterns";
import type { ClassicalOverlayState } from "@/lib/useClassicalPatterns";

afterEach(cleanup);
// The shared browser is closed after the file, as every other DOM file does.
after(closeBrowser);

const patterns = [
  { id: "double_top", name: "Double Top", family: "double", direction: "bear" as const,
    confirmation: "close" as const, pivot_basis: "confirmed_5_5" as const,
    target_basis: "measured_move" as const, predictive_claim: false as const },
  { id: "triangle", name: "Triangle", family: "triangle", direction: "both" as const,
    confirmation: "close" as const, pivot_basis: "confirmed_5_5" as const,
    target_basis: "measured_move" as const, predictive_claim: false as const },
];
const catalog: ClassicalCatalog = {
  detector_id: "trading-scene-classical-patterns", detector_version: "1.1.0",
  catalog_observed_at: "2026-09-08", search_horizon_bars: 600, confirmation: "close",
  pivot_confirmation: { left_bars: 5, right_bars: 5 }, causal: true, predictive_claim: false,
  settings: {}, settings_hash: "abc", patterns,
};

function overlay(overrides: Partial<ClassicalOverlayState> = {}): ClassicalOverlayState {
  return {
    enabled: true, setEnabled: () => {}, catalog, includeDeveloping: false,
    setIncludeDeveloping: () => {}, status: "all", setStatus: () => {}, selectedIds: null,
    setSelectedIds: () => {}, showTargets: true, setShowTargets: () => {},
    view: "active", setView: () => {}, ...overrides,
  };
}

test("classical controls expose honest lifecycle, targets, catalog and exports", () => {
  render(<ClassicalPatternControls onClose={() => {}} overlay={overlay()}
    result={{ analysis: null, loading: false, error: null }} symbol="BTCUSDT" timeframe="1h" />);
  // R24 C (owner): no permanent pattern chip; details on demand from the legend row —
  // this component IS that panel, rendered open while its owner shows it.
  const panel = screen.getByRole("dialog", { name: "Chart patterns settings" });
  assert.equal(panel.getAttribute("data-pattern-panel"), "chart");
  // R25 theme-3 (review m6): the method text sits behind one "How these are found"
  // disclosure; anything else expandable would be the chip R24 C removed. Compared as a
  // boolean: a failing assert on a DOM node makes node:assert inspect all of jsdom (hangs).
  assert.equal(panel.querySelector("details:not([data-pattern-about])") === null, true, "no chip to expand");
  assert.equal(panel.querySelector("[data-pattern-about] > summary")?.textContent, "How these are found");
  // CH-04 review M2: the lifecycle (awaiting / reached / failed / indefinable)
  // is the view's; this filter keeps the formation, which the view does not cover.
  assert.ok(screen.getByRole("combobox", { name: "Classical pattern formation" }));
  assert.ok(screen.getByRole("option", { name: "Formed" }));
  assert.ok(screen.getByRole("option", { name: "Forming" }));
  assertAbsent(screen.queryByRole("option", { name: "Indefinable" }),
    "a lifecycle option beside the Active view could exclude everything without a word");
  assert.ok(screen.getByRole("group", { name: "Chart patterns view" }));
  assert.ok(screen.getByRole("checkbox", { name: "Include emerging anchors (when available)" }));
  assert.ok(screen.getByRole("checkbox", { name: "Measured targets" }));
  assert.ok(screen.getByRole("searchbox", { name: "Search classical chart patterns" }));
  assert.equal(screen.getAllByText(/Double Top/).length, 1);
  assert.equal(screen.getByRole("button", { name: "Export JSON" }).hasAttribute("disabled"), true);
  assert.ok(screen.getByRole("button", { name: "Done" }));
  assert.match(panel.className, /fixed/);
  assert.match(panel.className, /max-h-\[60dvh\]/);
  assert.match(panel.className, /3\.75rem/, "mobile actions stay above the fixed bottom navigation");
});

test("search and catalog selection call the canonical id setters", () => {
  let selected: readonly string[] | null = null;
  render(<ClassicalPatternControls onClose={() => {}} overlay={overlay({ setSelectedIds: (next) => { selected = next; } })}
    result={{ analysis: null, loading: false, error: null }} symbol="BTCUSDT" timeframe="1h" />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "triangle" } });
  assertAbsent(screen.queryByText("Double Top"), "expected nothing to match");
  fireEvent.click(screen.getByRole("checkbox", { name: /All 16/ }));
  assert.deepEqual(selected, []);
});

test("R24 C: the panel closes from its close button, Done, Escape and a pointer-down outside", () => {
  let closed = 0;
  render(<ClassicalPatternControls onClose={() => { closed += 1; }} overlay={overlay()}
    result={{ analysis: null, loading: true, error: null }} symbol="BTCUSDT" timeframe="1h" />);
  assert.equal(document.querySelector("[data-pattern-state]")?.textContent, "scanning…");
  fireEvent.click(screen.getByRole("button", { name: "Close chart patterns settings" }));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.pointerDown(document.body);
  assert.equal(closed, 4);
  fireEvent.pointerDown(screen.getByRole("searchbox"));
  assert.equal(closed, 4, "a pointer-down inside keeps it open");
});
