/**
 * The account/product menu (top-left cell, chart and every page).
 *
 * R23 V1 (owner) supersedes R20-10's grouping: the menu offers the TOP-LEVEL
 * destinations once each — Chart · Screener · Trading · Alerts · Research ·
 * Operations · Shariah screening — then the theme, the Manual and the chart's
 * workspace rows, then Sign out. A destination's children (Automations ·
 * Journal · Execution Bot; Backtest · Optimize · Stress · Results · Computers)
 * live in that section's own tabs, not in this menu. It still shows the
 * account's identity without an ellipsis, and closes on Escape, a press
 * outside, and a Tab out of it.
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

test("the menu offers the top-level destinations once each, and no section's children", async () => {
  render(<AppRoute path="/alerts"><Nav /></AppRoute>);
  await settle(6);
  const menu = await open();

  assertAbsent(within(menu).queryByRole("group", { name: "Trading" }), "a Trading group of child rows");
  assertAbsent(within(menu).queryByRole("group", { name: "Research" }), "a Research group of child rows");
  const hrefs = within(menu).getAllByRole("menuitem").map((a) => a.getAttribute("href"))
    .filter((h): h is string => h !== null && h !== "/profile");
  assert.deepEqual(hrefs, ["/chart", "/screener", "/trading", "/alerts", "/research", "/operations", "/shariah", "/getting-started"],
    "the destinations, in order, then the Manual");
  for (const child of ["/journal", "/bot", "/stress", "/research?tab=optimize", "/research?tab=results", "/research?tab=computers"]) {
    assert.ok(!hrefs.includes(child), `${child} belongs to its section's tabs, not the menu`);
    assert.ok(allNavLinks().some((l) => l.href === child), `${child} is still a destination of the product`);
  }
  assert.equal(new Set(hrefs).size, hrefs.length, "no destination twice");

  const rows = within(menu).getAllByRole("menuitem").map((a) => a.textContent ?? "");
  const order = (label: string) => rows.findIndex((r) => r.startsWith(label));
  assert.ok(order("Shariah screening") < order("Manual") && order("Manual") < order("Sign out"));
  assert.equal(rows.at(-1), "Sign out");
  assert.ok(within(menu).getByRole("menuitemcheckbox", { name: "Dark theme" }));
});

test("the section a child page belongs to is the current destination", async () => {
  render(<AppRoute path="/journal"><Nav /></AppRoute>);
  await settle(6);
  const menu = await open();
  const trading = within(menu).getAllByRole("menuitem").find((a) => a.getAttribute("href") === "/trading")!;
  assert.equal(trading.getAttribute("aria-current"), "page", "Trading is where /journal lives");
  // …and the child itself is one click away in the header's tab strip.
  const strip = screen.getByRole("navigation", { name: "This page" });
  assert.deepEqual([...strip.querySelectorAll("a")].map((a) => a.getAttribute("href")), ["/trading", "/journal", "/bot"]);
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
