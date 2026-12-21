/**
 * R26 M-3 (owner decision 2026-12-21), Platform half: the owner sees every
 * resting LIMIT BUY with the gate's current answer, and only the ids the owner
 * confirms are sent to the Bot for cancel — never without `confirm: true`,
 * never a SELL, always audited. A fake Bot; nothing reaches an exchange.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { manualTradingRoutes } from "../src/api/routes/manualTrading";
import { config } from "../src/config";
import { pool } from "../src/db/pool";

type BotCall = { method: string; path: string; body?: unknown; account?: string };

async function appWith(t: { after: (fn: () => void) => void; mock: { method: typeof import("node:test").mock.method } },
  mode: "off" | "enforce", calls: BotCall[], audits: unknown[][]) {
  const before = config.manualTradingEnabled;
  config.manualTradingEnabled = true;
  t.after(() => { config.manualTradingEnabled = before; });
  t.mock.method(pool, "query", async (sql: string, params: unknown[] = []) => {
    if (sql.includes("INSERT INTO admin_audit")) { audits.push(params); return { rows: [] }; }
    throw new Error(`unexpected query: ${sql}`);
  });
  const app = Fastify({ logger: false });
  await app.register(manualTradingRoutes, {
    stepUp: async () => { throw new Error("a cancel never asks for step-up"); },
    riskLimits: async () => ({ tradingHalted: false, haltedReason: null }),
    shariah: { readMode: async () => mode,
      lookupBaseAsset: async (base: string) => ({ assetId: base, baseAsset: base,
        effectiveStatus: base === "BTC" ? "ELIGIBLE" : "EXCLUDED", currentPublicationId: "1" }) },
    botRequest: (async (input: BotCall) => {
      calls.push(input);
      if (input.method === "GET") {
        return { orders: [
          { id: "o-btc", symbol: "BTCUSDT", side: "BUY", orderType: "LIMIT", status: "open" },
          { id: "o-doge", symbol: "DOGEUSDT", side: "BUY", orderType: "LIMIT", status: "partially_filled" },
          { id: "o-sell", symbol: "BTCUSDT", side: "SELL", orderType: "LIMIT", status: "open" },
        ] };
      }
      const ids = (input.body as { orderIds: string[] }).orderIds;
      return { results: ids.map((orderId) => ({ orderId, symbol: null, outcome: "canceled" })) };
    }) as never,
  });
  t.after(() => app.close());
  return app;
}

test("M-3 list: every resting BUY with the gate's current answer; SELLs never listed", async (t) => {
  const calls: BotCall[] = [];
  const app = await appWith(t, "enforce", calls, []);
  const res = await app.inject({ method: "GET", url: "/api/shariah/resting-buys" });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { orders: { id: string; affected: boolean; reason: string | null }[]; affectedCount: number };
  assert.deepEqual(body.orders.map((o) => [o.id, o.affected]), [["o-btc", false], ["o-doge", true]]);
  assert.equal(body.affectedCount, 1);
  assert.match(String(body.orders[1]!.reason), /EXCLUDED/);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["GET", "/api/manual-trading/working-entries"]]);
  // Mode off: nothing is affected, nothing is cancelled by reading.
  const off = await appWith(t, "off", [], []);
  assert.equal((await off.inject({ method: "GET", url: "/api/shariah/resting-buys" })).json().affectedCount, 0);
});

test("M-3 cancel: only with confirm: true, only the chosen ids, audited; never silent", async (t) => {
  const calls: BotCall[] = [];
  const audits: unknown[][] = [];
  const app = await appWith(t, "enforce", calls, audits);
  for (const payload of [{ orderIds: ["o-doge"] }, { orderIds: [], confirm: true }, { confirm: true },
    { orderIds: Array.from({ length: 101 }, (_, i) => `o-${i}`), confirm: true }]) {
    const refused = await app.inject({ method: "POST", url: "/api/shariah/resting-buys/cancel", payload });
    assert.equal(refused.statusCode, 400, JSON.stringify(payload));
  }
  assert.equal(calls.length, 0, "nothing reached the Bot without an explicit confirmation");
  const ok = await app.inject({ method: "POST", url: "/api/shariah/resting-buys/cancel",
    payload: { orderIds: ["o-doge"], confirm: true, requestId: "resting-buys-request-0001" } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.body]),
    [["POST", "/api/manual-trading/working-entries/cancel", { orderIds: ["o-doge"], confirm: true }]]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]![1], "shariah.resting_buys.cancel");
});
