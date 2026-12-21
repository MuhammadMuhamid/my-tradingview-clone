/**
 * Making Shariah Mode reach the side that executes.
 *
 * ── The defect this suite exists for ────────────────────────────────────────
 *
 * Every Platform-originated BUY was gated correctly. But the Bot also accepts
 * signals the Platform never sees — a direct TradingView webhook authenticated
 * by a per-bot secret — and the Bot only refuses those if it has been TOLD this
 * installation enforces. Nothing told it: the Bot remembers enforcement per
 * SENDER SCOPE, and a Platform manual order arms `manual-account:<id>`, never
 * `bot:<id>`. So an operator could switch Shariah Mode ON, be shown
 * "enforcing", and still have every direct webhook BUY admitted ungated.
 *
 * Two things close it, and both are asserted here:
 *
 *   1. changing the mode PUSHES it to the Bot over the HMAC control channel,
 *      and turning it on fails loudly rather than silently half-applying;
 *   2. an automated BUY carries its decision WITH a detached signature, because
 *      that path's only authentication is a secret inside the body — which
 *      authorises placing an order and proves nothing about who screened.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";
import Fastify from "fastify";
import { shariahRoutes } from "../src/api/routes/shariah";
import { buildPayload, withShariahEvidence } from "../src/alerts/dispatcher";
import {
  pushShariahModeToBot, readBotShariahMode, ShariahBotSyncError,
} from "../src/shariah/botEnforcement";
import {
  httpStatusFor, mayAdvanceLocalState, shariahEvidenceCanonical,
  SHARIAH_EVIDENCE_MAX_AGE_MS, SHARIAH_LIMITS, SHARIAH_POLICY_VERSION,
  validateCustomBotPayload,
} from "../src/contract/webhookContract";
import type { ShariahRequestContext } from "../src/shariah/gate";
import type { DeploymentRow } from "../src/types/deployments";
import { initialRuntimeState } from "../src/types/deployments";
import type { CustomBotAlertPayload } from "../src/types/alerts";
import { config } from "../src/config";
import {
  isManualControlChannelConfigured, ManualBotError, manualBotControlRequest,
} from "../src/manualTrading/client";

const SRC = path.join(__dirname, "..", "src");
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), "utf8");

const SECRET = "test-only-shariah-signing-secret-0000000000";

const eligible = (over: Partial<ShariahRequestContext> = {}): ShariahRequestContext => ({
  mode: "enforce", policyVersion: SHARIAH_POLICY_VERSION, assetId: "reg_apt_0001",
  baseAsset: "APT", effectiveStatus: "ELIGIBLE", publicationId: "pub_2026_09_02", ...over,
});

function dep(over: Partial<DeploymentRow> = {}): DeploymentRow {
  return {
    id: "d1", strategyId: 1, configId: null, symbol: "APTUSDT", timeframe: "15m",
    params: {}, status: "active", delivery: "custom",
    webhookUrl: "https://bot.alphawebstudioz.com/api/webhooks/signal_bots",
    secret: "s".repeat(40), botUuid: null, buyQuoteQty: 100,
    runtimeState: initialRuntimeState(), lastBarTime: null,
    createdAt: "", updatedAt: "", ...over,
  };
}

const ctx = (action: "buy" | "sell" = "buy") => ({
  action, price: 12.34, barTime: 1_700_000_000_000, barIndex: 42,
  marketPosition: action === "buy" ? ("long" as const) : ("flat" as const),
  positionSize: 8, prevMarketPosition: "flat" as const, prevPositionSize: 0, contracts: 8,
});

// ── The control channel ─────────────────────────────────────────────────────

test("the mode push carries the mode and the policy identity, and nothing else", async () => {
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  await pushShariahModeToBot("enforce", {
    controlChannelConfigured: true,
    request: (async (input: { method: string; path: string; body?: unknown }) => {
      sent.push({ method: input.method, path: input.path, body: input.body });
      return { mode: "enforce", policyVersion: SHARIAH_POLICY_VERSION };
    }) as never,
  });
  assert.deepEqual(sent, [{
    method: "PUT",
    path: "/api/manual-trading/shariah-enforcement",
    body: { mode: "enforce", policyVersion: SHARIAH_POLICY_VERSION },
  }]);
  // No asset, no symbol, no classification: the Bot holds no registry, and the
  // per-asset decision travels with each individual order instead.
  assert.deepEqual(Object.keys(sent[0]!.body as object).sort(), ["mode", "policyVersion"]);
});

test("turning enforcement off sends a null policy version", async () => {
  const bodies: unknown[] = [];
  await pushShariahModeToBot("off", {
    controlChannelConfigured: true,
    request: (async (input: { body?: unknown }) => {
      bodies.push(input.body); return { mode: "off", policyVersion: null };
    }) as never,
  });
  assert.deepEqual(bodies, [{ mode: "off", policyVersion: null }]);
});

test("an installation with no control channel has no bot to talk to, so the push is a no-op",
  async () => {
    let called = false;
    const result = await pushShariahModeToBot("enforce", {
      controlChannelConfigured: false,
      request: (async () => { called = true; return {}; }) as never,
    });
    assert.deepEqual(result, { pushed: false });
    assert.equal(called, false);
  });

/*
 * BOT-P1-4. MANUAL_TRADING_ENABLED governs manual ORDER submission. Reading it
 * here is what let an operator who had deliberately disabled manual trading —
 * the safe posture, and the one most likely to be running purely on direct
 * TradingView webhooks — switch Shariah Mode on, be told it worked, and leave
 * the Bot floor `off` with every webhook BUY still admitted ungated.
 *
 * The push now asks only whether a control channel exists. `isManualControlChannelConfigured`
 * reads the URL and the HMAC key and nothing else; this test pins that the flag
 * is not consulted, in either direction.
 */
