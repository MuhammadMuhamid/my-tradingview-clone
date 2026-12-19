import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import React, { useRef, useState } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { render, settle } from "./harness/env";
import { useDockClearance } from "@/lib/dockClearance";

/*
 * R20-10: the pattern dock no longer covers the legend's OHLC line or the
 * relay chip. The geometry is stubbed (jsdom has no layout); what is tested is
 * the reaction — the dock's live `top` — to the boxes the product measures.
 */
afterEach(cleanup);

type Rect = { left: number; top: number; width: number; height: number };
function place(el: Element, r: Rect): void {
  (el as HTMLElement).getBoundingClientRect = () => ({
    left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width,
    bottom: r.top + r.height, x: r.left, y: r.top, toJSON: () => ({}),
  }) as DOMRect;
}

function Pane() {
  const box = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const [chip, setChip] = useState(false);
  const top = useDockClearance(box, dock, true);
  return (
    <div ref={box} data-testid="box">
      <div data-legend-column="">
        <div data-testid="head">AAPL · 1d · O 331.88 H 338.61 L 326.41 C 337.98 +9.30</div>
        <div data-testid="studies">Moving averages 310.63</div>
      </div>
      {chip && <div data-pane-top-chip="" data-testid="chip">Market closed</div>}
      <div ref={dock} data-testid="dock" style={{ top }}>
        <details><summary>Candle patterns · 965</summary><button type="button">Export JSON</button></details>
      </div>
      <button type="button" onClick={() => setChip(true)}>chip</button>
    </div>
  );
}

test("the dock moves below the OHLC line it would cover, and keeps its own controls", async () => {
  render(<Pane />);
  const box = screen.getByTestId("box");
  place(box, { left: 0, top: 0, width: 996, height: 700 });
  place(screen.getByTestId("dock"), { left: 700, top: 8, width: 288, height: 44 });
  place(screen.getByTestId("head"), { left: 8, top: 6, width: 942, height: 24 });
  place(screen.getByTestId("studies"), { left: 8, top: 32, width: 170, height: 20 });
  // The first observation is delivered after layout — here, the next task.
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  await settle();
  // Below the head line (bottom 30) by the 4px gap; the short study row is left of it.
  assert.equal(screen.getByTestId("dock").style.top, "34px");

  // The dock's disclosure is untouched: it still opens from the keyboard/pointer.
  fireEvent.click(screen.getByText(/Candle patterns/));
  assert.ok(screen.getByRole("button", { name: "Export JSON" }));
});

test("a short legend leaves the dock at the top; a top-right chip pushes it below the chip", async () => {
  render(<Pane />);
  place(screen.getByTestId("box"), { left: 0, top: 0, width: 996, height: 700 });
  place(screen.getByTestId("dock"), { left: 700, top: 8, width: 288, height: 44 });
  place(screen.getByTestId("head"), { left: 8, top: 6, width: 400, height: 24 });
  place(screen.getByTestId("studies"), { left: 8, top: 32, width: 170, height: 20 });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  await settle();
  assert.equal(screen.getByTestId("dock").style.top, "8px");

  fireEvent.click(screen.getByRole("button", { name: "chip" }));
  place(screen.getByTestId("chip"), { left: 880, top: 8, width: 108, height: 18 });
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  await settle();
  assert.equal(screen.getByTestId("dock").style.top, "30px");
});
