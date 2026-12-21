/**
 * R23 S4/S5: named layouts as a user actually works with them — against the
 * real chart page, the real layout store and the fixture origin, which applies
 * the backend's revision and name rules (`harness/server.ts`).
 *
 * Each of these failed on the R23 integration head:
 *  - changing the ARRANGEMENT (a second chart, a sync switch) never marked the
 *    layout unsaved, so autosave never wrote it and a reload of another
 *    browser opened the old arrangement;
 *  - "Make a copy…" under a name already in use silently replaced that layout;
 *  - opening another layout inside the 800 ms debounce dropped the last change;
 *  - a failed save left the cloud saying "Saving…";
 *  - a layout saved on another device was overwritten by this browser's stale
 *    arrangement at the next autosave.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { advance, closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { setAutosave } from "../../lib/layouts";
import { AUTOSAVE_DELAY_MS, LIST_RETRY_DELAYS_MS } from "../../lib/useSavedLayouts";

beforeEach(() => {
  resetBrowser();
  server.setCandles("SOLUSDT", "15m", compactSeries(300));
  server.setCandles("BTCUSDT", "4h", compactSeries(300));
});
after(closeBrowser);

const layoutWrites = (id?: string) => server.calls.filter((c) =>
  (c.method === "PATCH" || c.method === "POST") && c.path.startsWith("/api/layouts")
  && !c.path.includes("sync-deployments") && (id === undefined || c.path === `/api/layouts/${id}`));

type Body = { workspace?: { panes?: { presetId?: string }; sync?: Record<string, boolean> }; createOnly?: boolean };

function control(container: HTMLElement, label: string | RegExp): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button[aria-label]")]
    .find((b) => typeof label === "string" ? b.getAttribute("aria-label") === label : label.test(b.getAttribute("aria-label")!));
  assert.ok(found, `no control labelled ${String(label)}`);
  return found;
}

async function choosePreset(container: HTMLElement, name: string): Promise<void> {
  fireEvent.click(control(container, /^Chart layout — /));
  await settle(2);
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
  await settle(4);
}

async function openLayoutMenu(container: HTMLElement): Promise<HTMLElement> {
  fireEvent.click(control(container, "Manage layouts"));
  await settle(2);
  return screen.getByRole("menu", { name: "Saved layouts" });
}

async function menuRow(container: HTMLElement, text: string): Promise<void> {
  const menu = await openLayoutMenu(container);
  const row = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((el) => (el.textContent ?? "").includes(text));
  assert.ok(row, `the layout menu has no "${text}" row`);
  fireEvent.click(row);
  await settle(3);
}

/** Answer the product's prompt with `name`. */
async function answerPrompt(name: string): Promise<void> {
  const dialog = screen.getByRole("dialog");
  const input = dialog.querySelector<HTMLInputElement>("input")!;
  fireEvent.change(input, { target: { value: name } });
  const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => /^(Save|Copy|Create|Rename)$/.test((b.textContent ?? "").trim()));
  assert.ok(confirm, "the prompt has no confirming button");
  fireEvent.click(confirm);
  await settle(8);
}

const saveState = (container: HTMLElement): string =>
  control(container, /^Saved layout — /).getAttribute("aria-label") ?? "";

async function mountOn(id: string, extra: Record<string, unknown> = {}) {
  server.seedLayouts([{ id, name: "Scalp desk", symbol: "SOLUSDT", timeframe: "15m", ...extra }]);
  window.localStorage.setItem("srtrend.currentLayout.v1", id);
  const chart = await mountChart();
  await settle(6);
  return chart;
}

