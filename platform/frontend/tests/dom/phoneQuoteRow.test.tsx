/**
 * Theme-3 review #1 (regression from R25 workstation group 1): the quote row
 * (Sell/Buy) was dropped by pane WIDTH, so a single full-screen chart on a
 * 390px phone — "small" by width — lost its Sell/Buy. Only a CELL of a
 * multi-chart grid sheds it. (jsdom lays nothing out, so every pane measures
 * as the smallest density: exactly the case that must keep the row when alone.)
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(300));
});
after(closeBrowser);

test("a single chart keeps Sell/Buy on a 390px phone", async () => {
  const desktopMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === "(max-width: 767px)", media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  try {
    const chart = await mountChart();
    await settle(6);
    assert.ok(chart.pane(0).querySelector("[data-chart-trade]"),
      "a single 390px chart must keep its Sell/Buy quote row");
  } finally {
    window.matchMedia = desktopMatchMedia;
    cleanup();
  }

  // (A grid cell's shedding is verified in the browser — jsdom lays nothing
  // out, so its panes keep the size estimated from the preset:
  // EVIDENCE/workstation/51_panes_16.png.)
});
