/*
 * R23 D6 / V4 — the chart workspace dock, on the rendered workstation.
 *
 *  - Discoverable: a collapsed panel is one compact dock row naming its views,
 *    so the tester and editor are reachable without the ⇧⌥P chord or the
 *    account menu. Opening a view from it opens THAT view.
 *  - Collapse / expand / maximize / resize keep bounds and restore.
 *  - Unsaved work: the Pine editor stays mounted while another view is shown
 *    or the dock is collapsed, its tab is marked, and opening another script
 *    over unsaved work asks first. Nothing runs or is saved on its own.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";

const OTHER = "77777777-7777-4777-8777-777777777777";
const OTHER_SOURCE = '//@version=5\nindicator("Other")\nplot(open)';

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(600));
  server.routes.set("GET /api/pine", () => [{ id: OTHER, name: "Other", source: OTHER_SOURCE, kind: "indicator", owned: true,
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", revision: "1" }]);
  server.routes.set(`GET /api/pine/${OTHER}`, () => ({ id: OTHER, name: "Other", source: OTHER_SOURCE, kind: "indicator",
    owned: true, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", revision: "1" }));
});
after(closeBrowser);

// R25 owner review C4: a closed dock draws NO launcher on the chart; the ways in are ⋯ / product menu / palette / ⇧⌥P.
const launcher = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="toolbar"][aria-label="Chart workspace dock"], [data-dock-handle-phone]');
const workstationRow = async (): Promise<HTMLElement> => {
  fireEvent.click(screen.getByRole("button", { name: "More controls" }));
  await settle();
  const row = document.querySelector<HTMLElement>("[data-workstation-row]");
  assert.ok(row, "the ⋯ menu carries no workstation row");
  return row;
};
/** Open the closed dock from ⋯ and show `view` (clicking the shown tab would close it again). */
const openView = async (view: string): Promise<void> => {
  fireEvent.click(await workstationRow());
  await settle(3);
  if (selectedTab() !== view) fireEvent.click(screen.getByRole("tab", { name: view }));
  await settle(3);
};
const strip = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="tablist"][aria-label="Bottom workstation"]');
// R25: the open strip's tabs carry the same full / one-word labels as the dock bar (phones show the short one).
const selectedTab = (): string => {
  const tab = strip()?.querySelector('[role="tab"][aria-selected="true"]');
  return ((tab?.querySelector("[data-tab-full]") ?? tab)?.textContent ?? "").trim();
};
const source = (): HTMLTextAreaElement => screen.getByRole("textbox", { name: /^Script source/ }) as HTMLTextAreaElement;
/** Pine requests that EXECUTE or WRITE (not the as-you-type compile or reads). */
const pineActions = () => server.calls.filter((c) => c.path.startsWith("/api/pine") && c.method !== "GET"
  && !c.path.startsWith("/api/pine/compile"));

test("R25 C4: a closed dock draws no launcher; ⋯ opens it, and reopening restores the view that was open", async () => {
  await mountChart();
  await settle();
  assert.equal(launcher(), null, "the closed dock still draws a launcher on the chart");
  assert.equal(strip(), null, "collapsed: no tab strip and no view body");
  assert.equal(document.querySelector("[data-dock]")?.getAttribute("data-dock"), "collapsed");

  await openView("Strategy Tester");
  assert.equal(selectedTab(), "Strategy Tester");
  assert.equal(launcher(), null);

  fireEvent.click(screen.getByRole("button", { name: "Minimize panel" }));
  await settle();
  assert.equal(strip(), null, "minimizing closes it");
  assert.equal(launcher(), null, "minimizing leaves nothing on the chart");
  fireEvent.click(await workstationRow());
  await settle(3);
  assert.equal(selectedTab(), "Strategy Tester", "reopening restores the view that was open");
});

test("R25 owner 0713 #3: the ⋯ workstation row's subtitle wraps within the row instead of truncating", async () => {
  await mountChart();
  await settle();
  const sub = (await workstationRow()).querySelector<HTMLElement>("[data-workstation-row-sub]");
  assert.ok(sub, "the row carries its subtitle");
  assert.equal(sub.textContent, "Positions · Strategy Tester · Pine Editor");
  assert.ok(!sub.classList.contains("truncate"), "the subtitle is not cut to one line with an ellipsis");
  assert.ok(sub.classList.contains("line-clamp-2"), "it may take a second line within the row");
});

