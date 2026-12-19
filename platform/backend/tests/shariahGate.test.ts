/**
 * Shariah Mode enforcement: the exposure rule itself, the fact that every
 * Platform Spot BUY path runs it, and the signed `shariah` block the Bot
 * receives.
 *
 * Three of these assertions are source-level pins rather than behavioural
 * tests, and deliberately so. "Paper and live agree" is true here because both
 * pass through ONE gate call placed above the branch that separates them —
 * a property that a behavioural test of each path separately would keep
 * passing even after someone added a second, divergent gate. Same for "no path
 * bypasses the gate" and "a status change never liquidates": those are claims
 * about code that does not exist, and only reading the source can check them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { config } from "../src/config";
import { manualTradingRoutes } from "../src/api/routes/manualTrading";
import { signManualCommand } from "../src/manualTrading/client";
import { CLASSIFICATIONS, effectiveShariahStatus, type Classification } from "../src/shariah/policy";
import {
  assertShariahScopeAllowed, baseAssetOfSymbol, decideSpotExposure, evaluateShariahGate,
  normalizeSpotSide, policyCoversScope, ShariahExposureBlockedError,
  type ShariahGateDeps,
} from "../src/shariah/gate";
import { coerceShariahMode, DEFAULT_SHARIAH_MODE, type ShariahMode } from "../src/shariah/mode";
import { defaultExecutionTarget, type ExecutionTarget } from "../src/market/execution";

/** OWNER17 SH-01 B1: the acting account every gate intent names (the built-in admin the fixtures publish as). */
const GATE_ACCOUNT = "00000000-0000-4000-8000-000000000001";

const SRC = path.join(__dirname, "..", "src");
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), "utf8");

/** A registry where BTC has whatever status the test wants and nothing else exists. */
function deps(mode: ShariahMode, status: Classification, publicationId: string | null = "42"): ShariahGateDeps {
  return {
    readMode: async () => mode,
    lookupBaseAsset: async (base) => base === "BTC"
      ? { assetId: "7", baseAsset: "BTC", effectiveStatus: status, currentPublicationId: publicationId }
      : null,
  };
}

// ── 10: mode OFF changes nothing ───────────────────────────────────────────

test("Shariah Mode is off by default", () => {
  assert.equal(DEFAULT_SHARIAH_MODE, "off");
  assert.equal(coerceShariahMode(null), "off");
  assert.equal(coerceShariahMode(undefined), "off");
  assert.equal(coerceShariahMode("nonsense"), "off");
  assert.equal(coerceShariahMode({ mode: "enforce" }), "enforce");
});

test("with the mode off, every status may still be bought — behaviour is unchanged", async () => {
  for (const status of CLASSIFICATIONS) {
    const decision = await evaluateShariahGate({ symbol: "BTCUSDT", side: "BUY", userId: GATE_ACCOUNT }, deps("off", status));
    assert.equal(decision.allowed, true, `mode off blocked a BUY into ${status}`);
    assert.equal(decision.reason, null);
    assert.equal(decision.context.mode, "off");
    assert.equal(decision.context.policyVersion, null);
  }
  // Even a symbol with no registry identity at all.
  const unknown = await evaluateShariahGate({ symbol: "WIFSOL", side: "BUY", userId: GATE_ACCOUNT }, deps("off", "REVIEW"));
  assert.equal(unknown.allowed, true);
});

// ── 11-14: mode ON gates new exposure to ELIGIBLE ──────────────────────────

test("with the mode on, a BUY is allowed only for ELIGIBLE", async () => {
  const eligible = await evaluateShariahGate({ symbol: "BTCUSDT", side: "BUY", userId: GATE_ACCOUNT }, deps("enforce", "ELIGIBLE"));
  assert.equal(eligible.allowed, true);
  assert.equal(eligible.reason, null);

  const review = await evaluateShariahGate({ symbol: "BTCUSDT", side: "BUY", userId: GATE_ACCOUNT }, deps("enforce", "REVIEW"));
  assert.equal(review.allowed, false);
  assert.match(review.reason!, /not ELIGIBLE/);
  assert.match(review.reason!, /Selling or reducing an existing position is still allowed/);

  const excluded = await evaluateShariahGate({ symbol: "BTCUSDT", side: "BUY", userId: GATE_ACCOUNT }, deps("enforce", "EXCLUDED"));
  assert.equal(excluded.allowed, false);
  assert.match(excluded.reason!, /is EXCLUDED under TS_SHARIAH_V1/);
});

