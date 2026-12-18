/**
 * OWNER17 SH-QUOTE against real PostgreSQL, through the real gate (no injected
 * registry or Mode): owner decision 2026-12-18 — "when Shariah Mode is ON,
 * follow what the user personally researched and approved as ELIGIBLE
 * regardless of whether the quote currency is USDT, USD, USDC, EUR, or another
 * spot quote currency. Keep exact listing identity (no cross-venue
 * auto-approval) and keep sells allowed."
 *
 * Proven here, for one account with Mode ON:
 *   - its own ELIGIBLE for a USD-, EUR- and USDC-quoted listing clears a BUY;
 *   - the same base asset on another venue, or in another pair on the same
 *     venue, with no decision of its own, stays blocked (exact identity);
 *   - a similar ticker stays blocked, registered or not;
 *   - its own REVIEW and EXCLUDED stay blocked;
 *   - SELL is allowed everywhere; Mode OFF allows everything;
 *   - another account with Mode ON never inherits these decisions.
 *
 * FIXTURES ONLY. Every classification below is a LABELLED TEST FIXTURE
 * (example.invalid evidence), not research and not a ruling on any asset. The
 * fixture drops and recreates the configured loopback test database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { config } from "../src/config";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { evaluateShariahGate } from "../src/shariah/gate";
import { setShariahMode } from "../src/shariah/mode";
import { publishShariahDecision } from "../src/shariah/publication";
import { upsertListingMapping } from "../src/shariah/sync";

const A = "00000000-0000-4000-8000-000000000001";   // the built-in account
const B = "99999999-9999-4999-8999-999999999999";   // a second ordinary account
const FIXTURE_AT = "2026-12-10T10:00:00.000Z";
const id = (venue: string, base: string, quote: string) => `instrument:v1:${venue}:spot:${base}:${quote}:${quote}:spot`;

/** [venue, base, quote, venue symbol] — each its own registry identity. */
const LISTINGS = {
  solUsdCb: ["COINBASE", "SOL", "USD", "SOL-USD"],
  solEurKr: ["KRAKEN", "SOL", "EUR", "SOL/EUR"],
  ethUsdcCb: ["COINBASE", "ETH", "USDC", "ETH-USDC"],
  solUsdKr: ["KRAKEN", "SOL", "USD", "SOL/USD"],     // same coin and quote, other venue: no decision
  solEurCb: ["COINBASE", "SOL", "EUR", "SOL-EUR"],   // same coin and venue, other pair: no decision
  solxUsdCb: ["COINBASE", "SOLX", "USD", "SOLX-USD"], // a similar ticker: no decision
  adaUsdCb: ["COINBASE", "ADA", "USD", "ADA-USD"],   // REVIEW
  dotEurKr: ["KRAKEN", "DOT", "EUR", "DOT/EUR"],     // EXCLUDED
} as const;
type Key = keyof typeof LISTINGS;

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

/** A fixture decision owned by `owner`, through the one publication authority. */
async function fixtureDecision(owner: string, assetId: string, classification: "ELIGIBLE" | "EXCLUDED" | "REVIEW"): Promise<void> {
  const evidence = String((await query<{ id: string }>(
    `INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at, excerpt, created_by_user)
     VALUES ($1, 'https://example.invalid/fixture', 'Synthetic fixture', 'Test fixture', $2, 'LABELLED TEST FIXTURE', $3) RETURNING id`,
    [assetId, FIXTURE_AT, owner])).rows[0]!.id);
  const client = await pool.connect();
  try {
    await publishShariahDecision(client, {
      assetId, policyVersion: "TS_SHARIAH_V1", classification, reason: `LABELLED TEST FIXTURE — ${classification}, not research.`,
      prohibitedCategories: classification === "EXCLUDED" ? ["GAMBLING_BETTING_CASINO"] : [],
      evidenceIds: [evidence], reviewedAt: FIXTURE_AT, publishedBy: "fixture", ownerUserId: owner,
    });
  } finally { client.release(); }
}

