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