test("UNSCREENED and STALE reach the gate as REVIEW, and are blocked as REVIEW", async () => {
  // The collapse happens in policy.ts and nowhere else; the gate consumes it.
  assert.equal(effectiveShariahStatus({ classification: "ELIGIBLE", lifecycle: "UNSCREENED" }), "REVIEW");
  assert.equal(effectiveShariahStatus({ classification: "ELIGIBLE", lifecycle: "STALE" }), "REVIEW");
  assert.equal(effectiveShariahStatus(null), "REVIEW");

  for (const lifecycle of ["UNSCREENED", "STALE"] as const) {
    const status = effectiveShariahStatus({ classification: "ELIGIBLE", lifecycle });
    const decision = await evaluateShariahGate({ symbol: "BTCUSDT", side: "BUY", userId: GATE_ACCOUNT }, deps("enforce", status));
    assert.equal(decision.allowed, false, `a ${lifecycle} asset was buyable`);
    assert.equal(decision.context.effectiveStatus, "REVIEW");
  }
});

test("an asset with no registry identity fails closed, never open", async () => {
  for (const symbol of ["ETHBTC", "", "USDT", "NOTLISTEDUSDT"]) {
    const decision = await evaluateShariahGate({ symbol, side: "BUY", userId: GATE_ACCOUNT }, deps("enforce", "ELIGIBLE"));
    assert.equal(decision.allowed, false, `${JSON.stringify(symbol)} was buyable with no registry identity`);
    assert.equal(decision.context.effectiveStatus, "REVIEW");
    assert.equal(decision.context.assetId, null);
  }
  assert.equal(baseAssetOfSymbol("BTCUSDT"), "BTC");
  assert.equal(baseAssetOfSymbol("ethusdt"), "ETH");
  assert.equal(baseAssetOfSymbol("ETHBTC"), null);
  assert.equal(baseAssetOfSymbol("USDT"), null);
});

test("a Binance BTC verdict is never inherited by another venue, quote or market type", async () => {
  assert.equal(baseAssetOfSymbol("BINANCE:BTCUSDT"), "BTC");
  assert.equal(baseAssetOfSymbol("instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot"), "BTC");
  for (const symbol of [
    "COINBASE:BTCUSDT", "KRAKEN:BTCUSDT", "BTCUSDC", "BTC/USDT",
    "instrument:v1:KRAKEN:spot:BTC:USDT:USDT:spot",
    "instrument:v1:BINANCE:spot:BTC:USDC:USDC:spot",
    "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual",
  ]) {
    assert.equal(baseAssetOfSymbol(symbol), null, `${symbol} resolved to Binance's BTC`);
    const buy = await evaluateShariahGate({ symbol, side: "BUY", userId: GATE_ACCOUNT }, deps("enforce", "ELIGIBLE"));
    assert.equal(buy.allowed, false, `${symbol} inherited Binance's ELIGIBLE verdict`);
    assert.equal(buy.context.assetId, null);
    assert.equal((await evaluateShariahGate({ symbol, side: "SELL", userId: GATE_ACCOUNT }, deps("enforce", "ELIGIBLE"))).allowed, true);
    assert.equal((await evaluateShariahGate({ symbol, side: "BUY", userId: GATE_ACCOUNT }, deps("off", "ELIGIBLE"))).allowed, true);
  }
});

