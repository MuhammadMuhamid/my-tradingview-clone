/**
 * E-02 — a 3Commas partial take-profit leg sells only its share.
 *
 * `order.amount` (base units, docs/WEBHOOK-CONTRACT.md) used to be computed
 * from the state BEFORE the bar for every leg, so TP1 asked 3Commas to sell the
 * WHOLE position and TP2 then sold 60 % of a position that was already flat.
 * HTTP is mocked: nothing leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPayload, deliver, legQuantities } from "../src/alerts/dispatcher";
import type { DeploymentRow, RuntimeState } from "../src/types/deployments";
import { initialRuntimeState } from "../src/types/deployments";
import type { ThreeCommasAlertPayload } from "../src/types/alerts";
import { LiveRunner } from "../src/engine/liveRunner";
import { pool } from "../src/db/pool";
import type { MtfLeanDecision, MtfLeanStep } from "../src/engine/mtfLeanLiveEvaluator";

const dep = (overrides: Partial<DeploymentRow> = {}): DeploymentRow => ({
  id: "d1", strategyId: 1, configId: null, symbol: "BTCUSDT", timeframe: "15m",
  params: { rrUsePartialTp: true, rrTp1Size: 40, rrTp2Size: 30 }, status: "active", delivery: "3commas",
  webhookUrl: undefined, secret: "s".repeat(40), botUuid: "bot-1",
  buyQuoteQty: 1000, runtimeState: initialRuntimeState(), lastBarTime: null,
  createdAt: "", updatedAt: "", ...overrides,
} as DeploymentRow);

const long = (over: Partial<RuntimeState> = {}): RuntimeState =>
  ({ ...initialRuntimeState(), position: "long", entryPrice: 100, ...over });

/** The evaluator's sell_percent: a share of what is STILL held (mtfLeanLiveEvaluator `partial`). */
const TP1_PCT = 40;               // 40 / 100
const TP2_PCT = 30 / (100 - 40) * 100; // 50 % of the 60 % left

function payloadFor(d: DeploymentRow, prior: RuntimeState, next: RuntimeState, sellPercent: number | undefined, price: number) {
  const q = legQuantities({ buyQuoteQty: d.buyQuoteQty, params: d.params as Record<string, unknown>, prior, action: "sell", price, sellPercent });
  const { payload } = buildPayload(d, {
    action: "sell", price, barTime: 1_700_000_000_000, barIndex: 1,
    marketPosition: next.position, positionSize: next.position === "long" ? q.positionSize : 0,
    prevMarketPosition: "long", prevPositionSize: q.prevPositionSize, contracts: q.contracts,
    sellPercent, exitLeg: undefined,
  });
  return payload as ThreeCommasAlertPayload;
}

const close = (a: string, b: number) => assert.ok(Math.abs(Number(a) - b) < 1e-9, `${a} ≈ ${b}`);

test("TP1 leg sells 40 % of the original, not all of it", () => {
  const d = dep();
  const p = payloadFor(d, long(), long({ tp1Done: true }), TP1_PCT, 110);
  close(p.order.amount, 4);
  assert.equal(p.order.currency_type, "base");
  close(p.strategy_info.prev_market_position_size, 10);
  close(p.strategy_info.market_position_size, 6);
});

test("TP1 and TP2 on the same bar: the second leg is sized from the first leg's state", () => {
  const d = dep();
  const afterTp1 = long({ tp1Done: true });
  const afterTp2 = long({ tp1Done: true, tp2Done: true });
  const tp1 = payloadFor(d, long(), afterTp1, TP1_PCT, 110);
  const tp2 = payloadFor(d, afterTp1, afterTp2, TP2_PCT, 115);
  close(tp1.order.amount, 4);
  close(tp2.order.amount, 3);
  close(tp2.strategy_info.prev_market_position_size, 6);
  close(tp2.strategy_info.market_position_size, 3);
});

test("runner close after both tiers sells only the remaining 30 %", () => {
  const d = dep();
  const p = payloadFor(d, long({ tp1Done: true, tp2Done: true }), { ...initialRuntimeState() }, undefined, 130);
  close(p.order.amount, 3);
  assert.equal(p.strategy_info.market_position, "flat");
  close(p.strategy_info.market_position_size, 0);
});

test("a full close with no tiers taken sells the whole position (unchanged)", () => {
  const d = dep({ params: {} });
  const p = payloadFor(d, long(), { ...initialRuntimeState() }, undefined, 90);
  close(p.order.amount, 10);
});

test("the delivered 3Commas body carries the leg's amount (mocked HTTP)", async (t) => {
  const bodies: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const d = dep();
  const payload = payloadFor(d, long(), long({ tp1Done: true }), TP1_PCT, 110);
  const r = await deliver("https://api.3commas.io/signal_bots/webhooks", payload, { idempotent: false });
  assert.equal(r.status, "sent", JSON.stringify(r));
  assert.equal(bodies.length, 1);
  close((bodies[0] as ThreeCommasAlertPayload).order.amount, 4);
});