test("manual trading being disabled does not disable the Shariah floor push", async () => {
  const priorEnabled = config.manualTradingEnabled;
  const priorSecret = config.manualTradingHmacSecret;
  const priorUrl = config.manualTradingBotUrl;
  try {
    config.manualTradingEnabled = false;
    config.manualTradingHmacSecret = "f".repeat(64);
    config.manualTradingBotUrl = "http://127.0.0.1:4001";
    assert.equal(isManualControlChannelConfigured(), true,
      "the channel is a URL and a key — never the manual-order feature flag");

    const sent: unknown[] = [];
    const result = await pushShariahModeToBot("enforce", {
      request: (async (input: { body?: unknown }) => {
        sent.push(input.body);
        return { mode: "enforce", policyVersion: SHARIAH_POLICY_VERSION };
      }) as never,
    });
    assert.deepEqual(result, { pushed: true });
    assert.deepEqual(sent, [{ mode: "enforce", policyVersion: SHARIAH_POLICY_VERSION }]);

    // ...and an absent key is a refusal, never a silent unenforced fallback.
    config.manualTradingHmacSecret = "";
    assert.equal(isManualControlChannelConfigured(), false);
    await assert.rejects(() => manualBotControlRequest({ method: "GET", path: "/x" }),
      (error: unknown) => error instanceof ManualBotError && error.status === 503);
  } finally {
    config.manualTradingEnabled = priorEnabled;
    config.manualTradingHmacSecret = priorSecret;
    config.manualTradingBotUrl = priorUrl;
  }
});

test("a bot that cannot be reached makes the push an error, not a shrug", async () => {
  await assert.rejects(
    () => pushShariahModeToBot("enforce", {
      controlChannelConfigured: true,
      request: (async () => { throw new Error("connect ECONNREFUSED"); }) as never,
    }),
    (error: unknown) => error instanceof ShariahBotSyncError && error.status === 502);
});

/*
 * The failure this whole module exists to prevent, one layer up: a receiver
 * that accepts the request and does nothing. An old Bot that ignores the field,
 * a proxy that swallows it, a wrong route that happens to answer 200 — every
 * one of those used to be recorded as "armed" because only the status was read.
 */
test("a 200 that does not name the requested floor is a sync failure, not an arming", async () => {
  for (const reply of [{}, { mode: "off" }, { mode: null }, { mode: "enforce", policyVersion: "TS_SHARIAH_V0" }]) {
    await assert.rejects(
      () => pushShariahModeToBot("enforce", {
        controlChannelConfigured: true,
        request: (async () => reply) as never,
      }),
      (error: unknown) => error instanceof ShariahBotSyncError && error.status === 502,
      JSON.stringify(reply));
  }
  // The truthful answer, and the only one accepted.
  assert.deepEqual(
    await pushShariahModeToBot("enforce", {
      controlChannelConfigured: true,
      request: (async () => ({ mode: "enforce", policyVersion: SHARIAH_POLICY_VERSION })) as never,
    }),
    { pushed: true });
});

// ── The route, which is where the ordering guarantee lives ──────────────────