test("S4 — an arrangement change is unsaved, and autosave writes it once after the debounce", async () => {
  setAutosave(true);
  const chart = await mountOn("l1");
  // The first autosave adopts the browser's arrangement into a layout saved
  // before R23 (it carried none); let it land, then measure from a clean slate.
  await advance(AUTOSAVE_DELAY_MS + 200);
  const before = layoutWrites("l1").length;

  await choosePreset(chart.container, "Grid 2 × 2");
  assert.match(saveState(chart.container), /Saving…|Unsaved/, "the arrangement change was not seen as unsaved");
  await advance(AUTOSAVE_DELAY_MS / 4);
  assert.equal(layoutWrites("l1").length, before, "autosave must wait out its debounce");

  await advance(AUTOSAVE_DELAY_MS + 200);
  const writes = layoutWrites("l1").slice(before);
  assert.equal(writes.length, 1, `one change, one write (got ${writes.length})`);
  assert.equal((writes[0]!.body as Body).workspace?.panes?.presetId, "4-grid");
  assert.equal((server.layouts.get("l1")!.workspace as Body["workspace"])?.panes?.presetId, "4-grid");
  assert.match(saveState(chart.container), /Saved$/);

  // Settled: nothing more is written while nothing changes.
  await advance(AUTOSAVE_DELAY_MS * 2);
  assert.equal(layoutWrites("l1").length, before + 1, "autosave kept writing an unchanged layout");
});

test("S4 — autosave off: the change waits, says so, and Save layout writes it", async () => {
  setAutosave(false);
  const chart = await mountOn("l1");
  await choosePreset(chart.container, "Two columns");
  await advance(AUTOSAVE_DELAY_MS + 200);
  assert.equal(layoutWrites("l1").length, 0, "autosave is off: nothing may be written");
  assert.match(saveState(chart.container), /Unsaved changes/);

  fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  await settle(8);
  const writes = layoutWrites("l1");
  assert.equal(writes.length, 1);
  assert.equal((writes[0]!.body as Body).workspace?.panes?.presetId, "2-cols");
  assert.match(saveState(chart.container), /Saved$/);

  // ⌘⇧S / ⌘⌥S are the chart-image keys, not a layout save.
  fireEvent.keyDown(window, { key: "s", ctrlKey: true, shiftKey: true });
  await settle(4);
  assert.equal(layoutWrites("l1").length, 1, "the snapshot chord also saved the layout");
});

test("S4 — a failed autosave says so, and the next save recovers", async () => {
  setAutosave(true);
  const chart = await mountOn("l1");
  await advance(AUTOSAVE_DELAY_MS + 200);
  server.failLayoutWrites = 1;
  await choosePreset(chart.container, "Two rows");
  await advance(AUTOSAVE_DELAY_MS + 300);
  assert.match(saveState(chart.container), /Autosave failing/,
    "a failed save must not keep saying Saving… or Saved");
  assert.notEqual((server.layouts.get("l1")!.workspace as Body["workspace"])?.panes?.presetId, "2-rows");

  // The person saves by hand (or autosave retries on the next change): it lands.
  fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  await settle(8);
  assert.equal((server.layouts.get("l1")!.workspace as Body["workspace"])?.panes?.presetId, "2-rows");
  assert.match(saveState(chart.container), /Saved$/);
});

test("S4 — opening another layout inside the debounce writes the pending change first", async () => {
  setAutosave(true);
  server.seedLayouts([{ id: "l2", name: "Swing desk", symbol: "BTCUSDT", timeframe: "4h" }]);
  const chart = await mountOn("l1");
  await advance(AUTOSAVE_DELAY_MS + 200);

  await choosePreset(chart.container, "Three columns");
  // Straight to the other layout, well inside the 800 ms.
  const menu = await openLayoutMenu(chart.container);
  const swing = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((el) => (el.textContent ?? "").includes("Swing desk"));
  assert.ok(swing);
  fireEvent.click(swing);
  await settle(10);

  assert.equal((server.layouts.get("l1")!.workspace as Body["workspace"])?.panes?.presetId, "3-cols",
    "the change made just before switching was lost");
  assert.equal(window.localStorage.getItem("srtrend.currentLayout.v1"), "l2");
});

