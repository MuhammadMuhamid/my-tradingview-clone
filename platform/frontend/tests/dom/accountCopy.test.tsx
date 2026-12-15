/**
 * ACCT-01: the account screens and the Members page say what happened and
 * what to do, in visible text, and nothing tells the reader to hover.
 *
 * Members fixtures follow Mahamid's `backend/tests/membersDb.test.ts`: the
 * owner boss@example.com, ada@example.com promoted to administrator,
 * bob@example.com a standard account, and the original administrator.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import LoginPage from "@/app/login/page";
import MembersPage from "@/app/members/page";
import OnboardingPage from "@/app/onboarding/page";
import { ErrorDetails } from "@/components/ErrorDetails";
import { ErrorNotice } from "@/components/ui";
import { resetSessionForTests } from "@/lib/session";
import { SERVER_FAILED, SIGNIN_EXPIRED } from "@/lib/accountCopy";
import { UNRECOGNISED_FAILURE } from "@/lib/errorCopy";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const failing = (status: number, error: string, extra: Record<string, unknown> = {}) => () =>
  new Response(JSON.stringify({ error, ...extra }), { status, headers: { "content-type": "application/json" } });
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const text = () => document.body.textContent ?? "";
const noHover = () => assert.doesNotMatch(text(), /hover/i, "no copy may send the reader to hover");

function signedOut(): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: false, authEnabled: true, user: null,
    providers: { google: false, github: false, signups: true, email: true },
  }));
}

async function signIn(): Promise<void> {
  render(<AppRoute path="/login"><LoginPage /></AppRoute>);
  await settle(4);
  type(/Email or username/, "bob@example.com");
  type("Password", "nope");
  click("Sign in");
  await settle(4);
}

// ── errorCopy, as rendered ──────────────────────────────────────────────────

test("an unrecognised failure renders a plain sentence, not a hover prompt", async () => {
  render(<ErrorNotice error="Bot is halted" what="the timeline" />);
  await settle();
  assert.match(screen.getByRole("alert").textContent ?? "", new RegExp(`Could not load the timeline\\. ${UNRECOGNISED_FAILURE}`));
  noHover();
});

test("Details shows the cause only when it adds something", async () => {
  const { unmount } = render(<div><ErrorDetails detail="502 Bad Gateway: upstream" shown={SERVER_FAILED} /></div>);
  await settle();
  const details = document.querySelector("details");
  assert.ok(details, "a Details disclosure");
  assert.equal(details!.querySelector("summary")!.textContent, "Details");
  assert.match(details!.textContent ?? "", /502 Bad Gateway: upstream/);
  unmount();
  render(<div><ErrorDetails detail="That code isn't correct." shown="That code isn't correct." /><ErrorDetails detail="" /></div>);
  await settle();
  assertAbsent(document.querySelector("details"), "no Details that repeats the sentence, or is empty");
});

// ── sign-in, sign-up, two-factor, onboarding ────────────────────────────────

test("a wrong password says what to check, not the server's terse words", async () => {
  signedOut();
  server.routes.set("POST /api/auth/login", failing(401, "Incorrect email or password"));
  await signIn();
  const alert = screen.getByRole("alert");
  assert.match(alert.textContent ?? "", /That email or username and password don't match\. Check both and try again/);
  assertAbsent(alert.querySelector("details"), "the sentence is the whole answer");
  assert.equal((screen.getByRole("button", { name: "Sign in" }) as HTMLButtonElement).disabled, false);
  noHover();
});

test("a server failure is a plain sentence with the raw text behind Details", async () => {
  signedOut();
  server.routes.set("POST /api/auth/login", failing(500, "Internal Server Error"));
  await signIn();
  const alert = screen.getByRole("alert");
  assert.equal(alert.querySelector("p")!.textContent, SERVER_FAILED);
  assert.match(alert.querySelector("details")!.textContent ?? "", /Internal Server Error/);
});

test("sign-up with an address in use is neutral and points to sign-in", async () => {
  signedOut();
  server.routes.set("POST /api/auth/signup", failing(409, "An account with this email already exists. Sign in instead."));
  render(<AppRoute path="/login" query="mode=signup"><LoginPage /></AppRoute>);
  await settle(4);
  type("Email", "ada@example.com");
  type("Password", "long enough password");
  click("Create account");
  await settle(4);
  const alert = screen.getByRole("alert").textContent ?? "";
  assert.match(alert, /We couldn't create an account with this email\. If you already have an account, sign in instead\./);
  assert.doesNotMatch(alert, /already exists/);
});

test("the two-factor step explains its fields, says what to do, and offers Start over", async () => {
  signedOut();
  server.routes.set("POST /api/auth/2fa/login", failing(401, "That sign-in took too long. Start again."));
  render(<AppRoute path="/login" query="step=2fa&next=%2Fchart"><LoginPage /></AppRoute>);
  await settle(4);
  assert.match((screen.getByLabelText("Code") as HTMLElement).getAttribute("data-help") ?? "", /changes every 30 seconds/);
  type("Code", "123456");
  await settle(4);
  assert.equal(screen.getByRole("alert").querySelector("p")!.textContent, SIGNIN_EXPIRED);
  const startOver = screen.getByRole("link", { name: "Start over" });
  assert.equal(startOver.getAttribute("href"), "/login?next=%2Fchart");
  click("Use a recovery code");
  await settle(2);
  assert.match(screen.getByLabelText("Recovery code").getAttribute("data-help") ?? "", /Each code works once/);
  noHover();
});

test("onboarding: a lost session says to sign in again, and an empty pick says why the button is off", async () => {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "u-bob", email: "bob@example.com", displayName: "Bob", role: "user", onboarded: false, emailVerified: true },
    providers: { google: false, github: false, signups: true, email: true },
  }));
  server.routes.set("POST /api/auth/onboarding", failing(401, "not authenticated"));
  render(<AppRoute path="/onboarding"><OnboardingPage /></AppRoute>);
  await settle(4);
  click("Continue");
  await settle(2);
  for (const coin of ["BTC", "ETH", "SOL"]) fireEvent.click(screen.getByRole("button", { name: coin }));
  await settle(2);
  assert.ok(text().includes("Pick at least one coin, or choose Skip for now."));
  click("Skip for now");
  await settle(4);
  const alert = screen.getByRole("alert").textContent ?? "";
  assert.match(alert, /Setup isn't finished\. You have been signed out\. Sign in again/);
  assert.doesNotMatch(alert, /not authenticated/);
});

// ── Members (Mahamid's page; copy only) ─────────────────────────────────────

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const MEMBERS = [
  { id: "33333333-3333-4333-8333-333333333333", email: "bob@example.com", displayName: "Bob", role: "user",
    emailVerified: true, signedUpWith: ["password"], createdAt: "2026-12-13T00:00:00.000Z", lastLoginAt: null, original: false },
  { id: "22222222-2222-4222-8222-222222222222", email: "ada@example.com", displayName: "Ada", role: "admin",
    emailVerified: true, signedUpWith: ["password"], createdAt: "2026-12-12T00:00:00.000Z", lastLoginAt: null, original: false },
  { id: OWNER_ID, email: "boss@example.com", displayName: "Boss", role: "admin",
    emailVerified: true, signedUpWith: ["password"], createdAt: "2026-12-11T00:00:00.000Z", lastLoginAt: null, original: false },
  { id: "00000000-0000-4000-8000-000000000001", email: null, displayName: "owner", role: "admin",
    emailVerified: false, signedUpWith: [], createdAt: "2026-10-01T00:00:00.000Z", lastLoginAt: null, original: true },
];

function asOwner(owner = true): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: OWNER_ID, email: "boss@example.com", displayName: "Boss", role: "admin", owner, onboarded: true,
      emailVerified: true, twoFactorEnabled: false, hasPassword: true },
    providers: { google: false, github: false, signups: true, email: true },
  }));
  server.routes.set("GET /api/admin/members", () => ({ members: MEMBERS, you: OWNER_ID }));
}

const row = (email: string) => screen.getByText(email).closest("tr") as HTMLElement;

test("Members: one-line purpose and the roles explained", async () => {
  asOwner();
  render(<AppRoute path="/members"><MembersPage /></AppRoute>);
  await settle(6);
  assert.ok(text().includes("People who can sign in to this Trading Scene, and who are administrators."));
  for (const term of ["Main administrator (you)", "Administrator", "Member", "Original administrator"]) {
    assert.ok(screen.getAllByText(term).some((el) => el.tagName === "DT"), term);
  }
  noHover();
});

test("Members: standard, promoted and owner rows keep their actions; locked rows say why", async () => {
  asOwner();
  render(<AppRoute path="/members"><MembersPage /></AppRoute>);
  await settle(6);
  // Standard account: can be promoted, labelled Member.
  assert.ok(within(row("bob@example.com")).getByRole("button", { name: "Make administrator" }));
  assert.ok(within(row("bob@example.com")).getByText("Member"));
  // Promoted administrator: can be demoted.
  assert.ok(within(row("ada@example.com")).getByRole("button", { name: "Remove administrator" }));
  // The owner's own row: no button, and the reason in words.
  const mine = row("boss@example.com");
  assert.equal(within(mine).queryAllByRole("button").length, 0);
  assert.ok(within(mine).getByText("You can't change your own role."));
  assert.ok(within(mine).getByText("you · main administrator"));
  // The original administrator: no button, and why.
  const original = screen.getAllByText("original administrator")[0]!.closest("tr") as HTMLElement;
  assert.equal(within(original).queryAllByRole("button").length, 0);
  assert.ok(within(original).getByText("The original administrator's role never changes."));
});

test("Members: a refused role change shows the server's sentence, and the dialog stays open", async () => {
  asOwner();
  server.routes.set(`POST /api/admin/members/${MEMBERS[0]!.id}/role`,
    failing(400, "Your password isn't correct."));
  render(<AppRoute path="/members"><MembersPage /></AppRoute>);
  await settle(6);
  fireEvent.click(within(row("bob@example.com")).getByRole("button", { name: "Make administrator" }));
  await settle(4);
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/password/i), { target: { value: "wrong" } });
  await settle(2);
  fireEvent.click(within(dialog).getByRole("button", { name: "Make administrator" }));
  await settle(6);
  assert.ok(document.body.contains(dialog));
  assert.ok(within(dialog).getByText(/Your password isn't correct\./));
});

test("Members: a failed list read says why, once, without a hover prompt", async () => {
  asOwner();
  server.routes.set("GET /api/admin/members", failing(403, "Only the main administrator can manage members.", { code: "owner_only" }));
  render(<AppRoute path="/members"><MembersPage /></AppRoute>);
  await settle(6);
  assert.equal(screen.getByRole("alert").textContent,
    "Could not load the members list. Only the main administrator can manage members.");
  noHover();
});

test("Members: anyone but the owner is told who can see it", async () => {
  asOwner(false);
  render(<AppRoute path="/members"><MembersPage /></AppRoute>);
  await settle(6);
  assert.ok(text().includes("Only the main administrator can see the members list"));
  assert.equal(server.callsTo("/api/admin/members").length, 0);
});