async function modeApp(over: {
  push?: (mode: string) => Promise<unknown>;
  stored?: "off" | "enforce";
  onStore?: (mode: string) => void;
  storeThrows?: boolean;
  botReports?: "off" | "enforce" | "unreachable";
  /** What the bot CLAIMS it applied, when that differs from what was asked. */
  botApplies?: "off" | "enforce";
  /** Whether a Bot control channel is configured at all (default: yes). */
  channel?: boolean;
  /** R25 audit M-2: the arming retry interval (tests shorten it). */
  floorRetryMs?: number;
  /** R26: an observable stand-in for the installation-wide floor lock. */
  floorLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** R25 audit M-2: what a GET of the Bot floor answers, read at call time (overrides `botReports`). */
  botRead?: (account?: string) => "off" | "enforce" | "unreachable";
  /** Audit rows this harness saw, for the tests that care that one was written. */
  audit?: {
    fromMode: string; toMode: string; botFloorPushed: boolean;
    changedBy: string; policyVersion: string;
  }[];
} = {}) {
  let stored: "off" | "enforce" = over.stored ?? "off";
  const app = Fastify();
  await app.register(shariahRoutes, {
    floorRetryMs: over.floorRetryMs,
    floorLock: over.floorLock,
    /*
     * Faked for the same reason `mode.set` is: these tests prove the
     * arm-then-store ORDER without a database, and a real audit write would
     * put one back — it outlived the test and surfaced as an uncaught
     * "terminating connection due to administrator command".
     */
    recordModeChange: async (input: {
      fromMode: string; toMode: string; botFloorPushed: boolean;
      changedBy: string; policyVersion: string;
    }) => { over.audit?.push(input); },
    mode: {
      get: async () => stored,
      set: async (mode: "off" | "enforce") => {
        over.onStore?.(mode);
        if (over.storeThrows) throw new Error("connection terminated unexpectedly");
        stored = mode; return mode; },
    },
    botEnforcement: {
      controlChannelConfigured: over.channel ?? true,
      request: (async (input: { method: string; body?: { mode?: string }; account?: string }) => {
        if (input.method === "GET") {
          const reads = over.botRead?.(input.account) ?? over.botReports;
          if (reads === "unreachable") throw new Error("bot unreachable");
          return { mode: reads ?? "off", policyVersion: null, ...(input.account ? { source: "account" } : {}) };
        }
        const asked = String(input.body?.mode);
        // OWNER17 ACCT-C: an account's own floor is pushed with `account`; the installation floor without.
        if (over.push) await over.push(input.account ? `${asked}@account` : asked);
        /*
         * A truthful receiver echoes the floor it actually applied. The harness
         * defaults to truthful so the ORDERING tests below test ordering; a
         * lying receiver is `botApplies`, covered above.
         */
        const applied = over.botApplies ?? asked;
        return { mode: applied,
          policyVersion: applied === "enforce" ? SHARIAH_POLICY_VERSION : null,
          supportedPolicyVersion: SHARIAH_POLICY_VERSION };
      }) as never,
    },
  });
  return { app, read: () => stored, setStored: (m: "off" | "enforce") => { stored = m; } };
}

test("turning enforcement ON arms the bot BEFORE the mode is stored", async (t) => {
  const order: string[] = [];
  const { app } = await modeApp({
    push: async (m) => { order.push(`bot:${m}`); return {}; },
    onStore: (m) => order.push(`store:${m}`),
  });
  t.after(() => app.close());
  const response = await app.inject({ method: "PUT", url: "/api/shariah/mode",
    payload: { mode: "enforce" } });
  assert.equal(response.statusCode, 200);
  // OWNER17 ACCT-C: the owner's change arms the installation floor and its own account floor, both first.
  assert.deepEqual(order, ["bot:enforce", "bot:enforce@account", "store:enforce"],
    "the executing side must be armed before the operator is told they are protected");
});

test("turning enforcement OFF stores first, so every intermediate state is the stricter one",
  async (t) => {
    const order: string[] = [];
    const { app } = await modeApp({
      stored: "enforce",
      push: async (m) => { order.push(`bot:${m}`); return {}; },
      onStore: (m) => order.push(`store:${m}`),
    });
    t.after(() => app.close());
    const response = await app.inject({ method: "PUT", url: "/api/shariah/mode",
      payload: { mode: "off" } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(order, ["store:off", "bot:off", "bot:off@account"]);
  });

/*
 * R25 audit M-2 (lead decision, replaces "if the bot refuses the arming, the
 * mode is NOT stored"): a Bot outage used to stop an account turning Shariah
 * Mode ON at all, leaving every Platform path ungated, including 3Commas and
 * custom deliveries that never touch the Bot. Storing ON is the stricter
 * state, so it is stored; the answer says the Bot is not armed yet, and the
 * arming is retried until the Bot confirms.
 */
test("if the bot cannot be armed, the mode IS stored, the answer says the Bot is not armed, and the arming is retried", async (t) => {
  const stores: string[] = [];
  const pushes: string[] = [];
  let botUp = false;
  const floors = { installation: "off" as "off" | "enforce", account: "off" as "off" | "enforce" };
  const { app, read } = await modeApp({
    floorRetryMs: 20,
    push: async (m) => {
      if (!botUp) throw new Error("bot down");
      pushes.push(m); floors[m.endsWith("@account") ? "account" : "installation"] = "enforce"; return {};
    },
    botRead: (account) => (botUp ? floors[account ? "account" : "installation"] : "unreachable"),
    onStore: (m) => stores.push(m),
  });
  t.after(() => app.close());
  const response = await app.inject({ method: "PUT", url: "/api/shariah/mode",
    payload: { mode: "enforce" } });
  assert.equal(response.statusCode, 200, response.body);
  const body = JSON.parse(response.body);
  assert.equal(body.mode, "enforce");
  assert.equal(body.botSync, "pending");
  assert.equal(body.inSync, false);
  assert.equal(body.botFloorPushed, undefined, "never 'no control channel': a channel exists, the Bot is down");
  assert.match(body.warning, /Shariah Mode is ON/);
  assert.match(body.warning, /not yet refused by the Bot/);
  assert.match(body.warning, /Cause: bot down/);
  assert.deepEqual(stores, ["enforce"]);
  assert.equal(read(), "enforce", "every Platform path enforces at once");

  // The Bot comes back: the retry arms both of the owner's floors, and stops.
  botUp = true;
  for (let i = 0; i < 100 && pushes.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(pushes, ["enforce", "enforce@account"]);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(pushes, ["enforce", "enforce@account"], "an armed floor is not re-armed");
});

test("the arming retry never pushes once the account turned its Mode OFF, and never pushes OFF", async (t) => {
  const pushes: string[] = [];
  let botUp = false;
  const { app } = await modeApp({
    floorRetryMs: 20,
    push: async (m) => { if (!botUp) throw new Error("bot down"); pushes.push(m); return {}; },
    botRead: () => (botUp ? "off" : "unreachable"),
  });
  t.after(() => app.close());
  const on = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "enforce" } });
  assert.equal(JSON.parse(on.body).botSync, "pending");
  botUp = true;
  const off = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "off" } });
  assert.equal(off.statusCode, 200, off.body);
  pushes.length = 0; // the explicit OFF change itself pushed off; only the retry is under test now
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(pushes, [], "a dropped arming must not re-arm an account that turned Shariah Mode off");
});

