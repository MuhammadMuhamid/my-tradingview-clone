/**
 * R25 Shariah/safety audit L-1: the four sandbox execution routes (X3A spot,
 * X3B derivatives, X4 equities, X5 traditional) honour the operator halt and
 * the entries pause.
 *
 * Before this they gated Shariah but never read the halt, so with "Halt all
 * trading" on, an opening order still reached the Bot. These routes are
 * paper/testnet only and off by default, so the risk was small, but a halt
 * must not be bypassable by any order path. Only OPENING intents are refused:
 * a SELL, a reduceOnly/closePosition, a close or a cover always goes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { config } from "../src/config";
import { spotExecutionRoutes } from "../src/api/routes/spotExecution";
import { derivativeExecutionRoutes } from "../src/api/routes/derivativeExecution";
import { assertOpeningNotHalted, type ExecutionControls } from "../src/operations/newExposureHalt";
import { ManualBotError } from "../src/manualTrading/client";

const clear: ExecutionControls = {
  limits: { tradingHalted: false, haltedReason: null, entriesPaused: false, entriesPausedReason: null },
  account: { halted: false, haltedReason: null, entriesPaused: false, entriesPausedReason: null },
};
const halted: ExecutionControls = { ...clear, limits: { ...clear.limits, tradingHalted: true, haltedReason: "operator" } };
const paused: ExecutionControls = { ...clear, limits: { ...clear.limits, entriesPaused: true } };
const accountHalted: ExecutionControls = { ...clear, account: { ...clear.account, halted: true } };
const accountPaused: ExecutionControls = { ...clear, account: { ...clear.account, entriesPaused: true } };

const shariahOff = { readMode: async () => "off" as const, lookupBaseAsset: async () => null };
const pending = { id: 7, deploymentId: "00000000-0000-4000-8000-000000000010", alertId: null,
  dedupeKey: "k", action: "buy" as const, barTime: 1, exitLeg: null, state: "pending" as const,
  resolvedAt: null, detail: null, emitterId: null, createdAt: Date.parse("2026-12-21T09:00:00.000Z") };

test("the shared guard refuses an opening under every halt and pause, and never refuses an exit", async () => {
  for (const [name, controls, code] of [["installation halt", halted, "trading_halted"],
    ["installation pause", paused, "entries_paused"], ["account halt", accountHalted, "account_halted"],
    ["account pause", accountPaused, "account_entries_paused"]] as const) {
    await assert.rejects(assertOpeningNotHalted({ opening: true, account: "a", read: async () => controls }),
      (e: unknown) => e instanceof ManualBotError && e.status === 409 && e.code === code
        && /still allowed/.test(e.message), name);
    let read = 0;
    await assertOpeningNotHalted({ opening: false, account: "a", read: async () => { read++; return controls; } });
    assert.equal(read, 0, `${name}: an exit must not even read the halt`);
  }
  await assertOpeningNotHalted({ opening: true, account: "a", read: async () => clear });
});

const spotCommand = { deploymentId: "00000000-0000-4000-8000-000000000010",
  dedupeKey: "spot:binance:BTCUSDT:1788678000000", barTime: 1_788_678_000_000,
  accountId: "00000000-0000-4000-8000-000000000011", venue: "binance", environment: "paper",
  canonicalInstrumentId: "instrument:v1:crypto:spot:binance:BTC-USDT", venueSymbol: "BTCUSDT",
  side: "BUY", orderType: "MARKET", quoteQuantity: "100", paperReferencePrice: "50000" };

test("X3A spot: a halted installation refuses a BUY before any intent is claimed; a SELL still goes", async () => {
  const old = config.spotExecutionEnabled; config.spotExecutionEnabled = true;
  const events: string[] = [];
  const app = Fastify();
  await app.register(async (child) => spotExecutionRoutes(child, {
    shariah: shariahOff, executionControls: async () => halted,
    claimIntent: async () => { events.push("claim"); return { claimed: true, intent: pending }; },
    botRequest: async () => { events.push("bot"); return { status: "filled" }; },
    resolveIntent: async () => { events.push("resolve"); },
  }));
  try {
    const buy = await app.inject({ method: "POST", url: "/api/spot-execution/v1/orders", payload: spotCommand });
    assert.equal(buy.statusCode, 409, buy.body);
    assert.match(buy.body, /trading is halted/);
    assert.deepEqual(events, [], "a refused BUY consumes no dedupe identity and never reaches the Bot");
    const sell = await app.inject({ method: "POST", url: "/api/spot-execution/v1/orders",
      payload: { ...spotCommand, side: "SELL", quoteQuantity: undefined, baseQuantity: "0.001" } });
    assert.equal(sell.statusCode, 200, sell.body);
    assert.deepEqual(events, ["claim", "bot", "resolve"]);
  } finally { config.spotExecutionEnabled = old; await app.close(); }
});

const derivativeCommand = { deploymentId: "00000000-0000-4000-8000-000000000020",
  dedupeKey: "x3b:binance:BTCUSDT:1788678000000", barTime: 1_788_678_000_000,
  accountId: "00000000-0000-4000-8000-000000000021", venue: "binance", environment: "paper",
  canonicalInstrumentId: "instrument:v1:crypto:perpetual:binance:BTC-USDT", venueSymbol: "BTCUSDT",
  instrument: { kind: "LINEAR", contractSize: "0.001", baseCurrency: "BTC", quoteCurrency: "USDT",
    settlementCurrency: "USDT", marginCurrency: "USDT" }, positionDirection: "LONG", actionSide: "BUY",
  quantityUnit: "CONTRACTS", quantity: "10", marginMode: "ISOLATED", positionMode: "ONE_WAY",
  reduceOnly: false, closePosition: false, orderType: "MARKET", paperReferencePrice: "50000" };

test("X3B derivatives: an account pause refuses an opening; a reduceOnly close still goes", async () => {
  const old = config.derivativeExecutionEnabled; config.derivativeExecutionEnabled = true;
  const events: string[] = [];
  const app = Fastify();
  await app.register(async (child) => derivativeExecutionRoutes(child, {
    shariah: shariahOff, executionControls: async () => accountPaused,
    claimIntent: async () => { events.push("claim"); return { claimed: true, intent: { ...pending, id: 8 } }; },
    botRequest: async () => { events.push("bot"); return { status: "filled" }; },
    resolveIntent: async () => { events.push("resolve"); },
  }));
  try {
    const open = await app.inject({ method: "POST", url: "/api/derivative-execution/v1/orders", payload: derivativeCommand });
    assert.equal(open.statusCode, 409, open.body);
    assert.match(open.body, /new entries are paused/);
    assert.deepEqual(events, []);
    const close = await app.inject({ method: "POST", url: "/api/derivative-execution/v1/orders",
      payload: { ...derivativeCommand, actionSide: "SELL", reduceOnly: true, dedupeKey: `${derivativeCommand.dedupeKey}:x` } });
    assert.equal(close.statusCode, 200, close.body);
    assert.deepEqual(events, ["claim", "bot", "resolve"]);
  } finally { config.derivativeExecutionEnabled = old; await app.close(); }
});

test("all four sandbox routes check the halt for openings, before the Shariah gate and the intent claim", () => {
  const files: Record<string, RegExp> = {
    "spotExecution.ts": /assertOpeningNotHalted\(\{ opening: command\.side === "BUY"/,
    "derivativeExecution.ts": /assertOpeningNotHalted\(\{ opening: !reducing/,
    "equityExecution.ts": /assertOpeningNotHalted\(\{ opening, /,
    "traditionalExecution.ts": /assertOpeningNotHalted\(\{ opening, /,
  };
  for (const [file, call] of Object.entries(files)) {
    const src = readFileSync(join(__dirname, "../src/api/routes", file), "utf8");
    const post = src.slice(src.indexOf('app.post("/api/'));
    const at = post.search(call);
    assert.ok(at > -1, `${file} does not check the halt`);
    const shariah = Math.min(...["assertShariahExposureAllowed(", "assertShariahScopeAllowed(", "evaluateShariahGate("]
      .map((s) => post.indexOf(s)).filter((i) => i > -1));
    assert.ok(at < shariah, `${file}: the halt is checked before the Shariah gate`);
    assert.ok(at < post.indexOf("claimIntent("), `${file}: the halt is checked before the intent is claimed`);
  }
});
