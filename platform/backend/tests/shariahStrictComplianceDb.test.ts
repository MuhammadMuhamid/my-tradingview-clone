/**
 * R26 M-4 (owner decision 2026-12-21) against real PostgreSQL: an account's
 * STRICT compliance (off by default) makes an expired, undated or conflicting
 * settled decision REVIEW for new exposure, on every surface that reads the
 * Shariah registry (gate, status read used by Screener/portfolio/MCP,
 * console universe) — and never touches a SELL, the published classification,
 * its methodology or its citations, or another account.
 *
 * FIXTURES ONLY: every classification is a LABELLED TEST FIXTURE, not research
 * and not a ruling. Runs in its own database (dropped and recreated).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool, type PoolClient } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_strict_compliance`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(ownUrl.hostname)) return "loopback test database only";
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
    return null;
  } catch (error) {
    return `no local PostgreSQL (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
}

const ADMIN = "00000000-0000-4000-8000-000000000001";
const FRIEND = "55555555-5555-4555-8555-555555555555";
const DAY = 86_400_000;

test("R26 M-4: strict compliance — hard expiry, unknown age, conflicting sources", async (t) => {
  const unavailable = await prepare();
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: ${unavailable}`);
  const { config } = await import("../src/config");
  const { migrate } = await import("../src/db/migrate");
  const { pool, closePool, query } = await import("../src/db/pool");
  const { shariahRoutes } = await import("../src/api/routes/shariah");
  const { evaluateShariahGate } = await import("../src/shariah/gate");
  const { upsertMapping, upsertListingMapping } = await import("../src/shariah/sync");
  const { strictTimeHold } = await import("../src/shariah/strictCompliance");
  const Fastify = (await import("fastify")).default;
  await migrate();
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });
  await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, 'friend@example.test', '', 'user') ON CONFLICT DO NOTHING", [FRIEND]);

  const spot = (venueId: string, b: string, q: string) => ({
    identity: { canonicalId: `instrument:v1:${venueId}:spot:${b}:${q}:${q}:spot`, venueId, assetClass: "crypto",
      instrumentType: "spot", baseAsset: b, quoteAsset: q, settlementAsset: q, series: { kind: "spot" } },
    listing: { providerId: `${venueId.toLowerCase()}-spot`, providerSymbol: `${b}-${q}`, status: "active" },
  });
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = who === "friend" ? { id: FRIEND, role: "user", sessionVersion: 1 }
      : who === "admin" ? { id: ADMIN, role: "admin", sessionVersion: 1 } : null;
  });
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    exchangeSymbols: async () => { throw new Error("not used"); },
    venueInstruments: async () => [spot("COINBASE", "BTC", "USD")] as never,
    operatorAccount: async (userId: string) => ({ email: userId === FRIEND ? "friend@example.test" : "owner@example.test" }),
    shariah: { readMode: async () => "enforce" as const },
  } as never);
  t.after(() => app.close());
  const req = (method: string, url: string, payload?: unknown, who: "admin" | "friend" = "admin") =>
    app.inject({ method: method as "GET", url, headers: { "x-test-user": who }, payload: payload as Record<string, unknown> });
  const FIXTURE_AT = new Date(Date.now() - 60_000).toISOString();
  const publish = async (assetId: string, classification: "ELIGIBLE" | "EXCLUDED", who: "admin" | "friend" = "admin") => {
    const ev = await req("POST", `/api/shariah/assets/${assetId}/evidence`, { url: "https://example.invalid/fixture",
      title: "Synthetic fixture", publisher: "Test fixture", retrievedAt: FIXTURE_AT, excerpt: "Fixture only." }, who);
    assert.equal(ev.statusCode, 201, ev.body);
    const pub = await req("POST", `/api/shariah/assets/${assetId}/publications`, { classification,
      reason: "LABELLED TEST FIXTURE — not research.",
      prohibitedCategories: classification === "EXCLUDED" ? ["GAMBLING_BETTING_CASINO"] : [],
      evidenceIds: [ev.json().id], reviewedAt: FIXTURE_AT }, who);
    assert.equal(pub.statusCode, 201, pub.body);
    return String(pub.json().publicationId);
  };
  const client = await pool.connect();
  try { await upsertMapping(client, "BTC"); await upsertMapping(client, "ETH"); } finally { client.release(); }
  const assetOf = async (b: string) => String((await query<{ asset_id: string }>(
    "SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = $1", [b])).rows[0]!.asset_id);
  const btc = await assetOf("BTC");
  const eth = await assetOf("ETH");
  const enforcing = { readMode: async () => "enforce" as const };
  const gate = (symbol: string, side: "BUY" | "SELL" = "BUY", userId = ADMIN) =>
    evaluateShariahGate({ symbol, side, userId }, enforcing);
  const ageTo = (assetId: string, ms: number, userId = ADMIN) => query(
    "UPDATE shariah_account_records SET reviewed_at = $3, published_at = $3 WHERE user_id = $1 AND asset_id = $2",
    [userId, assetId, new Date(ms).toISOString()]);

  await publish(btc, "ELIGIBLE");
  await publish(btc, "ELIGIBLE", "friend");

  await t.test("pure rule: exactly at the hard expiry is expired; a millisecond before is not; no date is unknown", () => {
    const now = Date.UTC(2026, 11, 21);
    const policy = { strict: true, hardExpiryDays: 30 };
    const at = (ms: number) => ({ lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE",
      reviewedAt: new Date(ms).toISOString(), publishedAt: null });
    assert.equal(strictTimeHold(at(now - 30 * DAY), policy, now), "expired");
    assert.equal(strictTimeHold(at(now - 30 * DAY + 1), policy, now), null);
    assert.equal(strictTimeHold({ lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE", reviewedAt: null, publishedAt: null }, policy, now), "unknown_age");
    assert.equal(strictTimeHold(at(now - 999 * DAY), { strict: false, hardExpiryDays: 30 }, now), null, "off: never");
    assert.equal(strictTimeHold({ ...at(now - 999 * DAY), effectiveStatus: "EXCLUDED" }, policy, now), null,
      "an EXCLUDED decision stays EXCLUDED");
  });

  await t.test("default off: an old ELIGIBLE decision still clears a BUY (advisory age only)", async () => {
    assert.deepEqual((await req("GET", "/api/shariah/compliance-policy")).json(),
      { strict: false, hardExpiryDays: null, maxHardExpiryDays: 3650 });
    await ageTo(btc, Date.now() - 400 * DAY);
    assert.equal((await gate("BTCUSDT")).allowed, true);
  });

  await t.test("turning strict on asks for confirmation when ELIGIBLE decisions would lapse", async () => {
    assert.equal((await req("PUT", "/api/shariah/compliance-policy", { strict: true })).statusCode, 400);
    assert.equal((await req("PUT", "/api/shariah/compliance-policy", { strict: true, hardExpiryDays: 0 })).statusCode, 400);
    const ask = await req("PUT", "/api/shariah/compliance-policy", { strict: true, hardExpiryDays: 30 });
    assert.equal(ask.statusCode, 409, ask.body);
    assert.equal(ask.json().code, "confirm_lapse");
    assert.equal(ask.json().wouldLapse, 1);
    assert.equal((await req("GET", "/api/shariah/compliance-policy")).json().strict, false, "nothing saved unconfirmed");
    const ok = await req("PUT", "/api/shariah/compliance-policy", { strict: true, hardExpiryDays: 30, confirm: true });
    assert.equal(ok.statusCode, 200, ok.body);
  });

  await t.test("expired: BUY refused with the reason, SELL allowed, classification and citations preserved", async () => {
    const d = await gate("BTCUSDT");
    assert.equal(d.allowed, false);
    assert.equal(d.context.effectiveStatus, "REVIEW");
    assert.match(String(d.reason), /hard expiry/);
    assert.match(String(d.reason), /Selling or reducing an existing position is still allowed/);
    assert.equal((await gate("BTCUSDT", "SELL")).allowed, true);
    const universe = (await req("GET", "/api/shariah/universe")).json();
    const row = universe.assets.find((a: { assetId: string }) => a.assetId === btc);
    assert.equal(row.classification, "ELIGIBLE", "the published decision is unchanged");
    assert.equal(row.effectiveStatus, "REVIEW");
    assert.equal(row.strictHold, "expired");
    assert.equal(universe.counts.strictHeld, 1);
    const detail = (await req("GET", `/api/shariah/assets/${btc}`)).json();
    assert.ok(JSON.stringify(detail).includes("https://example.invalid/fixture"), "citations stay readable");
  });

  await t.test("status read (Screener, portfolio, MCP status tool) agrees with the gate", async () => {
    const one = (await req("GET", "/api/shariah/status?symbol=BTCUSDT")).json();
    assert.equal(one.buyAllowed, false);
    assert.equal(one.sellAllowed, true);
    assert.match(String(one.buyBlockedReason), /hard expiry/);
    const many = (await req("GET", "/api/shariah/status?symbols=BTCUSDT,ETHUSDT")).json();
    assert.deepEqual(many.statuses.map((s: { buyAllowed: boolean }) => s.buyAllowed), [false, false]);
  });

  await t.test("just inside the expiry clears again; the boundary itself is expired", async () => {
    await ageTo(btc, Date.now() - 30 * DAY + 5 * 60_000);
    assert.equal((await gate("BTCUSDT")).allowed, true);
    await ageTo(btc, Date.now() - 30 * DAY);
    assert.equal((await gate("BTCUSDT")).allowed, false);
  });

  await t.test("unknown age is REVIEW under strict", async () => {
    await query("UPDATE shariah_account_records SET reviewed_at = NULL, published_at = NULL WHERE user_id = $1 AND asset_id = $2", [ADMIN, btc]);
    const d = await gate("BTCUSDT");
    assert.equal(d.allowed, false);
    assert.match(String(d.reason), /age is unknown/);
  });

  await t.test("another account is untouched by this account's strict setting", async () => {
    await ageTo(btc, Date.now() - 400 * DAY, FRIEND);
    assert.equal((await gate("BTCUSDT", "BUY", FRIEND)).allowed, true);
  });

  await t.test("conflicting: the same verified asset EXCLUDED on another venue holds the ELIGIBLE one", async () => {
    await ageTo(btc, Date.now() - DAY);
    assert.equal((await gate("BTCUSDT")).allowed, true);
    const c2 = await pool.connect();
    let cb: string;
    try {
      cb = (await upsertListingMapping(c2, { venueId: "COINBASE", baseAsset: "BTC", quoteAsset: "USD", symbol: "BTC-USD",
        instrumentId: "instrument:v1:COINBASE:spot:BTC:USD:USD:spot" })).assetId;
    } finally { c2.release(); }
    await publish(cb, "EXCLUDED");
    const d = await gate("BTCUSDT");
    assert.equal(d.allowed, false);
    assert.match(String(d.reason), /another of your settled decisions/);
    // Strict off: the conflict is not read (each listing keeps its own decision, as before).
    assert.equal((await req("PUT", "/api/shariah/compliance-policy", { strict: false, hardExpiryDays: null })).statusCode, 200);
    assert.equal((await gate("BTCUSDT")).allowed, true);
    assert.equal((await req("PUT", "/api/shariah/compliance-policy", { strict: true, hardExpiryDays: 30, confirm: true })).statusCode, 200);
    // The friend's decisions are not this account's: no conflict for them.
    assert.equal((await req("PUT", "/api/shariah/compliance-policy", { strict: true, hardExpiryDays: 3650, confirm: true }, "friend")).statusCode, 200);
    assert.equal((await gate("BTCUSDT", "BUY", FRIEND)).allowed, true);
  });

  await t.test("conflicting: the account's own frozen installation-wide decision says EXCLUDED", async () => {
    const pub = await publish(eth, "ELIGIBLE");
    assert.equal((await gate("ETHUSDT")).allowed, true);
    await query(`INSERT INTO shariah_records (asset_id, classification, lifecycle, reason, prohibited_categories,
        reviewed_at, published_at, current_publication_id)
      VALUES ($1, 'EXCLUDED', 'SCREENED', 'LABELLED TEST FIXTURE', ARRAY['GAMBLING_BETTING_CASINO'], now(), now(), $2)
      ON CONFLICT (asset_id) DO UPDATE SET classification = 'EXCLUDED', lifecycle = 'SCREENED', reason = 'LABELLED TEST FIXTURE',
        prohibited_categories = ARRAY['GAMBLING_BETTING_CASINO'], current_publication_id = $2`, [eth, pub]);
    const d = await gate("ETHUSDT");
    assert.equal(d.allowed, false);
    assert.match(String(d.reason), /earlier installation-wide decision/);
  });
});
