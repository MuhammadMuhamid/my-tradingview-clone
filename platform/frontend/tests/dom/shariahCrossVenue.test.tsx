/*
 * R21 item 4 (R20-Q4): research reuse across venues is shown with the mapping
 * entry and its evidence, says why other listings are not grouped, and reuses
 * a finding only for the listings the account ticks, after one confirmation.
 * A reused decision's history names the original research and the mapping.
 *
 * FIXTURE ONLY: every classification below is a labelled test fixture.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ShariahPage from "@/app/shariah/page";
import { resetSessionForTests } from "@/lib/session";
import type { CrossVenueOverview, ShariahAssetState } from "@/lib/shariah";

const ACCOUNT = {
  id: "22222222-2222-4222-8222-222222222222", email: "b@example.test", displayName: "B",
  avatarUrl: null, onboarded: true, hasPassword: true, passwordManagedByServer: false,
  googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
};
const KR_USD = "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot";
const KR_EUR = "instrument:v1:KRAKEN:spot:XBT:EUR:EUR:spot";
const ev = (publisher: string) => ({ document: `${publisher} asset metadata`, publisher, url: `https://${publisher.toLowerCase()}.example/asset`,
  date: "2026-12-19", statement: `${publisher} names it Bitcoin (fixture).` });

/** Binance BTC: this account's decision is a reuse of its Coinbase research (fixture). */
const BTC: ShariahAssetState = {
  assetId: "7", baseAsset: "BTC", projectName: null, binanceAvailable: true, classification: "ELIGIBLE",
  lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE", policyVersion: "TS_SHARIAH_V1",
  reason: "Reused (fixture).", prohibitedCategories: [], reviewedAt: "2026-12-01T00:00:00.000Z", publishedAt: "2026-12-19T00:00:00.000Z",
  decisionAgeDays: 18, dueForReReview: false, currentPublicationId: "61", legacyReference: null,
};

const OVERVIEW: CrossVenueOverview = {
  mappingVersion: "TS_UNDERLYING_IDENTITY_V1", reviewedAt: "2026-12-19",
  notGrouped: ["Wrapped, bridged or liquid-staking tokens (such as WBTC) and leveraged tokens (such as BTC3L) are different instruments."],
  entries: [{
    id: "BTC", name: "Bitcoin", definition: "Spot holdings of bitcoin.",
    listings: [{ venueId: "BINANCE", venue: "Binance", baseAsset: "BTC", evidence: ev("Binance") },
      { venueId: "COINBASE", venue: "Coinbase", baseAsset: "BTC", evidence: ev("Coinbase") },
      { venueId: "KRAKEN", venue: "Kraken", baseAsset: "XBT", evidence: ev("Kraken") }],
    sources: [{ assetId: "30", publicationId: "50", venueId: "COINBASE", venue: "Coinbase", baseAsset: "BTC", pair: "BTC/USD",
      classification: "ELIGIBLE", reviewedAt: "2026-12-01T00:00:00.000Z", publishedAt: "2026-12-02T00:00:00.000Z" }],
    conflict: false,
    targets: [
      { instrumentId: "instrument:v1:COINBASE:spot:BTC:USD:USD:spot", assetId: "30", venueId: "COINBASE", venue: "Coinbase", baseAsset: "BTC",
        pair: "BTC/USD", status: "source", current: { classification: "ELIGIBLE", publicationId: "50", source: "review_import" }, offerPublicationId: null, reason: "Your own research for this listing." },
      { instrumentId: "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot", assetId: "7", venueId: "BINANCE", venue: "Binance", baseAsset: "BTC",
        pair: "BTC/USDT", status: "decided", current: { classification: "REVIEW", publicationId: "44", source: "manual" }, offerPublicationId: null,
        reason: "Your account already decided this listing itself; that decision is kept." },
      { instrumentId: KR_USD, assetId: null, venueId: "KRAKEN", venue: "Kraken", baseAsset: "XBT", pair: "XBT/USD", status: "adoptable",
        current: null, offerPublicationId: "50", reason: "Can reuse your Coinbase BTC/USD finding (ELIGIBLE, decision #50)." },
      { instrumentId: KR_EUR, assetId: null, venueId: "KRAKEN", venue: "Kraken", baseAsset: "XBT", pair: "XBT/EUR", status: "adoptable",
        current: null, offerPublicationId: "50", reason: "Can reuse your Coinbase BTC/USD finding (ELIGIBLE, decision #50)." },
    ],
  }],
};

let posts: unknown[] = [];