/* ── Review R-2: the LiveRunner threads each leg's state into the next ─────── */


type RunnerUnderTest = {
  emitLegs: (fresh: DeploymentRow, steps: MtfLeanStep[], barTime: number) => Promise<void>;
  signalContext: (dep: DeploymentRow, d: MtfLeanDecision, next: { position: "flat" | "long" }, prior: RuntimeState) => Parameters<typeof buildPayload>[1];
  fireAlert: (dep: DeploymentRow, d: MtfLeanDecision, next: { position: "flat" | "long" }, prior: RuntimeState) => Promise<boolean>;
};

const BAR = 1_700_000_000_000;
const tp = (leg: "tp1" | "tp2", sellPercent: number, price: number): MtfLeanDecision =>
  ({ action: "sell", reason: leg.toUpperCase(), price, barTime: BAR, barIndex: 1, sellPercent, exitLeg: leg });

/**
 * The real `emitLegs` loop and the real `signalContext`; `fireAlert`'s delivery is
 * replaced by building the 3Commas payload (what it would POST) and an accept/refuse
 * answer, and the database writes are captured.
 */
function runner(t: { mock: { method: (o: object, m: string, f: unknown) => unknown } }, accept: (n: number) => boolean) {
  const sent: ThreeCommasAlertPayload[] = [];
  const saved: { sql: string; state: RuntimeState }[] = [];
  t.mock.method(pool, "query", async (sql: string, params: unknown[]) => {
    if (!sql.startsWith("UPDATE deployments SET runtime_state")) throw new Error(`unexpected query: ${sql}`);
    saved.push({ sql, state: JSON.parse(String(params[1])) });
    return { rows: [], rowCount: 1 };
  });
  const r = Object.create(LiveRunner.prototype) as RunnerUnderTest;
  r.fireAlert = async (d, decision, next, prior) => {
    sent.push(buildPayload(d, r.signalContext(d, decision, next, prior)).payload as ThreeCommasAlertPayload);
    return accept(sent.length);
  };
  return { r, sent, saved };
}

test("runner: TP1 and TP2 on one bar send 4 then 3 (each leg from the previous leg's state)", async (t) => {
  const { r, sent, saved } = runner(t, () => true);
  const fresh = dep({ runtimeState: long() });
  const afterTp1 = long({ tp1Done: true });
  const afterTp2 = long({ tp1Done: true, tp2Done: true });
  await r.emitLegs(fresh, [
    { decision: tp("tp1", TP1_PCT, 110), stateAfter: afterTp1 },
    { decision: tp("tp2", TP2_PCT, 115), stateAfter: afterTp2 },
  ], BAR);
  assert.deepEqual(sent.map((p) => Number(p.order.amount)), [4, 3]);
  assert.deepEqual(sent.map((p) => Number(p.strategy_info.market_position_size)), [6, 3]);
  assert.equal(saved.length, 2);
  assert.match(saved[0]!.sql, /SET runtime_state = \$2, updated_at/, "the first leg is persisted without closing the bar");
  assert.match(saved[1]!.sql, /last_bar_time/, "the bar is marked done only after its last leg");
  assert.equal(saved[1]!.state.tp2Done, true);
});

test("runner: a refused TP1 stops the bar; nothing after it is sent or saved", async (t) => {
  const { r, sent, saved } = runner(t, () => false);
  await r.emitLegs(dep({ runtimeState: long() }), [
    { decision: tp("tp1", TP1_PCT, 110), stateAfter: long({ tp1Done: true }) },
    { decision: tp("tp2", TP2_PCT, 115), stateAfter: long({ tp1Done: true, tp2Done: true }) },
  ], BAR);
  assert.equal(sent.length, 1);
  assert.equal(saved.length, 0);
});

test("runner: restart after TP1 (TP2 refused) resumes from the persisted post-TP1 state and sells 3", async (t) => {
  const first = runner(t, (n) => n === 1);
  await first.r.emitLegs(dep({ runtimeState: long() }), [
    { decision: tp("tp1", TP1_PCT, 110), stateAfter: long({ tp1Done: true }) },
    { decision: tp("tp2", TP2_PCT, 115), stateAfter: long({ tp1Done: true, tp2Done: true }) },
  ], BAR);
  assert.deepEqual(first.sent.map((p) => Number(p.order.amount)), [4, 3]);
  assert.equal(first.saved.length, 1, "only TP1 was accepted and persisted");
  const persisted = first.saved[0]!.state;
  assert.equal(persisted.tp1Done, true);
  // After a restart the evaluator, given the persisted state, emits only TP2.
  const again = runner(t, () => true);
  await again.r.emitLegs(dep({ runtimeState: persisted }), [
    { decision: tp("tp2", TP2_PCT, 115), stateAfter: long({ tp1Done: true, tp2Done: true }) },
  ], BAR);
  assert.deepEqual(again.sent.map((p) => Number(p.order.amount)), [3]);
  assert.equal(Number(again.sent[0]!.strategy_info.prev_market_position_size), 6);
});
