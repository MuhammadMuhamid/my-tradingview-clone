/*
 * OWNER17 SH-01 B1 (review #2/#3): automations created before each account
 * owned its Shariah decisions have no owner. The Automations page says so in
 * plain words — no account's decisions apply, so they do not buy while anyone
 * enforces Shariah Mode — and only the installation owner is offered "Claim as
 * mine" per row and "Claim all", which asks first.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import DeploymentsPage from "@/app/trading/page";
import { loadSession, resetSessionForTests } from "@/lib/session";
import type { Deployment } from "@/lib/types";

const OWNED = "33333333-3333-4333-8333-333333333333";
const LEGACY = "44444444-4444-4444-8444-444444444444";
const deployment = (id: string, ownerUserId: string | null): Deployment => ({
  id, revision: `rev-${id}`, strategyId: 1, configId: null, symbol: id === OWNED ? "SOLUSDT" : "BTCUSDT", timeframe: "15m",
  params: {}, status: "paused", delivery: "paper", webhookUrl: null, botUuid: null, ownerUserId,
  buyQuoteQty: 25, runtimeState: { position: "flat", entryPrice: null }, lastBarTime: null,
  createdAt: "2026-12-14T00:00:00.000Z",
} as Deployment);

/*
 * OWNER17:LANE-D: the installation owner is the ONE owner account (ADMIN_USER_ID), as the backend's
 * `deployments.ts` `isLegacyOwner` decides (ACCT-C review M5). This fixture used to make an
 * OWNER_EMAIL administrator (`owner: true`, another id) the owner — superseded. The other case is
 * now that very account: `owner: true` but not the owner account, and offered no claim.
 */
const OWNER_ACCOUNT = "00000000-0000-4000-8000-000000000001";
const OTHER_OPERATOR = "22222222-2222-4222-8222-222222222222";
let myId = OWNER_ACCOUNT;
function me(owner: boolean): void {
  myId = owner ? OWNER_ACCOUNT : OTHER_OPERATOR;
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: myId, email: "trader@example.test", displayName: "Trader",
      avatarUrl: null, role: "admin", owner: true, onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, githubLinked: false, emailVerified: true, twoFactorEnabled: true,
      moneyFeaturesUnlocked: true, createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, github: false, signups: true, email: false },
  }));
}

let claimed: string[] = [];
beforeEach(() => {
  resetBrowser(); resetSessionForTests(); claimed = [];
  let rows = [deployment(OWNED, myId), deployment(LEGACY, null)];
  server.routes.set("GET /api/deployments", () => rows);
  server.routes.set("/api/alerts", () => []);
  server.routes.set("/api/ops/runner", () => ({ state: "live", evaluating: true, reason: "lease" }));
  server.routes.set(`POST /api/deployments/${LEGACY}/claim`, () => {
    claimed.push(LEGACY); rows = rows.map((d) => d.id === LEGACY ? { ...d, ownerUserId: "me" } : d); return rows[1];
  });
  server.routes.set("POST /api/deployments/claim-legacy", () => {
    claimed.push("all"); rows = rows.map((d) => ({ ...d, ownerUserId: d.ownerUserId ?? "me" })); return { claimed: [LEGACY] };
  });
});
after(closeBrowser);

async function mount(owner: boolean): Promise<void> {
  me(owner);
  await loadSession();
  render(<DeploymentsPage />);
  await settle(6);
}

test("an ownerless automation is marked, and the reason is one plain sentence", async () => {
  await mount(true);
  assert.match(document.querySelector("[data-ownerless-automations]")?.textContent ?? "",
    /1 automation has no owning account\s+because it was created before each account owned its Shariah\s+decisions\. Without an owner no account's decisions apply, so while anyone here has Shariah Mode on, it does not buy \(selling is never blocked\)\./);
  assert.equal(document.querySelectorAll("[data-ownerless]").length, 1, "only the ownerless row is marked");
  assert.equal(screen.getAllByRole("button", { name: "Claim as mine" }).length, 1, "only on the ownerless row");
});

test("the owner claims one row", async () => {
  await mount(true);
  fireEvent.click(screen.getByRole("button", { name: "Claim as mine" }));
  await settle(6);
  assert.deepEqual(claimed, [LEGACY]);
  assertAbsent(document.querySelector("[data-ownerless-automations]"), "nothing ownerless is left");
});

test("Claim all asks first; Cancel claims nothing, confirming claims them all", async () => {
  await mount(true);
  fireEvent.click(screen.getByRole("button", { name: "Claim all" }));
  await settle();
  const ask = screen.getAllByRole("dialog").find((d) => /Claim 1 automation as yours\?/.test(d.textContent ?? ""));
  assert.ok(ask, "Claim all did not ask");
  assert.match(ask.textContent ?? "", /trade under your Shariah Mode and your decisions\. Each claim is recorded in the audit log\./);
  fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
  await settle();
  assert.deepEqual(claimed, []);
  fireEvent.click(screen.getByRole("button", { name: "Claim all" }));
  await settle();
  const again = screen.getAllByRole("dialog").find((d) => /Claim 1 automation as yours\?/.test(d.textContent ?? ""))!;
  fireEvent.click(within(again).getByRole("button", { name: "Claim all" }));
  await settle(6);
  assert.deepEqual(claimed, ["all"]);
});

test("another operator account (even the OWNER_EMAIL one) is told who can claim, and is offered no claim control", async () => {
  await mount(false);
  assert.match(document.querySelector("[data-ownerless-automations]")?.textContent ?? "", /Only the installation owner can claim them\./);
  assertAbsent(screen.queryByRole("button", { name: "Claim as mine" }), "the per-row claim");
  assertAbsent(screen.queryByRole("button", { name: "Claim all" }), "the claim-all control");
});
