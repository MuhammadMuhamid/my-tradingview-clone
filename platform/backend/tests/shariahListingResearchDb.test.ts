/**
 * OWNER17 SH-01 against real PostgreSQL: Coinbase and Kraken spot listings are
 * researched as exact listings through the existing five-step workflow
 * (select → batch → pack/export → import review → publish/history), while
 * Binance answers HTTP 451 from this host and blocks nothing else.
 *
 * Owner failure (9:34:55): only Binance Spot was a usable selector, Refresh
 * gave a geographic refusal, every other market was "unavailable", no asset
 * could be selected and no batch prepared.
 *
 * FIXTURES ONLY. Every venue catalogue is injected (no network); tickers are
 * real-looking (SOL, ADA) so the cross-venue rule is legible, but every
 * classification below is a LABELLED TEST FIXTURE ("Synthetic fixture",
 * example.invalid evidence) — not research and not a ruling on any asset.
 * The fixture drops and recreates the configured loopback test database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool, type PoolClient } from "pg";
import { config } from "../src/config";
import { shariahRoutes } from "../src/api/routes/shariah";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { TS_SHARIAH_V1 } from "../src/shariah/policy";
import { REVIEW_RESULTS_FORMAT } from "../src/shariah/reviewPack";
import { evaluateShariahGate, type ShariahGateDeps } from "../src/shariah/gate";
import { createShariahUniverseSnapshot } from "../src/shariah/snapshot";
import { upsertMapping, type BinanceSpotSymbolMeta } from "../src/shariah/sync";
import { publishShariahDecisionWithin } from "../src/shariah/publication";
import type { SpotResearchVenue } from "../src/shariah/catalog";
import type { CanonicalInstrument } from "../src/market/model";
import { ProviderUnavailableError } from "../src/market/retry";
import type { RequestUser } from "../src/security/requestUser";

/** OWNER17 SH-01 B1: the acting account every gate intent names (the built-in admin the fixtures publish as). */
const GATE_ACCOUNT = "00000000-0000-4000-8000-000000000001";

const ADMIN = "00000000-0000-4000-8000-000000000001";
const USERS: Record<string, RequestUser> = { admin: { id: ADMIN, role: "admin", sessionVersion: 1 } };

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

const spot = (venueId: string, base: string, quote: string, symbol: string, status = "active") => ({
  identity: { canonicalId: `instrument:v1:${venueId}:spot:${base}:${quote}:${quote}:spot`, venueId, assetClass: "crypto",
    instrumentType: "spot", baseAsset: base, quoteAsset: quote, settlementAsset: quote, series: { kind: "spot" } },
  listing: { providerId: `${venueId.toLowerCase()}-spot`, providerSymbol: symbol, status },
}) as unknown as CanonicalInstrument;

/** What each venue's catalogue answers; a function so a test can make one venue fail. */
const catalogues: Record<string, () => readonly CanonicalInstrument[]> = {
  COINBASE: () => [spot("COINBASE", "SOL", "USD", "SOL-USD"), spot("COINBASE", "SOL", "USDC", "SOL-USDC"),
    spot("COINBASE", "SOL", "USDT", "SOL-USDT"), spot("COINBASE", "ADA", "USD", "ADA-USD")],
  KRAKEN: () => [spot("KRAKEN", "SOL", "USDT", "SOL/USDT"), spot("KRAKEN", "SOL", "USD", "SOL/USD"), spot("KRAKEN", "ADA", "USD", "ADA/USD")],
};
const venueReads: string[] = [];
let binanceReads = 0;

async function appFor(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = typeof who === "string" ? USERS[who] ?? null : null;
  });
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    // Binance refuses this host by location, exactly as the owner saw it.
    exchangeSymbols: async (): Promise<readonly BinanceSpotSymbolMeta[]> => {
      binanceReads += 1;
      throw new Error('Binance 451: {"code":0,"msg":"Service unavailable from a restricted location"}');
    },
    venueInstruments: async (venue: SpotResearchVenue) => {
      venueReads.push(venue.venueId);
      const read = catalogues[venue.venueId];
      if (!read) throw new Error(`no fixture catalogue for ${venue.venueId}`);
      return read();
    },
    operatorAccount: async () => ({ email: "owner@example.test" }),
  });
  return app;
}

