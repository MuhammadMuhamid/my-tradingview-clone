/**
 * ── MCPFIX-01: the browser silently reverted an AI client's pane change ────
 *
 * J-MCP on the preview: an MCP client added a Pine study to p1 (v323 → 324),
 * the reloaded chart showed it, then MCP `change_undo` removed it (→ 325). The
 * browser was reloaded again and the study was STILL in the legend, and a few
 * seconds later the server's p1 held it again.
 *
 * Nothing refused the write because nothing about it looked stale: the browser
 * read v325, kept the list from its own localStorage (the server's list was
 * empty, and an empty server list was treated as "nothing to adopt"), then
 * saved that list against v325 — a list based on 324 laundered onto 325.
 *
 * The same happened in a tab that stayed open: its stale save WAS refused, but
 * the Pine hook ignored the server's list in the refusal, kept its own, and
 * wrote it again against the version the refusal had just told it about.
 *
 * Every test here is the server's newer state against a browser holding an
 * older one; the server must win each time, and no write may carry the stale
 * list over it.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { render, advance, closeBrowser, resetBrowser, server, settle } from "./harness/env";
import { useNativeStudies } from "@/lib/useNativeStudies";
import { useIndicators } from "@/lib/useIndicators";
import { nativeStorageKey } from "@/lib/native/storage";
import { indicatorStorageKey } from "@/lib/indicators";
import { pushPaneStudies, resetPaneRows, syncPanePine, syncPaneStudies } from "@/lib/chartStateSync";
import type { Candle } from "@/lib/types";

const SCOPE = "p1";
const SOURCE = '//@version=5\nindicator("MCP probe")\nplot(close)';
const CANDLES: Candle[] = Array.from({ length: 120 }, (_, i) => ({
  symbol: "SOLUSDT", interval: "15m" as const,
  openTime: Date.UTC(2026, 0, 1) + i * 900_000,
  open: 100, high: 101, low: 99, close: 100.5,
  volume: 1_000, closeTime: Date.UTC(2026, 0, 1) + (i + 1) * 900_000 - 1,
}));

type Handle = { native: ReturnType<typeof useNativeStudies>; pine: ReturnType<typeof useIndicators> };

function Pane({ onReady }: { onReady: (h: Handle) => void }) {
  const native = useNativeStudies({ candles: CANDLES, interval: "15m", scope: SCOPE });
  const pine = useIndicators({
    symbol: "SOLUSDT", timeframe: "15m",
    startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-01-02T00:00:00.000Z",
    scope: SCOPE,
  });
  onReady({ native, pine });
  return null;
}

const STUDY = { key: "mcp1", scriptId: "s-mcp", name: "MCP probe", source: SOURCE, params: {}, visible: true };
const NATIVE = [{ key: "n1", defId: "rsi", params: {}, styles: {}, visible: true }];

/** Every pane write that carried the Pine study the server no longer holds. */
let resurrecting: number[] = [];

beforeEach(() => {
  resetBrowser();
  resetPaneRows();
  resurrecting = [];
  server.routes.set("POST /api/pine/run", () => ({
    ok: true, errors: [], times: [], plots: [],
    meta: { kind: "indicator", title: "MCP probe", shortTitle: "MCP", overlay: true,
      format: "price", precision: 2, inputs: [], warnings: [] },
  }));
  server.interpose((call) => {
    if (call.method !== "PUT" || !call.path.includes("/chart-state/panes/")) return;
    const body = call.body as { pine?: { key?: string }[]; baseVersion?: number };
    if (body.pine?.some((s) => s.key === STUDY.key)) resurrecting.push(body.baseVersion ?? 0);
  });
});
after(closeBrowser);

test("reload after another client removed the study: the server's empty list wins and is not written over", async () => {
  // What the browser kept from its last visit (the study the MCP client added)…
  window.localStorage.setItem(indicatorStorageKey(SCOPE), JSON.stringify([STUDY]));
  // …and what the server holds now: `change_undo` emptied the Pine half.
  server.seedPane(SCOPE, { pine: [], native: [], version: 325, pineWritten: true, nativeWritten: false });

  let handle: Handle | null = null;
  render(<Pane onReady={(h) => { handle = h; }} />);
  await settle();
  await advance(2_000);
  await settle();

  assert.deepEqual(server.getPane(SCOPE).pine, [],
    "the browser wrote its stale list back over the newer server state");
  assert.deepEqual(resurrecting, [], "a write carried the removed study");
  assert.equal(handle!.pine.list.length, 0, "the chart still lists a study the server no longer holds");
  assert.deepEqual(JSON.parse(window.localStorage.getItem(indicatorStorageKey(SCOPE)) ?? "[]"), [],
    "the next offline reload would resurrect it from local storage");
});

