/**
 * The chart workstation offers an ordinary account only what it can use.
 *
 * OWNER17 superseded policy, both lanes: OWNER17:ACCT-A — the Strategy Tester
 * and the strategy list are every account's (its backtests are its own,
 * server-side); OWNER17:ACCT-C — Positions & Orders, the Trade ticket, the
 * rail's Automations and order-ticket cells and the trading overlays are
 * every signed-in account's OWN (the server scopes each to the account). So a
 * known ordinary account's panel holds all three tabs. While the session is
 * unknown or unreadable it still gets none of the trading controls. The
 * navigation already hid the admin pages; the chart drew both bottom tabs and
 * the Trade pill for everyone, so an ordinary user met two tabs that could
 * only ever show that refusal. An admin (and an instance without accounts)
 * keeps all of it. A session that could not be read is not assumed to be the
 * administrator's: like one still being read, it is offered nothing
 * admin-only. While the session is still being READ the chart offers none
 * of it — nothing admin-only flashes for an ordinary account — and nothing it
 * hides is forgotten: the administrator's stored tab is still theirs once the
 * answer is in.
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act, fireEvent } from "@testing-library/react";
import { closeBrowser, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { api } from "@/lib/api";
import { loadSession, resetSessionForTests } from "@/lib/session";

const realManualState = api.manualState;
let reads: string[] = [];

beforeEach(() => {
  resetBrowser();
  resetSessionForTests();
  reads = [];
  // Counted at the client, because the refusal is local: an ordinary
  // account's admin-only read never reaches the network to be seen there.
  api.manualState = (...args) => { reads.push("manualState"); return realManualState(...args); };
});
afterEach(() => {
  api.manualState = realManualState;
});
after(closeBrowser);

/** Answer the session read as `role` — without reading it yet. */
function account(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, signups: true },
    user: {
      id: role === "admin" ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222",
      email: `${role}@example.test`, displayName: role, avatarUrl: null, role, onboarded: true,
      hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z",
    },
  }));
}

/** Sign in as `role` and let the session be read, as a page navigated to would find it. */
async function signIn(role: "admin" | "user"): Promise<void> {
  account(role);
  // Before anything is stored: a first sign-in clears another account's cache.
  await loadSession();
}

async function openBottomPanel(container: HTMLElement): Promise<HTMLElement> {
  const selector = '[role="tablist"][aria-label="Bottom workstation"]';
  const existing = container.querySelector<HTMLElement>(selector);
  if (existing) return existing;
  fireEvent.keyDown(document, { key: "p", altKey: true, shiftKey: true });
  await settle();
  const strip = container.querySelector<HTMLElement>(selector);
  assert.ok(strip, "setup: the bottom panel would not open");
  return strip;
}

/**
 * A tab's name: its accessible name (the full label). The text carries a short
 * phone label and the full one, only one of which CSS shows (R25), so
 * `textContent` alone reads both ("PositionsPositions & Orders").
 */
const tabName = (t: Element): string =>
  (t.getAttribute("aria-label") ?? t.querySelector("[data-tab-full]")?.textContent ?? t.textContent ?? "").trim();
const tabs = (strip: HTMLElement): string[] =>
  [...strip.querySelectorAll('[role="tab"]')].map(tabName);
const selected = (strip: HTMLElement): string[] =>
  [...strip.querySelectorAll('[role="tab"][aria-selected="true"]')].map(tabName);
const tradePill = (container: HTMLElement): Element | null =>
  container.querySelector('[data-toolbar-control="trade"]');
/** The right rail's Automations and order-ticket cells (`ChartSidePanel`). */
const automationsCell = (container: HTMLElement): Element | null =>
  container.querySelector('button[aria-label="Automations"]');
const ticketCell = (container: HTMLElement): Element | null =>
  container.querySelector('button[aria-label="Manual order"][aria-pressed]');

test("ACCT-A + ACCT-C: an ordinary account sees Positions & Orders, the tester and the editor, Trade and the rail cells", async () => {
  await signIn("user");
  const chart = await mountChart();
  await settle();
  const strip = await openBottomPanel(chart.container);

  assert.deepEqual(tabs(strip), ["Positions & Orders", "Strategy Tester", "Pine Editor"]);
  assert.deepEqual(selected(strip), ["Positions & Orders"], "the default tab is the account's own positions");
  assert.doesNotMatch(chart.container.textContent ?? "", /administrator only|operator can use it/,
    "the refusal is still reaching the screen");
  assert.ok(tradePill(chart.container), "the account's own Trade ticket is offered");
  assert.ok(automationsCell(chart.container), "the account's own Automations are offered");
  assert.ok(ticketCell(chart.container), "the account's own order ticket is offered");
  assert.ok(reads.includes("manualState"), "the account's own positions and orders are read");
  assert.equal(reads.includes("listStrategies"), false, "the tester's strategy list is not read here");
});

