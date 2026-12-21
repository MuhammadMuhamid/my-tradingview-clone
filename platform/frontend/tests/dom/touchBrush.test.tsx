/**
 * R25 — the brush on a touch screen, and the phone drawing sheet.
 *
 * Measured on a 390×844 touch viewport (Chromium, hasTouch): arming Brush and
 * dragging a finger across the chart drew NOTHING. The touch path adapts a
 * touch into the mouse handlers' shape, and the freehand branch records a
 * sample only while `buttons === 1` — a field the adapter never set — so the
 * stroke kept its first sample alone and was never committed.
 *
 * And the phone sheet covered the phone nav, Draw tab included, so nothing
 * closed it; it stayed over the left of the plot while the user drew.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart, selectTool } from "./harness/chart";
import { drawingStore } from "@/lib/drawingStore";

const SYMBOL = "SOLUSDT";

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(600));
});
after(() => closeBrowser());

function touch(el: HTMLElement, type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number): void {
  const point = { clientX: x, clientY: y, identifier: 1, target: el };
  const live = type === "touchEnd" ? [] : [point];
  fireEvent[type](el, { touches: live, targetTouches: live, changedTouches: [point], cancelable: true });
}

test("a finger drawn across the chart with Brush armed commits one continuous stroke", async () => {
  const chart = await mountChart();
  await selectTool(chart.container, "Brush");
  const before = drawingStore.get(SYMBOL).length;

  touch(chart.plot, "touchStart", 200, 300);
  for (let i = 1; i <= 24; i += 1) touch(chart.plot, "touchMove", 200 + i * 10, 300 + Math.round(Math.sin(i / 3) * 40));
  touch(chart.plot, "touchEnd", 440, 300);
  await settle();

  const list = drawingStore.get(SYMBOL);
  assert.equal(list.length, before + 1, "the stroke was committed");
  const stroke = list[list.length - 1]!;
  assert.equal(stroke.tool, "brush");
  assert.ok(stroke.points.length > 10, `every move is a sample (got ${stroke.points.length})`);
});

test("on a phone, picking a tool in the Draw sheet closes the sheet and arms the tool", async () => {
  const desktopMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === "(max-width: 767px)", media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  try {
    const chart = await mountChart();
    const draw = chart.container.querySelector<HTMLElement>('button[aria-label="Draw"]');
    assert.ok(draw, "the phone nav has a Draw tab");
    fireEvent.click(draw);
    await settle();
    const sheet = chart.container.querySelector<HTMLElement>('[role="dialog"][aria-label="Drawing tools"]');
    assert.ok(sheet, "Draw opens the sheet");
    assert.ok(!/\binset-y-0\b/.test(sheet.className), "the sheet must stop above the phone nav, not cover it");

    const brush = sheet.querySelector<HTMLElement>('button[aria-label="Brush"]');
    assert.ok(brush, "the sheet offers Brush");
    fireEvent.click(brush);
    await settle();
    assert.equal(chart.container.querySelector('[role="dialog"][aria-label="Drawing tools"]'), null,
      "picking a tool closes the sheet so the stroke has the whole chart");

    // The tool stays armed: a stroke drawn now is a brush.
    const before = drawingStore.get(SYMBOL).length;
    touch(chart.plot, "touchStart", 120, 300);
    for (let i = 1; i <= 8; i += 1) touch(chart.plot, "touchMove", 120 + i * 12, 300 + i * 3);
    touch(chart.plot, "touchEnd", 216, 324);
    await settle();
    assert.equal(drawingStore.get(SYMBOL).length, before + 1, "the armed brush drew after the sheet closed");
  } finally {
    window.matchMedia = desktopMatchMedia;
  }
});