test("reload after another client removed every built-in study: the same rule for the native half", async () => {
  window.localStorage.setItem(nativeStorageKey(SCOPE), JSON.stringify(NATIVE));
  server.seedPane(SCOPE, { pine: [], native: [], version: 9, pineWritten: false, nativeWritten: true });

  let handle: Handle | null = null;
  render(<Pane onReady={(h) => { handle = h; }} />);
  await settle();
  await advance(2_000);
  await settle();

  assert.deepEqual(server.getPane(SCOPE).native, [], "the built-in study came back");
  assert.equal(handle!.native.list.length, 0);
});

test("an open tab: a refused stale save adopts the server's list and never re-sends its own", async () => {
  // The tab loaded the pane while the study was on it.
  server.seedPane(SCOPE, { pine: [STUDY], native: [], version: 324, pineWritten: true });
  let handle: Handle | null = null;
  render(<Pane onReady={(h) => { handle = h; }} />);
  await settle();
  await advance(2_000);
  await settle();
  assert.equal(handle!.pine.list.length, 1);

  // Another client (MCP change_undo) removes it.
  server.seedPane(SCOPE, { pine: [], version: server.getPane(SCOPE).version + 1, pineWritten: true });
  const removedAt = server.getPane(SCOPE).version;
  resurrecting = [];

  // The study re-runs (a new bar, a retune): the list changes and is saved.
  await act(async () => { handle!.pine.rerun(STUDY.key); });
  await settle();
  await advance(2_000);
  await settle();
  // And again, now holding whatever the refusal told it.
  await act(async () => { handle!.pine.rerunAll(); });
  await settle();
  await advance(2_000);
  await settle();

  assert.deepEqual(server.getPane(SCOPE).pine, [], "the open tab wrote the removed study back");
  assert.ok(resurrecting.every((base) => base < removedAt),
    `a write carried the removed study on the server's own version: bases ${resurrecting.join(",")}`);
  assert.equal(handle!.pine.list.length, 0, "the refusal's list was not adopted");
});

test("an open tab: a built-in edit after the Pine half moved does not launder the stale Pine list", async () => {
  server.seedPane(SCOPE, { pine: [STUDY], native: [], version: 324, pineWritten: true });
  let handle: Handle | null = null;
  render(<Pane onReady={(h) => { handle = h; }} />);
  await settle();
  await advance(2_000);
  await settle();
  // Let the restored study's first run and its save finish too.
  await advance(2_000);
  await settle();

  server.seedPane(SCOPE, { pine: [], version: server.getPane(SCOPE).version + 1, pineWritten: true });
  const removedAt = server.getPane(SCOPE).version;
  resurrecting = [];

  // A built-in edit: refused, re-based (its half is unchanged) and landed —
  // which moves the row's version past the Pine change this tab never saw.
  await act(async () => { handle!.native.add("rsi"); });
  await settle();
  await advance(2_000);
  await settle();
  assert.equal(server.getPane(SCOPE).native.length, 1, "the built-in edit itself must still land");

  // Then the person edits the Pine study in this tab (hides it).
  await act(async () => { handle!.pine.toggleVisible(STUDY.key); });
  await settle();
  await advance(2_000);
  await settle();

  assert.deepEqual(server.getPane(SCOPE).pine, [], "the stale Pine list rode in on the built-in half's version");
  assert.ok(resurrecting.every((base) => base < removedAt),
    `a write carried the removed study on a version after its removal: bases ${resurrecting.join(",")}`);
  assert.equal(handle!.pine.list.length, 0);
});

// ── review F1/F2 (REVIEW-MCPFIX-01; adapted from the reviewer's repro) ──────

const A = { key: "a", defId: "rsi", params: {}, styles: {}, visible: true };
const B = { key: "b", defId: "rsi", params: {}, styles: {}, visible: false };
const C = { key: "c", defId: "rsi", params: {}, styles: {}, visible: true };

test("F1 — two queued saves of the SAME half: the second (newer) lands, it is not adopted away", async () => {
  // The debounce fired again while the first PUT was in flight, so both were
  // based on the version read before the first landed. The first is this
  // tab's OWN write; it is no reason to refuse the newer list.
  server.seedPane(SCOPE, { native: [A], version: 5, nativeWritten: true });
  await syncPaneStudies(SCOPE);
  const [r1, r2] = await Promise.all([
    pushPaneStudies(SCOPE, [A, B] as never, 5),
    pushPaneStudies(SCOPE, [A, B, C] as never, 5),
  ]);
  assert.deepEqual([r1.version, r1.adopted], [6, false]);
  assert.deepEqual([r2.version, r2.adopted, r2.native.length], [7, false, 3],
    "the newer edit was refused by this tab's own earlier save and replaced with it");
  assert.deepEqual(server.getPane(SCOPE).native.map((s) => (s as { key: string }).key), ["a", "b", "c"]);
});

