/**
 * R26 independent policy review (policy-review.md) adversarial tests REV-4..REV-7, kept as
 * regressions: an unreadable Shariah gate on a possibly short-opening SELL to an unattested
 * third-party receiver fails closed (REV-4), a tracked-long exit still goes (REV-5), the
 * Platform loss-latch rule (REV-6), and a future-dated decision is unknown age under strict
 * compliance (REV-7). Fake database; nothing is delivered anywhere.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveRunner } from "../src/engine/liveRunner";
import { initialRuntimeState, type DeploymentRow, type DeliveryMode } from "../src/types/deployments";
import { pool } from "../src/db/pool";
import type { MtfLeanDecision } from "../src/engine/mtfLeanLiveEvaluator";
import type { ShariahGateDeps } from "../src/shariah/gate";
import type { AttestationReader } from "../src/shariah/automationAttestation";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type Options = {
  mode?: "off" | "enforce";
  haltedBy?: string | null;
  attestation?: AttestationReader;
  /** Rows the real attestation read will see (when `attestation` is not injected). */
  stored?: Record<string, unknown>[];
  lookupThrows?: boolean;
};

function harness(t: { mock: { method: typeof import("node:test").mock.method } }, opts: Options) {
  const events: string[] = [];
  t.mock.method(pool, "query", async (sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM risk_controls")) {
      return { rows: [{ trading_halted: opts.haltedBy != null, halted_reason: opts.haltedBy ?? null,
        halted_by: opts.haltedBy ?? null,
        max_total_exposure_quote: null, max_concurrent_positions: null, max_daily_loss_quote: null,
        daily_loss_window_hours: 24, entries_paused: false, entries_paused_at: null, entries_paused_by: null,
        entries_paused_reason: null, acct_halted: null, acct_halted_reason: null, acct_halted_at: null,
        acct_entries_paused: null, acct_entries_paused_reason: null, acct_entries_paused_at: null }] };
    }
    if (sql.includes("FROM automation_shariah_attestations")) return { rows: opts.stored ?? [] };
    if (sql.includes("shariah_account_compliance_policies") || sql.includes("FROM shariah")) { if (opts.lookupThrows) throw new Error("registry down"); }
    const blocked = params.find((p) => typeof p === "string" && p.includes("[blocked:"));
    if (sql.includes("INSERT INTO alerts") && blocked) {
      events.push(`blocked:${String(blocked)}`);
      const now = new Date();
      return { rows: [{ id: 1, bar_time: now, fired_at: now, decision_time: now, sent_at: null }] };
    }
    events.push("claim");
    throw new Error("reached the delivery claim");
  });
  const runner = Object.create(LiveRunner.prototype) as {
    holdsLease: boolean; shariahDeps: ShariahGateDeps; attestationReader: AttestationReader | undefined;
    log: { error: () => void; warn: () => void; info: () => void };
    riskSnapshot: () => Promise<{ currentExposureQuote: number; openPositions: number; realisedPnlInWindow: number }>;
    fireAlert: (dep: DeploymentRow, decision: MtfLeanDecision, next: { position: "flat" | "long" }) => Promise<boolean>;
  };
  runner.holdsLease = true;
  runner.log = { error: () => {}, warn: () => {}, info: () => {} };
  runner.shariahDeps = { readMode: async () => opts.mode ?? "off",
    lookupBaseAsset: async (base) => { if (opts.lookupThrows) throw new Error("registry down"); return ({ assetId: "7", baseAsset: base, effectiveStatus: "ELIGIBLE", currentPublicationId: "9" }); } };
  runner.attestationReader = opts.attestation;
  runner.riskSnapshot = async () => ({ currentExposureQuote: 0, openPositions: 0, realisedPnlInWindow: -999 });
  const fire = async (input: { action: "buy" | "sell"; delivery?: DeliveryMode; url?: string | null;
    owner?: string; symbol?: string; reason?: string; exitLeg?: MtfLeanDecision["exitLeg"]; flat?: boolean }) => {
    events.length = 0;
    const dep = depOf(input);
    const decision: MtfLeanDecision = { action: input.action, price: 50000, barTime: 1_788_678_000_000, barIndex: 0,
      reason: input.reason ?? "regression", exitLeg: input.exitLeg,
      sellPercent: input.action === "sell" ? 100 : undefined };
    let advanced: boolean | null = null;
    try {
      advanced = await runner.fireAlert(dep, decision, { position: input.action === "buy" ? "long" : "flat" });
    } catch (error) {
      if (!/reached the delivery claim/.test((error as Error).message)) throw error;
    }
    if (events[0] === "claim") return "sent";
    assert.equal(advanced, false, "a held signal never advances the automation's state");
    return events[0] ?? "nothing";
  };
  return { fire };
}

