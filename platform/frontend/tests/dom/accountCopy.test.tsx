/**
 * ACCT-01: the account screens say what happened and what to do, in visible
 * text, and nothing tells the reader to hover.
 *
 * The Members page these also covered is retired (owner mission §8.2/§8.4,
 * OWNER17:PKG): its old address says so in one plain sentence, to the owner
 * as to anyone, and asks the server nothing. Its full tests (Mahamid's page)
 * are in Git at the archive ref in docs/PACKAGES.md.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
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

// ── Members (retired) ───────────────────────────────────────────────────────

const OWNER_ID = "11111111-1111-4111-8111-111111111111";

function asOwner(owner = true): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: OWNER_ID, email: "boss@example.com", displayName: "Boss", role: "admin", owner, onboarded: true,
      emailVerified: true, twoFactorEnabled: false, hasPassword: true },
    providers: { google: false, github: false, signups: true, email: true },
  }));
}

for (const owner of [true, false]) {
  test(`Members: ${owner ? "the owner" : "another administrator"} is told the page is retired, in one visible sentence`, async () => {
    asOwner(owner);
    render(<AppRoute path="/members"><MembersPage /></AppRoute>);
    await settle(6);
    assert.ok(text().includes("The Members page is retired. Accounts and their roles are unchanged"));
    assert.equal(screen.queryAllByRole("button").length, 0, "no Make/Remove administrator");
    assert.equal(screen.queryByRole("table"), null, "no accounts list");
    assert.equal(server.callsTo("/api/admin/members").length, 0);
    noHover();
  });
}

