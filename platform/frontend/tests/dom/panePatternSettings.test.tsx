import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import React from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { render } from "./harness/env";
import { usePaneCandleOverlays } from "@/lib/useCandleOverlay";
import { usePaneClassicalOverlays } from "@/lib/useClassicalPatterns";

afterEach(() => { cleanup(); window.localStorage.clear(); });

function Harness() {
  const candles = usePaneCandleOverlays(["left", "right"]);
  const classical = usePaneClassicalOverlays(["left", "right"]);
  return <>
    <button onClick={() => candles.left!.setDirection("bull")}>Left candles</button>
    <button onClick={() => classical.left!.setStatus("formed")}>Left classical</button>
    <button onClick={() => {
      candles.left!.setSelectedIds(["hammer_bullish"], { persist: false });
      candles.left!.setDirection("both", { persist: false });
      classical.left!.setSelectedIds(["double_top"], { persist: false });
      classical.left!.setIncludeDeveloping(true, { persist: false });
    }}>Left link</button>
    <button onClick={() => candles.left!.setView("all")}>Left candle view</button>
    <button onClick={() => classical.left!.setView("recent")}>Left chart view</button>
    <button onClick={() => classical.left!.setShowTargets(true)}>Left targets</button>
    <button onClick={() => classical.left!.setSelectedIds(["double_top"])}>Left choice</button>
    <output aria-label="left settings">{candles.left!.direction}:{classical.left!.status}</output>
    <output aria-label="right settings">{candles.right!.direction}:{classical.right!.status}</output>
    <output aria-label="left views">
      {candles.left!.view}:{classical.left!.view}:{String(classical.left!.showTargets)}:
      {(classical.left!.selectedIds ?? ["*"]).join(",")}
    </output>
    <output aria-label="right views">
      {candles.right!.view}:{classical.right!.view}:{String(classical.right!.showTargets)}:
      {(classical.right!.selectedIds ?? ["*"]).join(",")}
    </output>
  </>;
}

test("two panes keep P2 and P3 settings independent", () => {
  render(<Harness />);
  // CH-04: the chart-pattern default is the Active VIEW over every status,
  // which shows the same awaiting set the old `awaiting` status default did.
  assert.equal(screen.getByLabelText("left settings").textContent, "both:all");
  assert.equal(screen.getByLabelText("right settings").textContent, "both:all");
  fireEvent.click(screen.getByRole("button", { name: "Left candles" }));
  fireEvent.click(screen.getByRole("button", { name: "Left classical" }));
  assert.equal(screen.getByLabelText("left settings").textContent, "bull:formed");
  assert.equal(screen.getByLabelText("right settings").textContent, "both:all");
});

test("CH-04: views default to Recent / Active with targets off, and every choice survives a reload", () => {
  const first = render(<Harness />);
  assert.equal(screen.getByLabelText("left views").textContent, "recent:active:false:*");
  fireEvent.click(screen.getByRole("button", { name: "Left candle view" }));
  fireEvent.click(screen.getByRole("button", { name: "Left chart view" }));
  fireEvent.click(screen.getByRole("button", { name: "Left targets" }));
  fireEvent.click(screen.getByRole("button", { name: "Left choice" }));
  fireEvent.click(screen.getByRole("button", { name: "Left classical" }));
  assert.equal(screen.getByLabelText("left views").textContent, "all:recent:true:double_top");
  assert.equal(screen.getByLabelText("right views").textContent, "recent:active:false:*");
  first.unmount();

  // A fresh mount reads the study's own per-pane keys back.
  render(<Harness />);
  assert.equal(screen.getByLabelText("left views").textContent, "all:recent:true:double_top");
  assert.equal(screen.getByLabelText("left settings").textContent, "both:formed");
  assert.equal(screen.getByLabelText("right views").textContent, "recent:active:false:*");
});

test("CH-04: a damaged or foreign saved value is ignored, never trusted", () => {
  window.localStorage.setItem("tv.candleOverlay.v2:left:settings",
    JSON.stringify({ view: "active", direction: "sideways", selectedIds: [1, 2] }));
  window.localStorage.setItem("tv.classicalPatterns.v1:right:settings", "{not json");
  render(<Harness />);
  // Active is not a candle view; the rest is not a valid value at all.
  assert.equal(screen.getByLabelText("left views").textContent, "recent:active:false:*");
  assert.equal(screen.getByLabelText("left settings").textContent, "both:all");
  assert.equal(screen.getByLabelText("right views").textContent, "recent:active:false:*");
});

test("CH-04 review H1: a link's scoping is shown for the visit and never saved", () => {
  const first = render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Left link" }));
  assert.equal(screen.getByLabelText("left views").textContent, "recent:active:false:double_top",
    "the pane shows what the link points at");
  // A choice the USER makes afterwards is saved — and saves only the user's choices.
  fireEvent.click(screen.getByRole("button", { name: "Left candle view" }));
  fireEvent.click(screen.getByRole("button", { name: "Left targets" }));
  first.unmount();

  render(<Harness />);
  assert.equal(screen.getByLabelText("left views").textContent, "all:active:true:*",
    "after a reload the user's own choices are back, and every pattern with them");
  const saved = JSON.parse(window.localStorage.getItem("tv.classicalPatterns.v1:left:settings") ?? "{}");
  assert.equal(saved.selectedIds, null);
  assert.equal(saved.includeDeveloping, false, "the link's emerging-anchors switch was not saved");
  assert.equal(JSON.parse(window.localStorage.getItem("tv.candleOverlay.v2:left:settings") ?? "{}").selectedIds,
    null);
});

test("CH-04 review M2: a saved lifecycle status is not restored — the view owns the lifecycle", () => {
  window.localStorage.setItem("tv.classicalPatterns.v1:left:settings", JSON.stringify({ status: "failed" }));
  render(<Harness />);
  assert.equal(screen.getByLabelText("left settings").textContent, "both:all");
});
