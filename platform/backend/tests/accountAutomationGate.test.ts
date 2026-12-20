/**
 * R21 item 8 — an account's own "Pause new entries" / "Halt" for ITS automations'
 * deliveries, at the live runner's one chokepoint (`fireAlert`), with a fake
 * database: no network, nothing delivered anywhere.
 *
 *   - halt:   nothing is sent for that account's automations, entry or exit;
 *   - pause:  its entries are held, its exits still go;
 *   - another account's automation is never affected;
 *   - an ownerless (pre-074) automation follows the installation owner's switches;
 *   - each hold is recorded as a blocked alert (delivery history), never latches.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveRunner } from "../src/engine/liveRunner";
import { initialRuntimeState, type DeploymentRow, type DeliveryMode } from "../src/types/deployments";
import { pool } from "../src/db/pool";
import type { MtfLeanDecision } from "../src/engine/mtfLeanLiveEvaluator";
import type { ShariahGateDeps } from "../src/shariah/gate";
import { ADMIN_USER_ID } from "../src/repositories/users";
import { evaluateAccountAutomation } from "../src/engine/riskControls";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

type Switches = { halted: boolean; paused: boolean };

function harness(t: { mock: { method: typeof import("node:test").mock.method } }, switches: Map<string, Switches>) {
  const events: string[] = [];
  t.mock.method(pool, "query", async (sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM risk_controls")) {
      const own = switches.get(String(params[0]));
      return { rows: [{ trading_halted: false, halted_reason: null, halted_by: null,
        max_total_exposure_quote: null, max_concurrent_positions: null, max_daily_loss_quote: null,
        daily_loss_window_hours: 24, entries_paused: false, entries_paused_at: null, entries_paused_by: null,
        entries_paused_reason: null,
        acct_halted: own?.halted ?? null, acct_halted_reason: own?.halted ? "my break" : null, acct_halted_at: null,
        acct_entries_paused: own?.paused ?? null, acct_entries_paused_reason: own?.paused ? "news" : null,
        acct_entries_paused_at: null }] };
    }
    const blocked = params.find((p) => typeof p === "string" && p.includes("[blocked:"));
    if (sql.includes("INSERT INTO alerts") && blocked) {
      events.push(`blocked:${String(blocked)}`);
      const now = new Date();
      return { rows: [{ id: 1, bar_time: now, fired_at: now, decision_time: now, sent_at: null }] };
    }
    // Anything past the gates (the intent claim, the pending alert, the 3Commas re-check) is the
    // delivery path: stop here, nothing is sent anywhere.
    events.push("claim");
    throw new Error("reached the delivery claim");
  });
  const runner = Object.create(LiveRunner.prototype) as {
    holdsLease: boolean; shariahDeps: ShariahGateDeps; log: { error: () => void; warn: () => void; info: () => void };
    riskSnapshot: () => Promise<{ currentExposureQuote: number; openPositions: number; realisedPnlInWindow: number }>;
    fireAlert: (dep: DeploymentRow, decision: MtfLeanDecision, next: { position: "flat" | "long" }) => Promise<boolean>;
  };
  runner.holdsLease = true;
  runner.log = { error: () => {}, warn: () => {}, info: () => {} };
  runner.shariahDeps = { readMode: async () => "off" as const, lookupBaseAsset: async () => null };
  runner.riskSnapshot = async () => ({ currentExposureQuote: 0, openPositions: 0, realisedPnlInWindow: 0 });
  /** "sent" when it reached the delivery claim, else the recorded block. */
  const fire = async (owner: string | null, action: "buy" | "sell", delivery: DeliveryMode = "3commas") => {
    events.length = 0;
    const dep: DeploymentRow = { id: "11111111-1111-4111-8111-111111111111", strategyId: 1, configId: null,
      symbol: "BTCUSDT", timeframe: "1m", params: {}, status: "active", delivery,
      webhookUrl: "https://example.com/webhook", secret: "fixture", botUuid: "fixture-bot", buyQuoteQty: 10,
      runtimeState: { ...initialRuntimeState(), position: action === "sell" ? "long" : "flat", entryPrice: 50000 },
      lastBarTime: null, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
      ownerUserId: owner };
    const decision: MtfLeanDecision = { action, price: 50000, barTime: 1_788_678_000_000, barIndex: 0,
      reason: "regression", sellPercent: action === "sell" ? 100 : undefined };
    let advanced: boolean | null = null;
    try {
      advanced = await runner.fireAlert(dep, decision, { position: action === "buy" ? "long" : "flat" });
    } catch (error) {
      if (!/reached the delivery claim/.test((error as Error).message)) throw error;
    }
    if (events[0] === "claim") return "sent";
    assert.equal(advanced, false, "a held signal never advances the automation's state");
    return events[0] ?? "nothing";
  };
  return { fire };
}

test("R21-8 halt: no delivery of any kind for the halted account's automations; the other account is unaffected", async (t) => {
  const { fire } = harness(t, new Map([[A, { halted: true, paused: false }]]));
  for (const delivery of ["3commas", "custom"] as const) {
    assert.match(await fire(A, "buy", delivery), /\[blocked: account_halted\]/, `${delivery} entry`);
    assert.match(await fire(A, "sell", delivery), /\[blocked: account_halted\]/,
      `${delivery} exit: halting holds exits too (nothing is closed at the provider)`);
    assert.equal(await fire(B, "buy", delivery), "sent", `${delivery}: another account's entry still goes`);
    assert.equal(await fire(B, "sell", delivery), "sent");
  }
});

test("R21-8 pause: the paused account's entries are held, its exits (protective deliveries) are still sent", async (t) => {
  const { fire } = harness(t, new Map([[A, { halted: false, paused: true }]]));
  for (const delivery of ["3commas", "custom"] as const) {
    assert.match(await fire(A, "buy", delivery), /\[blocked: account_entries_paused\]/);
    assert.equal(await fire(A, "sell", delivery), "sent", `${delivery}: an exit is never paused`);
    assert.equal(await fire(B, "buy", delivery), "sent");
  }
});

test("R21-8: an ownerless (pre-074) automation follows the installation owner's switches, the account that controls it", async (t) => {
  const { fire } = harness(t, new Map([[ADMIN_USER_ID, { halted: true, paused: false }]]));
  assert.match(await fire(null, "buy"), /\[blocked: account_halted\]/);
  assert.equal(await fire(A, "buy"), "sent");
});

test("R21-8: nothing set reads as nothing held (no row = exactly as before)", async (t) => {
  const { fire } = harness(t, new Map());
  assert.equal(await fire(A, "buy"), "sent");
  assert.equal(await fire(A, "sell"), "sent");
  // The pure rule: anything that is not literally a sell is an entry.
  const paused = { halted: false, haltedReason: null, haltedAt: null, entriesPaused: true,
    entriesPausedReason: null, entriesPausedAt: null };
  assert.equal(evaluateAccountAutomation(paused, "SELL" as never).allowed, false);
  assert.equal(evaluateAccountAutomation(null, "buy").allowed, true);
});