function seed(): void {
  posts = [];
  server.routes.set("GET /api/auth/me", () => ({ authenticated: true, authEnabled: true, user: { ...ACCOUNT, role: "user" },
    providers: { google: false, signups: true } }));
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: ["LENDING"], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 1, active: 1, eligible: 1, review: 0, excluded: 0, dueForReReview: 0, legacyAdoptable: 0 }, assets: [BTC],
  }));
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1", botFloorApplies: false,
    botControlChannel: null, botMode: null, botFloorExpected: null, inSync: null }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [] }));
  server.routes.set("GET /api/shariah/cross-venue", () => OVERVIEW);
  server.routes.set("POST /api/shariah/cross-venue/adopt", (body) => {
    posts.push(body);
    return { adopted: [{ instrumentId: KR_USD, assetId: "70", publicationId: "71", adoptedFromPublicationId: "50", classification: "ELIGIBLE" }], refused: [] };
  });
  server.routes.set("GET /api/shariah/assets/7", () => ({
    asset: BTC, evidence: [],
    citedEvidence: [{ id: "e9", assetId: "30", url: "https://example.invalid/original", title: "Original fixture source", publisher: "Fixture publisher",
      retrievedAt: "2026-12-01T00:00:00.000Z", excerpt: null, createdAt: "2026-12-01T00:00:00.000Z" }],
    publications: [{ publicationId: "61", assetId: "7", policyVersion: "TS_SHARIAH_V1", classification: "ELIGIBLE", lifecycle: "SCREENED",
      reason: "Reused from your research on Coinbase BTC/USD (decision #50) (fixture).", prohibitedCategories: [], baseAssetAtPublication: "BTC",
      reviewedAt: "2026-12-01T00:00:00.000Z", publishedAt: "2026-12-19T00:00:00.000Z", publishedBy: "b@example.test", evidenceIds: ["e9"],
      source: "cross_venue_adoption", scope: "account", adoptedFromPublicationId: "50",
      identityMapping: { version: "TS_UNDERLYING_IDENTITY_V1", entryId: "BTC", entryName: "Bitcoin",
        from: { venueId: "COINBASE", baseAsset: "BTC", evidence: ev("Coinbase") }, to: { venueId: "BINANCE", baseAsset: "BTC", evidence: ev("Binance") } } }],
  }));
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); seed(); });
after(closeBrowser);

async function mount(): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle();
  fireEvent.click(screen.getByRole("tab", { name: "Status" }));
  await settle();
}

