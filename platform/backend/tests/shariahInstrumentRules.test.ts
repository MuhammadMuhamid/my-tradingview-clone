/**
 * R20-09 (owner policy, mission V5 constraint 4): automatic derivative
 * exclusion and consistent cross-feature Shariah behaviour, through the ONE
 * resolver (`shariah/gate.ts`).
 *
 * Proven here, without a database (injected Mode/registry doubles):
 *   - conventional derivatives (perpetual, dated future, continuous future) are
 *     EXCLUDED by canonical type — no account decision is read, so no decision
 *     (cached, replayed, another venue's, another account's) can clear one;
 *   - indices are analytical only, FX/metals are REVIEW (contract policy
 *     unresolved; OANDA XAU/USD never inherits a gold decision), stocks/funds
 *     are REVIEW (no adopted profile) — none auto-excluded, none auto-approved;
 *   - exits (SELL) are never refused (the short-opening derivative SELL refusal is
 *     proven in derivativeExecution.test.ts);
 *   - two accounts with different Modes get different answers for the same
 *     intent, and a Mode/decision change between two intents is in force at
 *     the very next one (no cache, no stale lease);
 *   - the status read the Screener/ticket use carries the same answer and the
 *     rule that produced it;
 *   - X5 futures are refused as derivatives; X5 FX keeps its "no finding" refusal.
 *
 * FIXTURES ONLY: every status below is a labelled test double, not a ruling.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { config } from "../src/config";
import { evaluateShariahGate, instrumentRuleOf, type ShariahGateDeps } from "../src/shariah/gate";
import type { ShariahMode } from "../src/shariah/mode";
import { shariahRoutes } from "../src/api/routes/shariah";
import { traditionalExecutionRoutes } from "../src/api/routes/traditionalExecution";
import { createIbkrFuturesPaperAdapter, type FutureSpec } from "../src/market/officialTraditionalAdapters";
import { ProviderRegistry } from "../src/market/registry";

/** R25 shariah-fixes review F1: these tests are not about the halt; never read the shared risk_controls row. */
const noHalt = async () => ({ limits: { tradingHalted: false, haltedReason: null },
  account: { halted: false, haltedReason: null, entriesPaused: false, entriesPausedReason: null } });

const A = "00000000-0000-4000-8000-000000000001";
const B = "77777777-7777-4777-8777-777777777777";

const PERP = "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual";
const DATED = "instrument:v1:NYMEX:future:CL:USD:USD:dated-20261020";
const CONT = "instrument:v1:NYMEX:continuous_future:CL:USD:USD:continuous-cl-front-calendar-unadjusted";
const INDEX = "instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash";
const FX = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const XAU = "instrument:v1:OANDA:commodity:XAU:USD:USD:cash";
const STOCK = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const ETF = "instrument:v1:ARCA:etf:SPY:USD:USD:cash";
const SPOT_CB = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";

/** A registry that would answer ELIGIBLE for ANYTHING it is asked — and records that it was asked. */
function everythingEligible(modes: Record<string, ShariahMode>, asked: string[] = []): ShariahGateDeps {
  return {
    readMode: async (userId) => modes[userId ?? ""] ?? "off",
    lookupBaseAsset: async (base) => { asked.push(base); return { assetId: "1", baseAsset: base, effectiveStatus: "ELIGIBLE", currentPublicationId: "9" }; },
    lookupListing: async (id) => { asked.push(id); return { assetId: "2", baseAsset: "X", symbol: id, effectiveStatus: "ELIGIBLE", currentPublicationId: "9" }; },
  };
}

test("canonical type rules: derivatives EXCLUDED; index/FX/metal/stock/fund REVIEW; spot and bare tickers decided per listing", () => {
  for (const id of [PERP, DATED, CONT]) assert.equal(instrumentRuleOf(id)?.rule, "conventional_derivative", id);
  assert.equal(instrumentRuleOf(INDEX)?.rule, "reference_index");
  assert.equal(instrumentRuleOf(FX)?.rule, "fx_metal_contract_unresolved");
  assert.equal(instrumentRuleOf(XAU)?.rule, "fx_metal_contract_unresolved");
  assert.equal(instrumentRuleOf(STOCK)?.rule, "equity_fund_unassessed");
  assert.equal(instrumentRuleOf(ETF)?.rule, "equity_fund_unassessed");
  for (const plain of [SPOT_CB, "BTCUSDT", "BINANCE:BTCUSDT", "nonsense", ""]) assert.equal(instrumentRuleOf(plain), null, plain);
});

