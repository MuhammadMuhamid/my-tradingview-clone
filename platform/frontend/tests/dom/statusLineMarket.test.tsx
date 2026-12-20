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

// ── R23 S2: Last day change on a feed with no 24h open; Cancel never persists ──

import { fireEvent, screen } from "@testing-library/react";
import { createWorkspace, saveWorkspace } from "@/lib/workspace";
import { idFor } from "./harness/market";

async function settingsTab(container: HTMLElement, tab: string): Promise<void> {
  const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.getAttribute("aria-label") === "Chart settings")!;
  fireEvent.click(trigger);
  await settle();
  fireEvent.click(screen.getByRole("tab", { name: tab }));
  await settle();
}

test("a venue with no 24h open shows the 1D change on its defined basis (previous UTC day's close)", async () => {
  saveWorkspace(createWorkspace({ symbol: idFor("COINBASE", "BTC", "USD"), interval: "1h" }));
  server.setDefaultCandles(compactSeries(120, { intervalMs: 3_600_000 }));
  const chart = await mountChart();
  await settle(6);
  assert.equal(chart.pane().querySelector("[data-day-change]"), null, "off by default");
  await settingsTab(chart.container, "Status line");
  fireEvent.click(screen.getByRole("checkbox", { name: "Last day change values" }));
  await settle(3);
  const row = chart.pane().querySelector<HTMLElement>("[data-day-change]");
  assert.ok(row, "the row appears");
  assert.equal(row.getAttribute("data-day-change"), "1D");
  assert.match(row.textContent ?? "", /^1D [+−]\d/);
  assert.match(row.title, /previous UTC day's last close/);

  // Cancel undoes the visit: the row goes away again and nothing was kept.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await settle(3);
  assert.equal(chart.pane().querySelector("[data-day-change]"), null, "Cancel restored the entry state");
  await settingsTab(chart.container, "Status line");
  assert.equal((screen.getByRole("checkbox", { name: "Last day change values" }) as HTMLInputElement).checked, false,
    "a cancelled edit is not what the dialog reopens with");
});