test("review F4: the retry re-reads the Mode, so a Mode turned OFF elsewhere is never re-armed", async (t) => {
  // Another process (or path) stores OFF directly: the pending entry is NOT cleared by this route,
  // so only the retry's own re-read of the Mode stands between it and a wrong arming.
  const pushes: string[] = [];
  let botUp = false;
  const { app, setStored } = await modeApp({
    floorRetryMs: 20,
    push: async (m) => { if (!botUp) throw new Error("bot down"); pushes.push(m); return {}; },
    botRead: () => (botUp ? "off" : "unreachable"),
  });
  t.after(() => app.close());
  const on = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "enforce" } });
  assert.equal(JSON.parse(on.body).botSync, "pending");
  setStored("off");
  botUp = true;
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(pushes, [], "the retry must not arm an account whose stored Mode is OFF");
});

test("turning OFF with the Bot unreachable: the Platform is off, the change is audited, the Bot keeps enforcing", async (t) => {
  const audit: { fromMode: string; toMode: string; botFloorPushed: boolean;
    changedBy: string; policyVersion: string }[] = [];
  const { app, read } = await modeApp({
    stored: "enforce", audit, floorRetryMs: 20,
    push: async () => { throw new Error("bot down"); },
  });
  t.after(() => app.close());
  const response = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "off" } });
  assert.equal(response.statusCode, 502);
  const body = JSON.parse(response.body);
  assert.equal(body.mode, "off");
  assert.match(body.error, /now OFF on this Platform/);
  assert.match(body.error, /keeps the floor it had \(enforcing, if it was armed\)/);
  assert.match(body.error, /Re-send to Bot/, "the remedy is one the page offers");
  assert.equal(read(), "off");
  assert.deepEqual(audit.map((a) => [a.fromMode, a.toMode, a.botFloorPushed]), [["enforce", "off", false]]);
});

test("the route still refuses a mode that is not off or enforce", async (t) => {
  const { app } = await modeApp();
  t.after(() => app.close());
  for (const mode of ["ENFORCE", "on", "", null, 1, { mode: "enforce" }]) {
    const response = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode } });
    assert.equal(response.statusCode, 400, JSON.stringify(mode));
  }
});

test("a mode change that arms the bot but cannot be stored is reported as drift, not as a 500",
  async (t) => {
    /*
     * The safe direction — the webhook path the push exists to protect is
     * closed, and every Platform path keeps the behaviour it had — but the
     * operator asked for something that only half happened, and a bare 500
     * would not tell them which half.
     */
    const { app, read } = await modeApp({ storeThrows: true, botReports: "enforce" });
    t.after(() => app.close());
    const response = await app.inject({ method: "PUT", url: "/api/shariah/mode",
      payload: { mode: "enforce" } });
    assert.equal(response.statusCode, 500);
    const body = JSON.parse(response.body);
    assert.equal(body.mode, "off", "it must report what this Platform actually stored");
    assert.equal(body.botMode, "enforce", "and what the bot was actually set to");
    assert.equal(body.inSync, false);
    assert.match(body.error, /Retry the mode change/);
    assert.equal(read(), "off");
  });

