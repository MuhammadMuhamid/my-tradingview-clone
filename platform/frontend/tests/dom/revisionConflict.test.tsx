/**
 * MCP-03 review F1: a stale page must not silently undo a change made
 * elsewhere — by another tab or by a connected application (Claude Code,
 * Codex) through the MCP server.
 *
 * ── The defect ─────────────────────────────────────────────────────────────
 *
 * The watchlist panel and the layout save sent the whole list / layout from
 * the copy the page had loaded, with no precondition. The reviewer's probe:
 * the AI adds ETH to "Main" (revision 2); the person, with the panel open,
 * removes another row; the browser PATCH carries the stale symbols and the
 * server answers 200 — ETH is gone, and nothing on screen says so.
 *
 * Now every save names the revision the page holds. The fixture origin applies
 * the backend's rule (a stale revision is a 409 carrying the current copy;
 * every save moves the revision on), so what is asserted here is the page's
 * real reaction: it reloads, keeps the other change, and says
 * "changed elsewhere; reloaded".
 *
 * Run with the source fix reverse-applied, the stale save carries no revision,
 * the fixture applies it, and the "the other change survives" assertions fail.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { chooseMenuItem, menuItems, mountChart } from "./harness/chart";
import { CANONICAL } from "./harness/market";
import { setAutosave } from "../../lib/layouts";

const SOL = CANONICAL.SOLUSDT!;
const BTC = CANONICAL.BTCUSDT!;
const ETH = CANONICAL.ETHUSDT!;
const DOGE = CANONICAL.DOGEUSDT!;

beforeEach(() => {
  resetBrowser();
  server.setCandles("SOLUSDT", "15m", compactSeries(300));
});
after(closeBrowser);

const patchesTo = (fragment: string) =>
  server.calls.filter((c) => c.method === "PATCH" && c.path.includes(fragment));

function removeControl(container: HTMLElement, symbol: string, ticker: string): HTMLButtonElement {
  const row = container.querySelector<HTMLElement>(`[data-watchlist-row="${symbol}"]`);
  assert.ok(row, `the watchlist has no row for ${ticker}`);
  const button = [...row.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.getAttribute("aria-label") === `Remove ${ticker} from this list`);
  assert.ok(button, `the ${ticker} row has no remove control`);
  return button;
}

test("F1 watchlist — each save names the revision it was read at, and the next one the revision it got back", async () => {
  const list = server.seedWatchlist([SOL, BTC, ETH]);
  const chart = await mountChart();
  await settle();

  fireEvent.click(removeControl(chart.container, ETH, "ETHUSDT"));
  await settle(4);
  fireEvent.click(removeControl(chart.container, BTC, "BTCUSDT"));
  await settle(4);

  const sent = patchesTo(`/api/watchlists/${list.id}`).map((c) => (c.body as { baseRevision?: string }).baseRevision);
  assert.deepEqual(sent, ["1", "2"], "saves must chain the revision the server returned");
  assert.deepEqual(server.watchlists.get(list.id)!.symbols, [SOL]);
  assert.equal(server.watchlists.get(list.id)!.revision, "3");
  assert.doesNotMatch(chart.container.textContent ?? "", /changed elsewhere/);
});

test("F1 watchlist — a change made elsewhere survives a stale edit; the panel reloads and says so", async () => {
  const list = server.seedWatchlist([SOL, BTC, ETH]);
  const chart = await mountChart();
  await settle();

  // A connected application adds DOGE after this page read the list (revision 1 → 2).
  const row = server.watchlists.get(list.id)!;
  server.watchlists.set(list.id, { ...row, symbols: [...row.symbols, DOGE], revision: "2" });

  // The person, on the page they loaded earlier, removes ETH.
  fireEvent.click(removeControl(chart.container, ETH, "ETHUSDT"));
  await settle(6);

  const writes = patchesTo(`/api/watchlists/${list.id}`);
  assert.equal(writes.length, 1);
  assert.equal((writes[0]!.body as { baseRevision?: string }).baseRevision, "1",
    "the save did not name the revision the page held");
  const stored = server.watchlists.get(list.id)!;
  assert.ok(stored.symbols.includes(DOGE), "the stale save silently erased the other change (DOGE)");
  assert.deepEqual(stored.symbols, [SOL, BTC, ETH, DOGE], "a refused save must change nothing");
  assert.match(chart.container.textContent ?? "", /This list changed elsewhere; reloaded\./,
    "the person was not told why their edit did not apply");
  assert.ok(chart.container.querySelector(`[data-watchlist-row="${DOGE}"]`),
    "the panel did not reload the current list");

  // Made again on the reloaded list, the edit goes through at the current revision.
  fireEvent.click(removeControl(chart.container, ETH, "ETHUSDT"));
  await settle(6);
  const retry = patchesTo(`/api/watchlists/${list.id}`).at(-1)!;
  assert.equal((retry.body as { baseRevision?: string }).baseRevision, "2");
  assert.deepEqual(server.watchlists.get(list.id)!.symbols, [SOL, BTC, DOGE]);
});

/** Press one of the conflict question's two buttons. */
async function answer(label: "Keep mine" | "Load saved"): Promise<void> {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  assert.ok(button, `the conflict question has no "${label}" button`);
  fireEvent.click(button);
  await settle(8);
}