test("OWNER17 SH-QUOTE: under Mode ON the account's own ELIGIBLE clears a BUY whatever the quote; identity stays exact", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  t.after(async () => { await closePool(); });

  await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, 'b@example.test', '', 'user')", [B]);
  const assetIds = {} as Record<Key, string>;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const key of Object.keys(LISTINGS) as Key[]) {
      const [venueId, baseAsset, quoteAsset, symbol] = LISTINGS[key];
      if (key === "solxUsdCb") continue;   // a similar ticker with no registry row at all; registered below too
      assetIds[key] = (await upsertListingMapping(client, { venueId, baseAsset, quoteAsset, symbol,
        instrumentId: id(venueId, baseAsset, quoteAsset) })).assetId;
    }
    await client.query("COMMIT");
  } finally { client.release(); }
  // Unique assets per exact listing: no two listings share an identity.
  assert.equal(new Set(Object.values(assetIds)).size, Object.keys(assetIds).length);

  await fixtureDecision(A, assetIds.solUsdCb, "ELIGIBLE");
  await fixtureDecision(A, assetIds.solEurKr, "ELIGIBLE");
  await fixtureDecision(A, assetIds.ethUsdcCb, "ELIGIBLE");
  await fixtureDecision(A, assetIds.adaUsdCb, "REVIEW");
  await fixtureDecision(A, assetIds.dotEurKr, "EXCLUDED");
  await setShariahMode(A, "enforce");
  await setShariahMode(B, "enforce");

  /** The spot-execution route's intent: canonical id + routed venue + venue symbol, for `user`. */
  const gate = (key: Key, side: "BUY" | "SELL" = "BUY", user = A) => {
    const [venue, base, quote, symbol] = LISTINGS[key];
    return evaluateShariahGate({ symbol, canonicalInstrumentId: id(venue, base, quote), venue: venue.toLowerCase(), side, userId: user });
  };
  const buyAllowed = async (key: Key, user = A) => (await gate(key, "BUY", user)).allowed;

  await t.test("Mode ON: the account's own ELIGIBLE for a USD, EUR or USDC listing clears a BUY", async () => {
    for (const key of ["solUsdCb", "solEurKr", "ethUsdcCb"] as const) {
      const buy = await gate(key);
      assert.equal(buy.allowed, true, `${key}: an approved ${LISTINGS[key][2]}-quoted listing was refused`);
      assert.deepEqual([buy.context.mode, buy.context.effectiveStatus, buy.context.assetId, buy.reason],
        ["enforce", "ELIGIBLE", assetIds[key], null]);
      assert.ok(buy.context.publicationId !== null, "the signed context names the account's own publication");
    }
    // The status read by bare canonical id agrees with the routed intent.
    assert.equal((await evaluateShariahGate({ symbol: id("COINBASE", "SOL", "USD"), side: "BUY", userId: A })).allowed, true);
  });

  await t.test("Mode ON: the same coin on another venue or in another pair, with no decision, stays blocked", async () => {
    assert.equal(await buyAllowed("solUsdKr"), false, "Kraken SOL/USD inherited Coinbase SOL-USD");
    assert.equal(await buyAllowed("solEurCb"), false, "Coinbase SOL-EUR inherited Kraken SOL/EUR or Coinbase SOL-USD");
    assert.equal((await evaluateShariahGate({ symbol: "SOLUSDT", side: "BUY", userId: A })).allowed, false,
      "Binance SOLUSDT inherited a listing decision");
    // An approved listing routed to another venue, or with another venue symbol, is not that listing.
    assert.equal((await evaluateShariahGate({ symbol: "SOL-USD", canonicalInstrumentId: id("COINBASE", "SOL", "USD"),
      venue: "kraken", side: "BUY", userId: A })).allowed, false);
    assert.equal((await evaluateShariahGate({ symbol: "ADA-USD", canonicalInstrumentId: id("COINBASE", "SOL", "USD"),
      venue: "coinbase", side: "BUY", userId: A })).allowed, false);
    const refused = await gate("solUsdKr");
    assert.equal(refused.context.effectiveStatus, "REVIEW");
    assert.doesNotMatch(refused.reason ?? "", /quote|cover/i, "the refusal is about the decision, never the quote currency");
  });

  await t.test("Mode ON: a similar ticker stays blocked, with or without a registry row", async () => {
    const unregistered = await gate("solxUsdCb");
    assert.deepEqual([unregistered.allowed, unregistered.context.assetId], [false, null]);
    const c = await pool.connect();
    try {
      await upsertListingMapping(c, { venueId: "COINBASE", baseAsset: "SOLX", quoteAsset: "USD", symbol: "SOLX-USD",
        instrumentId: id("COINBASE", "SOLX", "USD") });
    } finally { c.release(); }
    const registered = await gate("solxUsdCb");
    assert.deepEqual([registered.allowed, registered.context.effectiveStatus], [false, "REVIEW"]);
    assert.notEqual(registered.context.assetId, assetIds.solUsdCb);
  });

  await t.test("Mode ON: the account's own REVIEW and EXCLUDED stay blocked, whatever the quote", async () => {
    const review = await gate("adaUsdCb");
    assert.deepEqual([review.allowed, review.context.effectiveStatus], [false, "REVIEW"]);
    assert.match(review.reason ?? "", /not ELIGIBLE \(currently REVIEW/);
    const excluded = await gate("dotEurKr");
    assert.deepEqual([excluded.allowed, excluded.context.effectiveStatus], [false, "EXCLUDED"]);
    assert.match(excluded.reason ?? "", /is EXCLUDED under TS_SHARIAH_V1/);
  });

  await t.test("SELL is allowed on every listing, decided or not", async () => {
    for (const key of Object.keys(LISTINGS) as Key[]) {
      assert.equal((await gate(key, "SELL")).allowed, true, `${key}: SELL refused`);
    }
  });

  await t.test("another account with Mode ON never inherits these decisions", async () => {
    for (const key of ["solUsdCb", "solEurKr", "ethUsdcCb"] as const) {
      const other = await gate(key, "BUY", B);
      assert.deepEqual([other.allowed, other.context.publicationId], [false, null], `${key}: B inherited A's decision`);
    }
  });

  await t.test("Mode OFF allows every BUY", async () => {
    await setShariahMode(A, "off");
    for (const key of Object.keys(LISTINGS) as Key[]) {
      const buy = await gate(key);
      assert.deepEqual([buy.allowed, buy.context.mode], [true, "off"], `${key}: refused with Mode off`);
    }
  });
});
