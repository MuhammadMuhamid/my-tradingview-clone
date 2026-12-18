/*
 * The Shariah screen, as an ordinary account sees it.
 *
 * OWNER17:ACCT-B: one ordinary personal account type. Every signed-in account
 * manages its OWN Shariah work — Mode, review horizon, evidence, decisions,
 * imports, snapshots — and the server scopes each write to that account
 * (backend tests/shariahAccountWritesDb). These tests used to prove a known
 * user got a read-only screen under "managed by the administrator"; they now
 * prove the ordinary account gets the same personal surface as any account,
 * while the installation-wide "Refresh available assets" stays absent, and
 * that while the session is still being read nobody is offered a write
 * control (the read-only view is the neutral one; `sessionUnreadable` tests
 * the failed read).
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
  id: "22222222-2222-4222-8222-222222222222", email: "trader@example.test", displayName: "Trader",
  avatarUrl: null, onboarded: true, hasPassword: true, passwordManagedByServer: false,
  googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
};

function me(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, user: { ...ACCOUNT, role },
    providers: { google: false, signups: true },
  }));
}

const AAA: ShariahAssetState = {
  assetId: "1", baseAsset: "AAA", projectName: null, binanceAvailable: true, classification: "ELIGIBLE",
  lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE", policyVersion: "TS_SHARIAH_V1",
  reason: "The ledger is the project's whole material activity.", prohibitedCategories: [],
  reviewedAt: "2026-09-01T00:00:00.000Z", publishedAt: "2026-09-02T00:00:00.000Z",
  decisionAgeDays: 30, dueForReReview: false,
};

function seed(): void {
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: ["LENDING"], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 1, active: 1, eligible: 1, review: 0, excluded: 0, dueForReReview: 0 },
    assets: [AAA],
  }));
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [{
    snapshotId: "7", policyVersion: "TS_SHARIAH_V1", contentHash: "abcdef0123456789abcdef",
    entryCount: 1, createdAt: "2026-09-01T00:00:00.000Z", createdBy: "owner",
  }] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "enforce", policyVersion: "TS_SHARIAH_V1" }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [{
    id: "1", fromMode: "off", toMode: "enforce", changedAt: "2026-09-03T00:00:00.000Z",
    changedBy: "owner", botFloorPushed: true,
  }] }));
  server.routes.set("GET /api/shariah/assets/1", () => ({
    asset: AAA,
    evidence: [{ id: "e1", url: "https://example.com/docs", title: "Protocol docs", publisher: "Example Foundation",
      retrievedAt: "2026-09-01T10:00:00.000Z", excerpt: "Describes the ledger." }],
    publications: [{ publicationId: "12", assetId: "1", policyVersion: "TS_SHARIAH_V1", classification: "ELIGIBLE",
      lifecycle: "SCREENED", reason: "Published after review.", prohibitedCategories: [], baseAssetAtPublication: "AAA",
      reviewedAt: "2026-09-01T00:00:00.000Z", publishedAt: "2026-09-02T00:00:00.000Z",
      publishedBy: "owner", evidenceIds: ["e1"], source: "manual" }],
  }));
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); seed(); });
after(closeBrowser);

async function mount(): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle();
  // SHARIAH-01: the page opens on Research; these tests are about the Status view.
  fireEvent.click(screen.getByRole("tab", { name: "Status" }));
  await settle();
}

const button = (name: string | RegExp) => screen.queryByRole("button", { name });

/** The universe opens on "Needs review"; the fixture's one asset is ELIGIBLE. */
async function showAllAssets(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Filter the screening universe" }));
  await settle();
  fireEvent.click(screen.getByRole("option", { name: "All assets" }));
  await settle();
}

