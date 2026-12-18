/**
 * A member's portfolio since Packages were retired (owner mission §8.4, X-21):
 * their own recorded holdings in plain figures, read-only, under a notice that
 * Packages are retired; nothing can be joined and the offer list is never
 * fetched; nothing looks like a promise of returns; and the account menu no
 * longer offers it.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import PortfolioPage from "@/app/portfolio/page";
import { Nav } from "@/components/Nav";
import { resetSessionForTests } from "@/lib/session";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const COHORT = "33333333-3333-4333-8333-333333333333";

function member(unlocked: boolean, owner = false): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "22222222-2222-4222-8222-222222222222", email: "alice@example.test", displayName: "Alice",
      avatarUrl: null, role: owner ? "admin" : "user", owner, onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, githubLinked: false, emailVerified: unlocked, twoFactorEnabled: unlocked,
      moneyFeaturesUnlocked: unlocked, createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, github: false, signups: true, email: true },
  }));
}

const HOLDING = { packageName: "Trend 1M", cohortId: COHORT, status: "running", startsAt: "2026-11-15T19:00:00.000Z",
  endsAt: "2026-11-30T19:00:00.000Z", capitalIn: "600.00000000", value: "630.00000000", paidOut: "0.00000000" };

function fixtures(over: { holdings?: unknown[]; pending?: unknown[] } = {}): void {
  server.routes.set("GET /api/portfolio", () => ({ holdings: over.holdings ?? [HOLDING], pending: over.pending ?? [] }));
  // Retired (410): the page must not ask for it.
  server.routes.set("GET /api/packages", () => ({ packages: [] }));
}

const RETIRED = "Packages are retired for now: none can be joined, and nothing new is recorded.";
const body = () => document.body.textContent ?? "";
const open = async () => { render(<AppRoute path="/portfolio"><PortfolioPage /></AppRoute>); await settle(6); };

test("a member sees their holding in the ledger's own figures, with the realized change", async () => {
  member(true);
  fixtures();
  await open();
  assert.ok(screen.getByRole("heading", { name: "Trend 1M" }));
  assert.ok(body().includes("600 USDT"));
  assert.ok(body().includes("630 USDT"));
  assert.ok(body().includes("+5.00%"));
  assert.ok(body().includes("16 Nov 2026 – 30 Nov 2026"), "dates are Karachi calendar dates");
  assert.ok(body().includes(RETIRED));
  assert.ok(body().includes("No trades were ever placed for members"));
  assert.equal(/projected|expected return|guaranteed|from closed trades|what they're worth/i.test(body()), false);
  // A result IS recorded here (630 on 600), so the no-trading line is absent.
  assert.equal(body().includes("No trading has been recorded"), false);
});

test("an approved member with no deposit recorded is told so, not shown zeros, and not promised one", async () => {
  member(true);
  fixtures({ holdings: [{ ...HOLDING, status: "open", capitalIn: "0.00000000", value: "0.00000000" }] });
  await open();
  assert.ok(body().includes("No deposit was recorded for you in this term."));
  assert.equal(body().includes("Your deposit appears here"), false, "deposits are retired");
  assert.equal(body().includes("You put in"), false, "no figures before money is recorded");
});

test("settling and settled say what's happening", async () => {
  member(true);
  fixtures({ holdings: [{ ...HOLDING, status: "settling" }, { ...HOLDING, cohortId: "x", packageName: "Old", status: "settled" }] });
  await open();
  assert.ok(body().includes("waiting for its recorded open trades to close"));
  assert.ok(body().includes("your payout can be arranged"));
  assert.ok(body().includes("Final recorded value"));
});

test("X-07: the page says Packages are retired, and no state is called Running", async () => {
  member(true);
  fixtures();
  await open();
  assert.ok(screen.getByRole("heading", { name: "My packages" }));
  assert.ok(body().includes(RETIRED));
  assert.ok(body().includes("In its term: deposits are closed, and payouts open when it ends"));
  assert.ok(body().includes("Recorded value"));
  assert.equal(/\bRunning\b|Value from closed trades/.test(body()), false, "managed-trading wording is back");
});

test("X-21: a settled cohort with no recorded trading says so", async () => {
  member(true);
  fixtures({ holdings: [{ ...HOLDING, status: "settled", value: "600.00000000" }] });
  await open();
  assert.ok(body().includes("No trading was recorded for this period."));
  assert.ok(body().includes("Your recorded value is your deposit."));
});

test("a cancelled term with no deposit does not promise one", async () => {
  member(true);
  fixtures({ holdings: [{ ...HOLDING, status: "cancelled", capitalIn: "0.00000000", value: "0.00000000" }] });
  await open();
  assert.ok(body().includes("No deposit was recorded for you in this term."));
  assert.equal(body().includes("Your deposit appears here"), false);
});

test("nothing can be joined: the offer list is never fetched and no account is asked to secure itself for it", async () => {
  for (const unlocked of [false, true]) {
    resetBrowser(); resetSessionForTests();
    member(unlocked);
    fixtures();
    await open();
    assert.equal(server.callsTo("/api/packages").length, 0, "GET /api/packages is retired");
    assert.equal(screen.queryByRole("button", { name: "Ask to join" }), null);
    assert.equal(body().includes("Packages you can join"), false);
    assert.equal(body().includes("verify your email and turn on two-factor"), false);
    assert.deepEqual(screen.queryAllByRole("button").map((b) => b.textContent), [], "a read-only page");
  }
});

test("an old join request is shown as not taken further", async () => {
  member(true);
  fixtures({ holdings: [], pending: [{ membershipId: "m1", status: "requested", cohortId: COHORT, packageName: "Swing 3M" }] });
  await open();
  assert.ok(body().includes("Swing 3M: your request to join was not taken further"));
  assert.equal(body().includes("waiting for the administrator"), false);
});

test("nothing held says so", async () => {
  member(true);
  fixtures({ holdings: [] });
  await open();
  assert.ok(body().includes("Nothing was recorded for you in a package."));
});

test("the account menu offers neither My packages nor Members, to any account", async () => {
  for (const owner of [false, true]) {
    resetBrowser(); resetSessionForTests();
    member(owner, owner);
    render(<AppRoute path="/alerts"><Nav /></AppRoute>);
    await settle(6);
    fireEvent.click(screen.getByRole("button", { name: /go to another part of the application/ }));
    await settle(3);
    const items = within(screen.getByRole("menu")).queryAllByRole("menuitem").map((i) => i.textContent ?? "");
    assert.ok(items.length > 0, "the menu opened");
    assert.equal(items.some((t) => /My packages|Members/.test(t)), false, items.join(" | "));
    assert.equal(document.querySelector('a[href="/portfolio"], a[href="/members"], a[href="/packages"]'), null);
  }
});

test("UXFIX-01 the header still names the page reached by its address, and an empty page says so", async () => {
  member(true);
  fixtures({ holdings: [] });
  render(<AppRoute path="/portfolio"><Nav /><PortfolioPage /></AppRoute>);
  await settle(8);
  const header = screen.getByRole("navigation", { name: "This page" });
  assert.match(header.textContent ?? "", /My packages/, "the header above /portfolio is blank");
  assert.ok(body().includes("Nothing was recorded for you in a package."));
  assert.ok(body().includes("The amounts this installation's operator recorded for you in a package."));
});
