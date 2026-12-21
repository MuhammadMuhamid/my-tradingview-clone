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
import { closeBrowser, resetBrowser, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { clearTechnicalsMemo } from "@/lib/useTechnicals";

beforeEach(() => { resetBrowser(); clearTechnicalsMemo(); });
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
  assert.ok(within(host).getByRole("tablist", { name: /Views of/ }));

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
