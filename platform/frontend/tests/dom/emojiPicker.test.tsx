/*
 * R25 D (owner 07:13): the emoji picker, end to end on the chart — search,
 * place, resize from the floating bar, undo/redo the resize, recents.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { clickAt, mountChart } from "./harness/chart";
import { drawingStore } from "@/lib/drawingStore";
import { readRecentGlyphs } from "@/lib/drawings";

const SYMBOL = "SOLUSDT";
beforeEach(() => { resetBrowser(); server.setDefaultCandles(compactSeries(600)); });
after(() => closeBrowser());

test("search → Enter arms the emoji; a click places it; the bar resizes it; undo/redo restore sizes", async () => {
  const chart = await mountChart();
  const opener = chart.container.querySelector<HTMLElement>('button[aria-label="More icons tools"]');
  assert.ok(opener, "the rail's Icon cell");
  fireEvent.click(opener);
  await settle();
  const search = screen.getByRole("searchbox", { name: "Search emoji" });
  // Sections: Markets first, the Unicode groups after it.
  const tabs = within(screen.getByRole("tablist", { name: "Emoji categories" })).getAllByRole("tab");
  assert.ok(tabs.length >= 10, `${tabs.length} categories`);
  assert.equal(tabs[0]!.getAttribute("aria-label"), "Markets");
  fireEvent.change(search, { target: { value: "rocket" } });
  await settle();
  assert.ok(screen.getByRole("button", { name: /^Emoji rocket/ }), "the result is a named button");
  fireEvent.keyDown(search, { key: "Enter" });
  await settle();
  assert.deepEqual(readRecentGlyphs().slice(0, 1), ["\u{1F680}"], "the pick is remembered");

  await clickAt(chart.plot, 400, 300);
  await settle();
  const placed = drawingStore.get(SYMBOL);
  assert.equal(placed.length, 1, "one icon placed");
  assert.equal(placed[0]!.tool, "icon");
  assert.equal(placed[0]!.style.glyph, "\u{1F680}");

  const bar = chart.container.querySelector<HTMLElement>("[data-drawing-style-bar]");
  assert.ok(bar, "the placed icon is selected and shows its bar");
  const size = within(bar).getByRole("button", { name: "Icon size" });
  assert.equal(size.textContent?.trim(), "22", "an icon starts at the 22px it always had");
  assert.equal(within(bar).queryByRole("button", { name: "Line width" }), null, "an emoji has no line width");
  fireEvent.click(size);
  await settle();
  const option = [...document.querySelectorAll<HTMLElement>('[role="listbox"] [aria-selected]')]
    .find((b) => b.textContent?.trim() === "48");
  assert.ok(option, "a 48 size option");
  fireEvent.click(option);
  await settle();
  assert.equal(drawingStore.get(SYMBOL)[0]!.style.fontSize, 48);
  drawingStore.undo(SYMBOL);
  assert.notEqual(drawingStore.get(SYMBOL)[0]?.style.fontSize, 48, "undo restores the old size");
  drawingStore.redo(SYMBOL);
  assert.equal(drawingStore.get(SYMBOL)[0]!.style.fontSize, 48, "redo re-applies it");
});

test("the picker reopens with Recently used first, and a search with no match says so", async () => {
  const chart = await mountChart();
  const opener = chart.container.querySelector<HTMLElement>('button[aria-label="More icons tools"]')!;
  fireEvent.click(opener);
  await settle();
  fireEvent.click(screen.getAllByRole("button", { name: /^Emoji .*\bbull\b/ })[0]!);
  await settle();
  fireEvent.click(opener);
  await settle();
  const tabs = within(screen.getByRole("tablist", { name: "Emoji categories" })).getAllByRole("tab");
  assert.equal(tabs[0]!.getAttribute("aria-label"), "Recently used");
  const search = screen.getByRole("searchbox", { name: "Search emoji" });
  fireEvent.change(search, { target: { value: "zzqx" } });
  await settle();
  assert.ok(screen.getByText(/Nothing matches “zzqx”/));
  fireEvent.keyDown(search, { key: "Escape" });
  await settle();
  assert.equal((search as HTMLInputElement).value, "", "Escape clears the search first");
});