test("the mode reading reports the bot's own floor, so drift is visible", async (t) => {
  const agreed = await modeApp({ stored: "enforce", botReports: "enforce" });
  t.after(() => agreed.app.close());
  const inSync = JSON.parse(
    (await agreed.app.inject({ method: "GET", url: "/api/shariah/mode" })).body);
  assert.deepEqual(inSync,
    // OWNER17:ACCT-B review H1: the floor follows the owner's own Mode (this harness signs in as the owner).
    { mode: "enforce", policyVersion: SHARIAH_POLICY_VERSION, botFloorApplies: true, botControlChannel: true, botMode: "enforce",
      botFloorExpected: "enforce", inSync: true });

  const drifted = await modeApp({ stored: "enforce", botReports: "off" });
  t.after(() => drifted.app.close());
  const out = JSON.parse(
    (await drifted.app.inject({ method: "GET", url: "/api/shariah/mode" })).body);
  assert.equal(out.botMode, "off");
  assert.equal(out.inSync, false);
});

test("an unreachable bot reads as unknown, never as agreement and never as protection",
  async (t) => {
    const { app } = await modeApp({ stored: "enforce", botReports: "unreachable" });
    t.after(() => app.close());
    const body = JSON.parse((await app.inject({ method: "GET", url: "/api/shariah/mode" })).body);
    assert.equal(body.botMode, null);
    assert.equal(body.inSync, null, "unknown must not be reported as either true or false");

    assert.equal(await readBotShariahMode({
      controlChannelConfigured: true,
      request: (async () => { throw new Error("down"); }) as never,
    }), null);
  });

// ── The detached signature on the automated path ────────────────────────────

test("a custom-bot BUY carries the decision, a nonce and a signature that verifies", () => {
  const context = eligible();
  const built = withShariahEvidence(buildPayload(dep(), ctx("buy")),
    { symbol: "APTUSDT", side: "buy", context }, SECRET);
  const payload = built.payload as CustomBotAlertPayload;

  assert.deepEqual(payload.shariah, context);
  assert.match(String(payload.shariah_ts), /^[0-9]{10,17}$/);
  assert.match(String(payload.shariah_nonce), /^[A-Za-z0-9_-]{22,128}$/);

  const expected = `v1=${createHmac("sha256", SECRET).update(shariahEvidenceCanonical({
    symbol: "APTUSDT", side: "buy", timestamp: String(payload.shariah_ts),
    nonce: String(payload.shariah_nonce), context,
  })).digest("hex")}`;
  assert.equal(payload.shariah_sig, expected);
});

test("every authorisation gets its own nonce, and the nonce is unpredictable", () => {
  const context = eligible();
  const mint = () => String((withShariahEvidence(buildPayload(dep(), ctx("buy")),
    { symbol: "APTUSDT", side: "buy", context }, SECRET)
    .payload as CustomBotAlertPayload).shariah_nonce);

  /*
   * Two deliveries of the SAME decision for the SAME symbol on the SAME side
   * must not share an authorisation. This is the property the whole replay
   * defence rests on: if the nonce were derived from anything in the payload,
   * two legitimate entries would collide and the second would be refused as a
   * replay of the first.
   */
  const minted = new Set(Array.from({ length: 256 }, mint));
  assert.equal(minted.size, 256, "a nonce was reused across authorisations");

  // Entropy, crudely: 24 random bytes is 32 base64url characters, and the
  // contract's floor is 22. A generator that fell back to a counter, a
  // timestamp or a hash of the payload would not clear this.
  for (const nonce of minted) {
    assert.ok(nonce.length >= SHARIAH_LIMITS.nonceMin, "nonce is below the contract floor");
    assert.equal(nonce.length, 32);
  }
  // The encoding must round-trip to the intended 24 random bytes. Testing
  // that a random token never happens to contain an order substring is itself
  // probabilistic (and produced a legitimate false failure).
  for (const nonce of minted) {
    assert.equal(Buffer.from(nonce, "base64url").length, 24);
    assert.equal(/^[0-9]{10,17}$/.test(nonce), false);
  }
});