test("the mapping, its evidence and why others are not grouped are shown; only ticked listings are reused, after confirming", async () => {
  await mount();
  const entry = document.querySelector("[data-cross-venue-entry='BTC']");
  assert.match(entry?.textContent ?? "", /Verified as the same asset: BTC on Binance · BTC on Coinbase · XBT on Kraken/);
  assert.match(document.querySelector("[data-cross-venue-evidence]")?.textContent ?? "", /Kraken XBT:.*Source: Kraken asset metadata · Kraken · read 2026-12-19/s);
  assert.match(document.querySelector("[data-cross-venue-not-grouped]")?.textContent ?? "", /WBTC.*BTC3L/s);
  assert.match(document.querySelector("[data-mapping-version]")?.textContent ?? "", /TS_UNDERLYING_IDENTITY_V1/);
  assert.match(entry?.textContent ?? "", /Your research: Coinbase BTC\/USD \(ELIGIBLE, decision #50\)/);
  // The account's own Binance decision is kept and cannot be ticked.
  assert.match(document.querySelector("[data-cross-venue-target='BTC/USDT@BINANCE']")?.textContent ?? "", /Your own decision.*kept/s);
  assertAbsent(screen.queryByRole("checkbox", { name: "Reuse for Binance BTC/USDT" }), "no reuse over the account's own decision");
  assertAbsent(screen.queryByRole("button", { name: /^Review \d+ listing/ }), "nothing chosen, nothing to review");

  fireEvent.click(screen.getByRole("checkbox", { name: "Reuse for Kraken XBT/USD" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Review 1 listing" }));
  await settle();
  assert.deepEqual(posts, [], "the first click only asks");
  assert.match(document.querySelector("[data-cross-venue-confirm]")?.textContent ?? "",
    /Kraken XBT\/USD ← Coinbase BTC\/USD: ELIGIBLE \(decision #50\).*TS_UNDERLYING_IDENTITY_V1/s);
  fireEvent.click(screen.getByRole("button", { name: "Reuse for 1" }));
  await settle(6);
  assert.deepEqual(posts, [{ items: [{ instrumentId: KR_USD, fromPublicationId: "50" }] }], "only the ticked listing, XBT/EUR untouched");
  assert.ok(screen.getByText(/Reused your research for 1 listing\./));
});

test("a reused decision's history names the original research, the mapping version and cites the original evidence", async () => {
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "Screened assets" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Filter the screening universe" }));
  await settle();
  fireEvent.click(screen.getByRole("option", { name: "All assets" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /^BTC/ }));
  await settle();
  assert.ok(screen.getByText(/Reused from your research on the same verified asset #50/));
  assert.match(document.querySelector("[data-identity-mapping]")?.textContent ?? "",
    /BTC on COINBASE → BTC on BINANCE: the same Bitcoin \(TS_UNDERLYING_IDENTITY_V1\)/);
  assert.ok(screen.getByText(/Original fixture source · Fixture publisher/));
});

test("review LOW-2: a failed read says so on the card instead of hiding it", async () => {
  server.routes.set("GET /api/shariah/cross-venue", () => new Response(JSON.stringify({ error: "fixture failure" }), { status: 500 }));
  await mount();
  assert.match(document.querySelector("[data-cross-venue-unavailable]")?.textContent ?? "", /could not be loaded, so it is not shown\. Nothing was changed\./);
  server.routes.set("GET /api/shariah/cross-venue", () => OVERVIEW);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await settle();
  assertAbsent(document.querySelector("[data-cross-venue-unavailable]"), "loaded on retry");
  assert.ok(document.querySelector("[data-cross-venue-entry='BTC']"));
});

test("review MEDIUM-1: a reuse whose source changed says why it is REVIEW on the listing itself", async () => {
  const outdated = { ...BTC, effectiveStatus: "REVIEW" as const, reuseOutdated: true };
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: ["LENDING"], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 1, active: 1, eligible: 0, review: 1, excluded: 0, dueForReReview: 0, legacyAdoptable: 0 }, assets: [outdated],
  }));
  const detail = server.routes.get("GET /api/shariah/assets/7")!;
  server.routes.set("GET /api/shariah/assets/7", async (body, url) => ({ ...(await detail(body, url) as object), asset: outdated }));
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "Screened assets" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /^BTC/ }));
  await settle();
  assert.match(document.querySelector("[data-reuse-outdated]")?.textContent ?? "", /the finding this\s+reused has changed; review again/);
});

// R22-05: an asset's listings are grouped behind one line of counts; the group opens itself only when a choice is waiting.
test("R22-05: listings grouped per asset with counts; open when one can be reused, closed when nothing asks for a choice", async () => {
  await mount();
  const group = document.querySelector("[data-cross-venue-listings='BTC']") as HTMLDetailsElement;
  assert.ok(group, "the listings sit in one group");
  assert.match(group.querySelector("summary")!.textContent ?? "", /^3 listings of Bitcoin on other venues · 2 can reuse · 1 your own decision$/);
  assert.equal(group.open, true, "a listing can be reused, so the group is open");
  cleanup();

  const decidedOnly = { ...OVERVIEW, entries: OVERVIEW.entries.map((e) => ({ ...e,
    targets: e.targets.filter((t) => t.status !== "adoptable") })) };
  server.routes.set("GET /api/shariah/cross-venue", () => decidedOnly);
  await mount();
  const closed = document.querySelector("[data-cross-venue-listings='BTC']") as HTMLDetailsElement;
  assert.equal(closed.open, false, "nothing to choose: one line, the list one click away");
  assert.match(closed.textContent ?? "", /Binance BTC\/USDT/, "the listing is still there");
  assertAbsent(screen.queryByRole("checkbox", { name: /Reuse for/ }), "nothing is offered for reuse");
});

// R22-05: Status is one summary with its next actions; Screened assets leads with the assets, the legacy importer after.
test("R22-05: Status keeps its next actions with the counts; Screened assets shows the asset list before the legacy importer", async () => {
  await mount();
  const attention = document.querySelector("[data-shariah-attention]")!;
  assert.ok(attention, "the next actions are shown");
  assert.ok(attention.parentElement!.contains(screen.getByText("Universe at a glance")), "the actions sit in the summary card");
  assert.match(attention.textContent ?? "", /Needs attention: 0 unscreened · 0 stale · 0 due for re-review/);
  assert.doesNotMatch(document.body.textContent ?? "", /Screening & publication/, "no name of a tab that does not exist");

  fireEvent.click(screen.getByRole("tab", { name: "Screened assets" }));
  await settle();
  const list = screen.getByText("Universe");
  const importer = screen.getByText("Import one results file directly");
  assert.ok((list.compareDocumentPosition(importer) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0, "the assets come first");
});
