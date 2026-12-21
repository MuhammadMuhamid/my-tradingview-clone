/*
 * R26 owner decisions on the Shariah page and the alert editor.
 *   M-3: Mode ON shows resting BUYs a BUY would now be refused for, preselected;
 *        nothing is cancelled until the owner confirms twice; SELLs never shown.
 *   M-4: strict compliance is off by default; turning it on shows the server's
 *        lapse question and applies only on "Apply"; a held decision says so.
 *   M-1: an unattested third-party receiver says BUYs are refused and offers
 *        the explicit attestation.
 * FIXTURE ONLY: symbols, orders and decisions are synthetic.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ShariahPage from "@/app/shariah/page";
import { ShariahAttestation } from "@/components/tv/ShariahAttestation";
import { resetSessionForTests } from "@/lib/session";

const ACCOUNT = {
  id: "22222222-2222-4222-8222-222222222222", email: "b@example.test", displayName: "B",
  avatarUrl: null, onboarded: true, hasPassword: true, passwordManagedByServer: false,
  googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
};

let calls: { path: string; body: unknown }[] = [];
let strict = { strict: false, hardExpiryDays: null as number | null };
let resting: Record<string, unknown>[] = [];

function universe() {
  return {
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: [], reviewPolicy: { reviewMaxAgeDays: 365 },
    compliancePolicy: strict,
    counts: { total: 1, active: 1, eligible: 0, review: 1, excluded: 0, dueForReReview: 0, legacyAdoptable: 0,
      strictHeld: strict.strict ? 1 : 0 },
    assets: [],
  };
}

function seed(mode: "off" | "enforce"): void {
  calls = []; strict = { strict: false, hardExpiryDays: null };
  resting = [
    { id: "o-doge", symbol: "DOGEUSDT", status: "open", limitPrice: 0.1, requestedBaseQty: 100, requestedQuoteQty: null,
      filledBaseQty: 0, createdAt: "2026-12-20T00:00:00.000Z", affected: true, reason: "EXCLUDED" },
    { id: "o-btc", symbol: "BTCUSDT", status: "open", limitPrice: 50000, requestedBaseQty: 0.01, requestedQuoteQty: null,
      filledBaseQty: 0, createdAt: "2026-12-20T00:00:00.000Z", affected: false, reason: null },
  ];
  server.routes.set("GET /api/auth/me", () => ({ authenticated: true, authEnabled: true, user: { ...ACCOUNT, role: "user" },
    providers: { google: false, signups: true } }));
  server.routes.set("GET /api/shariah/universe", () => universe());
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode, policyVersion: "TS_SHARIAH_V1", botFloorApplies: false,
    botControlChannel: null, botMode: null, botFloorExpected: null, inSync: null }));
  server.routes.set("PUT /api/shariah/mode", (body) => { mode = (body as { mode: typeof mode }).mode;
    return { mode, policyVersion: "TS_SHARIAH_V1", botFloorApplies: true, botFloorPushed: false }; });
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [] }));
  server.routes.set("GET /api/shariah/cross-venue", () => ({ mappingVersion: "V1", reviewedAt: "2026-12-19", notGrouped: [], entries: [] }));
  server.routes.set("GET /api/shariah/resting-buys", () => ({ enabled: true, orders: resting,
    affectedCount: resting.filter((o) => o.affected).length }));
  server.routes.set("POST /api/shariah/resting-buys/cancel", (body) => {
    calls.push({ path: "cancel", body });
    const ids = (body as { orderIds: string[] }).orderIds;
    resting = resting.filter((o) => !ids.includes(o.id as string));
    return { results: ids.map((orderId) => ({ orderId, symbol: "DOGEUSDT", outcome: "canceled" })) };
  });
  server.routes.set("PUT /api/shariah/compliance-policy", (body) => {
    calls.push({ path: "compliance", body });
    const b = body as { strict: boolean; hardExpiryDays: number | null; confirm?: boolean };
    if (b.strict && !b.confirm) {
      return new Response(JSON.stringify({ code: "confirm_lapse", wouldLapse: 3,
        error: "3 of your ELIGIBLE decisions would count as REVIEW for new exposure under this setting." }),
      { status: 409, headers: { "content-type": "application/json" } });
    }
    strict = { strict: b.strict, hardExpiryDays: b.hardExpiryDays };
    return strict;
  });
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

async function mount(view: "Status" | "Screened assets" = "Status"): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle(6);
  fireEvent.click(screen.getByRole("tab", { name: view }));
  await settle();
}

test("M-3: turning Mode on offers the affected resting BUYs; nothing is cancelled until confirmed", async () => {
  seed("off");
  await mount();
  assert.equal(document.querySelector("[data-resting-buys]"), null, "Mode off: nothing offered");
  fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Turn on enforcement" }));
  await settle(8);
  const panel = document.querySelector("[data-resting-buys]");
  assert.ok(panel, "the resting BUYs are offered after Mode ON");
  assert.match(panel!.textContent ?? "", /1 resting BUY order could still fill.*nothing has been cancelled/s);
  assert.match(panel!.textContent ?? "", /DOGEUSDT/);
  assert.doesNotMatch(panel!.textContent ?? "", /BTCUSDT/, "an order the Mode still allows is not offered");
  assert.equal(calls.length, 0);
  fireEvent.click(screen.getByRole("button", { name: "Cancel 1 selected resting BUY" }));
  await settle();
  assert.equal(calls.length, 0, "the first click only asks");
  fireEvent.click(screen.getByRole("button", { name: "Yes, cancel them" }));
  await settle(8);
  assert.equal(calls.length, 1);
  assert.deepEqual((calls[0]!.body as { orderIds: string[] }).orderIds, ["o-doge"]);
  assert.equal((calls[0]!.body as { confirm: boolean }).confirm, true);
  assert.match(document.querySelector("[data-resting-buys-results]")?.textContent ?? "", /DOGEUSDT: cancelled/);
});

test("M-3: unticking every order disables the cancel; 'Keep them' cancels nothing", async () => {
  seed("enforce");
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Cancel 1 selected resting BUY" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Keep them" }));
  await settle();
  fireEvent.click(screen.getByLabelText("Cancel the resting BUY of DOGEUSDT"));
  await settle();
  assert.equal((screen.getByRole("button", { name: "Cancel 0 selected resting BUYs" }) as HTMLButtonElement).disabled, true);
  assert.equal(calls.length, 0);
});

test("M-4: strict compliance asks the server's lapse question and applies only on Apply", async () => {
  seed("enforce");
  await mount("Status");
  const select = screen.getByLabelText("Hard expiry after which a settled decision counts as REVIEW for new BUYs") as HTMLSelectElement;
  assert.equal(select.value, "0", "off by default");
  fireEvent.change(select, { target: { value: "365" } });
  await settle(6);
  assert.deepEqual(calls.map((c) => c.body), [{ strict: true, hardExpiryDays: 365 }]);
  assert.ok(screen.getByText(/3 of your ELIGIBLE decisions would count as REVIEW/));
  fireEvent.click(screen.getByRole("button", { name: "Apply — 3 would count as REVIEW" }));
  await settle(8);
  assert.deepEqual(calls[1]!.body, { strict: true, hardExpiryDays: 365, confirm: true });
  assert.match(document.querySelector("[data-strict-held]")?.textContent ?? "", /1 decision is held as REVIEW.*unchanged/s);
});

test("M-1: an unattested third-party receiver says BUYs are refused and offers the explicit attestation", async () => {
  seed("enforce");
  let attested = false;
  server.routes.set("GET /api/deployments/d1/shariah-attestation", () => ({ receiver: "third_party", required: true,
    statementVersion: "TS_AUTOMATION_SPOT_LONG_V1", statement: "I confirm that the receiver trades only Spot.",
    current: attested, staleBecause: attested ? null : "no attestation", attestation: null }));
  server.routes.set("POST /api/deployments/d1/shariah-attestation", (body) => {
    calls.push({ path: "attest", body }); attested = true; return { current: true };
  });
  render(<ShariahAttestation deploymentId="d1" revision="r1" />);
  await settle(6);
  assert.match(document.querySelector("[data-shariah-attestation]")?.textContent ?? "",
    /receiver not attested — BUYs are refused while Mode is on.*only Spot/s);
  fireEvent.click(screen.getByRole("button", { name: "I confirm this for this pair and receiver" }));
  await settle(8);
  assert.deepEqual(calls, [{ path: "attest", body: { confirm: true, statementVersion: "TS_AUTOMATION_SPOT_LONG_V1" } }]);
  assert.match(document.querySelector("[data-shariah-attestation]")?.textContent ?? "", /receiver attested/);
});