test("the signature covers every field of the decision, plus the symbol, side and time", () => {
  const context = eligible();
  const timestamp = "1700000000000";
  const nonce = "AAAAAAAAAAAAAAAAAAAAAA";
  const base = shariahEvidenceCanonical({
    symbol: "APTUSDT", side: "buy", timestamp, nonce, context });
  const variants: Array<[string, string]> = [
    ["symbol", shariahEvidenceCanonical({
      symbol: "BTCUSDT", side: "buy", timestamp, nonce, context })],
    ["side", shariahEvidenceCanonical({
      symbol: "APTUSDT", side: "sell", timestamp, nonce, context })],
    ["timestamp", shariahEvidenceCanonical({ symbol: "APTUSDT", side: "buy",
      timestamp: "1700000000001", nonce, context })],
    // The v5 line. Without this the signature says nothing about WHICH entry it
    // authorises, which is exactly how a captured payload became replayable.
    ["nonce", shariahEvidenceCanonical({ symbol: "APTUSDT", side: "buy", timestamp,
      nonce: "BBBBBBBBBBBBBBBBBBBBBB", context })],
  ];
  for (const field of
    ["mode", "policyVersion", "assetId", "baseAsset", "effectiveStatus", "publicationId"] as const) {
    variants.push([field, shariahEvidenceCanonical({ symbol: "APTUSDT", side: "buy", timestamp,
      nonce, context: { ...context, [field]: field === "mode" ? "off" : "TAMPERED" } })]);
  }
  for (const [name, canonical] of variants) {
    assert.notEqual(canonical, base, `${name} is not covered by the signed bytes`);
  }
});

test("key ORDER in the transmitted block cannot change what was signed", () => {
  const forward = eligible();
  const reversed = Object.fromEntries(
    Object.entries(forward).reverse()) as unknown as ShariahRequestContext;
  assert.notDeepEqual(Object.keys(forward), Object.keys(reversed));
  assert.equal(
    shariahEvidenceCanonical({
      symbol: "APTUSDT", side: "buy", timestamp: "1", nonce: "n".repeat(22), context: forward }),
    shariahEvidenceCanonical({
      symbol: "APTUSDT", side: "buy", timestamp: "1", nonce: "n".repeat(22), context: reversed }));
});

test("3Commas and the no-delivery modes never carry a Shariah block", () => {
  const three = withShariahEvidence(buildPayload(dep({ delivery: "3commas", botUuid: "u" }), ctx()),
    { symbol: "APTUSDT", side: "buy", context: eligible() }, SECRET);
  assert.equal("shariah" in (three.payload as unknown as Record<string, unknown>), false);

  for (const delivery of ["off", "paper"] as const) {
    const built = withShariahEvidence(buildPayload(dep({ delivery }), ctx()),
      { symbol: "APTUSDT", side: "buy", context: eligible() }, SECRET);
    // No outbound call is made at all, so there is nothing to authenticate.
    assert.equal(built.url, null);
    assert.equal("shariah" in (built.payload as unknown as Record<string, unknown>), false);
  }
});

test("an installation with no shared secret still ships the block, unsigned", () => {
  const built = withShariahEvidence(buildPayload(dep(), ctx()),
    { symbol: "APTUSDT", side: "buy", context: eligible() }, "");
  const payload = built.payload as CustomBotAlertPayload;
  assert.deepEqual(payload.shariah, eligible());
  assert.equal(payload.shariah_sig, undefined);
  // Unsigned, the receiver treats it as unproven — which can only ever be
  // stricter than omitting it, never more permissive.
  //
  // The rest of the detached set goes with it. There is no authorisation to
  // mint when there is nothing to certify, and a partial set is one the shared
  // validator calls invalid.
  assert.equal(payload.shariah_ts, undefined);
  assert.equal(payload.shariah_nonce, undefined);
  assert.equal(validateCustomBotPayload({ ...payload, secret: "s".repeat(40) }).ok, true);
});

test("a SELL still carries its evidence, and carrying it never gates the exit", () => {
  const built = withShariahEvidence(buildPayload(dep(), ctx("sell")),
    { symbol: "APTUSDT", side: "sell",
      context: eligible({ effectiveStatus: "EXCLUDED" }) }, SECRET);
  const payload = built.payload as CustomBotAlertPayload;
  assert.equal(payload.action, "sell");
  assert.equal(payload.shariah?.effectiveStatus, "EXCLUDED");
  assert.ok(payload.shariah_sig);
  // A SELL carries a nonce for protocol consistency — the sender signs every
  // delivery the same way — and the receiver never claims it. An exit cannot be
  // trapped by an authorisation having been spent.
  assert.ok(payload.shariah_nonce);
});

// ── The signature has to outlive delivery, and a refusal has to be terminal ─

test("delivery cannot outlive the signature's freshness window", () => {
  /*
   * The signature is stamped when the payload is built and verified when the
   * Bot receives it, so the sender's whole retry schedule has to fit inside the
   * receiver's freshness window. If it ever stopped fitting, a delivery that
   * succeeded on a late attempt would be refused as expired — and the operator
   * would see a Shariah refusal for an asset that is ELIGIBLE.
   */
  const src = read("alerts/dispatcher.ts");
  const attempts = Number(/opts\.maxAttempts \?\? (\d+)/.exec(src)?.[1]);
  const timeoutMs = Number(/opts\.timeoutMs \?\? (\d+)/.exec(src)?.[1]);
  const backoff = /await sleep\((\d+) \* 2 \*\* \(attempt - 1\)\)/.exec(src)?.[1];
  assert.ok(Number.isFinite(attempts) && Number.isFinite(timeoutMs) && backoff,
    "the retry schedule is no longer readable from the source; re-derive this bound");

  const base = Number(backoff);
  let worstCase = attempts * timeoutMs;
  for (let attempt = 1; attempt < attempts; attempt++) worstCase += base * 2 ** (attempt - 1);

  assert.ok(worstCase < SHARIAH_EVIDENCE_MAX_AGE_MS,
    `the worst-case delivery takes ${worstCase}ms, past the receiver's `
    + `${SHARIAH_EVIDENCE_MAX_AGE_MS}ms freshness window`);
});