/** USDT-quoted: the quote TS_SHARIAH_V1 names, so a published ELIGIBLE can clear a BUY (review F1). */
const SOL_CB = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
/** USD-quoted: researchable and publishable, never ELIGIBLE for BUY under TS_SHARIAH_V1. */
const SOLD_CB = "instrument:v1:COINBASE:spot:SOL:USD:USD:spot";
const SOLC_CB = "instrument:v1:COINBASE:spot:SOL:USDC:USDC:spot";
const ADA_CB = "instrument:v1:COINBASE:spot:ADA:USD:USD:spot";
const SOL_KR = "instrument:v1:KRAKEN:spot:SOL:USDT:USDT:spot";
const SOL_BN = "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot";

/** R20-07: a V2 file entry is one research subject with the exact listings it maps. */
type PackListing = Record<string, unknown> & { assetId: string; pair: string; listedOnVenue?: boolean; binanceAvailable?: boolean };
type PackAsset = { assetId: string; baseAsset: string; listings: PackListing[]; identity: { basis: string; checks: string[] } };
type PackFile = { format: string; batchId: string; fileId: string; venue: { id: string; label: string }; instructions: string[];
  policy: { premises: string[] }; assets: PackAsset[]; assetCount: number; listingCount: number };

const FIXTURE_AT = "2026-12-17T10:00:00.000Z";
function answers() {
  return { project: "Synthetic fixture project.", tokenFunction: "Synthetic fixture.", rightsExposure: "Synthetic fixture.",
    coreActivities: "Synthetic fixture.", prohibitedEvidence: "None found in the fixture.", evidenceSufficiency: "Fixture only." };
}
/** A returned file: `eligible` asset ids answered ELIGIBLE (LABELLED FIXTURE), every other REVIEW. */
function resultsFor(file: PackFile, eligible: readonly string[]) {
  return {
    format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1, batchId: file.batchId, fileId: file.fileId,
    researchCompletedAt: FIXTURE_AT,
    results: file.assets.map((a) => eligible.includes(a.assetId) ? {
      assetId: a.assetId, baseAsset: a.baseAsset, policyVersion: TS_SHARIAH_V1, classification: "ELIGIBLE",
      answers: answers(), reason: "LABELLED TEST FIXTURE — not research.", prohibitedCategories: [],
      evidence: [{ url: "https://example.invalid/fixture", title: "Synthetic fixture", publisher: "Test fixture",
        retrievedAt: FIXTURE_AT, note: "Fixture only." }],
      unresolvedUncertainties: [],
    } : {
      assetId: a.assetId, baseAsset: a.baseAsset, policyVersion: TS_SHARIAH_V1, classification: "REVIEW",
      answers: answers(), reason: "LABELLED TEST FIXTURE — evidence not established.", prohibitedCategories: [],
      evidence: [], unresolvedUncertainties: ["Fixture"],
    }),
  };
}