test("a stored Positions & Orders tab stays the ordinary account's own choice", async () => {
  await signIn("user");
  window.localStorage.setItem("tv.bottomTab", "trading");
  const chart = await mountChart();
  await settle();
  const strip = await openBottomPanel(chart.container);

  assert.deepEqual(tabs(strip), ["Positions & Orders", "Strategy Tester", "Pine Editor"]);
  assert.deepEqual(selected(strip), ["Positions & Orders"]);
  assert.equal(window.localStorage.getItem("tv.bottomTab"), "trading", "the stored choice is not overwritten");
});

test("the administrator keeps all three tabs, the stored one, and Trade", async () => {
  await signIn("admin");
  window.localStorage.setItem("tv.bottomTab", "tester");
  const chart = await mountChart();
  await settle();
  const strip = await openBottomPanel(chart.container);

  assert.deepEqual(tabs(strip), ["Positions & Orders", "Strategy Tester", "Pine Editor"]);
  assert.deepEqual(selected(strip), ["Strategy Tester"]);
  assert.ok(tradePill(chart.container), "the administrator lost the Trade ticket");
  assert.ok(reads.includes("manualState"),
    "the administrator's reads did not start");
});

/** The ⋯ dropdown's row that opens the secondary strip, by what it says. */
async function stripToggleLabel(container: HTMLElement): Promise<string> {
  const more = container.querySelector<HTMLElement>('button[aria-label="More controls"]');
  assert.ok(more, "setup: the ⋯ cell is missing");
  fireEvent.click(more);
  await settle();
  const toggle = container.querySelector<HTMLElement>('#chart-toolbar-overflow button[aria-controls="chart-toolbar-more"]');
  assert.ok(toggle, "setup: the ⋯ dropdown has no row for the secondary strip");
  const label = (toggle.textContent ?? "").trim();
  fireEvent.click(more);
  await settle();
  return label;
}

test("an unknown session offers nothing admin-only, then the administrator gets it all back", async () => {
  account("admin");
  window.localStorage.setItem("tv.bottomTab", "tester");
  const release = server.hold("/api/auth/me");
  const chart = await mountChart();
  await settle();
  const strip = await openBottomPanel(chart.container);

  assert.deepEqual(tabs(strip), ["Strategy Tester", "Pine Editor"], "an admin-only tab was offered before the role was known");
  assert.equal(tradePill(chart.container), null, "the Trade ticket flashed before the role was known");
  assert.equal(automationsCell(chart.container), null, "the rail's Automations flashed before the role was known");
  assert.equal(ticketCell(chart.container), null, "the rail's order ticket flashed before the role was known");
  assert.equal(await stripToggleLabel(chart.container), "Price history");
  assert.doesNotMatch(chart.container.textContent ?? "", /administrator only|operator can use it/,
    "a refusal was shown for a question still being answered");
  // A copy: `deepEqual` narrows its argument, and `reads` is read again below.
  assert.deepEqual([...reads], [], "admin-only reads started before the role was known");

  release();
  await settle(6);
  assert.deepEqual(tabs(strip), ["Positions & Orders", "Strategy Tester", "Pine Editor"]);
  assert.deepEqual(selected(strip), ["Strategy Tester"], "the administrator's stored tab was lost");
  assert.ok(tradePill(chart.container), "the Trade ticket did not appear once the role was known");
  assert.ok(automationsCell(chart.container), "the rail's Automations did not appear once the role was known");
  assert.ok(ticketCell(chart.container), "the rail's order ticket did not appear once the role was known");
  assert.equal(await stripToggleLabel(chart.container), "Price history, my trades & automation");
  assert.ok(reads.includes("manualState"),
    "the administrator's reads did not start once the role was known");
});