test("a Shariah refusal from the Bot is terminal and never advances local state", () => {
  assert.equal(httpStatusFor("shariah_blocked"), 409);
  assert.equal(mayAdvanceLocalState("shariah_blocked"), false);
  // 409 + a receiver outcome that may not advance state is the branch that
  // returns `blocked` without retrying — retrying a policy refusal would be
  // pointless, and recording it as `sent` would claim a position that is not
  // there.
  const src = read("alerts/dispatcher.ts");
  assert.match(src, /res\.status === 409 && outcome && !mayAdvanceLocalState\(outcome\)/);
});

// ── Source pins: what must not come back ────────────────────────────────────

test("the paired-release flag is gone from config, code and tests", () => {
  for (const rel of ["config.ts", "api/routes/manualTrading.ts"]) {
    assert.doesNotMatch(read(rel), /config\.shariahBotContextEnabled/,
      `${rel} still gates delivery on the retired flag`);
  }
  assert.doesNotMatch(read("config.ts"), /shariahBotContextEnabled:/,
    "the flag must not be readable from config at all");
});

test("the manual order route attaches the block unconditionally", () => {
  const src = read("api/routes/manualTrading.ts");
  assert.match(src, /body: \{ \.\.\.command, shariah: context \}/,
    "the computed decision must ship on every manual order, with no second switch");
});

test("every automated delivery path signs its evidence at the point the gate allowed it", () => {
  for (const rel of ["engine/liveRunner.ts", "api/routes/deployments.ts"]) {
    assert.match(read(rel), /withShariahEvidence\(/,
      `${rel} sends an automated order without attaching the Platform's decision`);
  }
});

test("the mode route pushes enforce before it stores it (R25 M-2: a failed push no longer stops the store)", () => {
  const src = read("api/routes/shariah.ts");
  const put = src.slice(src.indexOf('app.put("/api/shariah/mode"'));
  const whole = put.slice(0, put.indexOf("\n  });"));
  /*
   * OWNER17:ACCT-B review H1, kept: only the owner's change names the
   * installation floor (`undefined` = no account). OWNER17 ACCT-C: every other
   * account pushes ONLY its own account floor, through the same helper and the
   * same serialized, arm-before-store path.
   */
  assert.match(whole, /const floors: \(string \| undefined\)\[\] = ownsInstallationFloor\(userId\) \? \[undefined, userId\] : \[userId\];/,
    "the installation floor is pushed for the owner's account only");
  assert.equal(whole.match(/pushShariahModeToBot\(/g)?.length, 1, "one push call, inside pushFloors");
  const floorPath = whole.indexOf("serializeFloorChange(");
  assert.ok(floorPath > -1, "every Mode change runs in the serialized floor path");
  const body = whole.slice(floorPath);
  const push = body.indexOf('pushFloors("enforce")');
  // OWNER17 SH-01 B1: the store is this account's (`writeMode(mode, userId)`).
  const store = body.indexOf("writeMode(mode, userId)");
  assert.ok(push > -1 && store > -1);
  assert.ok(push < store, "the bot must be armed before the mode is stored");
});

test("every mode change is recorded: both modes, and whether the Bot floor moved", async () => {
  /*
   * `app_settings` held this switch as one mutable key/value row with a single
   * `updated_at`, so for the control that decides whether an installation
   * enforces anything at all, "someone turned it off at some point" was the
   * only recoverable fact. Every publication in this system is append-only and
   * attributed; the switch deciding whether publications are enforced was not.
   */
  const audit: {
    fromMode: string; toMode: string; botFloorPushed: boolean;
    changedBy: string; policyVersion: string;
  }[] = [];
  const { app } = await modeApp({ stored: "off", audit });
  try {
    const on = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "enforce" } });
    assert.equal(on.statusCode, 200, on.body);
    assert.equal(audit.length, 1);
    assert.deepEqual(
      { fromMode: audit[0]!.fromMode, toMode: audit[0]!.toMode, botFloorPushed: audit[0]!.botFloorPushed },
      { fromMode: "off", toMode: "enforce", botFloorPushed: true },
    );
    // WHO changed it, and under which policy: the two facts `app_settings`
    // could never answer. The operator comes from the signed session, never
    // from the request body — the same rule `published_by` follows.
    assert.ok(audit[0]!.changedBy.length > 0, "an unattributed mode change is not an audit trail");
    assert.equal(audit[0]!.policyVersion, SHARIAH_POLICY_VERSION);

    const off = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "off" } });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(audit.length, 2);
    assert.deepEqual(
      { fromMode: audit[1]!.fromMode, toMode: audit[1]!.toMode, botFloorPushed: audit[1]!.botFloorPushed },
      { fromMode: "enforce", toMode: "off", botFloorPushed: true },
    );

    // A no-op write is not a change, and logging it would bury the real ones.
    const again = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "off" } });
    assert.equal(again.statusCode, 200);
    assert.equal(audit.length, 2, "re-storing the same mode is not a mode change");
  } finally { await app.close(); }
});

