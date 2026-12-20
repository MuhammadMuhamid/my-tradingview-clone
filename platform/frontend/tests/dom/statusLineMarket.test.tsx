/*
 * R23 S2: the status line's market mark comes from the pane's real feed, not
 * from the instrument type alone. It used to draw only a green "open" dot for
 * 24/7 crypto and nothing at all otherwise — so a chart whose newest bar was
 * hours old still showed "Market open".
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";

beforeEach(() => { resetBrowser(); });
after(() => closeBrowser());

const mark = (root: HTMLElement) => root.querySelector<HTMLElement>("[data-market-status]");

test("a current 24/7 feed reads open; a tail hours old reads delayed, with the reason", async () => {
  server.setDefaultCandles(compactSeries(120, { intervalMs: 15 * 60_000 }));
  let chart = await mountChart();
  await settle(6);
  assert.equal(mark(chart.pane())?.getAttribute("data-market-status"), "open");
  assert.equal(mark(chart.pane())?.title, "Market open");
  chart.container.remove();
  resetBrowser();

  server.setDefaultCandles(compactSeries(120, { intervalMs: 15 * 60_000, endMs: Date.now() - 6 * 3_600_000 }));
  chart = await mountChart();
  await settle(6);
  assert.equal(mark(chart.pane())?.getAttribute("data-market-status"), "delayed",
    "the newest bar is six hours old: not 'Market open'");
  assert.match(mark(chart.pane())!.title, /^Data delayed/);
});