test("maximize restores the previous height; the resize handle keeps its bounds from the keyboard", async () => {
  await mountChart();
  await settle();
  await openView("Strategy Tester");
  const handle = screen.getByRole("separator", { name: "Resize the bottom panel" });
  const before = Number(handle.getAttribute("aria-valuenow"));
  fireEvent.click(screen.getByRole("button", { name: "Maximize panel" }));
  await settle();
  assert.ok(Number(handle.getAttribute("aria-valuenow")) > before, "maximize grows the panel");
  fireEvent.click(screen.getByRole("button", { name: "Restore panel" }));
  await settle();
  assert.equal(Number(handle.getAttribute("aria-valuenow")), before, "restore returns to the height it had");
  for (let i = 0; i < 40; i++) fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
  await settle();
  assert.equal(Number(handle.getAttribute("aria-valuenow")), Number(handle.getAttribute("aria-valuemin")),
    "the panel never shrinks below its minimum");
});

test("unsaved editor work survives switching views and collapsing, is marked, and is not run or saved on its own", async () => {
  await mountChart();
  await settle();
  await openView("Pine Editor");
  await settle(2);
  const edited = `${source().value}\n// my unsaved note`;
  fireEvent.change(source(), { target: { value: edited } });
  await settle(4);
  assert.ok(document.querySelector("[data-pine-unsaved]"), "the editor says its work is unsaved");

  fireEvent.click(screen.getByRole("tab", { name: /Strategy Tester/ }));
  await settle(3);
  assert.equal(selectedTab(), "Strategy Tester");
  assert.ok(strip()!.querySelector('[role="tab"] span[title="Unsaved changes"]'), "the editor's tab is marked while away from it");

  fireEvent.click(screen.getByRole("button", { name: "Minimize panel" }));
  await settle();
  const row = await workstationRow();
  assert.match(row.getAttribute("aria-label") ?? "", /unsaved editor changes/, "the ⋯ workstation row says so too");
  fireEvent.click(row);
  await settle(3);
  fireEvent.click(screen.getByRole("tab", { name: "Pine Editor" }));
  await settle(3);
  assert.equal(source().value, edited, "the unsaved source is still in the editor");
  assert.deepEqual(pineActions().map((c) => `${c.method} ${c.path}`), [], "nothing was run or saved by switching views");
});

test("opening another script over unsaved work asks first; declining keeps the work", async () => {
  await mountChart();
  await settle();
  await openView("Pine Editor");
  await settle(2);
  const edited = `${source().value}\n// keep me`;
  fireEvent.change(source(), { target: { value: edited } });
  await settle(3);

  fireEvent.change(screen.getByRole("combobox", { name: "Saved Pine script" }), { target: { value: OTHER } });
  await settle(3);
  const dialog = screen.getByRole("dialog");
  assert.match(dialog.textContent ?? "", /Discard unsaved changes/);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await settle(3);
  assert.equal(source().value, edited, "declining keeps the unsaved source");

  fireEvent.change(screen.getByRole("combobox", { name: "Saved Pine script" }), { target: { value: OTHER } });
  await settle(3);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard changes" }));
  await settle(4);
  assert.equal(source().value, OTHER_SOURCE, "confirming opens the other script");
  assert.equal(document.querySelector("[data-pine-unsaved]"), null, "an opened script is not unsaved");
});

test("review M: leaving the chart inside the app keeps unsaved editor work as a draft, offered back as unsaved", async () => {
  await mountChart();
  await settle();
  await openView("Pine Editor");
  await settle(2);
  const edited = `${source().value}\n// survives navigation`;
  fireEvent.change(source(), { target: { value: edited } });
  await settle(3);
  cleanup();                 // the route changes: the editor unmounts without a page unload

  await mountChart();
  await settle(4);
  // The panel reopens as the user left it (open, on the editor).
  assert.equal(selectedTab(), "Pine Editor");
  assert.equal(source().value, edited, "the draft is back in the editor");
  assert.ok(document.querySelector("[data-pine-unsaved]"), "and still marked unsaved — it was never saved");
  assert.deepEqual(pineActions().map((c) => `${c.method} ${c.path}`), [], "nothing was saved or run");
});

test("review M: renaming is unsaved work too; an opened, unedited script is not", async () => {
  await mountChart();
  await settle();
  await openView("Pine Editor");
  await settle(2);
  assert.equal(document.querySelector("[data-pine-unsaved]"), null, "the starter script, untouched, is not unsaved");
  fireEvent.change(screen.getByRole("textbox", { name: "Script name" }), { target: { value: "Renamed" } });
  await settle(2);
  assert.ok(document.querySelector("[data-pine-unsaved]"), "a new name is not saved yet");
  fireEvent.change(screen.getByRole("textbox", { name: "Script name" }), { target: { value: "My Strategy" } });
  await settle(2);
  assert.equal(document.querySelector("[data-pine-unsaved]"), null, "back to what was opened");
});
