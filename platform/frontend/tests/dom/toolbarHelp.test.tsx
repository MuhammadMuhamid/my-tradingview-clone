/**
 * WS-01: every chart toolbar control names itself and explains itself, and
 * "?" means Help.
 *
 * - Each control the toolbar layout knows (`data-toolbar-control`) has an
 *   accessible name, a short `data-tooltip` (the 260ms name) and a longer
 *   `data-help` (the shared 1.75s explanation, shown at once on keyboard
 *   focus) — and no native `title`, which a keyboard and a phone cannot reach.
 * - The rail's "?" opens a Help menu holding both Keyboard shortcuts and the
 *   Manual, as "?" does on every other page; Escape closes it and returns
 *   focus to "?".
 * - The trade details' "Open automation" link (`/trading?timeline=<id>`)
 *   opens that automation's Timeline, not the plain list (U-03).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import AutomationsPage from "@/app/trading/page";
import type { Deployment } from "@/lib/types";

beforeEach(() => { resetBrowser(); });
after(closeBrowser);

const nameOf = (el: Element): string =>
  (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();

test("every toolbar control has a name, a short tooltip and a longer help, and no native title", async () => {
  const chart = await mountChart();
  await settle();
  const controls = [...chart.container.querySelectorAll<HTMLElement>("[data-toolbar-control]")];
  assert.ok(controls.length >= 10, `only ${controls.length} toolbar controls rendered`);
  const missing: string[] = [];
  for (const el of controls) {
    const id = el.getAttribute("data-toolbar-control");
    // A wrapper (the ticker cluster, the interval strip) may carry the control's
    // id while its own buttons carry the names; judge the element that does.
    const target = el.matches("button,[role=group]") ? el : el.querySelector<HTMLElement>("button") ?? el;
    if (!nameOf(target)) missing.push(`${id}: no accessible name`);
    if (target.hasAttribute("title")) missing.push(`${id}: native title`);
    const tip = target.closest("[data-tooltip]") ?? target.querySelector("[data-tooltip]");
    const help = target.closest("[data-help]") ?? target.querySelector("[data-help]");
    if (!tip?.getAttribute("data-tooltip")) missing.push(`${id}: no data-tooltip`);
    if (!help?.getAttribute("data-help")) missing.push(`${id}: no data-help`);
  }
  assert.deepEqual(missing, []);
});

test('"?" opens Help: Keyboard shortcuts and the Manual, and Escape returns to it', async () => {
  const chart = await mountChart();
  await settle();
  const help = chart.container.querySelector<HTMLButtonElement>('button[aria-label="Help"][aria-haspopup="menu"]');
  assert.ok(help, "the rail has no Help button");
  assert.ok(help.getAttribute("data-tooltip") && help.getAttribute("data-help"));
  assert.equal(help.getAttribute("aria-expanded"), "false");

  fireEvent.click(help);
  await settle();
  const menu = chart.container.querySelector<HTMLElement>('[role="menu"][aria-label="Help"]');
  assert.ok(menu, "Help opened no menu");
  assert.equal(help.getAttribute("aria-expanded"), "true");
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  assert.deepEqual(items.map((i) => i.textContent?.trim()), ["Keyboard shortcuts", "Manual"]);
  assert.equal(items[1]!.getAttribute("href"), "/getting-started", "Manual must open the Manual page");
  assert.equal(document.activeElement, items[0], "the first item takes focus");

  fireEvent.keyDown(window, { key: "Escape" });
  await settle();
  assert.equal(chart.container.querySelector('[role="menu"][aria-label="Help"]'), null);
  assert.equal(document.activeElement, help, "Escape returns focus to Help");

  fireEvent.click(help);
  await settle();
  fireEvent.click(chart.container.querySelector<HTMLElement>('[role="menu"][aria-label="Help"] [role="menuitem"]')!);
  await settle();
  assert.equal(chart.container.querySelector('[role="menu"][aria-label="Help"]'), null);
  assert.ok(document.body.textContent?.includes("Keyboard shortcuts"), "Keyboard shortcuts did not open");
});

test('"Open automation" lands on that automation with its Timeline open', async () => {
  const dep = {
    id: "d1", strategyId: 1, configId: null, symbol: "SOLUSDT", timeframe: "15m", params: {},
    status: "paused", delivery: "paper", webhookUrl: null, botUuid: null, buyQuoteQty: 100,
    runtimeState: { position: "flat", entryPrice: null }, lastBarTime: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  } as Deployment;
  server.routes.set("GET /api/deployments", () => [dep, { ...dep, id: "d2", symbol: "BTCUSDT" }]);
  server.routes.set("/api/alerts", () => []);
  const before = window.location.href;
  window.history.replaceState(null, "", "/trading?timeline=d2");
  try {
    render(<AutomationsPage />);
    await settle(6);
    const toggles = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .filter((b) => /^(Hide )?timeline$/i.test(b.textContent ?? ""));
    assert.deepEqual(toggles.map((b) => b.textContent), ["Timeline", "Hide timeline"],
      "the linked automation's (d2, the second row) Timeline is not the one open");
  } finally {
    window.history.replaceState(null, "", before);
  }
});
