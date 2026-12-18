/**
 * OWNER17 SH-01C against real PostgreSQL: the status read behind the Screener
 * and chart answers each EXACT listing for the signed-in account through the
 * one gate enforcement uses — single or in bulk, identically.
 *
 * Proven here:
 *   - exact listing: Binance SOLUSDT and Coinbase SOL-USDT are separate
 *     identities; A's ELIGIBLE on Binance SOL never makes Coinbase SOL-USDT
 *     eligible (no inheritance), and a Coinbase listing with no registry row
 *     has no identity at all (assetId null), never a ticker match;
 *   - per account: A's decision is never B's status;
 *   - quote currency: a USD-quoted listing the account published ELIGIBLE reads
 *     ELIGIBLE and buyAllowed (the old "never ELIGIBLE, `uncoveredQuote: USD`"
 *     rule was superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON);
 *   - bulk and single answers agree; the bulk read is bounded and deduplicated.
 *
 * FIXTURES ONLY. Every classification below is a LABELLED TEST FIXTURE
 * (example.invalid evidence), not research and not a ruling on any asset. The
 * fixture drops and recreates the configured loopback test database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool, type PoolClient } from "pg";
import { config } from "../src/config";
import { MAX_STATUS_SYMBOLS, shariahRoutes } from "../src/api/routes/shariah";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { upsertListingMapping, upsertMapping } from "../src/shariah/sync";
import type { RequestUser } from "../src/security/requestUser";

const A = "00000000-0000-4000-8000-000000000001";   // the built-in administrator
const B = "77777777-7777-4777-8777-777777777777";   // a second administrator account
const USERS: Record<string, RequestUser> = {
  a: { id: A, role: "admin", sessionVersion: 1 },
  b: { id: B, role: "admin", sessionVersion: 1 },
};
const EMAILS: Record<string, string> = { [A]: "a@example.test", [B]: "b@example.test" };
const as = (who: keyof typeof USERS) => ({ "x-test-user": who });
const SOL_CB_USDT = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const SOL_CB_USD = "instrument:v1:COINBASE:spot:SOL:USD:USD:spot";
const ETH_CB_USDT = "instrument:v1:COINBASE:spot:ETH:USDT:USDT:spot";   // never put in the registry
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

async function shariahApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = typeof who === "string" ? USERS[who] ?? null : null;
  });
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    botEnforcement: { controlChannelConfigured: false },
    operatorAccount: async (id: string) => ({ email: EMAILS[id] ?? null }),
  });
  return app;
}

type Status = {
  symbol: string; mode: string; buyAllowed: boolean;
  shariah: { assetId: string | null; effectiveStatus: string; publicationId: string | null };
};

test("OWNER17 SH-01C: exact-listing Shariah status, per account, single and bulk", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });

  await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, $2, '', 'admin')", [B, EMAILS[B]]);
  // Both accounts enforce, so `buyAllowed` is the real answer.
  for (const id of [A, B]) await query("INSERT INTO shariah_account_modes (user_id, mode) VALUES ($1, 'enforce')", [id]);

  let solBinance = ""; let solCbUsdt = ""; let solCbUsd = "";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await upsertMapping(client, "SOL");
    solBinance = String((await client.query(
      "SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = 'SOL'")).rows[0]!.asset_id);
    solCbUsdt = (await upsertListingMapping(client, { venueId: "COINBASE", baseAsset: "SOL", quoteAsset: "USDT",
      symbol: "SOL-USDT", instrumentId: SOL_CB_USDT })).assetId;
    solCbUsd = (await upsertListingMapping(client, { venueId: "COINBASE", baseAsset: "SOL", quoteAsset: "USD",
      symbol: "SOL-USD", instrumentId: SOL_CB_USD })).assetId;
    await client.query("COMMIT");
  } finally { client.release(); }

  const app = await shariahApp();
  t.after(() => app.close());

  const publish = async (who: "a" | "b", assetId: string, classification: string) => {
    const evidence = await app.inject({ method: "POST", url: `/api/shariah/assets/${assetId}/evidence`, headers: as(who),
      payload: { url: "https://example.invalid/fixture", title: "Synthetic fixture", retrievedAt: FIXTURE_AT } });
    assert.equal(evidence.statusCode, 201, evidence.body);
    const published = await app.inject({ method: "POST", url: `/api/shariah/assets/${assetId}/publications`, headers: as(who),
      payload: { classification, reason: "LABELLED TEST FIXTURE — not research.", evidenceIds: [evidence.json().id],
        reviewedAt: FIXTURE_AT,
        ...(classification === "EXCLUDED" ? { prohibitedCategories: ["GAMBLING_BETTING_CASINO"] } : {}) } });
    assert.equal(published.statusCode, 201, published.body);
    return String(published.json().publicationId);
  };
  const bulk = async (who: "a" | "b", symbols: string[]): Promise<Record<string, Status>> => {
    const res = await app.inject({ url: `/api/shariah/status?symbols=${encodeURIComponent(symbols.join(","))}`, headers: as(who) });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { mode: string; statuses: Status[] };
    assert.equal(body.statuses.length, symbols.length);
    return Object.fromEntries(body.statuses.map((s) => [s.symbol, s]));
  };
  const single = async (who: "a" | "b", symbol: string): Promise<Status> =>
    (await app.inject({ url: `/api/shariah/status?symbol=${encodeURIComponent(symbol)}`, headers: as(who) })).json();
  const ALL = ["SOLUSDT", SOL_CB_USDT, SOL_CB_USD, ETH_CB_USDT];

  await t.test("Binance SOL ELIGIBLE never makes the Coinbase SOL listings eligible (no inheritance)", async () => {
    const binancePublication = await publish("a", solBinance, "ELIGIBLE");
    const a = await bulk("a", ALL);
    assert.deepEqual([a.SOLUSDT!.shariah.assetId, a.SOLUSDT!.shariah.effectiveStatus, a.SOLUSDT!.buyAllowed,
      a.SOLUSDT!.shariah.publicationId], [solBinance, "ELIGIBLE", true, binancePublication]);
    const cb = a[SOL_CB_USDT]!;
    assert.deepEqual([cb.shariah.assetId, cb.shariah.effectiveStatus, cb.buyAllowed, cb.shariah.publicationId],
      [solCbUsdt, "REVIEW", false, null], "the Coinbase listing is its own, undecided identity");
    const unknown = a[ETH_CB_USDT]!;
    assert.deepEqual([unknown.shariah.assetId, unknown.shariah.effectiveStatus, unknown.buyAllowed], [null, "REVIEW", false],
      "a listing with no registry row has no identity — never a ticker match");
    // Was `uncoveredQuote: "USD"` (superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON): no answer carries a quote flag now.
    for (const id of ALL) assert.equal("uncoveredQuote" in a[id]!, false, id);
    assert.deepEqual([a[SOL_CB_USD]!.shariah.assetId, a[SOL_CB_USD]!.shariah.effectiveStatus, a[SOL_CB_USD]!.buyAllowed],
      [solCbUsd, "REVIEW", false], "Binance SOL's ELIGIBLE does not reach Coinbase SOL-USD either");
  });

  await t.test("A's listing decision is A's status only; B sees its own (none)", async () => {
    const publication = await publish("a", solCbUsdt, "ELIGIBLE");
    const a = (await bulk("a", [SOL_CB_USDT]))[SOL_CB_USDT]!;
    assert.deepEqual([a.shariah.effectiveStatus, a.buyAllowed, a.shariah.publicationId], ["ELIGIBLE", true, publication]);
    const b = await bulk("b", ALL);
    for (const id of ALL) {
      assert.equal(b[id]!.buyAllowed, false, `${id}: A's decisions never answer for B`);
      assert.equal(b[id]!.shariah.publicationId, null);
      assert.notEqual(b[id]!.shariah.effectiveStatus, "ELIGIBLE");
    }
    // B's own EXCLUDED is B's, and does not touch A.
    await publish("b", solCbUsdt, "EXCLUDED");
    assert.equal((await bulk("b", [SOL_CB_USDT]))[SOL_CB_USDT]!.shariah.effectiveStatus, "EXCLUDED");
    assert.equal((await bulk("a", [SOL_CB_USDT]))[SOL_CB_USDT]!.shariah.effectiveStatus, "ELIGIBLE");
  });

  // This subtest used to prove "a USD-quoted listing is never ELIGIBLE, even when published so; the quote
  // is reported" (REVIEW, buyAllowed false, uncoveredQuote "USD"). That rule is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
  await t.test("a USD-quoted listing the account published ELIGIBLE is ELIGIBLE (superseded 2026-12-18: was never ELIGIBLE)", async () => {
    const publication = await publish("a", solCbUsd, "ELIGIBLE");
    const usd = (await bulk("a", [SOL_CB_USD]))[SOL_CB_USD]!;
    assert.deepEqual([usd.shariah.effectiveStatus, usd.buyAllowed, usd.shariah.publicationId, "uncoveredQuote" in usd],
      ["ELIGIBLE", true, publication, false]);
    // B's status for the same listing is still B's own (none).
    assert.equal((await bulk("b", [SOL_CB_USD]))[SOL_CB_USD]!.buyAllowed, false);
    // Binance BTCUSDC has no recorded listing identity: still not buyable, and no quote flag.
    const usdc = (await bulk("a", ["BTCUSDC"])).BTCUSDC!;
    assert.deepEqual([usdc.buyAllowed, "uncoveredQuote" in usdc], [false, false]);
  });

  await t.test("bulk answers equal single answers; the read is deduplicated and bounded", async () => {
    const many = await bulk("a", ALL);
    for (const id of ALL) {
      const one = await single("a", id);
      assert.deepEqual({ ...many[id]!, symbol: undefined }, { ...one, symbol: undefined }, id);
    }
    const dup = await app.inject({ url: `/api/shariah/status?symbols=${encodeURIComponent(`SOLUSDT,SOLUSDT, ${SOL_CB_USDT}`)}`,
      headers: as("a") });
    assert.deepEqual(dup.json().statuses.map((s: Status) => s.symbol), ["SOLUSDT", SOL_CB_USDT]);
    const tooMany = Array.from({ length: MAX_STATUS_SYMBOLS + 1 }, (_, i) => `T${i}USDT`).join(",");
    assert.equal((await app.inject({ url: `/api/shariah/status?symbols=${tooMany}`, headers: as("a") })).statusCode, 400);
    assert.equal((await app.inject({ url: "/api/shariah/status?symbols=,", headers: as("a") })).statusCode, 400);
  });
});
