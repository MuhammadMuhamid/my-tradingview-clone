/**
 * Every link is one every account can follow.
 *
 * History: two places once drew the administrator's destinations for a
 * Standard account (the header's section tabs and eighteen Manual links), and
 * both were filtered by role through `ADMIN_ONLY_HREFS` / `linksFor`, the
 * Manual marking a destination "(administrator)" instead of linking it.
 *
 * OWNER17:LANE-D supersedes that filter: one personal account type, every
 * page is the account's own (ACCT-A Research/Stress, ACCT-C Trading/Journal/
 * Bot/Operations), and the filter and the mark are gone. What is asserted now:
 * an ordinary account, the operator and a session that could not be read get
 * the SAME tabs and the SAME Manual links — no destination depends on a role.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import GettingStarted from "@/app/getting-started/page";
import { Nav } from "@/components/Nav";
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
/** The retired Manual mark for a destination an ordinary account could not open. */
const RETIRED_MARK = "(administrator)";

// ── Section tabs ────────────────────────────────────────────────────────────

// OWNER17 ACCT-C: Trading · Journal · Bot are every account's own. LANE-D: the same tabs as the operator's (below).
test("an ordinary account on /journal sees the Trading tabs, the same as every account", async () => {
  account("user");
  render(<AppRoute path="/journal"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(), ["/trading", "/journal", "/bot"], "the section tabs depend on the account");
});

// R25 (intentional, owner addendum §3): Research's tasks are the top bar's tabs, as every section's are — the page no longer draws its own strip.
test("a Standard account on /research gets Research's task tabs in the top bar, like every account", async () => {
  account("user");
  render(<AppRoute path="/research"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(), ["/research", "/research?tab=optimize", "/stress", "/research?tab=results", "/research?tab=computers"]);
});

// OWNER17:ACCT-A superseded policy: a Standard account's menu had Research alone (no Optimize/Stress/Results rows,
// no /stress or /optimizers). R23 V1 moved those rows out of the menu into the section's own tabs, for every
// account alike; the regression kept: a Standard account is offered Research and Trading, and all of Research's tasks.
test("ACCT-A: a Standard account is offered all of Research — Optimize, Stress and Results too, in Research's tabs", async () => {
  account("user");
  render(<AppRoute path="/alerts"><Nav /></AppRoute>);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: /go to another part of the application/ }));
  await settle();
  const row = (href: string): Element | null => document.querySelector(`a[role="menuitem"][href="${href}"]`);
  assert.ok(row("/research"), "Research is missing from a Standard account's menu");
  // OWNER17:ACCT-C (account cleanup Lane C): Trading is every account's own now.
  assert.ok(row("/trading"), "Trading is missing from a Standard account's menu");
});

test("ACCT-A: on /stress a Standard account's header strip offers every Research task", async () => {
  account("user");
  render(<AppRoute path="/stress"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(),
    ["/research", "/research?tab=optimize", "/stress", "/research?tab=results", "/research?tab=computers"]);
});

// LANE-D superseded "a session that could not be read draws no admin-only tabs": no tab is role-filtered,
// so it draws the same tabs; the account's own pages say themselves that the account could not be checked.
test("a session that could not be read draws the same tabs; the page itself says it could not check", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("down", { status: 500 }));
  render(<AppRoute path="/journal"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(), ["/trading", "/journal", "/bot"]);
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

test("JOURNEYS-C: the administrator's /research draws one tab strip — R25: the top bar's (the page draws none)", async () => {
  account("admin");
  render(<AppRoute path="/research"><Nav /></AppRoute>);
  await settle(6);
  assert.deepEqual(tabHrefs(), ["/research", "/research?tab=optimize", "/stress", "/research?tab=results", "/research?tab=computers"], "one strip, in the top bar");
  assert.equal(document.querySelectorAll('[role="tablist"][aria-label="Research tasks"]').length, 0, "no second strip");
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

// R20-10 superseded the 16px indent with labelled groups; R23 V1 (owner) supersedes the groups: the menu
// offers each destination once, and a section's tabs are reached on that section's pages. Kept: the
// retired destinations are offered nowhere, and no destination is nested under another in the menu.
test("the menu offers destinations, not their section tabs, and no retired page", async () => {
  account("admin");
  render(<AppRoute path="/alerts"><Nav /></AppRoute>);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: /go to another part of the application/ }));
  await settle();
  const row = (href: string): Element | null => document.querySelector(`a[role="menuitem"][href="${href}"]`);
  for (const top of ["/chart", "/screener", "/trading", "/alerts", "/research", "/operations", "/shariah"]) {
    assert.ok(row(top), `${top} is missing from the menu`);
    assert.equal(row(top)?.closest('[role="group"]'), null, `${top} is a destination of its own`);
  }
  for (const child of ["/journal", "/bot", "/stress", "/research?tab=optimize", "/research?tab=results", "/research?tab=computers"]) {
    assert.equal(row(child), null, `${child} lives in its section's tabs, not in the menu`);
  }
  for (const retired of ["/packages", "/portfolio", "/members"]) {
    assert.equal(row(retired), null, `${retired} is retired (§8.4) but still offered`);
  }
});

// ── The Manual ──────────────────────────────────────────────────────────────

const links = (): string[] => [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href") ?? "");

/** The Manual's links as one account sees them. */
async function manualLinksFor(arrange: () => void): Promise<string[]> {
  resetBrowser(); resetSessionForTests();
  arrange();
  const view = render(<AppRoute path="/getting-started"><GettingStarted /></AppRoute>);
  await settle(6);
  const hrefs = links();
  view.unmount();
  return hrefs;
}

test("the Manual, for an ordinary account, links every destination and marks none", async () => {
  account("user");
  render(<AppRoute path="/getting-started"><GettingStarted /></AppRoute>);
  await settle(6);

  // OWNER17 ACCT-A + ACCT-C + LANE-D: nothing in the Manual is another tier's, so nothing is marked.
  assert.equal(document.querySelectorAll("[data-admin-only-link]").length, 0);
  assert.equal(document.body.textContent?.includes(RETIRED_MARK), false);
  assert.equal(document.body.textContent?.includes("A Standard account"), false, "the Manual still describes a Standard tier");
  // Everything this account can use is still a link (OWNER17:ACCT-A: Research and Stress too;
  // OWNER17:ACCT-C: Trading, Journal and Operations too).
  for (const href of ["/chart", "/alerts", "/screener", "/shariah", "/research", "/stress", "/trading", "/journal", "/operations"]) {
    assert.ok(links().includes(href), `the Manual lost its link to ${href}`);
  }
});

// LANE-D superseded "the administrator's Manual links more" and "an unreadable session's Manual marks rather
// than links": the Manual is one text with one set of links for an ordinary account, the operator and an
// account that could not be checked alike.
test("the Manual's links are identical for an ordinary account, the operator and an unreadable session", async () => {
  const user = await manualLinksFor(() => account("user"));
  const operator = await manualLinksFor(() => account("admin"));
  const unreadable = await manualLinksFor(() => server.routes.set("GET /api/auth/me", () => new Response("down", { status: 500 })));
  for (const href of ["/trading", "/journal", "/research", "/stress", "/optimizers", "/operations"]) {
    assert.ok(user.includes(href), `the Manual lost its link to ${href}`);
  }
  assert.deepEqual(operator, user, "the operator's Manual differs from an ordinary account's");
  assert.deepEqual(unreadable, user, "an unreadable session's Manual differs");
});