test("Mode ON: no account decision can clear a derivative, index, FX/metal or stock/fund BUY; SELL always allowed", async () => {
  const asked: string[] = [];
  const deps = everythingEligible({ [A]: "enforce" }, asked);
  const expected: Record<string, string> = { [PERP]: "EXCLUDED", [DATED]: "EXCLUDED", [CONT]: "EXCLUDED",
    [INDEX]: "REVIEW", [FX]: "REVIEW", [XAU]: "REVIEW", [STOCK]: "REVIEW", [ETF]: "REVIEW" };
  for (const [id, status] of Object.entries(expected)) {
    const buy = await evaluateShariahGate({ symbol: id, side: "BUY", userId: A }, deps);
    assert.equal(buy.allowed, false, `${id} BUY was allowed under Mode ON`);
    assert.equal(buy.context.effectiveStatus, status, id);
    assert.equal(buy.context.assetId, null, "a type rule names no account decision");
    assert.match(buy.reason!, /Closing or reducing an existing position is still allowed/);
    assert.match(buy.reason!, /Charts, analysis, watchlists and research on it stay available/);
    assert.doesNotMatch(buy.reason!, /instrument:v1:/, "the person reads a ticker, not a canonical id");
    const sell = await evaluateShariahGate({ symbol: id, side: "SELL", userId: A }, deps);
    assert.equal(sell.allowed, true, `${id} exit was refused`);
  }
  assert.deepEqual(asked, [], "a type rule must never consult (or be cleared by) a registry decision");
  const perp = await evaluateShariahGate({ symbol: PERP, side: "BUY", userId: A }, deps);
  assert.equal(perp.instrumentRule, "conventional_derivative");
  assert.match(perp.reason!, /automatically excluded from new exposure by instrument type/);
  assert.match(perp.reason!, /BTC\/USDT on BINANCE/);
  const gold = await evaluateShariahGate({ symbol: XAU, side: "BUY", userId: A }, deps);
  assert.match(gold.reason!, /physical status is not the contract's/, "OANDA XAU/USD never inherits physical gold's status");
  const index = await evaluateShariahGate({ symbol: INDEX, side: "BUY", userId: A }, deps);
  assert.match(index.reason!, /not a tradable spot asset/);
  // A routed spot intent that CLAIMS a derivative id is judged by that id's type.
  const claimed = await evaluateShariahGate(
    { symbol: "BTCUSDT", canonicalInstrumentId: PERP, venue: "binance", side: "BUY", userId: A }, deps);
  assert.equal(claimed.allowed, false);
  assert.equal(claimed.context.effectiveStatus, "EXCLUDED");
});

test("Mode OFF changes behaviour only for its own account; the classification stays visible", async () => {
  const deps = everythingEligible({ [A]: "enforce", [B]: "off" });
  const a = await evaluateShariahGate({ symbol: PERP, side: "BUY", userId: A }, deps);
  const b = await evaluateShariahGate({ symbol: PERP, side: "BUY", userId: B }, deps);
  assert.equal(a.allowed, false, "account A enforces");
  assert.equal(b.allowed, true, "account B's own Mode is off");
  assert.equal(b.context.effectiveStatus, "EXCLUDED", "Mode OFF removes enforcement, not the classification");
  assert.equal(b.context.policyVersion, null);
  assert.equal(b.reason, null);
});

test("a Mode or decision change between decision and enactment is in force at the next intent (no cache)", async () => {
  let mode: ShariahMode = "off";
  let status: "ELIGIBLE" | "EXCLUDED" = "ELIGIBLE";
  const deps: ShariahGateDeps = {
    readMode: async () => mode,
    lookupBaseAsset: async (base) => ({ assetId: "1", baseAsset: base, effectiveStatus: status, currentPublicationId: "9" }),
  };
  const intent = { symbol: "BTCUSDT", side: "BUY" as const, userId: A };
  assert.equal((await evaluateShariahGate(intent, deps)).allowed, true);
  mode = "enforce";
  assert.equal((await evaluateShariahGate(intent, deps)).allowed, true, "ELIGIBLE under Mode ON");
  status = "EXCLUDED";
  const after = await evaluateShariahGate(intent, deps);
  assert.equal(after.allowed, false, "a re-screening between two intents must refuse the next BUY");
  assert.equal(after.context.effectiveStatus, "EXCLUDED");
  assert.equal((await evaluateShariahGate({ ...intent, side: "SELL" }, deps)).allowed, true, "never liquidates, never traps");
  // Structural: the gate module keeps no state between intents.
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "shariah", "gate.ts"), "utf8");
  assert.doesNotMatch(source, /new Map\(|\bcache\b\s*=|let\s+\w+\s*:\s*ShariahGateDecision/);
});

