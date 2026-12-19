/**
 * Account pages, opened by URL, in every session state.
 *
 * OWNER17:LANE-D: the file keeps its name for history. The administrator-only
 * page (`AdminOnlyPage`, its "This page is for the administrator" refusal and
 * `ADMIN_ONLY_PAGE_NOTICE`) is gone: one personal account type, every page
 * is the account's own (`components/AccountPage`). Superseded expectations are
 * marked below; the session-state guarantees (unknown / unreadable / signed
 * out mount nothing and fetch nothing) are unchanged.
 *
 * History (OWNER17 ACCT-C): /trading, /journal and /bot became every account's
 * own, and /operations a personal view.
 *
 * The navigation hides /research, /stress and /optimizers from an ordinary
 * account, but typing the address still drew the
 * whole page: the Journal's filter form, then "Could not load the Journal
 * evidence. Hover for the reason reported." — the reason ("available to the
 * administrator only") was a tooltip. The contract (§1.3) says an entitlement
 * limit is stated, never hidden behind a control that appears to work.
 *
 * Now the page says so in its copy, offers the chart, and is not mounted at
 * all — so nothing on it asks the server for anything. The administrator (and
 * an instance without accounts) get the page exactly as before. A session that
 * could not be read gets neither: it is told the account could not be checked,
 * and offered Retry.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import JournalPage from "@/app/journal/page";
import DeploymentsPage from "@/app/trading/page";
import { SESSION_SIGNED_OUT_NOTICE, SESSION_UNREADABLE_NOTICE } from "@/components/AccountPage";
import { resetSessionForTests } from "@/lib/session";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

/** The retired refusal (LANE-D): asserted ABSENT everywhere below — no account is told a page is another tier's. */
const NOTICE = "This page is for the administrator. It acts on the platform owner's exchange account, "
  + "bots or research jobs. Your account can use the chart, Screener, alerts, watchlists, layouts, "
  + "Pine scripts and the Shariah screen.";

function account(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: {
      id: "22222222-2222-4222-8222-222222222222", email: "trader@example.test", displayName: "Trader",
      avatarUrl: null, role, onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
    },
    providers: { google: false, signups: true },
  }));
}

function tradingFixtures(): void {
  server.routes.set("GET /api/deployments", () => []);
  server.routes.set("/api/alerts", () => []);
}

/** Every request the page made, other than the one shared session read. */
const pageCalls = () => server.calls.filter((c) => !c.path.startsWith("/api/auth/me"));
const body = () => document.body.textContent ?? "";

// LANE-D superseded "the exact notice copy" (the notice no longer exists). New regression: no account page
// source carries the refusal or the role-tier wrapper any more.
test("no account page is wrapped in an administrator-only refusal", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  for (const page of ["app/journal/page.tsx", "app/trading/page.tsx", "app/bot/page.tsx", "app/operations/page.tsx"]) {
    const source = readFileSync(join(process.cwd(), page), "utf8");
    assert.doesNotMatch(source, /AdminOnlyPage|ADMIN_ONLY_PAGE_NOTICE|This page is for the administrator/, page);
    assert.match(source, /<AccountPage\b/, `${page} no longer waits for the account`);
  }
});

// OWNER17 ACCT-C supersedes "an ordinary account opening /journal or /trading is told it is the
// administrator's page": both are every signed-in account's OWN (the backend filters each source to
// the account). The session-state guarantees below are unchanged: an unknown, unreadable or
// signed-out session mounts nothing and fetches nothing.
test("ACCT-C: an ordinary account opens its own /journal: the form is drawn and its Journal is read", async () => {
  account("user");
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);

  assert.ok(screen.getByRole("heading", { level: 1, name: "Journal" }));
  assert.ok(document.querySelector("form"), "the filter form is drawn");
  assert.equal(body().includes(NOTICE), false);
  assert.ok(server.callsTo("/api/journal").length >= 1, "the account's own journal was read");
});

test("ACCT-C: an ordinary account opens its own /trading: its automations are read and it may create one", async () => {
  account("user");
  tradingFixtures();
  render(<AppRoute path="/trading"><DeploymentsPage /></AppRoute>);
  await settle(6);

  assert.ok(screen.getByRole("heading", { level: 1, name: "Automations" }));
  assert.ok(screen.getByRole("button", { name: "+ New automation" }));
  assert.equal(body().includes(NOTICE), false);
  assert.ok(server.callsTo("/api/deployments").length >= 1, "the account's own automations were read");
});

test("the operator gets the same /journal as every account", async () => {
  account("admin");
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);

  assert.ok(screen.getByRole("heading", { level: 1, name: "Journal" }));
  assert.ok(document.querySelector("form"), "the filter form is drawn");
  assert.ok(screen.getByLabelText("From (UTC date)"));
  assert.equal(body().includes(NOTICE), false);
  assert.ok(server.callsTo("/api/journal").length >= 1, "the journal was not read");
});

test("the operator gets the same /trading as every account", async () => {
  account("admin");
  tradingFixtures();
  render(<AppRoute path="/trading"><DeploymentsPage /></AppRoute>);
  await settle(6);

  assert.ok(screen.getByRole("heading", { level: 1, name: "Automations" }));
  assert.ok(screen.getByRole("button", { name: "+ New automation" }));
  assert.equal(body().includes(NOTICE), false);
  assert.ok(server.callsTo("/api/deployments").length >= 1, "the automations were not read");
});

