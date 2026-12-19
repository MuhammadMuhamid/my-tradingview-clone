/**
 * R20-10: the product menu (top-left cell, chart and every page) groups what
 * it already offered — Chart · Screener · Alerts, then Trading and Research as
 * labelled groups, then Operations · Shariah, then the Manual with the
 * settings rows, then Sign out — shows the account's identity without an
 * ellipsis, and closes on Escape, a press outside, and a Tab out of it.
 * No route is added, removed or duplicated.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import { Nav } from "@/components/Nav";
import { allNavLinks, PRODUCT_NAME } from "@/lib/navigation";
import { resetSessionForTests } from "@/lib/session";

const LONG_NAME = "Alexandria Montgomery-Featherstonehaugh";
const LONG_EMAIL = "alexandria.montgomery-featherstonehaugh@example.test";

beforeEach(() => {
  resetBrowser(); resetSessionForTests();
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, signups: true },
    user: {
      id: "22222222-2222-4222-8222-222222222222", email: LONG_EMAIL, displayName: LONG_NAME,
      avatarUrl: null, role: "user", onboarded: true, hasPassword: true,
      passwordManagedByServer: false, googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
    },
  }));
});
after(closeBrowser);

const trigger = () => screen.getByRole("button", { name: /go to another part of the application/ });
async function open(): Promise<HTMLElement> {
  fireEvent.click(trigger());
  await settle();
  return screen.getByRole("menu", { name: PRODUCT_NAME });
}

test("the menu groups every existing destination once, under Trading and Research headings", async () => {
  render(<AppRoute path="/alerts"><Nav /></AppRoute>);
  await settle(6);
  const menu = await open();

  const trading = within(menu).getByRole("group", { name: "Trading" });
  assert.deepEqual(within(trading).getAllByRole("menuitem").map((a) => [a.textContent, a.getAttribute("href")]),
    [["Automations", "/trading"], ["Journal", "/journal"], ["Execution Bot", "/bot"]]);
  const research = within(menu).getByRole("group", { name: "Research" });
  assert.deepEqual(within(research).getAllByRole("menuitem").map((a) => a.textContent),
    ["Backtest", "Optimize", "Stress", "Results", "Computers"]);

  const rows = within(menu).getAllByRole("menuitem").map((a) => a.textContent ?? "");
  const hrefs = within(menu).getAllByRole("menuitem").map((a) => a.getAttribute("href"))
    .filter((h): h is string => h !== null && h !== "/profile");
  assert.deepEqual([...hrefs].sort(), allNavLinks().map((l) => l.href).sort(), "every destination, once");
  assert.equal(new Set(hrefs).size, hrefs.length, "no destination twice");
  // Chart, Screener, Alerts lead; the Manual sits with the settings rows, Sign out last.
  const order = (label: string) => rows.findIndex((r) => r.startsWith(label));
  assert.ok(order("Chart") < order("Screener") && order("Screener") < order("Alerts"));
  assert.ok(order("Alerts") < order("Automations") && order("Computers") < order("Operations"));
  assert.ok(order("Shariah screening") < order("Manual") && order("Manual") < order("Sign out"));
  assert.equal(rows.at(-1), "Sign out");
  assert.ok(within(menu).getByRole("menuitemcheckbox", { name: "Dark theme" }));
});

test("the account row shows the whole name and address, and says it all on hover", async () => {
  render(<AppRoute path="/alerts"><Nav /></AppRoute>);
  await settle(6);
  const menu = await open();
  const row = within(menu).getAllByRole("menuitem").find((a) => a.getAttribute("href") === "/profile")!;
  const name = row.querySelector<HTMLElement>("[data-account-name]")!;
  const email = row.querySelector<HTMLElement>("[data-account-email]")!;
  assert.equal(name.textContent, LONG_NAME);
  assert.equal(email.textContent, LONG_EMAIL);
  for (const el of [name, email]) assert.doesNotMatch(el.className, /\btruncate\b/, "no ellipsis on the identity");
  assert.match(row.title, new RegExp(`${LONG_NAME}\\n${LONG_EMAIL}\\nProfile settings`));
  // No row label in the menu ends in an ellipsis either.
  assert.doesNotMatch(menu.innerHTML, /class="[^"]*\btruncate\b[^"]*">(Positions|Keyboard)/);
});

test("Escape, a press outside and a Tab out each close it; arrows move between rows", async () => {
  render(<AppRoute path="/alerts"><div><Nav /><button type="button">outside</button></div></AppRoute>);
  await settle(6);

  let menu = await open();
  const items = within(menu).getAllByRole("menuitem");
  assert.equal(document.activeElement, items[0], "the first row has focus on open");
  fireEvent.keyDown(menu, { key: "ArrowDown" });
  assert.equal(document.activeElement, items[1]);
  fireEvent.keyDown(menu, { key: "Escape" });
  await settle();
  assertAbsent(screen.queryByRole("menu"), "the menu after Escape");
  assert.equal(document.activeElement, trigger(), "Escape returns focus to the trigger");

  await open();
  fireEvent.pointerDown(screen.getByRole("button", { name: "outside" }));
  await settle();
  assertAbsent(screen.queryByRole("menu"), "the menu after a press outside");

  menu = await open();
  const last = within(menu).getAllByRole("menuitem").at(-1)!;
  fireEvent.blur(last, { relatedTarget: screen.getByRole("button", { name: "outside" }) });
  await settle();
  assertAbsent(screen.queryByRole("menu"), "the menu after focus left it");
});
