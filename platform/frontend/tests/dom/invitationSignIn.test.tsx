/**
 * OWNER17:INVITE-01: the sign-in page's invitation-code step on an
 * invite-only installation (`providers.invitations`), its plain refusals, and
 * the reasons an invitation round trip can come back with.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { render, closeBrowser, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import LoginPage from "@/app/login/page";
import { resetSessionForTests } from "@/lib/session";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

function me(invitations: boolean) {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: false, authEnabled: true, user: null,
    providers: { google: true, github: false, signups: !invitations, email: false, invitations },
  }));
}

test("invite-only: a new visitor enters a code, which goes to the server, not into a URL", async () => {
  me(true);
  let seen: unknown = null;
  server.routes.set("POST /api/auth/google/invite", (body) => { seen = body; return { ok: true, location: "/chart" }; });
  render(<AppRoute path="/login" query="next=%2Falerts"><LoginPage /></AppRoute>);
  await settle();

  assert.equal(screen.queryByRole("button", { name: "Create an account" }), null, "no open sign-up");
  assert.ok(screen.getByRole("link", { name: /Continue with Google/ }), "existing accounts still sign in with Google");
  fireEvent.click(screen.getByRole("button", { name: "I have an invitation code" }));
  await settle();

  assert.ok(screen.getByRole("heading", { name: "Join with an invitation" }));
  const field = screen.getByLabelText("Invitation code") as HTMLInputElement;
  const go = screen.getByRole("button", { name: "Continue with Google" }) as HTMLButtonElement;
  assert.equal(go.disabled, true, "no code, nothing to send");
  fireEvent.change(field, { target: { value: "abcde-12345-fghjk-67890" } });
  await settle();
  fireEvent.click(go);
  await settle();
  assert.deepEqual(seen, { code: "abcde-12345-fghjk-67890", next: "/alerts" });
});

test("a refused code is said plainly, and the visitor can try another", async () => {
  me(true);
  server.routes.set("POST /api/auth/google/invite", () => new Response(JSON.stringify({
    code: "invite_redeemed", error: "That invitation code has already been used. Each code works once.",
  }), { status: 409, headers: { "content-type": "application/json" } }));
  render(<AppRoute path="/login"><LoginPage /></AppRoute>);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "I have an invitation code" }));
  await settle();
  fireEvent.change(screen.getByLabelText("Invitation code"), { target: { value: "ABCDE-12345-FGHJK-67890" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
  await settle();
  const alert = screen.getByRole("alert");
  assert.equal(alert.querySelector("p")?.textContent, "That invitation code has already been used. Each code works once.");
  assert.equal((screen.getByRole("button", { name: "Continue with Google" }) as HTMLButtonElement).disabled, false);
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await settle();
  assert.ok(screen.getByRole("heading", { name: "Sign in" }), "back to sign-in");
});

test("coming back from Google with a refused invitation shows why, on the code step", async () => {
  me(true);
  render(<AppRoute path="/login" query="error=invite_account_exists"><LoginPage /></AppRoute>);
  await settle();
  assert.ok(screen.getByRole("heading", { name: "Join with an invitation" }));
  const said = screen.getByRole("alert").textContent ?? "";
  assert.match(said, /already has a Trading Scene account, so your invitation code was not used\./);
  assert.match(said, /link Google from your Profile/, "it leads to the Profile link, not to a sign-in that joins by email");
});

test("REVIEW H1 / decision 9: an unlinked Google or GitHub identity matching an account's email is sent to Profile linking, in any mode", async () => {
  for (const inviteOnly of [true, false]) {
    me(inviteOnly);
    for (const kind of ["google", "github"] as const) {
      const page = render(<AppRoute path="/login" query={`error=${kind}_link_from_profile`}><LoginPage /></AppRoute>);
      await settle();
      const label = kind === "google" ? "Google" : "GitHub";
      const said = screen.getByRole("alert").textContent ?? "";
      assert.match(said,
        new RegExp(`isn't linked to it\\. Sign in the way you usually do, then link ${label} from your Profile\\.`));
      // There is no password reset by email: the only recovery offered is the operator.
      assert.match(said, /If you can't sign in, ask this installation's operator\./);
      page.unmount();
    }
  }
});

test("a Google sign-in with no invitation says a code is needed", async () => {
  me(true);
  render(<AppRoute path="/login" query="error=invite_required"><LoginPage /></AppRoute>);
  await settle();
  assert.ok(screen.getByRole("heading", { name: "Sign in" }));
  assert.match(screen.getByRole("alert").textContent ?? "", /New accounts need an invitation code\./);
  assert.ok(screen.getByRole("button", { name: "I have an invitation code" }));
});

test("an installation that is not invite-only offers no code step", async () => {
  me(false);
  render(<AppRoute path="/login"><LoginPage /></AppRoute>);
  await settle();
  assert.equal(screen.queryByRole("button", { name: "I have an invitation code" }), null);
  assert.ok(screen.getByRole("button", { name: "Create an account" }));
});
