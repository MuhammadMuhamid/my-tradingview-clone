/**
 * A scope this policy does not rule on produces a REFUSAL or SILENCE — never a
 * half decision the far side will validate as a whole one.
 *
 * `assertShariahScopeAllowed` used to return a context on every allowing path:
 * the mode, the policy version when enforcing, and `assetId: null,
 * baseAsset: null`, because a scope check has no asset to name. The routes
 * signed that onto the outbound request.
 *
 * The Bot's contract reads `mode: "enforce"` as a promise that a COMPLETE asset
 * decision follows — `webhookContract.ts` requires `assetId` and `baseAsset` to
 * be valid strings under it. So the block was rejected at the top of the Bot's
 * handler, BEFORE its entry/exit branch, and a `reduceOnly` CLOSE was refused.
 * An operator enforcing Shariah Mode could not get out of a derivative
 * position: the one outcome `gate.ts` and `docs/SHARIAH-UNIVERSE.md` both
 * declare impossible.
 *
 * The existing route tests could not see it because they stub `botRequest` —
 * the whole defect lives on the far side of that stub. These tests assert the
 * shape of what CROSSES, which is the thing both sides have to agree about.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { config } from "../src/config";
import {
  assertShariahScopeAllowed, ShariahExposureBlockedError,
} from "../src/shariah/gate";
import { traditionalExecutionRoutes } from "../src/api/routes/traditionalExecution";

/** R25 shariah-fixes review F1: these tests are not about the halt; never read the shared risk_controls row. */
const noHalt = async () => ({ limits: { tradingHalted: false, haltedReason: null },
  account: { halted: false, haltedReason: null, entriesPaused: false, entriesPausedReason: null } });

/** OWNER17 SH-01 B1: the acting account every gate intent names (the built-in admin the fixtures publish as). */
const GATE_ACCOUNT = "00000000-0000-4000-8000-000000000001";

const ROUTES = path.join(__dirname, "..", "src", "api", "routes");
const enforcing = { readMode: async () => "enforce" as const };
const off = { readMode: async () => "off" as const };

test("an allowed scope call conveys NOTHING — there is no decision to convey", async () => {
  for (const deps of [enforcing, off]) {
    // SELL, on every scope: never gated, and never handed a decision either,
    // because a decision is what makes the far side validate one.
    for (const scope of ["derivative", "equity", "traditional", "spot"] as const) {
      assert.equal(await assertShariahScopeAllowed({ scope, side: "SELL", userId: GATE_ACCOUNT }, deps), null,
        `${scope} SELL must convey nothing`);
    }
    // Spot is the asset gate's business, not this one's.
    assert.equal(await assertShariahScopeAllowed({ scope: "spot", side: "BUY", userId: GATE_ACCOUNT }, deps), null);
  }
  // And with the mode off, opening is allowed and still says nothing.
  for (const scope of ["derivative", "equity", "traditional"] as const) {
    assert.equal(await assertShariahScopeAllowed({ scope, side: "BUY", userId: GATE_ACCOUNT }, off), null);
  }
});

test("a refusal still carries the policy that refused, for the operator", async () => {
  // The refusal is read by a person, not by the Bot — it never leaves as a
  // signed block — so it may and should name the mode and the policy version.
  await assert.rejects(
    () => assertShariahScopeAllowed({ scope: "derivative", side: "BUY", userId: GATE_ACCOUNT }, enforcing),
    (error: unknown) => {
      assert.ok(error instanceof ShariahExposureBlockedError);
      assert.equal(error.context.mode, "enforce");
      assert.ok(error.context.policyVersion);
      return true;
    },
  );
});

test("no route signs a scope result onto an outbound request", () => {
  /*
   * The structural half. A route that writes `shariah` into a body from the
   * scope gate is reintroducing the defect, and this catches it by shape
   * rather than by anyone remembering.
   */
  for (const file of ["derivativeExecution.ts", "equityExecution.ts", "traditionalExecution.ts"]) {
    const source = fs.readFileSync(path.join(ROUTES, file), "utf8");
    assert.match(source, /assertShariahScopeAllowed/, `${file} must still gate`);
    // The gate's result is never bound to a name and therefore never attached.
    assert.doesNotMatch(source, /(const|let)\s+\w+\s*=\s*await assertShariahScopeAllowed/,
      `${file} binds the scope gate's result — it has nothing to give, and attaching it `
      + "makes the Bot validate a decision that was never made");
  }
});

