/*
 * OWNER17 SH-01 slice B1: each account owns its Shariah decisions and Mode.
 *
 * Decisions published before that are a LEGACY REFERENCE: shown beside the
 * account's own status, never as it, and adopted only by a deliberate click
 * that the server records as this account's decision naming its source. The
 * Mode badge, the toggle's words and the history say the Mode is the
 * account's, and that another account can keep the Bot floor armed.
 *
 * FIXTURE ONLY: every classification below is a labelled test fixture.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ShariahPage from "@/app/shariah/page";
import { resetSessionForTests } from "@/lib/session";
import type { ShariahAssetState } from "@/lib/shariah";

const ACCOUNT = {
  id: "22222222-2222-4222-8222-222222222222", email: "b@example.test", displayName: "B",
  avatarUrl: null, onboarded: true, hasPassword: true, passwordManagedByServer: false,
  googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
};

function me(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, user: { ...ACCOUNT, role },
    providers: { google: false, signups: true },
  }));
}

/** This account has decided nothing; the installation once published ELIGIBLE (fixture). */
const AAA: ShariahAssetState = {
  assetId: "1", baseAsset: "AAA", projectName: null, binanceAvailable: true, classification: "REVIEW",
  lifecycle: "UNSCREENED", effectiveStatus: "REVIEW", policyVersion: "TS_SHARIAH_V1",
  reason: null, prohibitedCategories: [], reviewedAt: null, publishedAt: null,
  decisionAgeDays: null, dueForReReview: false, currentPublicationId: null,
  legacyReference: { classification: "ELIGIBLE", lifecycle: "SCREENED", publicationId: "12",
    publishedAt: "2026-09-02T00:00:00.000Z", adoptable: true },
};

let adoptions: unknown[] = [];

function seed(): void {
  adoptions = [];
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: ["LENDING"], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 1, active: 1, eligible: 0, review: 1, excluded: 0, dueForReReview: 0, legacyAdoptable: 1 },
    assets: [AAA],
  }));
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  // This account's Mode is OFF (it owns the installation floor, which the Bot confirms off).
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1", botFloorApplies: true,
    botControlChannel: true, botMode: "off", botFloorExpected: "off", inSync: true }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [{
    id: "1", fromMode: "off", toMode: "enforce", changedAt: "2026-09-03T00:00:00.000Z",
    changedBy: "Administrator", botFloorPushed: true, policyVersion: "TS_SHARIAH_V1", scope: "legacy",
  }] }));
  server.routes.set("GET /api/shariah/assets/1", () => ({
    asset: AAA,
    evidence: [{ id: "e1", url: "https://example.invalid/fixture", title: "Synthetic fixture", publisher: "Test fixture",
      retrievedAt: "2026-09-01T10:00:00.000Z", excerpt: null }],
    publications: [{ publicationId: "12", assetId: "1", policyVersion: "TS_SHARIAH_V1", classification: "ELIGIBLE",
      lifecycle: "SCREENED", reason: "LABELLED TEST FIXTURE — legacy.", prohibitedCategories: [], baseAssetAtPublication: "AAA",
      reviewedAt: "2026-09-01T00:00:00.000Z", publishedAt: "2026-09-02T00:00:00.000Z",
      publishedBy: "owner", evidenceIds: ["e1"], source: "manual", scope: "legacy", adoptedFromPublicationId: null }],
  }));
  server.routes.set("POST /api/shariah/legacy/adopt", (body) => {
    adoptions.push(body);
    return { adopted: [{ assetId: "1", publicationId: "40", adoptedFromPublicationId: "12", classification: "ELIGIBLE" }], skipped: [] };
  });
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); seed(); });
after(closeBrowser);

async function mount(): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle();
  fireEvent.click(screen.getByRole("tab", { name: "Status" }));
  await settle();
}

const button = (name: string | RegExp) => screen.queryByRole("button", { name });