test("an arming the Bot could not confirm is audited as a change with the floor NOT moved", async () => {
  // R25 audit M-2: the Mode now changes even when the Bot is down, so the change
  // is recorded, truthfully: botFloorPushed false (the floor did not move then).
  const audit: {
    fromMode: string; toMode: string; botFloorPushed: boolean;
    changedBy: string; policyVersion: string;
  }[] = [];
  const { app } = await modeApp({
    stored: "off", audit,
    push: async () => { throw new Error("bot refused"); },
  });
  try {
    const response = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "enforce" } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(audit.map((a) => [a.fromMode, a.toMode, a.botFloorPushed]), [["off", "enforce", false]]);
  } finally { await app.close(); }
});

test("a mode READ states whether a Bot control channel is configured, so 'no channel' never reads as 'unreachable'", async (t) => {
  // No channel: not armed, and nothing was asked of a Bot.
  const none = await modeApp({ stored: "enforce", channel: false });
  t.after(() => none.app.close());
  const noChannel = (await none.app.inject({ method: "GET", url: "/api/shariah/mode" })).json();
  assert.equal(noChannel.botControlChannel, false);
  assert.equal(noChannel.botMode, null);
  assert.equal(noChannel.inSync, null);
  // A channel whose Bot did not answer: the channel exists, the floor is unknown.
  const dark = await modeApp({ stored: "enforce", botReports: "unreachable" });
  t.after(() => dark.app.close());
  const unreachable = (await dark.app.inject({ method: "GET", url: "/api/shariah/mode" })).json();
  assert.equal(unreachable.botControlChannel, true);
  assert.equal(unreachable.botMode, null);
  // A channel whose Bot answered: both stated.
  const live = await modeApp({ stored: "enforce", botReports: "enforce" });
  t.after(() => live.app.close());
  const answered = (await live.app.inject({ method: "GET", url: "/api/shariah/mode" })).json();
  assert.equal(answered.botControlChannel, true);
  assert.equal(answered.botMode, "enforce");
  assert.equal(answered.inSync, true);
});

test("R26 security review: the arming retry reads the Bot OUTSIDE the floor lock and arms inside it, after re-reading the Mode", async (t) => {
  let inLock = false;
  let lockEntries = 0;
  const events: string[] = [];
  const floorLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    lockEntries += 1; inLock = true;
    try { return await fn(); } finally { inLock = false; }
  };
  let botUp = false;
  const floors = { installation: "off" as "off" | "enforce", account: "off" as "off" | "enforce" };
  const { app } = await modeApp({
    floorRetryMs: 20, floorLock,
    push: async (m) => {
      events.push(`push:${inLock ? "locked" : "UNLOCKED"}`);
      if (!botUp) throw new Error("bot down");
      floors[m.endsWith("@account") ? "account" : "installation"] = "enforce"; return {};
    },
    botRead: (account) => {
      events.push(`read:${inLock ? "LOCKED" : "unlocked"}`);
      return botUp ? floors[account ? "account" : "installation"] : "unreachable";
    },
  });
  t.after(() => app.close());
  const on = await app.inject({ method: "PUT", url: "/api/shariah/mode", payload: { mode: "enforce" } });
  assert.equal(JSON.parse(on.body).botSync, "pending");
  // While the Bot is unreachable the retry reads (outside the lock) and never takes the lock.
  events.length = 0; lockEntries = 0;
  await new Promise((r) => setTimeout(r, 120));
  // (explicit boolean return: an inferred type predicate would narrow `events` for the rest of the test)
  assert.ok(events.length > 0 && events.every((e): boolean => e === "read:unlocked"), events.join(","));
  assert.equal(lockEntries, 0, "an unreachable Bot never holds Mode changes behind the lock");
  // The Bot comes back: reads outside, the two arming pushes inside the lock.
  botUp = true; events.length = 0;
  for (let i = 0; i < 100 && !events.includes("push:locked"); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(!events.includes("read:LOCKED"), events.join(","));
  assert.ok(!events.includes("push:UNLOCKED"), events.join(","));
  assert.deepEqual(floors, { installation: "enforce", account: "enforce" });
});