test("X5 v2 gates on the position effect: every opening refused while enforcing, both exits cleared unread", async () => {
  /*
   * R21-X5 (owner decision 5; REVIEW-R20-09 MEDIUM-1). X5 v1 had only a side,
   * so SELL had to stay ungated (it might be the only way out of a long) and a
   * genuinely new short passed under Mode ON, while a BUY that covered a short
   * was refused. v2 carries `positionEffect`: an OPEN_SHORT SELL is now
   * refused like an OPEN_LONG BUY, and COVER_SHORT (a BUY) is an exit that is
   * never refused. The Bot verifies the effect against the provider position
   * and sends exits reduce-only, so a declared exit cannot fill as new exposure.
   */
  const source = fs.readFileSync(path.join(ROUTES, "traditionalExecution.ts"), "utf8");
  assert.doesNotMatch(source, /scope: "traditional", side: "BUY"/,
    "X5 must gate on the effect; hard-coding BUY gates the exits");
  const fixedClock = () => Date.UTC(2026, 8, 16, 15, 0, 0); // Wednesday 15:00 UTC: FX and Globex both open.
  const order = (side: "BUY" | "SELL", positionEffect?: string) => ({
    method: "POST" as const, url: "/api/traditional-execution/v1/orders",
    payload: { deploymentId: "00000000-0000-4000-8000-000000000010",
      dedupeKey: `x5:eurusd:${positionEffect ?? side}:1788678000000`, barTime: 1_788_678_000_000,
      canonicalInstrumentId: "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash",
      side, ...(positionEffect ? { positionEffect } : {}), quantity: "1000", orderType: "MARKET" },
  });
  const old = config.traditionalPaperExecutionEnabled;
  config.traditionalPaperExecutionEnabled = true;
  const app = Fastify();
  await app.register(async (child) => traditionalExecutionRoutes(child, { executionControls: noHalt,
    shariah: enforcing, now: fixedClock,
    botRequest: async () => { throw new Error("the Bot must never be contacted for a refused order"); },
    claimIntent: async () => { throw new Error("a refused order must not claim an intent"); },
    resolveIntent: async () => {},
  }));
  try {
    // Both openings are refused while enforcing — the OPEN_SHORT SELL is the v1 gap.
    for (const [side, effect] of [["BUY", "OPEN_LONG"], ["SELL", "OPEN_SHORT"]] as const) {
      const response = await app.inject(order(side, effect));
      assert.equal(response.statusCode, 403, `${effect}: ${response.body}`);
      assert.match(JSON.parse(response.body).error, /makes\s*no finding about/);
    }
    // v1 side-only orders and a side that contradicts the effect are refused before the gate.
    for (const [side, effect, reason] of [["SELL", undefined, /positionEffect is required/],
      ["BUY", "CLOSE_LONG", /side does not match positionEffect/], ["SELL", "REDUCE_LONG", /positionEffect must be/]] as const) {
      const response = await app.inject(order(side, effect));
      assert.equal(response.statusCode, 422, response.body); assert.match(response.body, reason);
    }
  } finally { await app.close(); }
  try {
    // Both exits clear — and the mode is never even read for them.
    for (const [side, effect] of [["SELL", "CLOSE_LONG"], ["BUY", "COVER_SHORT"]] as const) {
      let modeWasRead = false;
      const exitApp = Fastify();
      await exitApp.register(async (child) => traditionalExecutionRoutes(child, { executionControls: noHalt,
        shariah: { readMode: async () => { modeWasRead = true; return "enforce" as const; } }, now: fixedClock,
        botRequest: async () => ({ status: "FILLED" }),
        claimIntent: async () => { throw new Error("stop after the gate"); },
        resolveIntent: async () => {},
      }));
      try {
        const response = await exitApp.inject(order(side, effect));
        // An EXACT status: reaching the claim wall (a 500 the test put there) proves the gate cleared it.
        assert.equal(response.statusCode, 500, `${effect} did not reach the intent claim: ${response.body}`);
        assert.doesNotMatch(response.body, /makes\s*no finding about|session is closed/);
      } finally { await exitApp.close(); }
      assert.equal(modeWasRead, false, `${effect} consulted the mode; an exit must short-circuit before anything that could fail`);
    }
  } finally { config.traditionalPaperExecutionEnabled = old; }
});
