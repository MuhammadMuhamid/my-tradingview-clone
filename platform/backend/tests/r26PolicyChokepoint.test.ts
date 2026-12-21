/**
 * R26 owner decisions at the live runner's one emission chokepoint
 * (`fireAlert`), with a fake database: no network, nothing delivered anywhere.
 *
 *   M-1: under Shariah Mode a BUY to a third-party / custom receiver needs the
 *        owning account's current, scoped attestation; the own Execution Bot,
 *        paper/off, SELLs and Mode OFF never need one; a read failure refuses;
 *        a re-send after the deployment drifted (receiver, pair) is refused.
 *   F-BOT-8: a daily-loss latch still delivers the strategy's stop exit, never
 *        a take-profit, a signal exit or an entry; an operator halt holds all.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveRunner } from "../src/engine/liveRunner";
import { config } from "../src/config";
import { initialRuntimeState, type DeploymentRow, type DeliveryMode } from "../src/types/deployments";
import { pool } from "../src/db/pool";
import type { MtfLeanDecision } from "../src/engine/mtfLeanLiveEvaluator";
import type { ShariahGateDeps } from "../src/shariah/gate";
import {
  ATTESTATION_STATEMENT_VERSION, receiverKind, targetFingerprint, type AttestationReader,
} from "../src/shariah/automationAttestation";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OWN_BOT = "https://bot.example.test";

type Options = {
  mode?: "off" | "enforce";
  haltedBy?: string | null;
  attestation?: AttestationReader;
  /** Rows the real attestation read will see (when `attestation` is not injected). */
  stored?: Record<string, unknown>[];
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
    lookupBaseAsset: async (base) => ({ assetId: "7", baseAsset: base, effectiveStatus: "ELIGIBLE", currentPublicationId: "9" }) };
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

function withOwnBot(t: { after: (fn: () => void) => void }) {
  const before = { origin: config.botPublicOrigin, secret: config.manualTradingHmacSecret };
  config.botPublicOrigin = OWN_BOT;
  config.manualTradingHmacSecret = "r26-policy-test-hmac-secret-0123456789abcdef";
  t.after(() => { config.botPublicOrigin = before.origin; config.manualTradingHmacSecret = before.secret; });
}

const attested: AttestationReader = async () => ({ current: true, staleBecause: null });
const missing: AttestationReader = async () => ({ current: false, staleBecause: "no attestation" });

test("M-1 receiver classification: only the own Execution Bot (with the shared secret) is first party", (t) => {
  withOwnBot(t);
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "paper" })), "internal");
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "off" })), "internal");
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "3commas" })), "third_party");
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "3commas", url: `${OWN_BOT}/signal_bots` })), "third_party",
    "a 3Commas-shaped payload carries no signed decision, even to the own Bot");
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "custom", url: `${OWN_BOT}/signal_bots` })), "first_party");
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "custom", url: "https://bot.example.test.evil.test/x" })), "third_party");
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "custom", url: "https://receiver.example.test/hook" })), "third_party");
  config.manualTradingHmacSecret = "";
  assert.equal(receiverKind(depOf({ action: "buy", delivery: "custom", url: `${OWN_BOT}/signal_bots` })), "third_party",
    "without the shared secret no signed decision can travel, so the own Bot is not verifiable either");
});

test("M-1 at the chokepoint: unattested third-party BUY is refused under Shariah Mode; everything else goes", async (t) => {
  withOwnBot(t);
  const blocked = harness(t, { mode: "enforce", attestation: missing });
  assert.match(await blocked.fire({ action: "buy", delivery: "3commas" }), /\[blocked: shariah_unattested_receiver\]/);
  assert.match(await blocked.fire({ action: "buy", delivery: "custom" }), /\[blocked: shariah_unattested_receiver\]/);
  assert.equal(await blocked.fire({ action: "sell", delivery: "3commas" }), "sent", "an exit is never refused here");
  assert.equal(await blocked.fire({ action: "buy", delivery: "custom", url: `${OWN_BOT}/signal_bots` }), "sent",
    "the own Execution Bot verifies the signed decision itself");
  assert.equal(await blocked.fire({ action: "buy", delivery: "paper" }), "sent");
});

test("M-1: with a current attestation, or with Shariah Mode off, a third-party BUY goes", async (t) => {
  assert.equal(await harness(t, { mode: "enforce", attestation: attested }).fire({ action: "buy" }), "sent");
  assert.equal(await harness(t, { mode: "off", attestation: missing }).fire({ action: "buy" }), "sent");
});

test("M-1: an attestation read failure refuses the BUY (fail closed), never the SELL", async (t) => {
  const broken = harness(t, { mode: "enforce", attestation: async () => { throw new Error("db down"); } });
  assert.match(await broken.fire({ action: "buy" }), /shariah_unattested_receiver/);
  assert.equal(await broken.fire({ action: "sell" }), "sent");
});

