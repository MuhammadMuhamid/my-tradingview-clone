/*
 * R23 S3 / D7: "Search tool or function" and the shortcut sheet, on the real
 * workspace. One registry: the rail's tools (with their glyphs and caps), the
 * study catalogue, the keyboard table and the product's pages. Grouped
 * results with one heading per group, partial and alias matching, the
 * keyboard (arrows / Enter / Escape), favourites shared with the rail and
 * kept per account, an action that acts on the active pane — and nothing
 * fires while typing in the search field itself.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, resetBrowser, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { DRAWING_FAVOURITES_KEY } from "@/lib/drawingFavourites";

beforeEach(() => { resetBrowser(); });
after(() => closeBrowser());

const palette = () => screen.getByRole("dialog", { name: "Search tool or function" });
const field = () => within(palette()).getByRole("combobox", { name: "Search tool or function" });
const headings = () => [...palette().querySelectorAll<HTMLElement>('[role="group"]')].map((g) => g.getAttribute("aria-label"));
const options = () => [...palette().querySelectorAll<HTMLElement>('[role="option"]')];
const selected = () => options().find((o) => o.getAttribute("aria-selected") === "true");

async function openPalette(container: HTMLElement): Promise<HTMLElement> {
  const button = container.querySelector<HTMLElement>('button[aria-label="Search tool or function"]');
  assert.ok(button, "the toolbar has no function-search button");
  button.focus();
  fireEvent.click(button);
  await settle(2);
  return button;
}

async function type(text: string): Promise<void> {
  fireEvent.change(field(), { target: { value: text } });
  await settle();
}

test("grouped results, each heading once; partial words, aliases, icons and real caps", async () => {
  const chart = await mountChart();
  await openPalette(chart.container);
  await type("r");
  const groups = headings();
  assert.equal(new Set(groups).size, groups.length, `a heading repeats: ${JSON.stringify(groups)}`);
  await type("horiz ray");
  assert.equal(selected()?.textContent?.replace(/\s+/g, " ").trim().startsWith("Horizontal ray"), true,
    "two partial words find the tool");
  await type("crosshair");
  assert.ok(options().some((o) => o.getAttribute("data-command") === "drawing:cursor"), "an alias finds the Cross cursor");
  await type("horizontal line");
  const row = options().find((o) => o.getAttribute("data-command") === "drawing:hline")!;
  assert.ok(row.querySelector("[data-command-icon] svg path, [data-command-icon] svg line, [data-command-icon] svg circle"),
    "the rail's own glyph is drawn");
  assert.match(row.querySelector("kbd")?.textContent ?? "", /H$/, "the keyboard table's cap for Horizontal line");
  await type("zzzz-nothing");
  assert.match(within(palette()).getByRole("status").textContent ?? "", /No tool or function matches/);
});

test("keyboard: arrows move, Enter runs the chosen tool on the chart, Escape closes and returns focus", async () => {
  const chart = await mountChart();
  const opener = await openPalette(chart.container);
  await type("ray");
  const first = selected()!.getAttribute("data-command");
  fireEvent.keyDown(field(), { key: "ArrowDown" });
  await settle();
  const second = selected()!.getAttribute("data-command");
  assert.notEqual(second, first, "ArrowDown moved the cursor");
  fireEvent.keyDown(field(), { key: "ArrowUp" });
  await settle();
  assert.equal(selected()!.getAttribute("data-command"), first);
  assert.equal(first, "drawing:ray");
  fireEvent.keyDown(field(), { key: "Enter" });
  await settle(2);
  assert.equal(screen.queryByRole("dialog", { name: "Search tool or function" }), null, "Enter closes it");
  const rail = chart.container.querySelector<HTMLElement>('[data-drawing-rail="true"]')!;
  assert.ok(rail.querySelector('[aria-pressed="true"][aria-label^="Ray"], [data-active="true"][aria-label^="Ray"]'),
    `the Ray tool is armed on the chart: ${[...rail.querySelectorAll("[aria-pressed='true']")].map((b) => b.getAttribute("aria-label")).join(", ")}`);

  await openPalette(chart.container);
  // Typing in the field never fires a chart shortcut (Alt+T is the trendline chord).
  fireEvent.keyDown(field(), { key: "t", altKey: true });
  await settle();
  assert.ok(palette(), "still open");
  fireEvent.keyDown(palette(), { key: "Escape" });
  await settle(2);
  assert.equal(screen.queryByRole("dialog", { name: "Search tool or function" }), null);
  assert.equal(document.activeElement, opener, "focus returns to what opened it");
});

test("a drawing star is the rail's favourite (one list, kept in the account's own storage)", async () => {
  const chart = await mountChart();
  await openPalette(chart.container);
  await type("trend angle");
  const row = options().find((o) => o.getAttribute("data-command") === "drawing:trendAngle")!;
  fireEvent.click(within(row).getByRole("button", { name: "Add Trend angle to favourites" }));
  await settle(2);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(DRAWING_FAVOURITES_KEY) ?? "[]"), ["trendAngle"]);
  assert.ok(document.querySelector('[data-drawing-favourites="true"] button[aria-label="Trend angle"]'),
    "the rail's favourites bar shows the tool starred in the search");
  // Reopened with no query: Favourites lead.
  fireEvent.keyDown(palette(), { key: "Escape" });
  await settle(2);
  await openPalette(chart.container);
  assert.equal(headings()[0], "Favourites");
  assert.equal(options()[0]!.getAttribute("data-command"), "drawing:trendAngle");
});

test("unavailable actions are not offered; pages and workspace panels are", async () => {
  const chart = await mountChart();
  await openPalette(chart.container);
  await type("step forward");
  assert.equal(options().some((o) => o.getAttribute("data-command") === "action:replay-step-forward"), false,
    "a Replay step is not offered with no Replay running");
  await type("duplicate the selected");
  assert.equal(options().some((o) => o.getAttribute("data-command") === "action:clone"), false,
    "no drawing is selected");
  await type("screener");
  assert.ok(options().some((o) => o.getAttribute("data-command") === "navigate:/screener"));
  await type("object tree");
  const objects = options().find((o) => o.getAttribute("data-command") === "action:object-tree")!;
  fireEvent.click(objects);
  await settle(3);
  assert.equal(document.querySelector('button[aria-label="Object tree and Data window"]')?.getAttribute("aria-pressed"),
    "true", "the right rail's Object tree is the open panel");
});

test("D7: the shortcut sheet is searchable, grouped and collapsible, and lists only working keys", async () => {
  const chart = await mountChart();
  await openPalette(chart.container);
  await type("keyboard shortcuts");
  fireEvent.keyDown(field(), { key: "Enter" });
  await settle(3);
  const sheet = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  const groups = () => [...sheet.querySelectorAll<HTMLElement>("[data-shortcut-group]")].map((g) => g.getAttribute("data-shortcut-group"));
  assert.ok(groups().includes("Chart") && groups().includes("Drawing tools"));
  const toggle = within(sheet).getByRole("button", { name: /^Drawing tools/ });
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  fireEvent.click(toggle);
  await settle();
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(sheet.querySelector('[data-shortcut-row="Trendline"]'), null, "a collapsed group hides its rows");
  fireEvent.change(within(sheet).getByRole("searchbox", { name: "Search shortcuts" }), { target: { value: "trend" } });
  await settle();
  assert.ok(sheet.querySelector('[data-shortcut-row="Trendline"]'), "a search opens the group with a match");
  assert.equal(sheet.querySelector('[data-shortcut-row="Undo"]'), null, "and hides rows that do not match");
  assert.equal(sheet.querySelector('[data-shortcut-row="Object tree and data window"]'), null,
    "a chordless action is not listed as a shortcut");
});