/** Close the page (timers die with it) and open it again: fresh module memory. */
function reload(unmount: () => void): void {
  unmount();
  resetPaneRows();
}

test("F2 — an unsent edit on a server that has not moved since is pushed, even onto an emptied half", async () => {
  server.seedPane(SCOPE, { native: [A], version: 3, nativeWritten: true });
  let handle: Handle | null = null;
  const first = render(<Pane onReady={(h) => { handle = h; }} />);
  await settle(); await advance(2_000); await settle();
  // The person removes every built-in study; that save lands (server half written EMPTY).
  await act(async () => { handle!.native.remove(handle!.native.list[0]!.key); });
  await settle(); await advance(2_000); await settle();
  assert.deepEqual(server.getPane(SCOPE).native, []);
  const emptiedAt = server.getPane(SCOPE).version;
  // Then adds one and closes the tab inside the save's debounce.
  await act(async () => { handle!.native.add("rsi"); });
  reload(first.unmount);
  assert.equal(server.getPane(SCOPE).version, emptiedAt, "nothing reached the server");

  render(<Pane onReady={(h) => { handle = h; }} />);
  await settle(); await advance(2_000); await settle();
  assert.equal(handle!.native.list.length, 1, "the unsent study was replaced by the server's older empty list");
  assert.equal(server.getPane(SCOPE).native.length, 1, "the unsent study never reached the server");
});

test("F2 — the same device, when ANOTHER client emptied the half since it last synced: the server wins", async () => {
  // J-MCP as it happens: the reload after study_apply adopts the study…
  server.seedPane(SCOPE, { pine: [STUDY], native: [], version: 324, pineWritten: true });
  let handle: Handle | null = null;
  const first = render(<Pane onReady={(h) => { handle = h; }} />);
  await settle(); await advance(2_000); await settle(); await advance(2_000); await settle();
  assert.equal(handle!.pine.list.length, 1);
  reload(first.unmount);
  // …then change_undo empties the Pine half, and the browser reloads.
  server.seedPane(SCOPE, { pine: [], version: server.getPane(SCOPE).version + 1, pineWritten: true });
  resurrecting = [];

  render(<Pane onReady={(h) => { handle = h; }} />);
  await settle(); await advance(2_000); await settle();
  assert.equal(handle!.pine.list.length, 0, "the undone study is back on the chart");
  assert.deepEqual(server.getPane(SCOPE).pine, []);
  assert.deepEqual(resurrecting, [], "a write carried the undone study");
});

test("R-A — a stale tab's list, stored after a newer tab agreed with the server, is never pushed on reload", async () => {
  // Tab 1 loads the study an MCP client added.
  server.seedPane(SCOPE, { pine: [STUDY], native: [], version: 324, pineWritten: true });
  let handle: Handle | null = null;
  const tab1 = render(<Pane onReady={(h) => { handle = h; }} />);
  await settle(); await advance(2_000); await settle(); await advance(2_000); await settle();
  assert.equal(handle!.pine.list.length, 1);
  // MCP change_undo; then tab 2 opens and agrees with the server (shared seen-record).
  server.seedPane(SCOPE, { pine: [], version: server.getPane(SCOPE).version + 1, pineWritten: true });
  const undoneAt = server.getPane(SCOPE).version;
  const tab2 = await syncPanePine(SCOPE, [STUDY] as never);
  assert.equal(tab2.decision.action, "adopt");
  resurrecting = [];
  // Tab 1, still stale, changes its list (hides the study) and is reloaded
  // inside the save's debounce — its list reaches local storage, not the server.
  await act(async () => { handle!.pine.toggleVisible(STUDY.key); });
  reload(tab1.unmount);
  assert.equal(server.getPane(SCOPE).version, undoneAt);

  render(<Pane onReady={(h) => { handle = h; }} />);
  await settle(); await advance(2_000); await settle();
  assert.deepEqual(server.getPane(SCOPE).pine, [], "the stale tab's list was pushed over the undo");
  assert.deepEqual(resurrecting, [], "a write carried the undone study");
  assert.equal(handle!.pine.list.length, 0, "the undone study is back on the chart");
});
