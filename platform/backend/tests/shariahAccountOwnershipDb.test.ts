/**
 * OWNER17 SH-01 slice B1 against real PostgreSQL: each account owns its
 * Shariah decisions, Mode and audit. Two administrator accounts (A, B) and one
 * standard account (C).
 *
 * The contract proven here:
 *   - A publishing ELIGIBLE for an exact listing changes nothing for B: B with
 *     Mode ON is still refused the BUY, and B does not even see A's decision.
 *   - A's Mode is A's: turning it off leaves B enforcing.
 *   - Legacy (installation-wide, pre-074) decisions and Mode stay untouched as a
 *     reference: never anyone's status, adopted only deliberately, with the
 *     source and the adoption recorded separately.
 *   - Background paths (an automation) use the OWNING account, and an
 *     ownerless one reads no decisions — never a global answer.
 *   - The signed block sent to the Bot is the acting account's decision.
 *
 * FIXTURES ONLY. Every classification below is a LABELLED TEST FIXTURE
 * (example.invalid evidence), not research and not a ruling on any asset. The
 * fixture drops and recreates the configured loopback test database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool, type PoolClient } from "pg";
import { config } from "../src/config";
import { LEGACY_ACTOR, shariahRoutes } from "../src/api/routes/shariah";
import { manualTradingRoutes } from "../src/api/routes/manualTrading";
import { deploymentRoutes } from "../src/api/routes/deployments";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { evaluateShariahGate } from "../src/shariah/gate";
import { getShariahMode } from "../src/shariah/mode";
import { upsertListingMapping, upsertMapping } from "../src/shariah/sync";
import * as deploymentRepo from "../src/repositories/deployments";
import type { RequestUser } from "../src/security/requestUser";
import type { DeploymentRow } from "../src/types/deployments";
import type { LiveRunner } from "../src/engine/liveRunner";

const A = "00000000-0000-4000-8000-000000000001";   // the built-in administrator
const B = "55555555-5555-4555-8555-555555555555";   // a second administrator account
const C = "66666666-6666-4666-8666-666666666666";   // a standard account
const USERS: Record<string, RequestUser> = {
  a: { id: A, role: "admin", sessionVersion: 1 },
  b: { id: B, role: "admin", sessionVersion: 1 },
  c: { id: C, role: "user", sessionVersion: 1 },
};
const EMAILS: Record<string, string> = { [A]: "a@example.test", [B]: "b@example.test", [C]: "c@example.test" };
const as = (who: keyof typeof USERS) => ({ "x-test-user": who });
const SOL_CB = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const FIXTURE_AT = "2026-12-17T10:00:00.000Z";

async function prepareDatabase(): Promise<string | null> {
  const url = new URL(config.databaseUrl);
  const target = url.pathname.slice(1);
  if (!target) return "DATABASE_URL names no database";
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return "This fixture only resets a loopback test database.";
  const maintenance = new URL(config.databaseUrl);
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
  } catch (error) {
    return `no local PostgreSQL (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
  await migrate();
  return null;
}

function withUsers(app: FastifyInstance): void {
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = typeof who === "string" ? USERS[who] ?? null : null;
  });
}

async function shariahApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  withUsers(app);
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    // No execution Bot is wired: the floor push is a reported no-op.
    botEnforcement: { controlChannelConfigured: false },
    operatorAccount: async (id: string) => ({ email: EMAILS[id] ?? null }),
  });
  return app;
}

const buy = (userId: string | null, symbol = "BTCUSDT") => evaluateShariahGate({ symbol, side: "BUY", userId });
const listingBuy = (userId: string | null) => evaluateShariahGate(
  { symbol: "SOL-USDT", canonicalInstrumentId: SOL_CB, venue: "coinbase", side: "BUY", userId });

test("OWNER17 SH-01 B1: per-account Shariah decisions, Mode and audit on real PostgreSQL", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });

  for (const [id, role] of [[B, "admin"], [C, "user"]] as const) {
    await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, $2, '', $3)", [id, EMAILS[id], role]);
  }

  // The registry: Binance BTC, and the exact Coinbase SOL-USDT listing (its own asset).
  let btc = ""; let sol = "";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await upsertMapping(client, "BTC");
    btc = String((await client.query("SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = 'BTC'")).rows[0]!.asset_id);
    sol = (await upsertListingMapping(client, { venueId: "COINBASE", baseAsset: "SOL", quoteAsset: "USDT",
      symbol: "SOL-USDT", instrumentId: SOL_CB })).assetId;
    await client.query("COMMIT");
  } finally { client.release(); }

  /*
   * The LEGACY state, exactly as a pre-074 installation holds it: one
   * installation-wide ELIGIBLE decision for BTC (no owner), the global current
   * record pointing at it, and the installation Mode ON. LABELLED FIXTURE.
   */
  const legacyEvidence = String((await query<{ id: string }>(
    `INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at)
     VALUES ($1, 'https://example.invalid/legacy', 'Synthetic legacy fixture', 'Test fixture', $2) RETURNING id`,
    [btc, FIXTURE_AT])).rows[0]!.id);
  const legacyPublication = String((await query<{ publication_id: string }>(
    `INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at, published_by, source,
       base_asset_at_publication)
     VALUES ($1, 'TS_SHARIAH_V1', 'ELIGIBLE', 'LABELLED TEST FIXTURE — legacy, not research.', $2, 'owner', 'manual', 'BTC')
     RETURNING publication_id`, [btc, FIXTURE_AT])).rows[0]!.publication_id);
  await query("INSERT INTO shariah_publication_evidence (publication_id, evidence_id) VALUES ($1, $2)", [legacyPublication, legacyEvidence]);
  await query(`UPDATE shariah_records SET classification = 'ELIGIBLE', lifecycle = 'SCREENED', reason = 'legacy',
    reviewed_at = $2, published_at = now(), current_publication_id = $3 WHERE asset_id = $1`, [btc, FIXTURE_AT, legacyPublication]);
  await query(`INSERT INTO app_settings (key, value) VALUES ('shariah.mode', '{"mode":"enforce"}')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await query(`INSERT INTO shariah_mode_changes (from_mode, to_mode, changed_by, bot_floor_pushed, policy_version)
    VALUES ('off', 'enforce', 'owner', false, 'TS_SHARIAH_V1')`);
  const legacySnapshot = async () => JSON.stringify((await query(
    `SELECT (SELECT json_agg(r ORDER BY asset_id) FROM shariah_records r) AS records,
            (SELECT json_agg(p ORDER BY publication_id) FROM shariah_publications p WHERE owner_user_id IS NULL) AS pubs,
            (SELECT value FROM app_settings WHERE key = 'shariah.mode') AS mode,
            (SELECT json_agg(m ORDER BY id) FROM shariah_mode_changes m WHERE user_id IS NULL) AS modes`)).rows[0]);
  const legacyBefore = await legacySnapshot();

  const app = await shariahApp();
  t.after(() => app.close());

  await t.test("migration 074 is additive and idempotent: re-applied, it rewrites no legacy row", async () => {
    const sql = fs.readFileSync(path.join(__dirname, "..", "src", "db", "migrations", "074_shariah_account_ownership.sql"), "utf8");
    await query(sql);
    await query(sql);
    assert.equal(await legacySnapshot(), legacyBefore);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_account_records")).rows[0]!.n, 0, "nobody adopted anything");
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_account_modes")).rows[0]!.n, 0, "no Mode was assigned");
    // An adoption must name its source; nothing else may claim to be one.
    await assert.rejects(query(`INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at,
      published_by, source) VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'x', now(), 'x', 'legacy_adoption')`, [btc]), /adoption_shape/);
    await assert.rejects(query(`INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at,
      published_by, source, adopted_from_publication_id) VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'x', now(), 'x', 'manual', $2)`,
    [btc, legacyPublication]), /adoption_shape/);
  });

  await t.test("legacy is a reference, never a status: the legacy Mode only tightens, and no decision is adopted silently", async () => {
    // Neither account chose a Mode: both start from the frozen installation Mode (ON) — fail closed on upgrade.
    assert.equal(await getShariahMode(A), "enforce");
    assert.equal(await getShariahMode(B), "enforce");
    // The legacy ELIGIBLE is NOT either account's decision.
    for (const who of [A, B]) {
      const decision = await buy(who);
      assert.equal(decision.allowed, false);
      assert.equal(decision.context.effectiveStatus, "REVIEW");
      assert.equal(decision.context.publicationId, null);
    }
    const universe = (await app.inject({ url: "/api/shariah/universe", headers: as("a") })).json();
    const row = universe.assets.find((x: { assetId: string }) => x.assetId === btc);
    assert.equal(row.effectiveStatus, "REVIEW");
    assert.deepEqual({ ...row.legacyReference, publishedAt: undefined },
      { classification: "ELIGIBLE", lifecycle: "SCREENED", publicationId: legacyPublication, adoptable: true, publishedAt: undefined });
    assert.equal(universe.counts.legacyAdoptable, 1);
  });

  let aPublication = "";
  await t.test("A publishes ELIGIBLE for the exact Coinbase SOL-USDT listing; B with Mode ON is still refused", async () => {
    const evidence = await app.inject({ method: "POST", url: `/api/shariah/assets/${sol}/evidence`, headers: as("a"),
      payload: { url: "https://example.invalid/a", title: "A's synthetic fixture", retrievedAt: FIXTURE_AT } });
    assert.equal(evidence.statusCode, 201, evidence.body);
    const published = await app.inject({ method: "POST", url: `/api/shariah/assets/${sol}/publications`, headers: as("a"),
      payload: { classification: "ELIGIBLE", reason: "LABELLED TEST FIXTURE — not research.", evidenceIds: [evidence.json().id],
        reviewedAt: FIXTURE_AT } });
    assert.equal(published.statusCode, 201, published.body);
    aPublication = published.json().publicationId;

    const forA = await listingBuy(A);
    assert.equal(forA.allowed, true, "A's own decision clears A's BUY");
    assert.deepEqual([forA.context.assetId, forA.context.effectiveStatus, forA.context.publicationId], [sol, "ELIGIBLE", aPublication]);
    const forB = await listingBuy(B);
    assert.equal(forB.allowed, false, "A's publication must never become B's decision");
    assert.equal(forB.context.effectiveStatus, "REVIEW");
    assert.equal(forB.context.publicationId, null);
    assert.equal((await evaluateShariahGate({ symbol: "SOL-USDT", canonicalInstrumentId: SOL_CB, venue: "coinbase",
      side: "SELL", userId: B })).allowed, true, "selling is never gated");

    // B does not see A's decision, evidence or history, and cannot cite A's evidence.
    const bView = (await app.inject({ url: `/api/shariah/assets/${sol}`, headers: as("b") })).json();
    assert.equal(bView.asset.effectiveStatus, "REVIEW");
    assert.deepEqual(bView.publications, []);
    assert.deepEqual(bView.evidence, []);
    const borrowed = await app.inject({ method: "POST", url: `/api/shariah/assets/${sol}/publications`, headers: as("b"),
      payload: { classification: "ELIGIBLE", reason: "x", evidenceIds: [evidence.json().id], reviewedAt: FIXTURE_AT } });
    assert.equal(borrowed.statusCode, 400);
    assert.match(borrowed.json().error, /evidence not found/);
    const status = (await app.inject({ url: `/api/shariah/status?symbol=${encodeURIComponent(SOL_CB)}`, headers: as("b") })).json();
    assert.equal(status.buyAllowed, false);
    assert.equal((await app.inject({ url: `/api/shariah/status?symbol=${encodeURIComponent(SOL_CB)}`, headers: as("a") })).json().buyAllowed, true);
    // The legacy reference was not touched by A's publication.
    assert.equal(await legacySnapshot(), legacyBefore);
  });

  await t.test("A's Mode is A's: turning it off leaves B enforcing, and each history shows only its own changes", async () => {
    const off = await app.inject({ method: "PUT", url: "/api/shariah/mode", headers: as("a"), payload: { mode: "off" } });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(off.json().mode, "off");
    // ACCT-B review H1: A owns the installation's Bot data, so A's Mode is the floor's (no channel here: not pushed).
    assert.equal(off.json().botFloorApplies, true);
    assert.equal(off.json().botFloorPushed, false);
    assert.equal(off.json().botFloorHeldByAnotherAccount, undefined, "no other account's Mode holds the owner's floor");
    assert.equal((await app.inject({ url: "/api/shariah/mode", headers: as("a") })).json().mode, "off");
    const bMode = (await app.inject({ url: "/api/shariah/mode", headers: as("b") })).json();
    assert.equal(bMode.mode, "enforce");
    // B's Mode governs B's own trades only; B is not shown (or told) the owner's floor.
    // OWNER17 ACCT-C: B now has its OWN Bot floor (botFloorApplies), expected to be B's Mode;
    // with no channel here it is unknown (botMode null) — never the owner's value.
    assert.equal(bMode.botFloorApplies, true);
    assert.equal(bMode.botFloorExpected, "enforce");
    assert.equal(bMode.botMode, null);
    assert.equal((await buy(A)).allowed, true, "Mode off: A buys freely");
    assert.equal((await buy(B)).allowed, false, "A's Mode change does not change B's");

    const aHistory = (await app.inject({ url: "/api/shariah/mode/history", headers: as("a") })).json().changes;
    assert.deepEqual(aHistory.map((c: { scope: string; toMode: string; changedBy: string }) => [c.scope, c.toMode, c.changedBy]),
      // OWNER17:ACCT-B: the shared legacy row names no person, for every account alike.
      [["account", "off", EMAILS[A]], ["legacy", "enforce", LEGACY_ACTOR]]);
    const bHistory = (await app.inject({ url: "/api/shariah/mode/history", headers: as("b") })).json().changes;
    assert.deepEqual(bHistory.map((c: { scope: string }) => c.scope), ["legacy"]);
    assert.equal(await legacySnapshot(), legacyBefore, "the installation Mode key is never written again");
  });

  let bAdoption = "";
  await t.test("B deliberately adopts the legacy BTC decision; provenance keeps the source and the adoption apart", async () => {
    const adopted = await app.inject({ method: "POST", url: "/api/shariah/legacy/adopt", headers: as("b"), payload: { assetIds: [btc, sol] } });
    assert.equal(adopted.statusCode, 200, adopted.body);
    assert.equal(adopted.json().adopted.length, 1);
    bAdoption = adopted.json().adopted[0].publicationId;
    assert.deepEqual(adopted.json().adopted[0], { assetId: btc, publicationId: bAdoption,
      adoptedFromPublicationId: legacyPublication, classification: "ELIGIBLE" });
    assert.deepEqual(adopted.json().skipped, [{ assetId: sol, reason: "There is no legacy decision for this asset." }]);

    const row = (await query(`SELECT owner_user_id, source, adopted_from_publication_id, published_by, reason, reviewed_at
      FROM shariah_publications WHERE publication_id = $1`, [bAdoption])).rows[0]!;
    assert.equal(row.owner_user_id, B);
    assert.equal(row.source, "legacy_adoption");
    assert.equal(String(row.adopted_from_publication_id), legacyPublication);
    assert.equal(row.published_by, EMAILS[B]);
    assert.deepEqual((await query("SELECT evidence_id FROM shariah_publication_evidence WHERE publication_id = $1", [bAdoption]))
      .rows.map((r) => String(r.evidence_id)), [legacyEvidence], "the same evidence is cited");
    assert.equal(await legacySnapshot(), legacyBefore, "the legacy row is untouched");

    assert.equal((await buy(B)).allowed, true, "B's adopted decision clears B's BUY");
    assert.equal((await buy(B)).context.publicationId, bAdoption);
    // A never adopted: with A's Mode back ON, A is refused the same BUY.
    assert.equal((await app.inject({ method: "PUT", url: "/api/shariah/mode", headers: as("a"), payload: { mode: "enforce" } })).statusCode, 200);
    assert.equal((await buy(A)).allowed, false, "B's adoption never becomes A's decision");

    // B's own decision is never overwritten by a second adoption.
    const again = (await app.inject({ method: "POST", url: "/api/shariah/legacy/adopt", headers: as("b"), payload: { all: true } })).json();
    assert.deepEqual(again.adopted, []);
    assert.match(again.skipped[0].reason, /already has its own decision/);
    // A adopts everything adoptable, deliberately: its own adoption row, also naming the legacy source.
    const all = (await app.inject({ method: "POST", url: "/api/shariah/legacy/adopt", headers: as("a"), payload: { all: true } })).json();
    assert.deepEqual(all.adopted.map((x: { assetId: string; adoptedFromPublicationId: string }) => [x.assetId, x.adoptedFromPublicationId]),
      [[btc, legacyPublication]]);
    assert.notEqual(all.adopted[0].publicationId, bAdoption);
    assert.equal((await buy(A)).allowed, true);
    // OWNER17:ACCT-B: an ordinary account may adopt too — into ITSELF only. C asks for SOL (no legacy
    // decision): the per-asset refusal is C's answer, and nothing of A's or B's moves. (C's own adoption
    // of a real legacy decision is proven through the gate in shariahAccountWritesDb.)
    const others = JSON.stringify((await query(
      "SELECT user_id, asset_id, classification, current_publication_id FROM shariah_account_records ORDER BY user_id, asset_id")).rows);
    const byC = await app.inject({ method: "POST", url: "/api/shariah/legacy/adopt", headers: as("c"), payload: { assetIds: [sol] } });
    assert.equal(byC.statusCode, 200, byC.body);
    assert.deepEqual(byC.json().adopted, []);
    assert.equal(JSON.stringify((await query(
      "SELECT user_id, asset_id, classification, current_publication_id FROM shariah_account_records ORDER BY user_id, asset_id")).rows), others);
  });

  await t.test("snapshots freeze the OWNING account's decisions and are private to it", async () => {
    const a = await app.inject({ method: "POST", url: "/api/shariah/snapshots", headers: as("a") });
    assert.equal(a.statusCode, 201, a.body);
    const entry = a.json().entries.find((e: { assetId: string }) => e.assetId === btc);
    assert.equal(entry.effectiveStatus, "ELIGIBLE");
    assert.equal(entry.publicationId, (await buy(A)).context.publicationId, "A's own (adopted) decision is what A froze");
    assert.equal((await app.inject({ url: `/api/shariah/snapshots/${a.json().snapshotId}`, headers: as("b") })).statusCode, 404);
    assert.equal((await app.inject({ url: "/api/shariah/snapshots/latest", headers: as("b") })).statusCode, 404);
    // C (standard) sees legacy snapshots only (none here), never another account's.
    assert.deepEqual((await app.inject({ url: "/api/shariah/snapshots", headers: as("c") })).json().snapshots, []);
  });

  await t.test("the signed Bot block is the ACTING account's decision", async (tt) => {
    const saved = { ...config };
    config.manualTradingEnabled = true;
    config.manualTradingBotUrl = "http://127.0.0.1:9";
    config.manualTradingHmacSecret = "test-only-manual-hmac-secret-0000000000";
    const realFetch = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    tt.after(() => { globalThis.fetch = realFetch; Object.assign(config, saved); });
    const manual = Fastify({ logger: false });
    withUsers(manual);
    await manual.register(manualTradingRoutes, {
      stepUp: async () => ({ method: "grant" as const, at: FIXTURE_AT }),
      riskLimits: async () => ({ tradingHalted: false, haltedReason: null }),
    });
    tt.after(() => manual.close());
    // B turns its Mode off; A enforces. One order each, same asset.
    assert.equal((await app.inject({ method: "PUT", url: "/api/shariah/mode", headers: as("b"), payload: { mode: "off" } })).statusCode, 200);
    const order = (id: string) => ({ requestId: `browser-request-${id}-000000`, accountId: "11111111-1111-1111-1111-111111111111",
      symbol: "BTCUSDT", side: "BUY", orderType: "MARKET", quoteQuantity: 25 });
    assert.equal((await manual.inject({ method: "POST", url: "/api/manual-trading/orders", headers: as("a"), payload: order("a") })).statusCode, 200);
    assert.equal((await manual.inject({ method: "POST", url: "/api/manual-trading/orders", headers: as("b"), payload: order("b") })).statusCode, 200);
    const [fromA, fromB] = sent.map((body) => body.shariah as Record<string, unknown>);
    assert.deepEqual(fromA, { mode: "enforce", policyVersion: "TS_SHARIAH_V1", assetId: btc, baseAsset: "BTC",
      effectiveStatus: "ELIGIBLE", publicationId: (await buy(A)).context.publicationId });
    assert.deepEqual(fromB, { mode: "off", policyVersion: null, assetId: btc, baseAsset: "BTC",
      effectiveStatus: "ELIGIBLE", publicationId: bAdoption });
    assert.notEqual(fromA!.publicationId, fromB!.publicationId, "each account signs its own decision");
  });

  await t.test("background paths use the OWNING account; an ownerless automation reads no decisions and is never global", async (tt) => {
    const saved = config.liveTestEnabled;
    config.liveTestEnabled = true;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;
    tt.after(() => { globalThis.fetch = realFetch; config.liveTestEnabled = saved; });
    const deployment = (id: string, ownerUserId: string | null): DeploymentRow => ({
      id, strategyId: 1, configId: null, symbol: "BTCUSDT", timeframe: "15m", params: {} as DeploymentRow["params"],
      status: "paused", delivery: "custom", webhookUrl: "https://bot.example.invalid/hook", secret: null, botUuid: null,
      ownerUserId, buyQuoteQty: 10, runtimeState: {} as DeploymentRow["runtimeState"], lastBarTime: null,
      createdAt: FIXTURE_AT, updatedAt: FIXTURE_AT });
    const rows: Record<string, DeploymentRow> = {
      "d-a": deployment("d-a", A), "d-c": deployment("d-c", C), "d-none": deployment("d-none", null) };
    const deployments = Fastify({ logger: false });
    withUsers(deployments);
    await deployments.register(deploymentRoutes((() => ({})) as unknown as () => LiveRunner, {
      riskLimits: async () => ({ tradingHalted: false, haltedReason: null }),
      getDeployment: async (id) => rows[id] ?? null,
      // R26 M-1: these fixtures deliver to a third-party URL; this test is about whose DECISION
      // applies, so the receiver attestation is taken as given (automationAttestationDb covers it).
      attestation: async () => ({ current: true, staleBecause: null }),
    }));
    tt.after(() => deployments.close());
    const signal = (id: string, who: keyof typeof USERS) => deployments.inject({ method: "POST",
      url: `/api/deployments/${id}/test-signal`, headers: as(who), payload: { action: "buy", confirmation: "LIVE_TEST" } });
    // A owns d-a and has adopted BTC: the gate passes (the stubbed ticker then fails: 502, not 403).
    assert.equal((await signal("d-a", "a")).statusCode, 502);
    // Review #4: another administrator may not fire A's automation (it would trade under A's decisions).
    const notYours = await signal("d-a", "b");
    assert.equal(notYours.statusCode, 403);
    assert.match(notYours.json().error, /belongs to another account/);
    // C owns d-c: C never chose a Mode (legacy start: ON) and decided nothing.
    const refused = await signal("d-c", "c");
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().shariah.effectiveStatus, "REVIEW");
    // No owner: no account's decision applies — not A's, not B's, not the legacy one.
    const ownerless = await signal("d-none", "a");
    assert.equal(ownerless.statusCode, 403);
    assert.match(ownerless.json().error, /no owning account/);
    assert.equal(ownerless.json().shariah.publicationId, null);
  });

  await t.test("an ownerless deployment is claimed only deliberately, and only once", async () => {
    await query("INSERT INTO symbols (symbol, base_asset, quote_asset) VALUES ('BTCUSDT', 'BTC', 'USDT') ON CONFLICT DO NOTHING");
    const strategy = (await query<{ id: number }>("SELECT id FROM strategies ORDER BY id LIMIT 1")).rows[0]!.id;
    const legacy = await deploymentRepo.createDeployment({ strategyId: strategy, symbol: "BTCUSDT", timeframe: "15m",
      params: {} as never, delivery: "paper" });
    assert.equal(legacy.ownerUserId, null);
    const mine = await deploymentRepo.createDeployment({ strategyId: strategy, symbol: "BTCUSDT", timeframe: "15m",
      params: {} as never, delivery: "paper", ownerUserId: B });
    assert.equal(mine.ownerUserId, B);
    const routes = Fastify({ logger: false });
    withUsers(routes);
    await routes.register(deploymentRoutes((() => ({})) as unknown as () => LiveRunner));
    try {
      const claimed = await routes.inject({ method: "POST", url: `/api/deployments/${legacy.id}/claim`, headers: as("a") });
      assert.equal(claimed.statusCode, 200, claimed.body);
      assert.equal(claimed.json().ownerUserId, A);
      assert.equal((await routes.inject({ method: "POST", url: `/api/deployments/${legacy.id}/claim`, headers: as("b") })).statusCode, 409);
      assert.equal((await routes.inject({ method: "POST", url: `/api/deployments/${mine.id}/claim`, headers: as("a") })).statusCode, 409);
      assert.equal((await deploymentRepo.getDeployment(mine.id))!.ownerUserId, B, "an owned deployment is never re-assigned");

      // Review #2: only the installation owner may claim; a second admin or a standard account is refused.
      const another = await deploymentRepo.createDeployment({ strategyId: strategy, symbol: "BTCUSDT", timeframe: "15m",
        params: {} as never, delivery: "paper" });
      for (const who of ["b", "c"] as const) {
        const refused = await routes.inject({ method: "POST", url: `/api/deployments/${another.id}/claim`, headers: as(who) });
        assert.equal(refused.statusCode, 403, who);
        assert.equal((await routes.inject({ method: "POST", url: "/api/deployments/claim-legacy", headers: as(who) })).statusCode, 403, who);
      }
      assert.equal((await deploymentRepo.getDeployment(another.id))!.ownerUserId, null, "a refused claim assigns nothing");
      // Review #4: an ownerless deployment is the legacy owner's to edit; an owned one only its owner's.
      assert.equal((await routes.inject({ method: "PATCH", url: `/api/deployments/${another.id}`, headers: as("b"),
        payload: { buyQuoteQty: 5 } })).statusCode, 403);
      assert.equal((await routes.inject({ method: "PATCH", url: `/api/deployments/${mine.id}`, headers: as("a"),
        payload: { buyQuoteQty: 5 } })).statusCode, 403);
      assert.equal((await routes.inject({ method: "PATCH", url: `/api/deployments/${mine.id}`, headers: as("b"),
        payload: { buyQuoteQty: 5 } })).statusCode, 200);
      // The owner claims every remaining ownerless automation at once; each claim is audited.
      const all = await routes.inject({ method: "POST", url: "/api/deployments/claim-legacy", headers: as("a") });
      assert.equal(all.statusCode, 200, all.body);
      assert.deepEqual(all.json().claimed, [another.id]);
      const audit = (await query<{ actor: string; target: string }>(
        "SELECT actor, target FROM admin_audit WHERE action = 'deployment.claim' ORDER BY id")).rows;
      assert.deepEqual(audit.map((r) => [r.actor, r.target]),
        [[A, `deployment:${legacy.id}`], [A, `deployment:${another.id}`]]);
    } finally { await routes.close(); }
  });

  await t.test("review #1 + ACCT-B H1: with the legacy Mode OFF, an unclaimed automation follows the OWNER's Mode only", async () => {
    // An installation that never enforced before B1 (the shipped default).
    await query(`UPDATE app_settings SET value = '{"mode":"off"}' WHERE key = 'shariah.mode'`);
    assert.equal(await getShariahMode(A), "enforce", "A (the owner) chose ON earlier");
    const ownerless = await buy(null);
    assert.equal(ownerless.allowed, false, "the owner turning their Mode ON must cover their unclaimed automations");
    assert.equal(ownerless.context.mode, "enforce");
    assert.equal((await evaluateShariahGate({ symbol: "BTCUSDT", side: "SELL", userId: null })).allowed, true);
    // The owner turns off: the unclaimed automation behaves as before B1 (Mode off).
    assert.equal((await app.inject({ method: "PUT", url: "/api/shariah/mode", headers: as("a"), payload: { mode: "off" } })).statusCode, 200);
    assert.equal(await getShariahMode(null), "off");
    assert.equal((await buy(null)).allowed, true);
    // H1: another account (a second administrator, or a standard account) enforcing never moves it.
    for (const who of ["b", "c"] as const) {
      const on = await app.inject({ method: "PUT", url: "/api/shariah/mode", headers: as(who), payload: { mode: "enforce" } });
      assert.equal(on.statusCode, 200, on.body);
      // OWNER17 ACCT-C: their own account floor applies to them (no channel here: not pushed).
      assert.deepEqual({ applies: on.json().botFloorApplies, pushed: on.json().botFloorPushed }, { applies: true, pushed: false });
    }
    assert.equal(await getShariahMode(null), "off", "no other account's Mode reaches the owner's unclaimed automations");
    assert.equal((await buy(null)).allowed, true);
  });

  // OWNER17 ACCT-C rewrites ACCT-B H1 for per-account Bot floors. Kept: only the owner's Mode
  // reaches the INSTALLATION floor (legacy unassigned senders, unclaimed automations); a friend's
  // Mode never changes the owner's trades. New: a friend's Mode arms/disarms the friend's OWN
  // Bot floor (`account:<id>`, the same arm-before-store order), and the owner's change also
  // sets the owner's own account floor.
  await t.test("ACCT-B H1 + ACCT-C: only the owner's Mode reaches the installation floor; a friend's Mode reaches only the friend's own floor", async () => {
    // A is the owner (all existing Bot data is A's); C is a friend's ordinary account.
    const floors: Record<string, "off" | "enforce"> = { installation: "off" };
    const pushes: string[] = [];
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const race = Fastify({ logger: false });
    withUsers(race);
    await race.register(shariahRoutes, {
      connect: () => pool.connect() as Promise<PoolClient>,
      operatorAccount: async (id: string) => ({ email: EMAILS[id] ?? null }),
      botEnforcement: { controlChannelConfigured: true, request: (async (input: {
        method: string; body?: { mode?: "off" | "enforce" }; account?: string }) => {
        if (input.method === "GET") {
          const own = input.account ? floors[input.account] : undefined;
          const mode = own ?? floors.installation!;
          return { mode, policyVersion: mode === "enforce" ? "TS_SHARIAH_V1" : null,
            ...(input.account ? { source: own ? "account" : "installation" } : {}) };
        }
        const asked = input.body!.mode!;
        const scope = input.account === undefined ? "installation" : input.account === A ? "owner" : input.account === C ? "friend" : "other";
        pushes.push(`${asked}@${scope}`);
        await sleep(asked === "off" ? 150 : 30);
        floors[input.account ?? "installation"] = asked;
        return { mode: asked, policyVersion: asked === "enforce" ? "TS_SHARIAH_V1" : null };
      }) as never },
    });
    const put = (who: "a" | "c", mode: "off" | "enforce") =>
      race.inject({ method: "PUT", url: "/api/shariah/mode", headers: as(who), payload: { mode } });
    const friendDeploymentBuy = () => buy(C);
    try {
      for (const who of ["a", "c"] as const) assert.equal((await put(who, "off")).statusCode, 200);
      pushes.length = 0;

      // Friend ON: only the friend's own floor is armed; the owner's floor and BUYs are unaffected.
      const friendOn = await put("c", "enforce");
      assert.equal(friendOn.statusCode, 200, friendOn.body);
      assert.deepEqual({ applies: friendOn.json().botFloorApplies, pushed: friendOn.json().botFloorPushed }, { applies: true, pushed: true });
      assert.deepEqual(pushes, ["enforce@friend"], "a friend's Mode never reaches the installation floor");
      assert.equal(floors.installation, "off");
      assert.equal(await getShariahMode(null), "off");
      assert.equal((await buy(null)).allowed, true, "the owner's unclaimed deployment BUY is unchanged by a friend's Mode");
      assert.equal((await buy(A)).allowed, true, "the owner's own BUY follows the owner's Mode (off)");
      const friendBuy = await friendDeploymentBuy();
      assert.equal(friendBuy.allowed, false, "the friend's own deployment is enforced by the friend's Mode");
      assert.equal(friendBuy.context.mode, "enforce");
      const friendRead = (await race.inject({ url: "/api/shariah/mode", headers: as("c") })).json();
      assert.deepEqual({ mode: friendRead.mode, applies: friendRead.botFloorApplies, botMode: friendRead.botMode, inSync: friendRead.inSync },
        { mode: "enforce", applies: true, botMode: "enforce", inSync: true }, "the friend sees its OWN floor");

      // Friend OFF again: only the friend's own floor is lowered; the friend's own BUY is free again.
      assert.equal((await put("c", "off")).statusCode, 200);
      assert.deepEqual(pushes, ["enforce@friend", "off@friend"]);
      assert.equal((await friendDeploymentBuy()).allowed, true);

      // Owner ON: the installation floor is armed exactly as before (arm first), plus the owner's own floor.
      const ownerOn = await put("a", "enforce");
      assert.equal(ownerOn.statusCode, 200, ownerOn.body);
      assert.deepEqual({ applies: ownerOn.json().botFloorApplies, pushed: ownerOn.json().botFloorPushed }, { applies: true, pushed: true });
      assert.deepEqual(pushes.slice(2), ["enforce@installation", "enforce@owner"]);
      assert.equal(floors.installation, "enforce");
      assert.equal(floors[C], "off", "the owner's Mode never changes the friend's floor");
      assert.equal(await getShariahMode(null), "enforce");
      assert.equal((await buy(null)).allowed, false);
      assert.equal((await friendDeploymentBuy()).allowed, true, "the owner's Mode never changes the friend's trades");
      assert.equal((await race.inject({ url: "/api/shariah/mode", headers: as("a") })).json().inSync, true);

      // Review #6 (kept): Mode changes are serialized; each one moves only its own floors.
      const [ownerOff, friendOn2] = await Promise.all([put("a", "off"), put("c", "enforce")]);
      assert.equal(ownerOff.statusCode, 200, ownerOff.body);
      assert.equal(friendOn2.statusCode, 200, friendOn2.body);
      assert.deepEqual([...pushes.slice(4)].sort(), ["enforce@friend", "off@installation", "off@owner"]);
      assert.equal(floors.installation, "off");
      assert.equal(floors[C], "enforce");
      assert.equal(await getShariahMode(null), "off");
      assert.equal(await getShariahMode(C), "enforce");
      const ownerRead = (await race.inject({ url: "/api/shariah/mode", headers: as("a") })).json();
      assert.deepEqual({ applies: ownerRead.botFloorApplies, inSync: ownerRead.inSync }, { applies: true, inSync: true });
      assert.equal((await put("c", "off")).statusCode, 200);
    } finally { await race.close(); }
  });

  await t.test("a failed unlock destroys the lock's connection instead of pooling it with the lock held", async () => {
    const releases: unknown[] = [];
    let failUnlock = true;
    const flaky = Fastify({ logger: false });
    withUsers(flaky);
    await flaky.register(shariahRoutes, {
      connect: async () => {
        const client = await pool.connect();
        const realQuery = client.query.bind(client) as (sql: string) => Promise<unknown>;
        const realRelease = client.release.bind(client);
        return Object.assign(client, {
          query: (async (sql: string, ...rest: unknown[]) => {
            if (failUnlock && /pg_advisory_unlock/.test(String(sql))) throw new Error("connection reset");
            return (realQuery as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
          }) as never,
          release: ((destroy?: boolean) => { releases.push(destroy ?? false); return realRelease(destroy); }) as never,
        });
      },
      botEnforcement: { controlChannelConfigured: false },
      operatorAccount: async (id: string) => ({ email: EMAILS[id] ?? null }),
    });
    try {
      const first = await flaky.inject({ method: "PUT", url: "/api/shariah/mode", headers: as("a"), payload: { mode: "enforce" } });
      assert.equal(first.statusCode, 200, first.body);
      assert.deepEqual(releases, [true], "the connection holding the lock is destroyed, not pooled");
      failUnlock = false;
      // The lock died with that connection: the next change is not blocked.
      const second = await flaky.inject({ method: "PUT", url: "/api/shariah/mode", headers: as("a"), payload: { mode: "off" } });
      assert.equal(second.statusCode, 200, second.body);
      assert.deepEqual(releases, [true, false]);
    } finally { await flaky.close(); }
  });

  await t.test("a claim and its audit row commit together: if the audit fails, the claim rolls back", async () => {
    const strategy = (await query<{ id: number }>("SELECT id FROM strategies ORDER BY id LIMIT 1")).rows[0]!.id;
    const legacy = await deploymentRepo.createDeployment({ strategyId: strategy, symbol: "BTCUSDT", timeframe: "15m",
      params: {} as never, delivery: "paper" });
    const routes = Fastify({ logger: false });
    withUsers(routes);
    await routes.register(deploymentRoutes((() => ({})) as unknown as () => LiveRunner));
    await query("ALTER TABLE admin_audit ADD CONSTRAINT test_refuse_claim_audit CHECK (action <> 'deployment.claim') NOT VALID");
    try {
      for (const url of [`/api/deployments/${legacy.id}/claim`, "/api/deployments/claim-legacy"]) {
        assert.equal((await routes.inject({ method: "POST", url, headers: as("a") })).statusCode, 500, url);
        assert.equal((await deploymentRepo.getDeployment(legacy.id))!.ownerUserId, null, `${url}: no unaudited claim`);
      }
    } finally {
      await query("ALTER TABLE admin_audit DROP CONSTRAINT test_refuse_claim_audit");
    }
    const ok = await routes.inject({ method: "POST", url: "/api/deployments/claim-legacy", headers: as("a") });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(ok.json().claimed, [legacy.id]);
    assert.equal((await query("SELECT count(*)::int AS n FROM admin_audit WHERE action = 'deployment.claim' AND target = $1",
      [`deployment:${legacy.id}`])).rows[0]!.n, 1);
    await routes.close();
  });
});
