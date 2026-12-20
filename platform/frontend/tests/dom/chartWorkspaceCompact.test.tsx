/**
 * R23 S5: on a phone a multi-chart layout shows one chart at a time.
 *
 * A 2×2 at 390 px drew four 190 px charts whose legends, quote buttons and axes
 * overlapped until none could be read (browser evidence
 * `C/EVIDENCE/r23-layouts/d7-dark-390-4grid-before.png`). The compact
 * workspace shows the focused chart full size and a strip of the layout's
 * charts to switch between — without changing the layout itself.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { render, resetBrowser } from "./harness/env";
import { ChartWorkspace } from "../../components/tv/ChartWorkspace";
import { createWorkspace, setPreset, setActivePane, updatePane } from "../../lib/workspace";

afterEach(() => { cleanup(); resetBrowser(); });

const four = () => {
  let ws = setPreset(createWorkspace({ symbol: "BTCUSDT", interval: "15m" }), "4-grid");
  ws = updatePane(ws, "p2", { symbol: "ETHUSDT", interval: "1h" });
  return ws;
};

test("compact: one chart on screen, a tab per chart, and a tab focuses its chart", () => {
  const focused: string[] = [];
  const view = render(<ChartWorkspace workspace={four()} compact onActivate={(id) => focused.push(id)}
    renderPane={(pane, ctx) => <div data-testid={`pane-${pane.id}`} data-max={String(ctx.maximized)} />} />);
  const shown = view.container.querySelectorAll("[data-testid^='pane-']");
  assert.equal(shown.length, 1, "a phone must show one chart, not four slivers");
  assert.equal(shown[0]!.getAttribute("data-testid"), "pane-p1");
  assert.equal(shown[0]!.getAttribute("data-max"), "false", "the layout is not maximised, only narrowed");
  const tabs = screen.getAllByRole("tab");
  assert.deepEqual(tabs.map((t) => t.textContent), ["1 · BTCUSDT 15m", "2 · ETHUSDT 1h", "3 · BTCUSDT 15m", "4 · BTCUSDT 15m"]);
  assert.equal(tabs[0]!.getAttribute("aria-selected"), "true");
  fireEvent.click(tabs[1]!);
  assert.deepEqual(focused, ["p2"]);
});

test("compact with the second chart focused shows that chart; wide shows all four", () => {
  const ws = setActivePane(four(), "p2");
  const narrow = render(<ChartWorkspace workspace={ws} compact renderPane={(pane) => <div data-testid={`pane-${pane.id}`} />} />);
  assert.equal(narrow.container.querySelector("[data-testid='pane-p2']") !== null, true);
  assert.equal(narrow.container.querySelectorAll("[data-testid^='pane-']").length, 1);
  cleanup();
  const wide = render(<ChartWorkspace workspace={ws} renderPane={(pane) => <div data-testid={`pane-${pane.id}`} />} />);
  assert.equal(wide.container.querySelectorAll("[data-testid^='pane-']").length, 4);
  assert.equal(screen.queryAllByRole("tab").length, 0);
});