/** ⌘S / Ctrl+S, the save the layout menu's `Save` also runs. */
async function pressSave(): Promise<void> {
  fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  await settle(8);
}

test("F1 layout — a save names the revision it was read at", async () => {
  setAutosave(false);
  server.seedLayouts([{ id: "l1", name: "Scalp desk", symbol: "SOLUSDT", timeframe: "15m" }]);
  window.localStorage.setItem("srtrend.currentLayout.v1", "l1");
  const chart = await mountChart();
  await settle(4);

  await pressSave();
  await pressSave();
  const sent = patchesTo("/api/layouts/l1").map((c) => (c.body as { baseRevision?: string }).baseRevision);
  assert.deepEqual(sent, ["1", "2"]);
  assert.equal(server.layouts.get("l1")!.revision, "3");
  assert.match(chart.container.textContent ?? "", /Layout saved/);
});

test("F1 layout — a save over a layout changed elsewhere is refused; the page reloads it and says so", async () => {
  setAutosave(false);
  server.seedLayouts([{ id: "l1", name: "Scalp desk", symbol: "SOLUSDT", timeframe: "15m" }]);
  window.localStorage.setItem("srtrend.currentLayout.v1", "l1");
  const chart = await mountChart();
  await settle(4);

  // A connected application switches the saved layout to 4h (revision 1 → 2).
  server.layouts.set("l1", { ...server.layouts.get("l1")!, timeframe: "4h", revision: "2" });

  await pressSave();
  // UX-03 (N2): the person is asked; "Load saved" is the old behaviour.
  await answer("Load saved");
  const first = patchesTo("/api/layouts/l1");
  assert.equal(first.length, 1);
  assert.equal((first[0]!.body as { baseRevision?: string }).baseRevision, "1",
    "the save did not name the revision the page held");
  assert.equal(server.layouts.get("l1")!.timeframe, "4h", "the stale save silently undid the other change");
  assert.equal(server.layouts.get("l1")!.revision, "2", "a refused save must change nothing");
  const text = chart.container.textContent ?? "";
  assert.match(text, /This layout changed elsewhere; reloaded\./, "the person was not told why");
  assert.doesNotMatch(text, /Layout saved/, "a refused save must never be confirmed");

  // The page now holds the current copy: the next save is at revision 2, and keeps 4h.
  await pressSave();
  const retry = patchesTo("/api/layouts/l1").at(-1)!;
  assert.equal((retry.body as { baseRevision?: string }).baseRevision, "2");
  assert.equal((retry.body as { timeframe?: string }).timeframe, "4h",
    "the reloaded layout was not put on the chart, so the next save writes the stale copy back");
  assert.equal(server.layouts.get("l1")!.timeframe, "4h");
  assert.equal(server.layouts.get("l1")!.revision, "3");
});

test("N1 layout — two saves from ONE tab, the first still in flight, chain revisions; no false conflict", async () => {
  // The recheck's probe, as a test: a slow network holds the first save while
  // Ctrl+S is pressed again. Both used to send revision 1; the second was
  // refused and the page blamed "another tab or a connected application".
  setAutosave(false);
  server.seedLayouts([{ id: "l1", name: "Scalp desk", symbol: "SOLUSDT", timeframe: "15m" }]);
  window.localStorage.setItem("srtrend.currentLayout.v1", "l1");
  const chart = await mountChart();
  await settle(4);

  let n = 0;
  const release = server.hold((r) => r.method === "PATCH" && r.path.includes("/api/layouts/l1") && ++n === 1);
  fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  await settle(4);
  fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  await settle(8);
  release();
  await settle(10);

  const sent = patchesTo("/api/layouts/l1").map((c) => (c.body as { baseRevision?: string }).baseRevision);
  assert.deepEqual(sent, ["1", "2"], "the second save must wait for the first and name the revision it returned");
  assert.equal(server.layouts.get("l1")!.revision, "3");
  assert.doesNotMatch(chart.container.textContent ?? "", /changed elsewhere/, "a same-tab save is not a conflict");
});

// ── N2 (UX-03): a conflict asks before it throws the person's workspace away ──