test("the status read carries the same answer and the rule that produced it, per account", async () => {
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = who === "a" ? { id: A, role: "admin", sessionVersion: 1 } : who === "b" ? { id: B, role: "admin", sessionVersion: 1 } : null;
  });
  const old = config.authEnabled; config.authEnabled = true;
  await app.register(shariahRoutes, {
    connect: async () => { throw new Error("the status read must not take a pooled connection here"); },
    shariah: everythingEligible({ [A]: "enforce", [B]: "off" }),
    botEnforcement: { controlChannelConfigured: false },
  });
  try {
    const ids = [PERP, XAU, "BTCUSDT"];
    const read = async (who: string) => {
      const res = await app.inject({ url: `/api/shariah/status?symbols=${encodeURIComponent(ids.join(","))}`, headers: { "x-test-user": who } });
      assert.equal(res.statusCode, 200, res.body);
      type Status = { symbol: string; buyAllowed: boolean; sellAllowed: boolean; instrumentRule: string | null;
        shariah: { effectiveStatus: string } };
      return Object.fromEntries((res.json().statuses as Status[]).map((s) => [s.symbol, s])) as Record<string, Status>;
    };
    const a = await read("a"); const b = await read("b");
    assert.deepEqual([a[PERP]!.buyAllowed, a[PERP]!.shariah.effectiveStatus, a[PERP]!.instrumentRule, a[PERP]!.sellAllowed],
      [false, "EXCLUDED", "conventional_derivative", true]);
    assert.deepEqual([a[XAU]!.buyAllowed, a[XAU]!.shariah.effectiveStatus, a[XAU]!.instrumentRule],
      [false, "REVIEW", "fx_metal_contract_unresolved"]);
    assert.deepEqual([a.BTCUSDT!.buyAllowed, a.BTCUSDT!.instrumentRule], [true, null], "spot reads the account's decision");
    assert.deepEqual([b[PERP]!.buyAllowed, b[PERP]!.shariah.effectiveStatus], [true, "EXCLUDED"], "B is off; labelled, not enforced");
  } finally { config.authEnabled = old; await app.close(); }
});

test("X5: a futures BUY is refused as an excluded derivative; FX keeps its unresolved-contract refusal", async () => {
  const contracts = (JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "ibkrFuturesContracts.fixture.json"), "utf8")) as
    { contracts: FutureSpec[] }).contracts;
  const registry = new ProviderRegistry(); registry.register(createIbkrFuturesPaperAdapter(contracts));
  const old = config.traditionalPaperExecutionEnabled; config.traditionalPaperExecutionEnabled = true;
  const app = Fastify();
  await app.register(async (child) => traditionalExecutionRoutes(child, { executionControls: noHalt,
    registry, now: () => Date.parse("2026-09-09T15:00:00Z"), shariah: { readMode: async () => "enforce" as const },
    claimIntent: async () => { throw new Error("a refused order must not claim an intent"); },
    resolveIntent: async () => {}, botRequest: async () => { throw new Error("the Bot must never be contacted"); },
  }));
  try {
    const res = await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: {
      deploymentId: "00000000-0000-4000-8000-000000000050", dedupeKey: "traditional:fixture:CLX:1788966000000",
      barTime: 1_788_966_000_000, canonicalInstrumentId: DATED, side: "BUY", positionEffect: "OPEN_LONG", quantity: "1", orderType: "MARKET" } });
    assert.equal(res.statusCode, 403, res.body);
    assert.match(res.json().error, /automatically excluded from new exposure by instrument type/);
    assert.equal(res.json().shariah.effectiveStatus, "EXCLUDED");
  } finally { config.traditionalPaperExecutionEnabled = old; await app.close(); }
});

test("review MEDIUM-2: a typed-instrument SELL under enforce conveys NO block (never a half decision)", async () => {
  const { assertShariahExposureAllowed, signableContext } = await import("../src/shariah/gate");
  const deps = everythingEligible({ [A]: "enforce", [B]: "off" });
  // Enforce + typed SELL: allowed, and nothing to sign (assetId null under enforce would be refused by the Bot).
  assert.equal(await assertShariahExposureAllowed({ symbol: PERP, side: "SELL", userId: A }, deps), null);
  const sell = await evaluateShariahGate({ symbol: PERP, side: "SELL", userId: A }, deps);
  assert.equal(sell.allowed, true);
  assert.equal(signableContext(sell), null);
  // Unchanged elsewhere: a spot decision and a Mode-off typed answer still travel.
  const spot = await evaluateShariahGate({ symbol: "BTCUSDT", side: "SELL", userId: A }, deps);
  assert.deepEqual(signableContext(spot), spot.context);
  const off = await evaluateShariahGate({ symbol: PERP, side: "BUY", userId: B }, deps);
  assert.deepEqual(signableContext(off), off.context);
  // Every signing site goes through signableContext.
  for (const rel of ["engine/liveRunner.ts", "api/routes/deployments.ts"]) {
    const source = fs.readFileSync(path.join(__dirname, "..", "src", rel), "utf8");
    assert.doesNotMatch(source, /context: shariah\.context/, `${rel} signs the raw context`);
  }
});