test("OWNER17 SH-01: an exact listing's decision answers only for that listing — whole id, routed venue and venue symbol", async () => {
  const SOL_CB = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
  const asked: string[] = [];
  // LABELLED FIXTURE registry: Coinbase SOL-USDT is ELIGIBLE; nothing else is known, Binance included.
  const registry: ShariahGateDeps = {
    readMode: async () => "enforce",
    lookupBaseAsset: async () => null,
    lookupListing: async (id) => {
      asked.push(id);
      return id === SOL_CB ? { assetId: "900", baseAsset: "SOL", symbol: "SOL-USDT", effectiveStatus: "ELIGIBLE", currentPublicationId: "77" } : null;
    },
  };
  const buy = (symbol: string, canonicalInstrumentId?: string, venue?: string) =>
    evaluateShariahGate(canonicalInstrumentId === undefined ? { symbol, side: "BUY", userId: GATE_ACCOUNT }
      : { symbol, canonicalInstrumentId, venue: venue!, side: "BUY", userId: GATE_ACCOUNT }, registry);
  const ok = await buy("SOL-USDT", SOL_CB, "coinbase");
  assert.equal(ok.allowed, true);
  assert.deepEqual([ok.context.assetId, ok.context.baseAsset, ok.context.publicationId], ["900", "SOL", "77"]);
  assert.equal((await buy("SOLUSDT", SOL_CB, "coinbase")).allowed, true, "separators are spelling, not identity");
  assert.equal((await buy(SOL_CB)).allowed, true, "a bare canonical id names its venue itself");
  for (const [symbol, id, venue] of [
    ["SOL/USDT", "instrument:v1:KRAKEN:spot:SOL:USDT:USDT:spot", "kraken"],
    ["SOL-USDC", "instrument:v1:COINBASE:spot:SOL:USDC:USDC:spot", "coinbase"],
    ["SOL-USDT", SOL_CB, "kraken"],
    ["ADA-USDT", SOL_CB, "coinbase"],
    ["SOLUSDT", "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot", "binance"],
    ["SOL-USDT", "instrument:v1:COINBASE:perpetual:SOL:USDT:USDT:perpetual", "coinbase"],
  ] as const) {
    const refused = await buy(symbol, id, venue);
    assert.equal(refused.allowed, false, `${id} via ${venue}/${symbol} inherited Coinbase SOL-USDT`);
    assert.equal(refused.context.assetId, null);
    // R20-09: a perpetual is EXCLUDED by its type (owner policy); every other mismatch is REVIEW.
    assert.equal(refused.context.effectiveStatus, id.includes(":perpetual:") ? "EXCLUDED" : "REVIEW");
    assert.equal((await evaluateShariahGate({ symbol, canonicalInstrumentId: id, venue, side: "SELL", userId: GATE_ACCOUNT }, registry)).allowed, true);
  }
  assert.equal((await buy("SOLUSDT")).allowed, false, "Binance SOLUSDT never reads a listing decision");
  assert.ok(!asked.includes("instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot"), "Binance ids never reach the listing lookup");
  // A registry double without a listing reader knows no listings: fail closed, no database read.
  const binanceOnly = await evaluateShariahGate({ symbol: "SOL-USDT", canonicalInstrumentId: SOL_CB, venue: "coinbase", side: "BUY", userId: GATE_ACCOUNT },
    deps("enforce", "ELIGIBLE"));
  assert.equal(binanceOnly.allowed, false);
});

// Superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
// This test used to prove a published ELIGIBLE on a USD/USDC listing read REVIEW and refused the BUY
// ("does not yet cover USD-quoted pairs"). It now proves the listing's own ELIGIBLE clears the BUY
// for any spot quote, with provenance kept, while SELL and Mode OFF are unchanged.
test("OWNER17 SH-01 review F1 (superseded 2026-12-18): a published ELIGIBLE clears a BUY whatever the quote (USD, USDC, EUR)", async () => {
  // LABELLED FIXTURE: the lookup claims ELIGIBLE for every listing, as a published decision would.
  const registry = (mode: "enforce" | "off"): ShariahGateDeps => ({
    readMode: async () => mode,
    lookupBaseAsset: async () => null,
    lookupListing: async (id) => ({ assetId: "901", baseAsset: "SOL", symbol: `SOL-${id.split(":")[5]}`,
      effectiveStatus: "ELIGIBLE", currentPublicationId: "78" }),
  });
  for (const quote of ["USD", "USDC", "EUR"]) {
    const id = `instrument:v1:COINBASE:spot:SOL:${quote}:${quote}:spot`;
    const buy = await evaluateShariahGate({ symbol: `SOL-${quote}`, canonicalInstrumentId: id, venue: "coinbase", side: "BUY", userId: GATE_ACCOUNT }, registry("enforce"));
    assert.equal(buy.allowed, true, `${quote}: the listing's own ELIGIBLE was refused`);
    assert.equal(buy.context.effectiveStatus, "ELIGIBLE");
    assert.deepEqual([buy.context.assetId, buy.context.publicationId], ["901", "78"], "provenance is kept");
    assert.equal(buy.reason, null);
    assert.equal("uncoveredQuote" in buy, false, "the gate no longer reports a quote");
    assert.equal((await evaluateShariahGate({ symbol: `SOL-${quote}`, canonicalInstrumentId: id, venue: "coinbase", side: "SELL", userId: GATE_ACCOUNT },
      registry("enforce"))).allowed, true);
    assert.equal((await evaluateShariahGate({ symbol: `SOL-${quote}`, canonicalInstrumentId: id, venue: "coinbase", side: "BUY", userId: GATE_ACCOUNT },
      registry("off"))).allowed, true);
  }
  const usdt = await evaluateShariahGate({ symbol: "SOL-USDT", canonicalInstrumentId: "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot",
    venue: "coinbase", side: "BUY", userId: GATE_ACCOUNT }, registry("enforce"));
  assert.equal(usdt.allowed, true);
});

// ── 15-16: exits are never blocked, and nothing ever liquidates ────────────

test("SELL succeeds in every status, in every mode", async () => {
  for (const mode of ["off", "enforce"] as const) {
    for (const status of CLASSIFICATIONS) {
      const decision = await evaluateShariahGate({ symbol: "BTCUSDT", side: "SELL", userId: GATE_ACCOUNT }, deps(mode, status));
      assert.equal(decision.allowed, true, `SELL was blocked in mode=${mode} status=${status}`);
      assert.equal(decision.reason, null);
    }
    // Including a symbol the registry cannot resolve at all: an exit must
    // never depend on identity resolution succeeding.
    const orphan = await evaluateShariahGate({ symbol: "DELISTEDUSDT", side: "SELL", userId: GATE_ACCOUNT }, deps(mode, "EXCLUDED"));
    assert.equal(orphan.allowed, true);
  }
});