test("N2 layout — Keep mine: the workspace on the chart is saved over the other change, and said", async () => {
  setAutosave(false);
  server.seedLayouts([{ id: "l1", name: "Scalp desk", symbol: "SOLUSDT", timeframe: "15m" }]);
  window.localStorage.setItem("srtrend.currentLayout.v1", "l1");
  const chart = await mountChart();
  await settle(4);

  server.layouts.set("l1", { ...server.layouts.get("l1")!, timeframe: "4h", revision: "2" });
  await pressSave();
  assert.match(document.body.textContent ?? "", /This layout changed elsewhere/, "the person was not asked");
  assert.equal(server.layouts.get("l1")!.timeframe, "4h", "nothing may be written before the answer");

  await answer("Keep mine");
  const last = patchesTo("/api/layouts/l1").at(-1)!;
  assert.equal((last.body as { baseRevision?: string }).baseRevision, "2", "Keep mine must name the current revision");
  assert.equal((last.body as { timeframe?: string }).timeframe, "15m", "the person's workspace was not what was saved");
  assert.equal(server.layouts.get("l1")!.timeframe, "15m");
  assert.equal(server.layouts.get("l1")!.revision, "3");
  const text = chart.container.textContent ?? "";
  assert.match(text, /Kept your version of this layout/);
  assert.doesNotMatch(text, /changed elsewhere; reloaded/, "Keep mine must not claim the saved copy was loaded");
});

test("N2 layout — a rename elsewhere is not a conflict for the chart: no question, the workspace is saved", async () => {
  setAutosave(false);
  server.seedLayouts([{ id: "l1", name: "Scalp desk", symbol: "SOLUSDT", timeframe: "15m" }]);
  window.localStorage.setItem("srtrend.currentLayout.v1", "l1");
  const chart = await mountChart();
  await settle(4);

  server.layouts.set("l1", { ...server.layouts.get("l1")!, name: "Renamed by the assistant", revision: "2" });
  await pressSave();
  assert.equal([...document.querySelectorAll("button")].some((b) => b.textContent === "Keep mine"), false,
    "a rename alone asked the person to choose");
  const sent = patchesTo("/api/layouts/l1").map((c) => (c.body as { baseRevision?: string }).baseRevision);
  assert.deepEqual(sent, ["1", "2"], "refused once, then saved at the current revision");
  assert.equal(server.layouts.get("l1")!.name, "Renamed by the assistant", "the rename was undone");
  assert.equal(server.layouts.get("l1")!.revision, "3");
  assert.doesNotMatch(chart.container.textContent ?? "", /changed elsewhere/);
});

// ── N3 (recheck 2): the chart's own "Add to watchlist" and the open panel ────

test("N3 watchlist — after the chart menu adds a symbol, the open panel's next edit is at the new revision", async (t) => {
  // Before the fix the panel kept the revision it loaded, so its next edit was
  // refused and blamed "another tab or a connected application" — for a change
  // this same tab had just made.
  /*
   * The page announces the add with `new Event(...)`. The harness leaves Node's
   * own `Event` on globalThis (it only promotes window keys Node lacks), and a
   * jsdom window refuses a Node event, so the page's real call threw here and
   * the add reported a failure. In a browser `Event` IS the window's; give the
   * page the same for this test.
   */
  const nodeEvent = globalThis.Event;
  globalThis.Event = window.Event;
  t.after(() => { globalThis.Event = nodeEvent; });
  const list = server.seedWatchlist([BTC, ETH]);
  const chart = await mountChart();
  await settle();

  // The series legend's More opens the series menu, whose "Add SOLUSDT to watchlist" is the action with one list.
  fireEvent.click(screen.getAllByRole("button", { name: "More for SOLUSDT" })[0]!);
  await settle();
  assert.ok(menuItems().some((i) => /^Add .+ to watchlist/.test(i.label)), "the chart menu offers no Add to watchlist");
  await chooseMenuItem(/^Add .+ to watchlist/);
  await settle(8);
  // The pane's own symbol id, whichever form the chart holds it in.
  const added = server.watchlists.get(list.id)!.symbols.at(-1)!;
  assert.match(added, /SOL/);
  assert.deepEqual(server.watchlists.get(list.id)!.symbols, [BTC, ETH, added], "the chart menu did not add the symbol");
  assert.equal(server.watchlists.get(list.id)!.revision, "2");
  const rows = [...chart.container.querySelectorAll("[data-watchlist-row]")].map((r) => r.getAttribute("data-watchlist-row"));
  assert.equal(rows.length, 3, `the open panel did not reload the list: ${JSON.stringify(rows)}`);

  fireEvent.click(removeControl(chart.container, ETH, "ETHUSDT"));
  await settle(6);
  const last = patchesTo(`/api/watchlists/${list.id}`).at(-1)!;
  assert.equal((last.body as { baseRevision?: string }).baseRevision, "2",
    "the panel's edit named the revision from before the chart menu's add");
  assert.deepEqual(server.watchlists.get(list.id)!.symbols, [BTC, added]);
  assert.doesNotMatch(chart.container.textContent ?? "", /changed elsewhere/, "a same-tab add was reported as a conflict");
});
