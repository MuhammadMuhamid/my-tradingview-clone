/*
 * R20-08 (owner decision item 6): the stock screening methodology card.
 * Default none (stocks unassessed); selecting AAOIFI SS 21 shows its label as
 * an independent implementation, its effect, and needs a confirmation; facts
 * are imported (not in force) and adopted explicitly; each condition shows its
 * exact inequality. The buy notice names the methodology that answered.
 *
 * FIXTURE ONLY: "Fixture Co" and every figure below are synthetic.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ShariahPage from "@/app/shariah/page";
import { ShariahBuyNotice } from "@/components/shariah/ShariahBuyNotice";
import { resetSessionForTests } from "@/lib/session";
import type { EquityEvaluation, EquityFactSet, EquityMethodologyProfile, ShariahSymbolStatus } from "@/lib/shariah";

const ACCOUNT = {
  id: "22222222-2222-4222-8222-222222222222", email: "b@example.test", displayName: "B",
  avatarUrl: null, onboarded: true, hasPassword: true, passwordManagedByServer: false,
  googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
};
const STOCK = "instrument:v1:NASDAQ:stock:FIXT:USD:USD:cash";

const PROFILE: EquityMethodologyProfile = {
  id: "AAOIFI_SS21_TS1",
  label: "AAOIFI Shari'ah Standard No. 21 — independent implementation (stated interpretations)",
  shortLabel: "AAOIFI SS 21 (independent implementation)", implementationVersion: "TS-AAOIFI-SS21-1",
  standard: "AAOIFI Shari'ah Standard No. (21) Financial Paper (Shares and Bonds), issued 20 May 2004",
  sourceUrl: "https://aaoifi.com/download/24233/", statusUrl: "https://estandards.aaoifi.com/x",
  availability: "available_with_stated_interpretations", description: "Screens one exact stock listing.",
  disclaimer: "Not AAOIFI certification, endorsement or approval, and not index membership.",
  conditions: ["Interest-bearing debt ÷ market capitalisation < 30% (§3/4/2)."],
  interpretations: ["I-1 (Q3): the 30% limits are strict (< 30%)."],
  effect: "Selecting this applies only to stocks for YOUR account. Without adopted facts a stock stays REVIEW.",
  openQuestions: ["Q5: May book values stand in for the market values §3/19 requires?"],
};

const evaluation = (status: EquityEvaluation["status"]): EquityEvaluation => ({
  methodology: "AAOIFI_SS21_TS1", implementationVersion: "TS-AAOIFI-SS21-1", status, evaluatedAt: "2026-12-19T00:00:00.000Z",
  summary: status === "EXCLUDED" ? "§3/4/2: Interest-bearing debt is 30% or more of market capitalisation." : "Every SS 21 condition is met.",
  purificationPerShare: "0.020000 USD",
  conditions: [{ key: "interest_debt", section: "§3/4/2", outcome: status === "EXCLUDED" ? "FAIL" : "PASS",
    inequality: status === "EXCLUDED" ? "300 millions ÷ 1000 millions = 30.0000% < 30% → false" : "100 millions ÷ 1000 millions = 10.0000% < 30% → true",
    reason: "fixture reason" }],
});

const factSet = (state: EquityFactSet["state"]): EquityFactSet => ({
  factSetId: "11", instrumentId: STOCK,
  facts: { schema: "TS_EQUITY_FACTS_V1", security: { instrumentId: STOCK, issuerName: "Fixture Co (SYNTHETIC)", ticker: "FIXT" },
    financials: { balanceSheetDate: "2026-06-30", currency: "USD", statementKind: "latest_reported" } },
  factsSha256: "a".repeat(64), sourceLabel: null, importedBy: "b@example.test", importedAt: "2026-12-19T00:00:00.000Z",
  adoptedBy: state === "imported" ? null : "b@example.test", adoptedAt: state === "imported" ? null : "2026-12-19T00:00:00.000Z",
  supersededAt: null, state, preview: evaluation("EXCLUDED"),
});

let selected: "AAOIFI_SS21_TS1" | null = null;
let facts: EquityFactSet[] = [];
let calls: { path: string; body: unknown }[] = [];

function seed(): void {
  selected = null; facts = []; calls = [];
  server.routes.set("GET /api/auth/me", () => ({ authenticated: true, authEnabled: true, user: { ...ACCOUNT, role: "user" },
    providers: { google: false, signups: true } }));
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: ["LENDING"], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 0, active: 0, eligible: 0, review: 0, excluded: 0, dueForReReview: 0, legacyAdoptable: 0 }, assets: [],
  }));
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "enforce", policyVersion: "TS_SHARIAH_V1", botFloorApplies: false,
    botControlChannel: null, botMode: null, botFloorExpected: null, inSync: null }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [] }));
  server.routes.set("GET /api/shariah/cross-venue", () => ({ mappingVersion: "V1", reviewedAt: "2026-12-19", notGrouped: [], entries: [] }));
  server.routes.set("GET /api/shariah/equity-methodology", () => ({ selected, profiles: [PROFILE], changes: [] }));
  server.routes.set("PUT /api/shariah/equity-methodology", (body) => {
    calls.push({ path: "PUT methodology", body });
    const previous = selected; selected = (body as { methodology: typeof selected }).methodology;
    return { selected, previous };
  });
  server.routes.set("GET /api/shariah/equity-facts", () => ({ selected, factSets: facts }));
  server.routes.set("POST /api/shariah/equity-facts/import", (body) => {
    calls.push({ path: "import", body });
    facts = [factSet("imported")];
    return { factSet: facts[0] };
  });
  server.routes.set("POST /api/shariah/equity-facts/11/adopt", () => {
    calls.push({ path: "adopt", body: null });
    facts = [factSet("adopted")];
    return { factSet: facts[0] };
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

test("default none; selecting AAOIFI shows the effect and needs a confirmation; it is never called certification", async () => {
  await mount();
  assert.match(document.querySelector("[data-equity-current]")?.textContent ?? "", /None selected: stocks and funds are unassessed \(REVIEW\)/);
  assert.match(document.querySelector("[data-equity-disclaimer]")?.textContent ?? "", /Not AAOIFI certification.*not index membership/);
  assert.match(document.querySelector(`[data-equity-profile='AAOIFI_SS21_TS1']`)?.textContent ?? "",
    /independent implementation \(stated interpretations\).*TS-AAOIFI-SS21-1/s);
  fireEvent.click(screen.getByRole("button", { name: "Use this methodology for my account…" }));
  await settle();
  assert.deepEqual(calls, [], "the first click only shows the effect");
  assert.match(document.querySelector("[data-equity-confirm='select']")?.textContent ?? "", /applies only to stocks for YOUR account/);
  fireEvent.click(screen.getByRole("button", { name: "Use for my account" }));
  await settle(6);
  assert.deepEqual(calls, [{ path: "PUT methodology", body: { methodology: "AAOIFI_SS21_TS1", confirm: true } }]);
  assert.match(document.querySelector("[data-equity-selected]")?.textContent ?? "", /AAOIFI SS 21 \(independent implementation\)/);
  assert.ok(screen.getByText(/Stocks are now evaluated under AAOIFI SS 21/));
  // Clearing is explicit too.
  fireEvent.click(screen.getByRole("button", { name: "Stop using this methodology…" }));
  await settle();
  assert.match(document.querySelector("[data-equity-confirm='clear']")?.textContent ?? "", /adopted facts are kept, nothing is sold/);
});

test("facts are imported (not in force), adopted explicitly, and each condition shows its exact inequality; the listing reads as a ticker", async () => {
  await mount();
  assert.ok(document.querySelector("[data-equity-no-facts]"));
  fireEvent.change(screen.getByLabelText("Paste a TS_EQUITY_FACTS_V1 document"), { target: { value: '{"schema":"TS_EQUITY_FACTS_V1"}' } });
  fireEvent.click(screen.getByRole("button", { name: "Import facts" }));
  await settle(6);
  assert.deepEqual(calls.map((c) => c.path), ["import"]);
  const row = document.querySelector("[data-equity-fact-set='11']");
  assert.match(row?.textContent ?? "", /FIXT · NASDAQ.*Imported — not in force.*Preview.*EXCLUDED/s);
  assert.ok(row?.querySelector("[data-equity-preview-pill]"), "an imported document's status is a preview (review L2)");
  assert.match(row?.querySelector("[data-equity-statement-kind]")?.textContent ?? "", /latest reported, not audited \(REVIEW/);
  assert.doesNotMatch(row?.textContent ?? "", /instrument:v1:/, "a ticker, never the canonical id");
  assert.match(row?.querySelector("[data-equity-condition='interest_debt']")?.textContent ?? "",
    /FAIL.*§3\/4\/2.*= 30\.0000% < 30% → false/s);
  fireEvent.click(screen.getByRole("button", { name: "Adopt" }));
  await settle(6);
  assert.deepEqual(calls.map((c) => c.path), ["import", "adopt"]);
  assert.match(document.querySelector("[data-equity-fact-set='11']")?.textContent ?? "", /Adopted/);
  assert.ok(document.querySelector("[data-equity-preview-pill]"), "adopted but no methodology selected: still a preview");
  assertAbsent(screen.queryByRole("button", { name: "Adopt" }), "an adopted document is not offered again");
});

test("the buy notice names the methodology that answered for a stock", async () => {
  const status = (allowed: boolean): ShariahSymbolStatus => ({
    symbol: STOCK, mode: "enforce", sellAllowed: true, buyAllowed: allowed, instrumentRule: "equity_methodology",
    buyBlockedReason: allowed ? null : "Shariah Mode is on and FIXT/USD on NASDAQ is EXCLUDED under AAOIFI SS 21 (independent implementation): fixture.",
    shariah: { mode: "enforce", policyVersion: "TS_SHARIAH_V1", assetId: null, baseAsset: null,
      effectiveStatus: allowed ? "ELIGIBLE" : "EXCLUDED", publicationId: null },
    equity: { methodology: "AAOIFI_SS21_TS1", label: PROFILE.label, implementationVersion: "TS-AAOIFI-SS21-1",
      sourceUrl: PROFILE.sourceUrl, factSetId: "11", evaluation: evaluation(allowed ? "ELIGIBLE" : "EXCLUDED") },
  });
  render(<ShariahBuyNotice status={status(true)} href="/shariah" />);
  await settle();
  const notice = document.querySelector("[data-shariah-buy-notice]");
  assert.match(notice?.textContent ?? "", /Shariah ELIGIBLE · AAOIFI Shari'ah Standard No\. 21 — independent implementation/);
  assert.match(notice?.textContent ?? "", /New exposure is allowed under AAOIFI Shari'ah Standard No\. 21/);
  assert.doesNotMatch(notice?.textContent ?? "", /allowed under TS_SHARIAH_V1/);
});