test("an ordinary account gets its own full Shariah surface, and loading it writes nothing", async () => {
  me("user");
  await mount();

  // The header is the account's own, as for any account; no administrator wording.
  assert.ok(screen.getByText(/every classification is published deliberately by you, for your account/));
  assert.ok(screen.getByText(/^You publish evidence-backed screening decisions for your own account/));
  assertAbsent(screen.queryByText(/managed by the administrator/), "the old standard-account header");
  assertAbsent(screen.queryByText(/administrator/i), "any administrator wording");

  // Status view: its own Mode and re-review horizon.
  assert.ok(button(/^Turn off$/), "the account's own Mode control");
  assert.ok(screen.getByLabelText(/Days after which a settled decision is surfaced as due for re-review/),
    "the account's own re-review horizon");
  assert.ok(screen.getByText(/Your Shariah Mode: ON/));
  assert.ok(screen.getByText(/^Bot floor:/), "the Bot floor panel");
  assert.ok(screen.getByText(/Enforcement history — 1 change/));
  assert.ok(button(/^Review unresolved assets$/));

  // Screened assets: its own import, snapshots and decisions.
  fireEvent.click(screen.getByRole("tab", { name: "Screened assets" }));
  await settle();
  assert.ok(screen.getByText("Import one results file directly"));
  assert.ok(button(/Create universe snapshot/));
  assert.ok(screen.getByText("#7"), "the snapshots list");
  await showAllAssets();
  fireEvent.click(screen.getByRole("button", { name: /^AAA/ }));
  await settle();
  assert.ok(screen.getByText("Publish a decision"));
  assert.ok(button(/Record evidence/));
  assert.ok(screen.getByText("Protocol docs"), "cited evidence is shown");

  // The shared listings catalogue is installation-wide: no refresh control for any personal account.
  fireEvent.click(screen.getByRole("tab", { name: "Research" }));
  await settle();
  assertAbsent(button(/Refresh available assets/), "the installation-wide catalogue refresh");

  const writes = server.calls.filter((c) => c.path.startsWith("/api/shariah") && c.method !== "GET");
  assert.deepEqual(writes.map((c) => `${c.method} ${c.path}`), [], "opening the screen attempted a write");
});

test("the administrator keeps the whole operator surface", async () => {
  me("admin");
  await mount();
  assert.ok(screen.getByText(/every classification is published deliberately by you/));
  assert.ok(button(/^Turn off$/));
  assert.ok(screen.getByLabelText(/Days after which a settled decision is surfaced as due for re-review/));

  fireEvent.click(screen.getByRole("tab", { name: /Screened assets/ }));
  await settle();
  assert.ok(screen.getByText("Import one results file directly"));
  assert.ok(button(/Create universe snapshot/));
  await showAllAssets();

  fireEvent.click(screen.getByRole("button", { name: /^AAA/ }));
  await settle();
  assert.ok(screen.getByText("Publish a decision"));
  assert.ok(button(/Record evidence/));
});

/*
 * While the session is still being read the role is unknown. The operator's
 * controls must not flash in that window — an ordinary account would watch
 * Turn on and Sync appear and vanish — and nothing may say the screen is
 * refused either. The read-only view is the neutral one.
 */
function assertNeutral(): void {
  for (const name of [/^Turn on$/, /^Turn off$/, /Sync universe/, /Create universe snapshot/, /needing review/]) {
    assertAbsent(button(name), `the write control ${name} before the role is known`);
  }
  assertAbsent(screen.queryByLabelText(/Days after which a settled decision is surfaced as due for re-review/),
    "the re-review horizon selector before the role is known");
  assertAbsent(screen.queryByText(/published deliberately by you/), "the operator's header before the role is known");
  assertAbsent(screen.queryByText(/managed by the administrator/), "the user's header before the role is known");
  assertAbsent(screen.queryByText(/^You publish evidence-backed/), "the operator's first-person line before the role is known");
  assertAbsent(screen.queryByText(/^The administrator publishes/), "the user's line before the role is known");
  assert.ok(screen.getByText(/Screening decisions are published deliberately; nothing here is decided automatically\./),
    "the role-free header while the role is unknown");
  assertAbsent(screen.queryByText(/administrator only|operator can use it/), "a refusal for a question still being answered");
  assert.ok(screen.getByText(/Your Shariah Mode: ON/), "the screen itself is read meanwhile");
}

test("an unknown session shows the neutral read-only screen, then the administrator's controls appear", async () => {
  me("admin");
  const release = server.hold("/api/auth/me");
  await mount();
  assertNeutral();

  release();
  await settle();
  assert.ok(screen.getByText(/every classification is published deliberately by you/));
  assert.ok(screen.getByText(/^You publish evidence-backed/));
  assertAbsent(screen.queryByText(/Screening decisions are published deliberately;/), "the role-free header after the answer");
  assert.ok(button(/^Turn off$/), "the administrator's mode control");
  assert.ok(screen.getByLabelText(/Days after which a settled decision is surfaced as due for re-review/));
});

test("an unknown session shows the neutral read-only screen, then an ordinary account gets its own controls", async () => {
  me("user");
  const release = server.hold("/api/auth/me");
  await mount();
  assertNeutral();

  release();
  await settle();
  assert.ok(screen.getByText(/every classification is published deliberately by you, for your account/),
    "the account's own header once the role is known");
  assertAbsent(screen.queryByText(/Screening decisions are published deliberately;/), "the role-free header after the answer");
  assert.ok(button(/^Turn off$/), "the account's own Mode control");
  assert.ok(screen.getByLabelText(/Days after which a settled decision is surfaced as due for re-review/));
});