test("an unknown session that resolves to an ordinary account gets its own trading controls, never before", async () => {
  account("user");
  const release = server.hold("/api/auth/me");
  const chart = await mountChart();
  await settle();
  const strip = await openBottomPanel(chart.container);
  assert.deepEqual(tabs(strip), ["Strategy Tester", "Pine Editor"], "an admin-only tab was offered before the role was known");
  assert.equal(tradePill(chart.container), null);
  assert.equal(automationsCell(chart.container), null, "the rail's Automations flashed before the role was known");
  assert.equal(ticketCell(chart.container), null, "the rail's order ticket flashed before the role was known");

  release();
  await settle(6);
  assert.deepEqual(tabs(strip), ["Positions & Orders", "Strategy Tester", "Pine Editor"]);
  assert.ok(tradePill(chart.container));
  assert.ok(automationsCell(chart.container), "Automations for a known account");
  assert.ok(ticketCell(chart.container), "the order ticket for a known account");
  assert.doesNotMatch(chart.container.textContent ?? "", /administrator only|operator can use it/);
  assert.equal(reads.includes("listStrategies"), false, "the tester's read started for a user");
});

test("ACCT-C: the ⋯ row names what an ordinary account's strip holds: history, its trades and automation", async () => {
  await signIn("user");
  const chart = await mountChart();
  await settle();
  assert.equal(await stripToggleLabel(chart.container), "Price history, my trades & automation");
});

/*
 * A session read that FAILED is not the administrator's. It used to be: a 500
 * or a dropped request resolved to "admin", and an ordinary account was drawn
 * the Trade ticket, the Automations and order-ticket rail cells and the
 * administrator's bottom tabs. Not knowing who is signed in offers nothing
 * admin-only — the same neutral set as a read still in flight.
 */
async function assertNothingAdminOnly(container: HTMLElement, why: string): Promise<void> {
  const strip = await openBottomPanel(container);
  assert.deepEqual(tabs(strip), ["Strategy Tester", "Pine Editor"], `an admin-only tab was offered ${why}`);
  assert.equal(tradePill(container), null, `the Trade ticket was offered ${why}`);
  assert.equal(automationsCell(container), null, `the rail's Automations was offered ${why}`);
  assert.equal(ticketCell(container), null, `the rail's order ticket was offered ${why}`);
  assert.equal(await stripToggleLabel(container), "Price history");
  assert.deepEqual([...reads], [], `admin-only reads started ${why}`);
}

test("a session read that answered 500 offers no Trade, no admin tabs and no admin rail cells", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("upstream down", { status: 500 }));
  await loadSession();
  const chart = await mountChart();
  await settle(6);
  await assertNothingAdminOnly(chart.container, "for a session that answered 500");
});

test("a session read that never reached the server offers no Trade and no admin tabs either", async () => {
  // Keep only the session transport unavailable through automatic retries.
  // Restoring the global network flipped /auth/me back to the harness's
  // intentionally accountless (administrator) fallback on slow CI runs.
  server.routes.set("GET /api/auth/me", () => { throw new TypeError("fetch failed"); });
  await loadSession();
  const chart = await mountChart();
  await settle(6);
  await assertNothingAdminOnly(chart.container, "for a session read that failed on the network");
});

test("a network retry never offers admin controls before or after an ordinary account answers", async () => {
  server.routes.set("GET /api/auth/me", () => { throw new TypeError("fetch failed"); });
  assert.equal((await loadSession()).readFailed, true);
  const chart = await mountChart();
  await assertNothingAdminOnly(chart.container, "before the network returned");

  const previousSessionReads = server.callsTo("/api/auth/me").length;
  account("user");
  const release = server.hold("/api/auth/me");
  try {
    window.dispatchEvent(new window.Event("online"));
    // Join the online retry (without advancing the retry timer).
    const retried = loadSession();
    await settle(6);
    assert.equal(server.callsTo("/api/auth/me").length, previousSessionReads + 1);
    await assertNothingAdminOnly(chart.container, "while the network retry was pending");
    await act(async () => {
      release();
      assert.equal((await retried).user?.role, "user");
    });
    await settle(6);
    // OWNER17 ACCT-C: once known, the ordinary account gets its own trading controls (never the tester).
    const strip = await openBottomPanel(chart.container);
    assert.deepEqual(tabs(strip), ["Positions & Orders", "Strategy Tester", "Pine Editor"], "after the ordinary account answered");
    assert.ok(tradePill(chart.container), "the account's own Trade ticket after it answered");
  } finally {
    release();
  }
});

test("an instance without accounts is the administrator's: Trade and all three tabs", async () => {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: false, authEnabled: false, user: null, providers: { google: false, signups: true },
  }));
  await loadSession();
  const chart = await mountChart();
  await settle(6);
  const strip = await openBottomPanel(chart.container);
  assert.deepEqual(tabs(strip), ["Positions & Orders", "Strategy Tester", "Pine Editor"]);
  assert.ok(tradePill(chart.container), "an instance without accounts lost the Trade ticket");
});