test("ACCT-B H1: a friend's Mode ON is the friend's own; the owner's Bot floor is not theirs, and is explained in words", async () => {
  // A friend's ordinary account: Mode ON; the Bot floor follows the installation owner, so the server neither reads nor pushes it.
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "enforce", policyVersion: "TS_SHARIAH_V1", botFloorApplies: false,
    botControlChannel: null, botMode: null, botFloorExpected: null, inSync: null }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [
    { id: "2", fromMode: "off", toMode: "enforce", changedAt: "2026-12-18T00:00:00.000Z",
      changedBy: "friend@example.test", botFloorPushed: false, policyVersion: "TS_SHARIAH_V1", scope: "account" },
    { id: "1", fromMode: "off", toMode: "enforce", changedAt: "2026-09-03T00:00:00.000Z",
      changedBy: "Before accounts (shared record)", botFloorPushed: true, policyVersion: "TS_SHARIAH_V1", scope: "legacy" },
  ] }));
  me("user");
  await mount();
  assert.ok(screen.getByText(/^Your Shariah Mode: ON/));
  assert.ok(screen.getByText("Bot floor: not used by your account"));
  assert.ok(screen.getByText(/every BUY this Platform places for your account is checked\s+against your own decisions/));
  assertAbsent(screen.queryByText(/out of sync/), "a floor that follows another account is not drift");
  assertAbsent(screen.queryByText(/Bot floor: not armed/), "nor a fault");
  assertAbsent(screen.queryByText(/Bot floor NOT moved/), "the friend's own change had no floor to move");
  assert.ok(screen.getByText(/installation-wide, before each account had its own Mode/), "the legacy Mode change is labelled");
  assert.ok(screen.getByText("Bot floor moved"), "the legacy change still says what it did");
});

test("legacy decisions are a reference; adopting all of them is one deliberate click", async () => {
  me("admin");
  await mount();
  const notice = document.querySelector("[data-legacy-adoption]");
  assert.match(notice?.textContent ?? "", /1 legacy installation decision from before each account\s+owned its decisions is shown as a reference\. It does not\s+apply to your account until you adopt it; your own decisions are never replaced\./);
  assert.deepEqual(adoptions, [], "nothing is adopted by opening the page");
  fireEvent.click(button("Adopt all as my decisions")!);
  await settle();
  // Review #8: it asks first, saying what would be adopted.
  assert.deepEqual(adoptions, [], "the first click only asks");
  assert.match(document.querySelector("[data-legacy-adoption-confirm]")?.textContent ?? "",
    /Adopt 1 legacy decision as your own \(1 ELIGIBLE\)\? The oldest was published .*the original stays recorded as its source\./);
  fireEvent.click(button("Cancel")!);
  await settle();
  assertAbsent(document.querySelector("[data-legacy-adoption-confirm]"), "Cancel adopts nothing");
  assert.deepEqual(adoptions, []);
  fireEvent.click(button("Adopt all as my decisions")!);
  await settle();
  fireEvent.click(button("Adopt 1")!);
  await settle(6);
  assert.deepEqual(adoptions, [{ all: true }]);
  assert.ok(screen.getByText(/Adopted 1 legacy decision as your own\./));
});

test("the asset panel shows the legacy decision beside this account's status and adopts it individually", async () => {
  me("admin");
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "Screened assets" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /^AAA/ }));
  await settle();
  // This account's status, not the legacy ELIGIBLE.
  assert.match(document.querySelector("[data-buy-permission]")?.textContent ?? "", /^Mode OFF: BUYs are not screened\. Selling/);
  assert.match(document.querySelector("[data-legacy-reference]")?.textContent ?? "",
    /Legacy installation decision \(from before each account owned its decisions\): ELIGIBLE · decision #12\. It is a reference only: it does not\s+apply to your account's trades unless you adopt it\./);
  assert.ok(document.querySelector("[data-legacy-publication]"), "the legacy row in the history is labelled");
  fireEvent.click(button("Adopt as my decision")!);
  await settle(6);
  assert.deepEqual(adoptions, [{ assetIds: ["1"] }]);
  assert.ok(screen.getByText(/Adopted the legacy decision for AAA as your own \(decision #40, from legacy #12\)\./));
});

// OWNER17:ACCT-B (rewritten from "offered no adoption control"): every account may adopt the shared
// legacy reference deliberately — into its own account (the server scopes it; shariahAccountWritesDb).
test("an ordinary account sees the reference and may adopt it deliberately into its own account", async () => {
  me("user");
  await mount();
  assert.ok(document.querySelector("[data-legacy-adoption]"));
  assert.ok(button("Adopt all as my decisions"), "the account's own deliberate adoption");
  assert.deepEqual(adoptions, [], "nothing is adopted without the click and the confirmation");
});