test("S4 — autosave off: switching over unsaved changes asks, and Cancel stays", async () => {
  setAutosave(false);
  server.seedLayouts([{ id: "l2", name: "Swing desk", symbol: "BTCUSDT", timeframe: "4h" }]);
  const chart = await mountOn("l1");
  await choosePreset(chart.container, "Two columns");
  const menu = await openLayoutMenu(chart.container);
  fireEvent.click([...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((el) => (el.textContent ?? "").includes("Swing desk"))!);
  await settle(3);
  const dialog = screen.getByRole("dialog");
  assert.match(dialog.textContent ?? "", /unsaved changes/);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await settle(4);
  assert.equal(window.localStorage.getItem("srtrend.currentLayout.v1"), "l1", "Cancel must not switch");
  assert.equal(layoutWrites().length, 0);
});

test("S4 — a copy never overwrites a layout of the same name, and is independent", async () => {
  setAutosave(true);
  server.seedLayouts([{ id: "l9", name: "Other desk", symbol: "BTCUSDT", timeframe: "4h", revision: "7" }]);
  const chart = await mountOn("l1");
  await advance(AUTOSAVE_DELAY_MS + 200);

  await menuRow(chart.container, "Make a copy…");
  await answerPrompt("other DESK");
  assert.match(chart.container.textContent ?? "", /already have a layout named/i);
  assert.equal(server.layouts.get("l9")!.revision, "7", "the copy replaced another layout");
  assert.equal(window.localStorage.getItem("srtrend.currentLayout.v1"), "l1");

  await menuRow(chart.container, "Make a copy…");
  await answerPrompt("Scalp desk 2");
  const copy = [...server.layouts.values()].find((l) => l.name === "Scalp desk 2");
  assert.ok(copy, "no copy was created");
  assert.equal((layoutWrites().find((c) => c.method === "POST")!.body as Body).createOnly, true);
  assert.equal(window.localStorage.getItem("srtrend.currentLayout.v1"), copy.id);

  // Editing the copy writes the copy, never the original.
  const originalRevision = server.layouts.get("l1")!.revision;
  await choosePreset(chart.container, "Grid 2 × 2");
  await advance(AUTOSAVE_DELAY_MS + 300);
  assert.equal((server.layouts.get(copy.id)!.workspace as Body["workspace"])?.panes?.presetId, "4-grid");
  assert.equal(server.layouts.get("l1")!.revision, originalRevision, "editing the copy changed the original");
});

test("S4 — Save layout with no layout yet names and creates one", async () => {
  setAutosave(true);
  const chart = await mountChart();
  await settle(6);
  await menuRow(chart.container, "Save layout");
  await answerPrompt("First desk");
  const created = [...server.layouts.values()].find((l) => l.name === "First desk");
  assert.ok(created, "Save layout with no current layout created nothing");
  assert.match(saveState(chart.container), /First desk, Saved$/);
});

test("S5 — the sync choices are part of the layout, and turning Symbol sync on aligns every chart", async () => {
  setAutosave(true);
  const chart = await mountOn("l1");
  await advance(AUTOSAVE_DELAY_MS + 200);
  await choosePreset(chart.container, "Two columns");
  await advance(AUTOSAVE_DELAY_MS + 200);

  fireEvent.click(control(chart.container, /^Sync across charts/));
  await settle(2);
  const symbolSwitch = screen.getAllByRole("switch").find((el) => (el.textContent ?? "").startsWith("Symbol"));
  assert.ok(symbolSwitch, "the sync menu has no Symbol switch");
  fireEvent.click(symbolSwitch);
  await advance(AUTOSAVE_DELAY_MS + 300);

  const saved = server.layouts.get("l1")!.workspace as Body["workspace"];
  assert.equal(saved?.sync?.symbol, true, "the sync choice was not saved with the layout");
  const panes = (server.layouts.get("l1")!.workspace as { panes: { panes: { symbol: string }[] } }).panes.panes;
  assert.equal(new Set(panes.map((p) => p.symbol)).size, 1, "Symbol sync on left the charts on different instruments");
});

test("S4 — a layout saved on another device is not overwritten by this browser's stale copy", async () => {
  setAutosave(true);
  // This browser last agreed with revision 3 and had nothing unsaved.
  window.localStorage.setItem("srtrend.currentLayoutBase.v1", JSON.stringify({ id: "l1", revision: "3", dirty: false }));
  const other = {
    panes: { version: 2, presetId: "2-rows", activePaneId: "p1", maximizedPaneId: null, panes: [
      { id: "p1", symbol: "SOLUSDT", interval: "15m", chartType: "candles", bars: 300, maLines: [] },
      { id: "p2", symbol: "BTCUSDT", interval: "4h", chartType: "candles", bars: 300, maLines: [] },
    ] },
    studies: {},
    sync: { symbol: false, interval: false, crosshair: true, time: false, dateRange: false },
  };
  const chart = await mountOn("l1", { revision: "5", workspace: other });
  await advance(AUTOSAVE_DELAY_MS + 300);

  assert.match(chart.container.textContent ?? "", /saved on another device/);
  assert.equal(JSON.parse(window.localStorage.getItem("tv.workspace.v2")!).presetId, "2-rows",
    "the other device's arrangement was not put back for this browser");
  assert.equal(layoutWrites("l1").length, 0, "this browser wrote its stale arrangement over the other device's");
  assert.equal(server.layouts.get("l1")!.revision, "5");
});

const OTHER_DEVICE = {
  panes: { version: 2, presetId: "2-rows", activePaneId: "p1", maximizedPaneId: null, panes: [
    { id: "p1", symbol: "SOLUSDT", interval: "15m", chartType: "candles", bars: 300, maLines: [] },
    { id: "p2", symbol: "BTCUSDT", interval: "4h", chartType: "candles", bars: 300, maLines: [] },
  ] },
  studies: {},
  sync: { symbol: false, interval: false, crosshair: true, time: false, dateRange: false },
};

test("S4 review — unsaved work here AND a newer save elsewhere: asked, and nothing is written before the answer", async () => {
  setAutosave(true);
  window.localStorage.setItem("srtrend.currentLayoutBase.v1", JSON.stringify({ id: "l1", revision: "3", dirty: true }));
  const chart = await mountOn("l1", { revision: "5", workspace: OTHER_DEVICE });
  const dialog = screen.getByRole("dialog");
  assert.match(dialog.textContent ?? "", /changed on another device/);
  // The question stays open well past the autosave debounce: nothing may be saved.
  await advance(AUTOSAVE_DELAY_MS * 2);
  assert.equal(layoutWrites("l1").length, 0, "autosave wrote the stale browser while the question was open");
  assert.equal(JSON.parse(window.localStorage.getItem("srtrend.currentLayoutBase.v1")!).revision, "3",
    "the base moved to the new revision before the person answered");
  fireEvent.click(within(dialog).getByRole("button", { name: "Load saved" }));
  await settle(6);
  assert.equal(JSON.parse(window.localStorage.getItem("tv.workspace.v2")!).presetId, "2-rows");
  assert.equal(layoutWrites("l1").length, 0);
  assert.equal(server.layouts.get("l1")!.revision, "5");
  void chart;
});

test("S4 review — no base recorded (first load of this build) and a different arrangement: asked, Keep mine saves", async () => {
  setAutosave(true);
  const chart = await mountOn("l1", { revision: "2", workspace: OTHER_DEVICE });
  const dialog = screen.getByRole("dialog");
  assert.match(dialog.textContent ?? "", /differs from this browser/);
  await advance(AUTOSAVE_DELAY_MS * 2);
  assert.equal(layoutWrites("l1").length, 0);
  fireEvent.click(within(dialog).getByRole("button", { name: "Keep mine" }));
  // The history arriving re-renders the page once, which restarts the debounce.
  for (let k = 0; k < 8 && layoutWrites("l1").length === 0; k += 1) await advance(500);
  const saved = server.layouts.get("l1")!.workspace as Body["workspace"];
  assert.notEqual(saved?.panes?.presetId, "2-rows", "Keep mine must save this browser's arrangement");
  assert.equal(layoutWrites("l1").length, 1);
  void chart;
});

test("S4 review — a rename that meets a save made elsewhere is still applied", async () => {
  setAutosave(false);
  const chart = await mountOn("l1");
  // Another tab renames nothing but saves (revision 1 → 2), same content.
  const row = server.layouts.get("l1")!;
  server.layouts.set("l1", { ...row, revision: "2" });
  await menuRow(chart.container, "Rename…");
  await answerPrompt("Scalp desk renamed");
  await settle(8);
  assert.equal(server.layouts.get("l1")!.name, "Scalp desk renamed", "the rename was dropped after the conflict");
});

test("S4 review — a layout saved before R23 (no Pine, no sync recorded) is not an unsaved change for having none", async () => {
  const { layoutDrifted } = await import("../../lib/useSavedLayouts");
  const base = { symbol: "SOLUSDT", interval: "15m", bars: 300, strategyKey: "sr_trend", params: {}, properties: {} as never,
    movingAverages: [] };
  const old = { ...base, id: "l1", name: "Old", updatedAt: 0,
    workspace: { panes: OTHER_DEVICE.panes, studies: {} } };
  const here = { ...base, workspace: { panes: OTHER_DEVICE.panes, studies: {},
    pine: { p1: [{ key: "i", scriptId: null, name: "x", source: "s", params: {}, visible: true }] }, sync: OTHER_DEVICE.sync } };
  assert.equal(layoutDrifted(old as never, here as never), false);
  const r23 = { ...old, workspace: { ...old.workspace, pine: {}, sync: OTHER_DEVICE.sync } };
  assert.equal(layoutDrifted(r23 as never, here as never), true, "a record that DOES carry Pine compares it");
});

test("R25 — a failed layout list at load is retried: the saved layout is restored, not left Unnamed", async () => {
  // The layout list is down while the page loads (a backend restarting).
  let down = true;
  server.interpose((request) => {
    if (down && request.method === "GET" && request.path.split("?")[0] === "/api/layouts") {
      throw new TypeError("fetch failed");
    }
  });
  try {
    const chart = await mountOn("l1");
    assert.match(saveState(chart.container), /Unnamed/, "nothing is current while the list has not answered");
    assert.match(saveState(chart.container), /Reconnecting…/, "the outage says it is reconnecting, not 'Not saved'");
    down = false;
    await advance(LIST_RETRY_DELAYS_MS[0] + LIST_RETRY_DELAYS_MS[1] + 500);
    await settle(6);
    assert.match(saveState(chart.container), /Scalp desk/, "the retry restores the layout left open");
    assert.equal(window.localStorage.getItem("srtrend.currentLayout.v1"), "l1");
  } finally {
    server.interpose(null);
  }
});

test("R25 — leaving the page inside the autosave debounce sends the change at once", async () => {
  setAutosave(true);
  const chart = await mountOn("l1");
  await advance(AUTOSAVE_DELAY_MS + 200); // the first autosave (layout saved before R23) lands
  const before = layoutWrites("l1").length;
  await choosePreset(chart.container, "Two columns");
  assert.equal(layoutWrites("l1").length, before, "still inside the debounce");
  window.dispatchEvent(new window.Event("pagehide"));
  await settle(4);
  const writes = layoutWrites("l1").slice(before);
  assert.equal(writes.length, 1, "the pending change was sent when the page was left");
  assert.equal((writes[0]!.body as Body).workspace?.panes?.presetId, "2-cols");
});
