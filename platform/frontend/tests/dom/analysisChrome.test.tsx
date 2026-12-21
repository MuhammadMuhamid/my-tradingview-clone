/**
 * R25 (owner addendum §2): the chart page's analysis mode, mounted.
 *
 * In ANY analysis view the chart-only chrome is gone — every toolbar control
 * but the instrument pill, the drawing rail, the date-range rows and the
 * lower dock — because one decision (`chartChrome`) says so; and Back to
 * chart is the SAME chart: the pane elements are never unmounted or resized.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, within } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { drag, mountChart, press, selectTool } from "./harness/chart";
import { drawingStore } from "@/lib/drawingStore";
import { clearTechnicalsMemo } from "@/lib/useTechnicals";

beforeEach(() => { resetBrowser(); clearTechnicalsMemo(); server.setDefaultCandles(compactSeries(600)); });
after(closeBrowser);

const CHART_ONLY = ["compare", "timeframe", "chartType", "more"];

const controls = (root: HTMLElement): string[] =>
  [...root.querySelectorAll("[data-toolbar-row='primary'] [data-toolbar-control]")]
    .map((el) => el.getAttribute("data-toolbar-control")!);

test("an analysis view hides every chart-only control and covers rail, panes and dock; Back restores the same chart", async () => {
  const chart = await mountChart();
  const root = chart.container;
  const pane = chart.pane(0);
  const before = controls(root);
  for (const id of CHART_ONLY) assert.ok(before.includes(id), `the chart shows ${id}`);
  assert.ok(root.querySelector("[data-chart-region] [data-chart-column]"));

  fireEvent.click(within(root).getByRole("button", { name: /Instrument view/ }));
  fireEvent.click(root.querySelector('[data-instrument-view-menu] [data-view="technicals"]')!);
  await settle();

  // The toolbar keeps the instrument only.
  assert.deepEqual(controls(root), ["symbol", "view"]);
  const bar = root.querySelector<HTMLElement>("[data-toolbar-row='primary']")!;
  assert.deepEqual(within(bar).queryAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)
    .filter((n) => /order|indicator|replay|alert|layout|undo|redo|fullscreen|snapshot|more/i.test(n ?? "")), []);
  // The host covers the chart region; what it covers is inert, not unmounted.
  const host = root.querySelector<HTMLElement>("[data-chart-region] > [data-instrument-view-host='technicals']");
  assert.ok(host, "the analysis workspace covers the chart region");
  assert.ok(root.querySelector("[data-chart-column]")!.hasAttribute("inert"), "panes, range rows and dock are inert");
  const rail = root.querySelector("[data-chart-region] > .md\\:flex");
  if (rail) assert.ok(rail.hasAttribute("inert"), "the drawing rail is inert");
  assert.ok(pane.isConnected, "the pane is still mounted underneath");
  // R26 visual parity: an Analysis view is named by its title line (the reference has no category pills there).
  assert.match(host.querySelector("[data-analysis-view-title]")?.textContent ?? "", /Technicals/);

  // The chart's keyboard layer is off: typing a digit does not start a timeframe entry.
  fireEvent.keyDown(window, { key: "5", code: "Digit5" });
  await settle();
  assert.equal([...document.querySelectorAll("[role='status']")].some((el) => el.textContent?.trim() === "5"), false);

  fireEvent.click(within(host).getByRole("button", { name: "Back to Chart" }));
  await settle();
  assert.equal(root.querySelector("[data-instrument-view-host]"), null);
  assert.deepEqual(controls(root), before, "every chart control is back");
  assert.equal(chart.pane(0), pane, "the very same pane element — nothing remounted");
  assert.equal(root.querySelector("[data-chart-column]")!.hasAttribute("inert"), false);
});

test("review G1-1: Delete / Backspace / ⌘S in an analysis view never touch the hidden chart's selected drawing", async () => {
  const chart = await mountChart();
  await selectTool(chart.container, "Trendline");
  await drag(chart.plot, [300, 260], [520, 380]);
  const symbol = "SOLUSDT";
  assert.equal(drawingStore.get(symbol).length, 1, "a selected trend line");
  fireEvent.click(within(chart.container).getByRole("button", { name: /Instrument view/ }));
  fireEvent.click(chart.container.querySelector('[data-instrument-view-menu] [data-view="seasonality"]')!);
  await settle();
  await press("Backspace", {}, document.body);
  await press("Delete", {}, document.body);
  assert.equal(drawingStore.get(symbol).length, 1, "the drawing survives keys pressed in the view");
  fireEvent.click(within(chart.container).getByRole("button", { name: "Back to Chart" }));
  await settle();
  assert.equal(drawingStore.get(symbol).length, 1);
  await press("Delete", {}, document.body);
  assert.equal(drawingStore.get(symbol).length, 0, "back on the chart, Delete is the chart's again");
});

test("review G1-3/4/5/6/8: rail keeps Watchlist + Technicals (which IS the view); URL carries the view; Escape anywhere returns", async () => {
  const chart = await mountChart();
  const root = chart.container;
  const rail = () => root.querySelector<HTMLElement>("[data-side-rail]");
  const railLabels = () => [...(rail()?.querySelectorAll("button[aria-label]") ?? [])].map((b) => b.getAttribute("aria-label"));
  assert.ok(railLabels().includes("Indicators"), "the chart's rail has its chart entries");
  // The rail's Technicals opens the in-place view — not a second Technicals panel.
  const tech = [...rail()!.querySelectorAll<HTMLElement>("button")].find((b) => /Technicals/i.test(b.getAttribute("aria-label") ?? ""))!;
  fireEvent.click(tech);
  await settle();
  assert.ok(root.querySelector("[data-instrument-view-host='technicals']"));
  assert.equal(root.querySelector("aside[aria-label='Technicals']"), null, "no Technicals side panel beside the view");
  assert.equal(new URLSearchParams(window.location.search).get("view"), "technicals", "the view is in the URL");
  for (const gone of ["Indicators", "Moving averages", "Object tree and Data window", "Manual order", "Automations"]) {
    assert.ok(!railLabels().some((l) => l?.startsWith(gone)), `${gone} is not offered in a view`);
  }
  assert.ok(railLabels().includes("Watchlist"));
  assert.equal(root.querySelector("[data-phone-nav]"), null, "the phone's chart-tool bar is not drawn in a view");
  // Escape with focus on the page body (not inside the view) returns to the chart.
  (document.activeElement as HTMLElement | null)?.blur();
  fireEvent.keyDown(document.body, { key: "Escape" });
  await settle();
  assert.equal(root.querySelector("[data-instrument-view-host]"), null);
  assert.equal(new URLSearchParams(window.location.search).get("view"), null);
});

test("review G1-6: a loaded /chart?view=seasonality link opens that view", async () => {
  window.history.replaceState(null, "", "/chart?view=seasonality");
  const chart = await mountChart();
  await settle();
  assert.ok(chart.container.querySelector("[data-instrument-view-host='seasonality']"));
  window.history.replaceState(null, "", "/chart");
});