test("a session that could not be read (500) does not mount the page: it says so, and offers Retry", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("upstream down", { status: 500 }));
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);

  assert.ok(screen.getByRole("heading", { level: 1, name: "Journal" }), "the page keeps its own title");
  assert.equal(screen.getByRole("alert").textContent, SESSION_UNREADABLE_NOTICE);
  assert.equal(SESSION_UNREADABLE_NOTICE,
    "Your account could not be checked — the server did not answer. Nothing on this page is offered until it can be.");
  assert.equal(document.querySelector("form"), null, "the form was drawn for an unknown account");
  assert.equal(screen.queryByLabelText("From"), null);
  assert.equal(body().includes(NOTICE), false, "the refusal is a guess when the account is not known");
  assert.equal(body().includes("Could not load"), false);
  assert.deepEqual(pageCalls(), [], "the page asked the server for something");
  assert.ok(screen.getByRole("button", { name: "Retry" }));
  const chart = screen.getByRole("button", { name: "Open the chart" }).closest("a");
  assert.equal(chart?.getAttribute("href"), "/chart");
});

test("a session read that never reached the server is the same honest state", async () => {
  server.offline = true;
  render(<AppRoute path="/trading"><DeploymentsPage /></AppRoute>);
  await settle(6);
  server.offline = false;

  assert.equal(screen.getByRole("alert").textContent, SESSION_UNREADABLE_NOTICE);
  assert.equal(screen.queryByRole("button", { name: "+ New automation" }), null);
  assert.equal(server.callsTo("/api/deployments").length, 0);
  assert.ok(screen.getByRole("button", { name: "Retry" }));
});

test("Retry reads the session again, and the account then gets the page", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("upstream down", { status: 500 }));
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);
  assert.equal(document.querySelector("form"), null);

  account("admin");
  screen.getByRole("button", { name: "Retry" }).click();
  await settle(6);
  assert.ok(document.querySelector("form"), "the account's form once the account is known");
  assert.equal(body().includes(SESSION_UNREADABLE_NOTICE), false);
  assert.ok(server.callsTo("/api/journal").length >= 1, "the journal was not read");
});

test("a session the server answered as signed out offers sign-in, not the page", async () => {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: false, authEnabled: true, user: null, providers: { google: false, signups: true },
  }));
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);

  assert.equal(screen.getByRole("alert").textContent, SESSION_SIGNED_OUT_NOTICE);
  assert.equal(document.querySelector("form"), null);
  assert.deepEqual(pageCalls(), []);
  const signIn = screen.getByRole("button", { name: "Sign in" }).closest("a");
  assert.match(signIn?.getAttribute("href") ?? "", /^\/login(\?next=%2F)/, "Sign in returns to the page it was offered on");
});

test("an instance without accounts gets the page as before", async () => {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: false, authEnabled: false, user: null, providers: { google: false, signups: true },
  }));
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);

  assert.ok(document.querySelector("form"));
  assert.equal(body().includes(NOTICE), false);
  assert.equal(body().includes(SESSION_UNREADABLE_NOTICE), false);
  assert.ok(server.callsTo("/api/journal").length >= 1);
});

/*
 * While the one shared session read is in flight the role is UNKNOWN: the page
 * must neither be mounted (its admin-only controls would flash) nor refused
 * (the notice would be a guess). It says it is checking, and asks for nothing.
 */
function assertCheckingAccount(): void {
  assert.ok(screen.getByRole("heading", { level: 1, name: "Journal" }), "the page keeps its own title");
  assert.ok(body().includes("Checking your account…"), "the neutral state says what it is waiting for");
  assert.equal(document.querySelector("form"), null, "the Journal form flashed before the role was known");
  assert.equal(body().includes(NOTICE), false, "the restriction was shown before the role was known");
  assert.equal(screen.queryByRole("alert"), null, "no failure for a question still being answered");
  assert.deepEqual(pageCalls(), [], "the page asked the server for something before the role was known");
}

test("an unknown session shows /journal as neutral, then the operator gets the page", async () => {
  account("admin");
  const release = server.hold("/api/auth/me");
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);
  assertCheckingAccount();

  release();
  await settle(6);
  assert.ok(document.querySelector("form"), "the filter form is drawn once the account is known");
  assert.equal(body().includes("Checking your account…"), false);
  assert.equal(body().includes(NOTICE), false);
  assert.ok(server.callsTo("/api/journal").length >= 1, "the journal was not read");
});

// OWNER17 ACCT-C: still neutral while unknown; once known, an ordinary account gets its OWN Journal.
test("an unknown session shows /journal as neutral, then an ordinary account gets its own Journal", async () => {
  account("user");
  const release = server.hold("/api/auth/me");
  render(<AppRoute path="/journal"><JournalPage /></AppRoute>);
  await settle(6);
  assertCheckingAccount();

  release();
  await settle(6);
  assert.equal(body().includes(NOTICE), false);
  assert.ok(document.querySelector("form"), "the account's own Journal form once it is known");
  assert.equal(body().includes("Checking your account…"), false);
  assert.ok(server.callsTo("/api/journal").length >= 1);
});