test("OWNER17 SH-01: exact Coinbase/Kraken listings through the five-step workflow, with Binance refusing", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });
  const app = await appFor();
  t.after(() => app.close());
  const as = { "x-test-user": "admin" };
  const enforcing = { readMode: async () => "enforce" as const };
  const off = { readMode: async () => "off" as const };
  /** The spot-execution route's intent shape: canonical id + routed venue + venue symbol. */
  const routed = (canonicalInstrumentId: string, venue: string, symbol: string, side: "BUY" | "SELL" = "BUY") =>
    ({ symbol, canonicalInstrumentId, venue, side, userId: GATE_ACCOUNT });

  await t.test("migration 073 is additive and idempotent; re-applying it rewrites no existing row", async () => {
    await upsertMapping({ query: (text, values) => query(text, values) }, "ZZZ");
    const before = (await query("SELECT * FROM shariah_asset_binance_mappings ORDER BY asset_id")).rows;
    const sql = fs.readFileSync(path.join(__dirname, "../src/db/migrations/073_shariah_listing_mappings.sql"), "utf8");
    await query(sql);
    await query(sql);
    await migrate();
    assert.deepEqual((await query("SELECT * FROM shariah_asset_binance_mappings ORDER BY asset_id")).rows, before);
    // The id must spell the identity columns; a listing on Binance is refused (Binance has its own table).
    await assert.rejects(query(`INSERT INTO shariah_asset_listing_mappings (asset_id, venue, base_asset, quote_asset, symbol, instrument_id)
      SELECT asset_id, 'COINBASE', 'SOL', 'USD', 'SOL-USD', $1 FROM shariah_assets LIMIT 1`, [SOL_KR]), /instrument_ck/);
    await assert.rejects(query(`INSERT INTO shariah_asset_listing_mappings (asset_id, venue, base_asset, quote_asset, symbol, instrument_id)
      SELECT asset_id, 'BINANCE', 'SOL', 'USDT', 'SOLUSDT', $1 FROM shariah_assets LIMIT 1`, [SOL_BN]), /check constraint/);
  });

  await t.test("refresh is per venue: Binance's 451 is explained and blocks nothing; Coinbase and Kraken load", async () => {
    const binance = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: {} });
    // OWNER17 console: a location refusal is the platform's typed 422, never 502 Bad Gateway; same words.
    assert.equal(binance.statusCode, 422);
    assert.match(binance.json().error, /Binance refuses requests from this server's location/);
    assert.deepEqual(binance.json().unavailable,
      { kind: "restricted_location", reason: "Binance is not available from this location" });
    assert.equal(binanceReads, 1);

    const catalog = (await app.inject({ url: "/api/shariah/catalog", headers: as })).json();
    const coinbase = catalog.venues.find((v: { id: string }) => v.id === "coinbase-spot");
    const kraken = catalog.venues.find((v: { id: string }) => v.id === "kraken-spot");
    assert.equal(coinbase.supported, true);
    assert.equal(kraken.supported, true);

    const cb = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: { venue: "coinbase-spot" } });
    assert.equal(cb.statusCode, 200, cb.body);
    assert.deepEqual(cb.json().catalog.added, ["ADA/USD", "SOL/USD", "SOL/USDC", "SOL/USDT"]);
    assert.equal(binanceReads, 1, "a venue refresh never reads Binance");
    assert.deepEqual(venueReads, ["COINBASE"]);

    // Kraken failing names Kraken and leaves Coinbase's list as it was.
    const krakenFixture = catalogues.KRAKEN!;
    catalogues.KRAKEN = () => { throw new Error("getaddrinfo ENOTFOUND api.kraken.com"); };
    const failed = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: { venue: "kraken-spot" } });
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().error, "Kraken — Spot could not be reached, so its list was not changed. " +
      "Other markets are not affected. Check the server's internet connection, then select Refresh available assets again.");
    // A venue the market layer reports as refused by location (ProviderUnavailableError) is the same typed 422.
    catalogues.KRAKEN = () => { throw new ProviderUnavailableError("Kraken is not available from this location", "restricted_location"); };
    const located = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: { venue: "kraken-spot" } });
    assert.equal(located.statusCode, 422, located.body);
    assert.match(located.json().error, /^Kraken — Spot refuses requests from this server's location, so its list was not changed\./);
    assert.deepEqual(located.json().unavailable, { kind: "restricted_location", reason: "Kraken is not available from this location" });
    assert.equal(located.json().venue, "kraken-spot");
    catalogues.KRAKEN = krakenFixture;
    const kr = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: { venue: "kraken-spot" } });
    assert.equal(kr.statusCode, 200, kr.body);

    // Binance is never reachable through the venue path, and an unknown market is refused.
    for (const venue of ["binance-spot", "binance", "robinhood-spot", "nasdaq"]) {
      const refused = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: { venue } });
      assert.equal(refused.statusCode, 400, venue);
    }
    assert.equal(binanceReads, 1);
  });

  await t.test("OWNER17 console: the registry sync answers Binance's location refusal with the typed 422", async () => {
    const before = binanceReads;
    const sync = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: as });
    assert.equal(sync.statusCode, 422, sync.body);
    assert.deepEqual(sync.json().unavailable,
      { kind: "restricted_location", reason: "Binance is not available from this location" });
    assert.match(sync.json().error, /^symbol directory unavailable: /, "the same copy as before");
    assert.equal(binanceReads, before + 1);
  });

  await t.test("each listing is its own selectable row with its own identity; discovery needs no ruling", async () => {
    const res = await app.inject({ url: "/api/shariah/catalog?venue=coinbase-spot", headers: as });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.deepEqual(body.venue, { id: "coinbase-spot", label: "Coinbase — Spot" });
    assert.deepEqual(body.assets.map((a: { key: string; pair: string; symbol: string; assetId: unknown; lifecycle: unknown }) =>
      [a.key, a.pair, a.symbol, a.assetId, a.lifecycle]), [
      [ADA_CB, "ADA/USD", "ADA-USD", null, null],
      [SOLD_CB, "SOL/USD", "SOL-USD", null, null],
      [SOLC_CB, "SOL/USDC", "SOL-USDC", null, null],
      [SOL_CB, "SOL/USDT", "SOL-USDT", null, null],
    ]);
    // Review F1 is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    // These rows used to carry `quoteCovered: false` and a "does not yet cover USD-quoted pairs" note;
    // no row carries either now, whatever its quote.
    for (const a of body.assets) assert.deepEqual(["quoteCovered" in a, "note" in a], [false, false], a.pair);
    assert.ok(body.lastRefreshedAt);
    // The Binance list is untouched by the Coinbase refresh (still empty: Binance refused).
    const binance = (await app.inject({ url: "/api/shariah/catalog", headers: as })).json();
    assert.deepEqual(binance.assets.map((a: { baseAsset: string }) => a.baseAsset), ["ZZZ"]);
  });

  let cbBatch = "";
  let cbFile: PackFile;
  const idOf = async (instrumentId: string) => String((await query<{ asset_id: string }>(
    "SELECT asset_id FROM shariah_asset_listing_mappings WHERE instrument_id = $1", [instrumentId])).rows[0]?.asset_id ?? "");

  await t.test("② export: a Coinbase batch researches SOL once for its two listings; premises name the actual venue", async () => {
    const created = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as,
      payload: { venue: "coinbase-spot", instrumentIds: [SOL_CB, SOLD_CB, ADA_CB], fileCount: 1 } });
    assert.equal(created.statusCode, 201, created.body);
    cbBatch = created.json().batchId;
    assert.deepEqual(created.json().addedToRegistry.sort(), ["ADA/USD", "SOL/USD", "SOL/USDT"]);
    const solId = await idOf(SOL_CB);
    const soldId = await idOf(SOLD_CB);
    assert.ok(solId && soldId && solId !== soldId);
    // Its own asset, UNSCREENED (REVIEW); nothing on Binance or Kraken moved.
    assert.deepEqual((await query("SELECT classification, lifecycle FROM shariah_records WHERE asset_id = $1", [solId])).rows,
      [{ classification: "REVIEW", lifecycle: "UNSCREENED" }]);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_asset_binance_mappings WHERE base_asset = 'SOL'")).rows[0]!.n, 0);

    cbFile = JSON.parse((await app.inject({ url: `/api/shariah/research-batches/${cbBatch}/files/1`, headers: as })).body);
    assert.equal(cbFile.format, "TS_SHARIAH_REVIEW_PACK_V2");
    assert.deepEqual(cbFile.venue, { id: "coinbase-spot", label: "Coinbase — Spot" });
    // R20-07: SOL/USDT and SOL/USD are one research subject (the same Coinbase asset), keyed by its first listing.
    assert.deepEqual([cbFile.assetCount, cbFile.listingCount], [2, 3]);
    assert.deepEqual(cbFile.assets.map((a) => [a.baseAsset, a.assetId]), [["ADA", await idOf(ADA_CB)], ["SOL", solId]]);
    const sol = cbFile.assets.find((a) => a.baseAsset === "SOL")!;
    assert.deepEqual(sol.listings.map((l) => [l.assetId, l.pair]), [[solId, "SOL/USDT"], [soldId, "SOL/USD"]]);
    const { assetId: _id, lifecycle: _l, classification: _c, effectiveStatus: _e, policyVersion: _p, priorPublication: _pp,
      listedOnVenue, ...identity } = sol.listings[0]!;
    assert.deepEqual(identity, { venue: "Coinbase", market: "Spot", instrumentClass: "crypto asset (spot)",
      pair: "SOL/USDT", symbol: "SOL-USDT", instrumentId: SOL_CB });
    assert.equal(listedOnVenue, true);
    assert.equal(sol.listings[0]!.binanceAvailable, undefined, "a Coinbase listing is not described by a Binance flag");
    assert.match(sol.identity.basis, /2 exact listings of SOL on Coinbase — Spot/);
    assert.deepEqual(sol.identity.checks, []);
    // Review F1 is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    assert.ok(!cbFile.instructions.some((i) => /names only USDT|buying them stays refused/.test(i)));
    // R20-07: the premises name the actual venue; the USDT premise is scoped; the old "original scope" disclaimer is gone.
    assert.equal(cbFile.policy.premises[0], "Venue: Coinbase — Spot. Every listing in this file is a spot listing on that venue.");
    assert.ok(!JSON.stringify(cbFile.policy.premises).includes("Binance"));
    assert.ok(cbFile.policy.premises.some((p) => /SH-QUOTE/.test(p) && /neither it nor this file is a ruling on any other quote asset/.test(p)));
    assert.ok(!cbFile.instructions.some((i) => /original scope|not on Binance/.test(i)));

    // Selecting the same listing again is "already out"; the Binance SOL ticker is not.
    const again = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as,
      payload: { venue: "coinbase-spot", instrumentIds: [SOL_CB], fileCount: 1 } });
    assert.equal(again.statusCode, 409);
    assert.deepEqual(again.json().alreadyOut, [{ baseAsset: "SOL/USDT", batchId: cbBatch }]);
    // Review F6, OWNER17 SH-01 B1: research is per account, so another account's
    // open batch neither blocks this account's export nor reveals anything (F6
    // used to assert a refusal naming "another account's batch"; that refusal
    // let one account's research hold another's back).
    const OTHER = "33333333-3333-4333-8333-333333333333";
    await query("UPDATE shariah_research_batches SET created_by_user = $2 WHERE batch_id = $1", [cbBatch, OTHER]);
    const { createResearchBatch } = await import("../src/shariah/researchBatch");
    const client = await pool.connect();
    try {
      const mine = await createResearchBatch(client, { viewer: { userId: ADMIN }, createdBy: "fixture",
        baseAssets: [], listingVenue: (await import("../src/shariah/catalog")).spotResearchVenue("coinbase-spot")!,
        instrumentIds: [SOL_CB], split: { fileCount: 1 }, includeAlreadyOut: false,
        loadContext: async () => ({ publications: new Map(), evidence: new Map() }) });
      assert.notEqual(mine.batchId, cbBatch);
      // Set the extra batch aside (closed, and not this account's) so the rest of the walk is unchanged.
      await query("UPDATE shariah_research_batches SET status = 'closed', created_by_user = $2 WHERE batch_id = $1", [mine.batchId, OTHER]);
    } finally { client.release(); }
    await query("UPDATE shariah_research_batches SET created_by_user = $2 WHERE batch_id = $1", [cbBatch, ADMIN]);
    // A Kraken id is not a Coinbase listing, and a ticker is not an id.
    for (const instrumentIds of [[SOL_KR], ["SOL"], [SOL_BN]]) {
      const wrong = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as,
        payload: { venue: "coinbase-spot", instrumentIds, fileCount: 1 } });
      assert.equal(wrong.statusCode, 400, JSON.stringify(instrumentIds));
    }
    // The download ZIP's read-me names the venue.
    const zip = await app.inject({ url: `/api/shariah/research-batches/${cbBatch}/download`, headers: as });
    assert.equal(zip.statusCode, 200);
    assert.match(zip.rawPayload.toString("utf8"), /2 research subject\(s\) — one underlying asset each, researched once — covering 3 exact Coinbase — Spot listing\(s\)/);
  });

  await t.test("Kraken SOL/USDT is selected into its own batch and stays its own unresearched asset", async () => {
    const created = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as,
      payload: { venue: "kraken-spot", instrumentIds: [SOL_KR], fileCount: 1 } });
    assert.equal(created.statusCode, 201, created.body);
    const kr = await idOf(SOL_KR);
    assert.ok(kr && kr !== await idOf(SOL_CB));
  });

  await t.test("③ import ④ approve ⑤ history: the existing path publishes FIXTURE decisions for the Coinbase listings only", async () => {
    const solId = await idOf(SOL_CB);
    const soldId = await idOf(SOLD_CB);
    // Research and publication of the base asset are allowed on every listing, USD-quoted included.
    const up = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${cbBatch}/results`, headers: as,
      payload: { document: resultsFor(cbFile, [solId, soldId]) } });
    assert.equal(up.statusCode, 200, up.body);
    assert.equal(up.json().status, "ready", up.body);
    const draft = (await app.inject({ url: `/api/shariah/research-batches/${cbBatch}/draft`, headers: as })).json();
    const adaId = await idOf(ADA_CB);
    const approved = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${cbBatch}/approve`, headers: as,
      payload: { revision: draft.revision } });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.deepEqual(approved.json().outcomes.map((o: { ok: boolean }) => o.ok), [true], approved.body);

    const pubs = await query<{ asset_id: string; classification: string; base_asset_at_publication: string; source: string }>(
      "SELECT asset_id::text, classification, base_asset_at_publication, source FROM shariah_publications ORDER BY publication_id");
    assert.deepEqual(pubs.rows.map((r) => [r.asset_id, r.classification, r.base_asset_at_publication]).sort(),
      [[adaId, "REVIEW", "ADA"], [solId, "ELIGIBLE", "SOL"], [soldId, "ELIGIBLE", "SOL"]].sort());
    const history = (await app.inject({ url: `/api/shariah/research-decisions?batchId=${cbBatch}`, headers: as })).json();
    assert.equal(history.decisions.length, 3);
    // Review F1 is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    // The USD listing's published ELIGIBLE used to read REVIEW with `quoteCovered: false`; it now reads ELIGIBLE.
    const usd = (await app.inject({ url: `/api/shariah/assets/${soldId}`, headers: as })).json();
    assert.equal(usd.asset.classification, "ELIGIBLE");
    assert.equal(usd.asset.effectiveStatus, "ELIGIBLE");
    assert.equal("quoteCovered" in usd.asset.listing, false);
    assert.equal(usd.publications.length, 1);
    // The asset page reads the listing.
    const detail = (await app.inject({ url: `/api/shariah/assets/${solId}`, headers: as })).json();
    assert.equal(detail.asset.effectiveStatus, "ELIGIBLE");
    assert.equal(detail.asset.listing.instrumentId, SOL_CB);
    assert.equal(detail.publications.length, 1);
    // The Coinbase catalog shows its status; the Kraken one shows Kraken's own (unscreened).
    const cb = (await app.inject({ url: "/api/shariah/catalog?venue=coinbase-spot", headers: as })).json();
    assert.equal(cb.assets.find((a: { key: string }) => a.key === SOL_CB).effectiveStatus, "ELIGIBLE");
    const usdRow = cb.assets.find((a: { key: string }) => a.key === SOLD_CB);
    // Review F1 is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON (was REVIEW + "does not yet cover USD-quoted pairs").
    assert.equal(usdRow.effectiveStatus, "ELIGIBLE");
    assert.equal("note" in usdRow, false);
    assert.equal(cb.assets.find((a: { key: string }) => a.key === SOLC_CB).assetId, null);
    const kr = (await app.inject({ url: "/api/shariah/catalog?venue=kraken-spot", headers: as })).json();
    assert.equal(kr.assets.find((a: { key: string }) => a.key === SOL_KR).lifecycle, "UNSCREENED");
  });

  await t.test("enforcement, Mode ON: the Coinbase fixture decisions unlock their own exact listings (SOL-USDT, SOL-USD) and nothing else", async () => {
    // A published ELIGIBLE fixture on Binance SOL too: it must not unlock Coinbase SOL-USDC or Kraken SOL/USDT.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await upsertMapping(client, "SOL");
      const binanceSol = String((await client.query("SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = 'SOL'")).rows[0]!.asset_id);
      // LABELLED TEST FIXTURE: an ELIGIBLE decision for the Binance SOL asset, citing fixture evidence.
      const ev = await client.query("INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at) " +
        "VALUES ($1, 'https://example.invalid/fixture', 'Synthetic fixture', 'Test fixture', $2) RETURNING id", [binanceSol, FIXTURE_AT]);
      await publishShariahDecisionWithin(client, { assetId: binanceSol, policyVersion: TS_SHARIAH_V1, classification: "ELIGIBLE",
        reason: "LABELLED TEST FIXTURE — not research.", evidenceIds: [String(ev.rows[0]!.id)],
        reviewedAt: FIXTURE_AT, publishedBy: "fixture", ownerUserId: GATE_ACCOUNT });
      await client.query("COMMIT");
    } finally { client.release(); }

    const allowed = async (intent: Parameters<typeof evaluateShariahGate>[0], deps: ShariahGateDeps = enforcing) =>
      (await evaluateShariahGate(intent, deps)).allowed;
    // The researched listing itself: BUY allowed, signed context names its own asset.
    const cb = await evaluateShariahGate(routed(SOL_CB, "coinbase", "SOL-USDT"), enforcing);
    assert.equal(cb.allowed, true);
    assert.equal(String(cb.context.assetId), await idOf(SOL_CB));
    assert.equal(cb.context.publicationId !== null, true);
    assert.equal(await allowed({ symbol: SOL_CB, side: "BUY", userId: GATE_ACCOUNT }), true, "the status read by canonical id agrees");
    // Review F1 is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    // SOL-USD carries its own published ELIGIBLE fixture: it used to be refused (USD not named by the
    // policy); the account's own ELIGIBLE for this exact listing now clears the BUY.
    const usd = await evaluateShariahGate(routed(SOLD_CB, "coinbase", "SOL-USD"), enforcing);
    assert.equal(usd.allowed, true, "the account's own ELIGIBLE for SOL-USD was refused");
    assert.equal(usd.context.effectiveStatus, "ELIGIBLE");
    assert.equal(String(usd.context.assetId), await idOf(SOLD_CB));
    assert.ok(usd.context.publicationId !== null, "provenance is kept");
    assert.equal(usd.reason, null);
    assert.equal(await allowed({ symbol: SOLD_CB, side: "BUY", userId: GATE_ACCOUNT }), true, "the status read agrees");
    // Same coin elsewhere: refused (fail closed), never inherited.
    assert.equal(await allowed(routed(SOL_KR, "kraken", "SOL/USDT")), false, "Kraken SOL/USDT inherited Coinbase");
    assert.equal(await allowed(routed(SOLC_CB, "coinbase", "SOL-USDC")), false, "another quote inherited SOL-USDT");
    assert.equal(await allowed(routed(SOL_CB, "kraken", "SOL-USDT")), false, "a listing routed to another venue");
    assert.equal(await allowed(routed(SOL_CB, "coinbase", "ADA-USD")), false, "a mismatched venue symbol");
    assert.equal(await allowed(routed(ADA_CB, "coinbase", "ADA-USD")), false, "ADA-USD is REVIEW");
    // Binance SOLUSDT has its own (fixture ELIGIBLE) decision; it does not unlock Kraken or Coinbase USDC.
    assert.equal(await allowed({ symbol: "SOLUSDT", side: "BUY", userId: GATE_ACCOUNT }), true);
    const kr = await evaluateShariahGate(routed(SOL_KR, "kraken", "SOL/USDT"), enforcing);
    assert.equal(kr.context.effectiveStatus, "REVIEW");
    assert.notEqual(String(kr.context.assetId), await idOf(SOL_CB));
    // SELL / exit always allowed; Mode off allows; nothing here places or closes anything.
    for (const id of [[SOL_CB, "coinbase", "SOL-USDT"], [SOLD_CB, "coinbase", "SOL-USD"], [SOL_KR, "kraken", "SOL/USDT"],
      [SOLC_CB, "coinbase", "SOL-USDC"]] as const) {
      assert.equal(await allowed(routed(id[0], id[1], id[2], "SELL")), true);
      assert.equal(await allowed(routed(id[0], id[1], id[2]), off), true);
    }
  });

  await t.test("the Binance snapshot and Bot floor stay Binance-only: no listing identity enters them", async () => {
    const client = await pool.connect();
    try {
      const snapshot = await createShariahUniverseSnapshot(client, { ownerUserId: GATE_ACCOUNT });
      const ids = new Set(snapshot.entries.map((e) => String(e.assetId)));
      assert.ok(ids.size > 0, "the snapshot has the Binance assets");
      assert.equal(ids.has(await idOf(SOL_CB)), false);
      assert.equal(ids.has(await idOf(SOL_KR)), false);
    } finally { client.release(); }
  });

  await t.test("a venue that stops listing SOL-USDT: BUY refused, SELL allowed; relisted, the decision goes STALE", async () => {
    assert.equal((await evaluateShariahGate(routed(SOL_CB, "coinbase", "SOL-USDT"), enforcing)).allowed, true);
    const full = catalogues.COINBASE!;
    catalogues.COINBASE = () => full().filter((i) => i.listing.providerSymbol !== "SOL-USDT");
    const dropped = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: { venue: "coinbase-spot" } });
    assert.deepEqual(dropped.json().catalog.noLongerListed, ["SOL/USDT"]);
    assert.equal((await evaluateShariahGate(routed(SOL_CB, "coinbase", "SOL-USDT"), enforcing)).allowed, false);
    assert.equal((await evaluateShariahGate(routed(SOL_CB, "coinbase", "SOL-USDT", "SELL"), enforcing)).allowed, true);
    catalogues.COINBASE = full;
    const back = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as, payload: { venue: "coinbase-spot" } });
    assert.deepEqual(back.json().catalog.relisted, ["SOL/USDT"]);
    // OWNER17 SH-01 B1: decisions are per account; read the publishing account's current record (the global row is the frozen legacy reference).
    assert.deepEqual((await query("SELECT lifecycle FROM shariah_account_records WHERE asset_id = $1 AND user_id = $2",
      [await idOf(SOL_CB), GATE_ACCOUNT])).rows,
      [{ lifecycle: "STALE" }]);
    assert.equal((await evaluateShariahGate(routed(SOL_CB, "coinbase", "SOL-USDT"), enforcing)).allowed, false);
    // Kraken's identities were not touched by Coinbase's refreshes.
    assert.deepEqual((await query("SELECT available, reactivated_at FROM shariah_asset_listing_mappings WHERE instrument_id = $1", [SOL_KR])).rows,
      [{ available: true, reactivated_at: null }]);
  });
});