test("M-1 scope: a re-send after the automation drifted (receiver, pair, account, revoked, statement) is refused", async (t) => {
  const original = depOf({ action: "buy", delivery: "custom", url: "https://receiver.example.test/hook" });
  const row = (over: Record<string, unknown> = {}) => ({ id: "1", deployment_id: original.id, user_id: A,
    statement_version: ATTESTATION_STATEMENT_VERSION, delivery: "custom", symbol: "BTCUSDT",
    target_fingerprint: targetFingerprint(original), attested_at: new Date(), revoked_at: null, ...over });
  assert.equal(await harness(t, { mode: "enforce", stored: [row()] })
    .fire({ action: "buy", delivery: "custom", url: "https://receiver.example.test/hook" }), "sent", "scoped and current");
  const drifts: [Options["stored"], Parameters<ReturnType<typeof harness>["fire"]>[0], string][] = [
    [[row()], { action: "buy", delivery: "custom", url: "https://other-receiver.example.test/hook" }, "receiver URL edited"],
    [[row()], { action: "buy", delivery: "custom", url: "https://receiver.example.test/hook", symbol: "ETHUSDT" }, "pair edited"],
    [[row()], { action: "buy", delivery: "3commas", url: "https://receiver.example.test/hook" }, "delivery edited"],
    [[row({ user_id: B })], { action: "buy", delivery: "custom", url: "https://receiver.example.test/hook" }, "another account's"],
    [[row({ revoked_at: new Date() })], { action: "buy", delivery: "custom", url: "https://receiver.example.test/hook" }, "revoked"],
    [[row({ statement_version: "TS_AUTOMATION_SPOT_LONG_V0" })], { action: "buy", delivery: "custom", url: "https://receiver.example.test/hook" }, "old statement"],
    [[], { action: "buy", delivery: "custom", url: "https://receiver.example.test/hook" }, "none"],
  ];
  for (const [stored, input, label] of drifts) {
    assert.match(await harness(t, { mode: "enforce", stored }).fire(input), /shariah_unattested_receiver/, label);
  }
});

test("F-BOT-8 at the chokepoint: a daily-loss latch delivers every exit of the tracked long; an operator halt holds it", async (t) => {
  const loss = harness(t, { haltedBy: "daily_loss" });
  assert.equal(await loss.fire({ action: "sell", reason: "SL" }), "sent");
  assert.equal(await loss.fire({ action: "sell", reason: "Trail", exitLeg: "stop" }), "sent");
  assert.equal(await loss.fire({ action: "sell", reason: "TP", exitLeg: "tp1" }), "sent");
  assert.equal(await loss.fire({ action: "sell", reason: "Below ST" }), "sent");
  assert.match(await loss.fire({ action: "buy", reason: "SL" }), /\[blocked: trading_halted\]/);
  const operator = harness(t, { haltedBy: "operator" });
  assert.match(await operator.fire({ action: "sell", reason: "SL" }), /\[blocked: trading_halted\]/);
  assert.match(await operator.fire({ action: "sell", reason: "TP", exitLeg: "tp1" }), /\[blocked: trading_halted\]/);
});

test("F-BOT-8: an exit is sized from the position's own remainder, never more (TP larger than what remains)", async () => {
  const { sellContracts } = await import("../src/alerts/dispatcher");
  const full = sellContracts({ buyQuoteQty: 100, entryPrice: 50, exitPrice: 40 });
  assert.equal(full, 2);
  assert.ok(Math.abs(sellContracts({ buyQuoteQty: 100, entryPrice: 50, exitPrice: 40, alreadyExitedPct: 70 }) - 0.6) < 1e-12);
  assert.equal(sellContracts({ buyQuoteQty: 100, entryPrice: 50, exitPrice: 40, alreadyExitedPct: 140 }), 0,
    "already exited more than the position: nothing left to sell, never negative");
});

test("M-1 SELL under Shariah Mode: closing the tracked long always goes; a SELL with no tracked long is refused unattested", async (t) => {
  const blocked = harness(t, { mode: "enforce", attestation: missing });
  assert.equal(await blocked.fire({ action: "sell", delivery: "3commas" }), "sent", "reducing/closing the long");
  assert.match(await blocked.fire({ action: "sell", delivery: "3commas", flat: true }),
    /\[blocked: shariah_unattested_receiver\]/, "a SELL from flat could open a short at the receiver");
  assert.match(await blocked.fire({ action: "sell", delivery: "custom", flat: true }), /shariah_unattested_receiver/);
  const attestedRunner = harness(t, { mode: "enforce", attestation: attested });
  assert.equal(await attestedRunner.fire({ action: "sell", delivery: "3commas", flat: true }), "sent",
    "an attested long-only receiver cannot short");
  const off = harness(t, { mode: "off", attestation: missing });
  assert.equal(await off.fire({ action: "sell", delivery: "3commas", flat: true }), "sent");
});

test("MCP path: an AI token reaches no order, deployment, attestation, compliance or resting-BUY route; only the status read", async () => {
  const { AI_ROUTES } = await import("../src/security/aiTokens");
  const keys = [...AI_ROUTES.keys()];
  for (const key of keys) {
    const [method, path] = key.split(" ") as [string, string];
    if (method !== "GET") {
      assert.doesNotMatch(path, /manual-trading|deployments|shariah|execution|orders|bot/i, key);
    }
    assert.doesNotMatch(path, /shariah-attestation|compliance-policy|resting-buys|test-signal/, key);
  }
  assert.ok(keys.includes("GET /api/shariah/status"),
    "the MCP Shariah read is the same gate-backed status answer (strict holds and refusals included)");
});
