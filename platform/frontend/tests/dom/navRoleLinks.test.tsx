/**
 * Links an account cannot follow are not drawn as links.
 *
 * Two places drew the administrator's destinations for everyone:
 *  - the header's section tabs — a Standard account that typed /journal saw
 *    "Trading · Automations · Journal" above the refusal, two live-looking
 *    tabs that each led to another refusal;
 *  - the Manual — eighteen links into /trading, /journal, /research, /stress,
 *    /optimizers and /operations, beside a menu that correctly hid them.
 * Both now filter by the same role rule and the same `ADMIN_ONLY_HREFS` the
 * menu uses. The Manual keeps every sentence; the destination is marked
 * "(administrator)" instead of linked.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import GettingStarted from "@/app/getting-started/page";
import { Nav } from "@/components/Nav";
import { ADMINISTRATOR_MARK } from "@/components/ManualLink";
import { ADMIN_ONLY_HREFS } from "@/lib/navigation";
import { resetSessionForTests } from "@/lib/session";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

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

const strip = (): HTMLElement => screen.getByRole("navigation", { name: "This page" });
const tabHrefs = (): string[] =>
  [...strip().querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "");

// ── Section tabs ────────────────────────────────────────────────────────────

// OWNER17 ACCT-C: Trading · Journal · Bot are every account's own; Packages stays the administrator's.
test("a Standard account on /journal sees its own Trading tabs and none into the administrator's pages", async () => {
  account("user");
  render(<AppRoute path="/journal"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(), ["/trading", "/journal", "/bot"], "admin-only section tabs were drawn for a Standard account");
});

test("a Standard account on /research sees no section tabs either", async () => {
  account("user");
  render(<AppRoute path="/research"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(), []);
});

// OWNER17:ACCT-A superseded policy: a Standard account's menu had Research alone (no Optimize/Stress/Results rows,
// no /stress or /optimizers). New regression: the same Research rows as the owner account.
test("ACCT-A: a Standard account is offered all of Research — Optimize, Stress and Results rows too", async () => {
  account("user");
  render(<AppRoute path="/alerts"><Nav /></AppRoute>);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: /go to another part of the application/ }));
  await settle();
  const row = (href: string): Element | null => document.querySelector(`a[role="menuitem"][href="${href}"]`);
  for (const href of ["/research", "/research?tab=optimize", "/stress", "/research?tab=results"]) {
    assert.ok(row(href), `${href} is missing from a Standard account's menu`);
  }
  for (const href of ["/research", "/stress", "/optimizers", "/research?tab=optimize", "/research?tab=results"]) {
    assert.equal(ADMIN_ONLY_HREFS.has(href), false, href);
  }
  // OWNER17:ACCT-C (account cleanup Lane C): Trading is every account's own now.
  assert.ok(row("/trading"), "Trading is missing from a Standard account's menu");
});

test("a session that could not be read draws no admin-only tabs", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("down", { status: 500 }));
  render(<AppRoute path="/journal"><Nav /></AppRoute>);
  await settle(6);
  // OWNER17 ACCT-C: the account's own pages say themselves that the account could not be checked.
  assert.deepEqual(tabHrefs().filter((h) => ADMIN_ONLY_HREFS.has(h)), []);
});

test("the administrator keeps the tabs, with the page's own tab current", async () => {
  account("admin");
  render(<AppRoute path="/journal"><Nav /></AppRoute>);
  await settle(6);
  // OWNER17:PKG: Packages are retired (§8.4); the tab is gone for every account, the administrator's included.
  assert.deepEqual(tabHrefs(), ["/trading", "/journal", "/bot"]);
  const journal = strip().querySelector('a[href="/journal"]');
  assert.equal(journal?.getAttribute("aria-current"), "page");
});

test("JOURNEYS-C: the administrator's /research draws one tab strip, the page's own", async () => {
  account("admin");
  render(<AppRoute path="/research"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(), [], "the header repeats the page's Backtest/Optimize/Stress/Results tabs");
  assert.ok(strip().textContent?.includes("Research"), "the page lost its title");
});

test("JOURNEYS-C: /stress, which has no tabs of its own, keeps the Research strip", async () => {
  account("admin");
  render(<AppRoute path="/stress"><Nav /></AppRoute>);
  await settle(6);
  // UX-03: the page's own names (Backtest · Optimize · Stress · Results · Computers, the last OWNER17:CMP-08).
  assert.deepEqual(tabHrefs(), ["/research", "/research?tab=optimize", "/stress", "/research?tab=results", "/research?tab=computers"]);
});

// ── The product menu's nested rows (B11) ────────────────────────────────────

test("the menu indents a section tab under its destination", async () => {
  account("admin");
  render(<AppRoute path="/alerts"><Nav /></AppRoute>);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: /go to another part of the application/ }));
  await settle();
  const row = (href: string): Element | null => document.querySelector(`a[role="menuitem"][href="${href}"]`);
  for (const nested of ["/journal", "/bot", "/research?tab=optimize", "/stress", "/research?tab=results"]) {
    assert.equal(row(nested)?.getAttribute("data-nested"), "true", `${nested} is not marked nested`);
    assert.match(row(nested)?.className ?? "", /\bpl-5\b/, `${nested} is drawn flush`);
  }
  for (const top of ["/chart", "/trading", "/research"]) {
    assert.equal(row(top)?.getAttribute("data-nested"), null, `${top} is a destination, not a tab`);
    assert.match(row(top)?.className ?? "", /\bpl-1\b/);
  }
  for (const retired of ["/packages", "/portfolio", "/members"]) {
    assert.equal(row(retired), null, `${retired} is retired (§8.4) but still offered`);
  }
});

// ── The Manual ──────────────────────────────────────────────────────────────

const links = (): string[] => [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href") ?? "");
const adminOnly = (hrefs: string[]): string[] => hrefs.filter((h) => ADMIN_ONLY_HREFS.has(h));

test("the Manual, for a Standard account, links nothing it would be refused and marks it instead", async () => {
  account("user");
  render(<AppRoute path="/getting-started"><GettingStarted /></AppRoute>);
  await settle(6);

  assert.deepEqual(adminOnly(links()), [], "the Manual links a Standard account into a refusal");
  const marked = document.querySelectorAll("[data-admin-only-link]");
  // OWNER17 ACCT-A + ACCT-C: Research/Stress and Trading/Journal/Bot/Operations are every account's own,
  // so no destination in the Manual is the administrator's any more: nothing is marked, every one is a link.
  assert.equal(marked.length, 0, `${marked.length} destinations are still marked as the administrator's`);
  assert.equal(document.body.textContent?.includes(ADMINISTRATOR_MARK), false);
  for (const el of marked) {
    assert.ok((el.textContent ?? "").includes(ADMINISTRATOR_MARK), "a marked destination does not say why");
    assert.match(el.querySelector("span")?.className ?? "", /text-ink-faint/);
  }
  // OWNER17 ACCT-C: "Paper first" (Automations) is the account's own, so it is a link now.
  assert.equal(document.body.textContent?.includes(`Paper first ${ADMINISTRATOR_MARK}`), false);
  // Everything this account can use is still a link (OWNER17:ACCT-A: Research and Stress too;
  // OWNER17:ACCT-C: Trading, Journal and Operations too).
  for (const href of ["/chart", "/alerts", "/screener", "/shariah", "/research", "/stress", "/trading", "/journal", "/operations"]) {
    assert.ok(links().includes(href), `the Manual lost its link to ${href}`);
  }
});

test("the Manual, for the administrator, links every destination as before", async () => {
  account("admin");
  render(<AppRoute path="/getting-started"><GettingStarted /></AppRoute>);
  await settle(6);

  const hrefs = links();
  for (const href of ["/trading", "/journal", "/research", "/stress", "/optimizers", "/operations"]) {
    assert.ok(hrefs.includes(href), `the administrator's Manual lost its link to ${href}`);
  }
  assert.equal(document.querySelectorAll("[data-admin-only-link]").length, 0);
  assert.equal(document.body.textContent?.includes(ADMINISTRATOR_MARK), false);
});

test("the Manual, while the account is unreadable, marks rather than links", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("down", { status: 500 }));
  render(<AppRoute path="/getting-started"><GettingStarted /></AppRoute>);
  await settle(6);
  assert.deepEqual(adminOnly(links()), []);
});