test("a status change cannot liquidate anything — the gate emits no order", () => {
  const gate = read("shariah/gate.ts");
  // The gate answers allow/deny for an intent the caller already had. If it
  // could construct or send one, a re-screening could sell a position.
  for (const forbidden of [/deliver\s*\(/, /manualBotRequest/, /applyPaperSignal/, /createAlert/, /fetch\s*\(/]) {
    assert.doesNotMatch(gate, forbidden, `gate.ts can reach an execution path: ${forbidden}`);
  }
  assert.equal(/\bside:\s*"SELL"/.test(gate), false, "gate.ts synthesises a SELL side of its own");
});

// ── 17: Paper and live cannot diverge, because there is one gate ───────────

test("the live runner gates once, above the branch that splits paper from live", () => {
  const runner = read("engine/liveRunner.ts");
  const gateAt = runner.indexOf("await evaluateShariahGate(");
  const paperAt = runner.indexOf('dep.delivery === "paper"');
  const deliverAt = runner.indexOf("await deliver(built.url");
  const claimAt = runner.indexOf("liveSafety.claimIntent");

  assert.ok(gateAt > 0, "the live runner does not call the Shariah gate");
  assert.equal(runner.split("await evaluateShariahGate(").length - 1, 1,
    "more than one gate call in the live runner — paper and live could diverge");
  assert.ok(gateAt < paperAt, "the paper branch is reached before the Shariah gate");
  assert.ok(gateAt < deliverAt, "delivery happens before the Shariah gate");
  assert.ok(gateAt < claimAt, "an order intent is claimed before the Shariah gate");
});

test("the exposure rule is one pure function that every path shares", () => {
  for (const status of CLASSIFICATIONS) {
    // Paper, live and manual all ask this same question with the same inputs.
    assert.equal(decideSpotExposure({ mode: "off", side: "BUY", effectiveStatus: status }).allowed, true);
    assert.equal(decideSpotExposure({ mode: "enforce", side: "SELL", effectiveStatus: status }).allowed, true);
    assert.equal(
      decideSpotExposure({ mode: "enforce", side: "BUY", effectiveStatus: status }).allowed,
      status === "ELIGIBLE"
    );
  }
});

// ── 18: no Spot BUY path skips the backend authority ──────────────────────

test("every Platform path that can create Spot exposure calls the gate first", () => {
  const manual = read("api/routes/manualTrading.ts");
  const botCall = manual.indexOf("sendBotRequest({ method: \"POST\", path: \"/api/manual-trading/orders\"");
  assert.ok(botCall > 0, "the manual order route has no identifiable Bot boundary");
  assert.ok(manual.indexOf("assertShariahExposureAllowed") < botCall,
    "the manual order route contacts the Bot before gating");

  const deployments = read("api/routes/deployments.ts");
  const testSignalGate = deployments.indexOf("await evaluateShariahGate(");
  assert.ok(testSignalGate > 0, "the live test-signal route does not call the Shariah gate");
  assert.ok(testSignalGate < deployments.indexOf("await deliver(built.url"),
    "the test-signal route delivers before gating");
});

test("EVERY route file that can emit an order reaches the gate — enumerated, not named", () => {
  /*
   * The test above wears a universal name and inspects two files. That is how
   * X3A (nine spot venues) and X5 (FX and futures) shipped able to open a
   * position with no Shariah call anywhere in them, on either side of the
   * Platform/Bot boundary, while `gate.ts` stated in its own header that every
   * such path called it.
   *
   * So the set is DISCOVERED. Any route file that mentions an order side has to
   * reach one of the two gate entry points — the asset gate for spot, the scope
   * gate for an asset class this policy version does not rule on — and a route
   * file added later joins the set without anyone remembering to add it here.
   */
  const routes = path.join(SRC, "api", "routes");
  const GATE_ENTRY = /assertShariahExposureAllowed|assertShariahScopeAllowed|evaluateShariahGate/;
  const ungated: string[] = [];
  for (const file of fs.readdirSync(routes).filter((f) => f.endsWith(".ts"))) {
    const source = fs.readFileSync(path.join(routes, file), "utf8");
    // Routes that WRITE an order name a side and reach a Bot or a delivery.
    const emitsOrder = /["']BUY["']/.test(source)
      && /botRequest|sendBotRequest|deliver\(/.test(source);
    if (!emitsOrder) continue;
    if (!GATE_ENTRY.test(source)) ungated.push(file);
  }
  assert.deepEqual(ungated, [],
    "these route files can emit an order and never reach the Shariah gate");
});

test("a scope the policy does not rule on is refused, not cleared by a spot verdict", async () => {
  /*
   * The derivatives route gated a perpetual on the SPOT base asset's status, so
   * a short on an ELIGIBLE asset passed — the product asserting a conclusion
   * about leverage and shorting that TS_SHARIAH_V1 never reached. `policy.ts`
   * fixes the premise as spot crypto and the methodology document says "Spot
   * only. There are no futures, margin or short semantics."
   */
  const enforcing = { readMode: async () => "enforce" as const };
  for (const scope of ["derivative", "equity", "traditional"] as const) {
    assert.equal(policyCoversScope(scope), false, `${scope} is outside this policy version`);
    await assert.rejects(
      () => assertShariahScopeAllowed({ scope, side: "BUY", userId: GATE_ACCOUNT }, enforcing),
      // R20-09: derivatives are excluded by type (owner policy); the others remain "no finding".
      (error: unknown) => error instanceof ShariahExposureBlockedError
        && (scope === "derivative"
          ? /automatically excluded from new exposure by instrument type/.test((error as Error).message)
            && error.context.effectiveStatus === "EXCLUDED"
          : /makes\s*no finding about/.test((error as Error).message)),
      `opening ${scope} exposure while enforcing must be refused`,
    );
    /*
     * SELL is never gated — and conveys NOTHING. A context here would carry
     * `mode: "enforce"` with null asset fields, and the Bot reads `enforce` as
     * a promise that a complete asset decision follows, so it rejected the
     * block before its own entry/exit branch and refused the close. See
     * `tests/shariahScopeContract.test.ts`.
     */
    assert.equal(await assertShariahScopeAllowed({ scope, side: "SELL", userId: GATE_ACCOUNT }, enforcing), null);
  }
  // Spot is the one scope this policy DOES rule on; the asset gate handles it.
  assert.equal(policyCoversScope("spot"), true);
  assert.equal(await assertShariahScopeAllowed({ scope: "spot", side: "BUY", userId: GATE_ACCOUNT }, enforcing), null);

  // And with the mode off nothing is refused at all.
  const off = { readMode: async () => "off" as const };
  for (const scope of ["derivative", "equity", "traditional"] as const) {
    assert.equal(await assertShariahScopeAllowed({ scope, side: "BUY", userId: GATE_ACCOUNT }, off), null);
  }
});

test("the browser is never trusted to have applied the rule", () => {
  const manual = read("api/routes/manualTrading.ts");
  // A client-supplied `shariah` key is destructured away, not forwarded.
  assert.match(manual, /shariah:\s*_neverTrustedFromClient/);
  const frontend = path.join(SRC, "..", "..", "frontend");
  if (fs.existsSync(frontend)) {
    // The rule must not be reimplemented client-side, where it is only UX.
    for (const file of fs.readdirSync(path.join(frontend, "lib"))) {
      if (!file.endsWith(".ts")) continue;
      const source = fs.readFileSync(path.join(frontend, "lib", file), "utf8");
      assert.doesNotMatch(source, /effectiveStatus\s*===\s*"ELIGIBLE"\s*\?/,
        `${file} re-derives the exposure rule in the browser`);
    }
  }
});

// ── 19-20: the signed Platform -> Bot context block ───────────────────────

async function manualApp(gateDeps: ShariahGateDeps, executionTarget?: (instrument: string) => ExecutionTarget) {
  const app = Fastify({ logger: false });
  await app.register(manualTradingRoutes, {
    ...(executionTarget ? { executionTarget } : {}),
    // Step-up is not what this test is about (stepUpGrantsDb / manualOrderStepUpDb cover it).
    stepUp: async () => ({ method: "grant" as const, at: "2026-11-09T00:00:00.000Z" }),
    shariah: gateDeps,
    // The halt is checked BEFORE permissibility — a platform that has stopped
    // trading has nothing to say about whether an asset is eligible. These
    // tests are about the Shariah rule, so they state the platform is running
    // rather than leaving the route to ask a database they do not have.
    riskLimits: async () => ({ tradingHalted: false, haltedReason: null }),
  });
  return app;
}

const ORDER = {
  requestId: "browser-request-id-0000000",
  accountId: "11111111-1111-1111-1111-111111111111",
  symbol: "BTCUSDT", side: "BUY", orderType: "MARKET", quoteQuantity: 25,
};

test("disabled manual trading exposes one stable capability without contacting the Bot", async (t) => {
  const previous = { ...config };
  config.manualTradingEnabled = false;
  t.after(() => Object.assign(config, previous));

  const realFetch = globalThis.fetch;
  let reached = false;
  globalThis.fetch = (async () => {
    reached = true;
    throw new Error("a disabled installation must not contact the execution Bot");
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const app = await manualApp(deps("enforce", "ELIGIBLE"));
  t.after(() => app.close());

  const state = await app.inject({
    method: "GET", url: "/api/manual-trading/state?symbol=BTCUSDT",
  });
  assert.equal(state.statusCode, 200);
  assert.deepEqual(state.json(), {
    enabled: false,
    mainnetEnabled: false,
    dryRun: true,
    mixed: false,
    accounts: [],
    orders: [],
    positions: [],
    protection: {
      type: "bot-managed",
      exchangeResting: false,
      note: "Manual trading is disabled; no execution Bot was contacted.",
    },
  });
  assert.equal(reached, false);

  const order = await app.inject({
    method: "POST", url: "/api/manual-trading/orders", payload: ORDER,
  });
  assert.equal(order.statusCode, 404, "mutating routes remain disabled and fail closed");
  assert.equal(reached, false);
});

test("a blocked manual BUY is a 403 with the reason, and never reaches the Bot", async (t) => {
  const previous = { ...config };
  config.manualTradingEnabled = true;
  config.manualTradingBotUrl = "http://127.0.0.1:9";
  config.manualTradingHmacSecret = "test-only-manual-hmac-secret-0000000000";
  t.after(() => Object.assign(config, previous));

  const realFetch = globalThis.fetch;
  let reached = false;
  globalThis.fetch = (async () => { reached = true; throw new Error("must not be called"); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const app = await manualApp(deps("enforce", "EXCLUDED"));
  t.after(() => app.close());

  const blocked = await app.inject({ method: "POST", url: "/api/manual-trading/orders", payload: ORDER });
  assert.equal(blocked.statusCode, 403);
  assert.match(blocked.json().error, /EXCLUDED/);
  assert.equal(blocked.json().shariah.effectiveStatus, "EXCLUDED");
  assert.equal(reached, false, "a blocked BUY still contacted the execution bot");

  // The same asset can still be sold.
  const sell = await app.inject({ method: "POST", url: "/api/manual-trading/orders",
    payload: { ...ORDER, side: "SELL", baseQuantity: 1 } });
  assert.notEqual(sell.statusCode, 403);
});

test("a manual order routed to another venue never inherits Binance's verdict for the same ticker", async (t) => {
  const previous = { ...config };
  config.manualTradingEnabled = true;
  config.manualTradingBotUrl = "http://127.0.0.1:9";
  config.manualTradingHmacSecret = "test-only-manual-hmac-secret-0000000000";
  t.after(() => Object.assign(config, previous));

  const realFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const elsewhere = (raw: string): ExecutionTarget => ({ ...defaultExecutionTarget(raw), venueId: "KRAKEN" });
  const enforcing = await manualApp(deps("enforce", "ELIGIBLE"), elsewhere);
  t.after(() => enforcing.close());
  const blocked = await enforcing.inject({ method: "POST", url: "/api/manual-trading/orders", payload: ORDER });
  assert.equal(blocked.statusCode, 403, blocked.body);
  assert.equal(blocked.json().shariah.effectiveStatus, "REVIEW");
  assert.equal(blocked.json().shariah.assetId, null);
  assert.equal(sent.length, 0, "a new BUY on another venue reached the Bot on Binance's verdict");

  const sell = await enforcing.inject({ method: "POST", url: "/api/manual-trading/orders",
    payload: { ...ORDER, side: "SELL", baseQuantity: 1 } });
  assert.equal(sell.statusCode, 200, sell.body);

  const off = await manualApp(deps("off", "ELIGIBLE"), elsewhere);
  t.after(() => off.close());
  assert.equal((await off.inject({ method: "POST", url: "/api/manual-trading/orders", payload: ORDER })).statusCode, 200);
  assert.equal(sent.length, 2);
});

test("the outbound Bot request carries exactly the agreed Shariah context, inside the signed body", async (t) => {
  const previous = { ...config };
  config.manualTradingEnabled = true;
  config.manualTradingBotUrl = "http://127.0.0.1:9";
  config.manualTradingHmacSecret = "test-only-manual-hmac-secret-0000000000";
  t.after(() => Object.assign(config, previous));

  const realFetch = globalThis.fetch;
  // Collected into an array rather than a nullable binding: the assignment
  // happens inside a callback, which control-flow analysis cannot see.
  const sent: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown>,
      headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify({ ok: true }), { status: 200,
      headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const app = await manualApp(deps("enforce", "ELIGIBLE"));
  t.after(() => app.close());

  const response = await app.inject({ method: "POST", url: "/api/manual-trading/orders", payload: ORDER });
  assert.equal(response.statusCode, 200);
  assert.equal(sent.length, 1);
  const { body, headers } = sent[0]!;

  // The exact key set and exact values, as agreed with the Bot.
  assert.deepEqual(Object.keys(body.shariah as object).sort(),
    ["assetId", "baseAsset", "effectiveStatus", "mode", "policyVersion", "publicationId"]);
  assert.deepEqual(body.shariah, {
    mode: "enforce",
    policyVersion: "TS_SHARIAH_V1",
    assetId: "7",
    baseAsset: "BTC",
    effectiveStatus: "ELIGIBLE",
    publicationId: "42",
  });
  // assetId is the registry's own scalar, not re-encoded.
  assert.equal(typeof (body.shariah as { assetId: unknown }).assetId, "string");
  // The browser's own requestId never becomes part of the command.
  assert.equal("requestId" in body, false);

  // ── 20: the block is covered by the HMAC, so tampering breaks auth ──
  const signed = {
    // OWNER17 ACCT-C: the signed path names the session's account.
    method: "POST", path: new URL(sent[0]!.url).pathname + new URL(sent[0]!.url).search,
    timestamp: headers["x-manual-timestamp"]!, nonce: headers["x-manual-nonce"]!,
    requestId: headers["x-manual-request-id"]!,
  };
  assert.equal(signManualCommand({ ...signed, body }, config.manualTradingHmacSecret),
    headers["x-manual-signature"]);

  const tampered = [
    { ...body, shariah: { ...(body.shariah as object), effectiveStatus: "ELIGIBLE", mode: "off" } },
    { ...body, shariah: { ...(body.shariah as object), effectiveStatus: "EXCLUDED" } },
    { ...body, shariah: { ...(body.shariah as object), assetId: "8" } },
    { ...body, shariah: { ...(body.shariah as object), publicationId: null } },
    (() => { const { shariah: _dropped, ...rest } = body; return rest; })(),
  ];
  for (const [i, candidate] of tampered.entries()) {
    assert.notEqual(
      signManualCommand({ ...signed, body: candidate }, config.manualTradingHmacSecret),
      headers["x-manual-signature"],
      `tampering case ${i} still produced a valid signature`
    );
  }
});

test("a mode-off order still states the mode explicitly", async (t) => {
  const previous = { ...config };
  config.manualTradingEnabled = true;
  config.manualTradingBotUrl = "http://127.0.0.1:9";
  config.manualTradingHmacSecret = "test-only-manual-hmac-secret-0000000000";
  t.after(() => Object.assign(config, previous));

  const realFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const app = await manualApp(deps("off", "REVIEW", null));
  t.after(() => app.close());
  await app.inject({ method: "POST", url: "/api/manual-trading/orders", payload: ORDER });

  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0]!.shariah, {
    mode: "off", policyVersion: null, assetId: "7", baseAsset: "BTC",
    effectiveStatus: "REVIEW", publicationId: null,
  });
});

test("an unreadable side is gated as new exposure, not waved through as an exit", () => {
  assert.equal(normalizeSpotSide("buy"), "BUY");
  assert.equal(normalizeSpotSide(" SELL "), "SELL");
  assert.equal(normalizeSpotSide("long"), null);
  assert.equal(normalizeSpotSide(undefined), null);
  assert.match(read("api/routes/manualTrading.ts"), /normalizeSpotSide\(command\.side\) \?\? "BUY"/);
});