function depOf(input: { action: "buy" | "sell"; delivery?: DeliveryMode; url?: string | null; owner?: string; symbol?: string;
  flat?: boolean }): DeploymentRow {
  const delivery = input.delivery ?? "3commas";
  return { id: "11111111-1111-4111-8111-111111111111", strategyId: 1, configId: null,
    symbol: input.symbol ?? "BTCUSDT", timeframe: "1m", params: {}, status: "active", delivery,
    webhookUrl: input.url === undefined ? "https://receiver.example.test/hook" : input.url,
    secret: "fixture", botUuid: delivery === "3commas" ? "fixture-bot" : null, buyQuoteQty: 10,
    runtimeState: { ...initialRuntimeState(), position: input.action === "sell" && !input.flat ? "long" : "flat",
      entryPrice: 50000 },
    lastBarTime: null, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
    ownerUserId: input.owner ?? A };
}


const attested: AttestationReader = async () => ({ current: true, staleBecause: null });
const missing: AttestationReader = async () => ({ current: false, staleBecause: "no attestation" });


test("REV-4 M-1 fail-closed: Shariah registry read fails on a SELL with NO tracked long to an unattested 3Commas receiver", async (t) => {
  const r = harness(t, { mode: "enforce", attestation: missing, lookupThrows: true });
  const out = await r.fire({ action: "sell", delivery: "3commas", flat: true });
  assert.match(out, /blocked/, "a possibly short-opening SELL must not pass when the gate could not be read");
  assert.match(out, /\[blocked: shariah_unreadable\]/, "recorded as an unreadable gate, not a missing attestation");
  // With a current attestation the receiver is long-only by statement: the SELL goes.
  assert.equal(await harness(t, { mode: "enforce", attestation: attested, lookupThrows: true })
    .fire({ action: "sell", delivery: "3commas", flat: true }), "sent");
});

test("REV-5 M-1 control: same SELL with a tracked long still goes out when the registry read fails", async (t) => {
  const r = harness(t, { mode: "enforce", attestation: missing, lookupThrows: true });
  assert.equal(await r.fire({ action: "sell", delivery: "3commas" }), "sent");
});

test("REV-6 F-BOT-8 Platform: daily-loss latch + SELL with no tracked long is held; operator halt holds a tracked exit", async (t) => {
  assert.match(await harness(t, { haltedBy: "daily_loss" }).fire({ action: "sell", delivery: "3commas", flat: true }), /blocked.*trading_halted/);
  assert.match(await harness(t, { haltedBy: "operator" }).fire({ action: "sell", delivery: "3commas" }), /blocked.*trading_halted/);
  assert.equal(await harness(t, { haltedBy: "daily_loss" }).fire({ action: "sell", delivery: "3commas" }), "sent");
  assert.match(await harness(t, { haltedBy: "daily_loss" }).fire({ action: "buy", delivery: "3commas" }), /blocked/);
});

test("REV-7 M-4 strict: a future-dated review stamp is not 'fresh forever' (should be unknown/held)", async () => {
  const { strictTimeHold } = await import("../src/shariah/strictCompliance");
  const now = Date.parse("2026-12-21T00:00:00Z");
  const policy = { strict: true, hardExpiryDays: 30 };
  const base = { lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE", publishedAt: null } as never;
  assert.equal(strictTimeHold({ ...(base as object), reviewedAt: "2026-11-21T00:00:00.000Z" } as never, policy, now), "expired", "exactly 30 d");
  assert.equal(strictTimeHold({ ...(base as object), reviewedAt: "2026-11-21T00:00:00.001Z" } as never, policy, now), null, "1 ms short");
  const fut = strictTimeHold({ ...(base as object), reviewedAt: "2036-01-01T00:00:00.000Z" } as never, policy, now);
  assert.notEqual(fut, null, "a decision dated 10 years ahead never expires under strict");
});
