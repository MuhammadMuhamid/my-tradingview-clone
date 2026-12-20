/**
 * R21 item 4 (R20-Q4) against real PostgreSQL: research about an underlying
 * asset is reused across venues ONLY for listings the curated mapping verifies
 * (BTC on Binance/Coinbase, XBT on Kraken), only by this account's explicit
 * adoption per listing, never for an unmapped, wrapped, leveraged or
 * derivative instrument, never over the account's own decision, and never
 * across accounts. Provenance names the original research and the mapping.
 *
 * FIXTURES ONLY. Catalogues are injected (no network); every classification
 * is a LABELLED TEST FIXTURE, not research and not a ruling on any asset.
 * The fixture drops and recreates the configured loopback test database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool, type PoolClient } from "pg";
import { config } from "../src/config";
import { shariahRoutes } from "../src/api/routes/shariah";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { evaluateShariahGate } from "../src/shariah/gate";
import { upsertMapping, type BinanceSpotSymbolMeta } from "../src/shariah/sync";
import { UNDERLYING_IDENTITY_VERSION } from "../src/shariah/underlyingIdentity";
import type { SpotResearchVenue } from "../src/shariah/catalog";
import type { CanonicalInstrument } from "../src/market/model";
import type { RequestUser } from "../src/security/requestUser";

const ADMIN = "00000000-0000-4000-8000-000000000001";
const FRIEND = "44444444-4444-4444-8444-444444444444";
const USERS: Record<string, RequestUser> = {
  admin: { id: ADMIN, role: "admin", sessionVersion: 1 },
  friend: { id: FRIEND, role: "user", sessionVersion: 1 },
};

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

const spot = (venueId: string, base: string, quote: string, symbol = `${base}-${quote}`) => ({
  identity: { canonicalId: `instrument:v1:${venueId}:spot:${base}:${quote}:${quote}:spot`, venueId, assetClass: "crypto",
    instrumentType: "spot", baseAsset: base, quoteAsset: quote, settlementAsset: quote, series: { kind: "spot" } },
  listing: { providerId: `${venueId.toLowerCase()}-spot`, providerSymbol: symbol, status: "active" },
}) as unknown as CanonicalInstrument;
const id = (venueId: string, base: string, quote: string) => `instrument:v1:${venueId}:spot:${base}:${quote}:${quote}:spot`;

const catalogues: Record<string, () => readonly CanonicalInstrument[]> = {
  COINBASE: () => [spot("COINBASE", "BTC", "USD"), spot("COINBASE", "BTC", "EUR"), spot("COINBASE", "WBTC", "USD"),
    spot("COINBASE", "BTC3L", "USD"), spot("COINBASE", "ETH", "USD")],
  KRAKEN: () => [spot("KRAKEN", "XBT", "USD", "XBT/USD"), spot("KRAKEN", "XBT", "EUR", "XBT/EUR"), spot("KRAKEN", "BTC", "USD", "BTC/USD")]
    .filter((i) => !krakenGone.has(i.identity.canonicalId)),
};
/** Kraken listings the next catalogue refresh no longer sees (delisting fixture). */
const krakenGone = new Set<string>();

async function appFor(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = typeof who === "string" ? USERS[who] ?? null : null;
  });
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    exchangeSymbols: async (): Promise<readonly BinanceSpotSymbolMeta[]> => { throw new Error("not used"); },
    venueInstruments: async (venue: SpotResearchVenue) => catalogues[venue.venueId]!(),
    operatorAccount: async (userId: string) => ({ email: userId === FRIEND ? "friend@example.test" : "owner@example.test" }),
  });
  return app;
}

type Target = { instrumentId: string; assetId: string | null; pair: string; venueId: string; status: string; reason: string;
  offerPublicationId: string | null };
type Entry = { id: string; sources: Array<{ publicationId: string; pair: string; venueId: string }>; conflict: boolean;
  targets: Target[]; listings: Array<{ venueId: string; baseAsset: string; evidence: { url: string; publisher: string; date: string } }> };
const FIXTURE_AT = new Date(Date.now() - 60_000).toISOString();

test("R21 item 4: cross-venue research reuse through a curated, evidence-backed identity mapping", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });
  await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, 'friend@example.test', '', 'user') ON CONFLICT DO NOTHING", [FRIEND]);
  const app = await appFor();
  t.after(() => app.close());
  const as = (who: "admin" | "friend") => ({ "x-test-user": who });
  const get = async (url: string, who: "admin" | "friend" = "admin") => app.inject({ url, headers: as(who) });
  const post = async (url: string, payload: unknown, who: "admin" | "friend" = "admin") =>
    app.inject({ method: "POST", url, headers: as(who), payload: payload as Record<string, unknown> });
  const overview = async (who: "admin" | "friend" = "admin") => (await get("/api/shariah/cross-venue", who)).json() as {
    mappingVersion: string; entries: Entry[]; notGrouped: string[] };
  const btcOf = async (who: "admin" | "friend" = "admin") => (await overview(who)).entries.find((e) => e.id === "BTC")!;
  const listingAsset = async (instrumentId: string) => String((await query<{ asset_id: string }>(
    "SELECT asset_id FROM shariah_asset_listing_mappings WHERE instrument_id = $1", [instrumentId])).rows[0]?.asset_id ?? "");
  const enforcing = { readMode: async () => "enforce" as const };
  const buyAllowed = async (instrumentId: string, venue: string, symbol: string, userId = ADMIN) =>
    (await evaluateShariahGate({ symbol, canonicalInstrumentId: instrumentId, venue, side: "BUY", userId }, enforcing)).allowed;
  const publish = async (assetId: string, classification: "ELIGIBLE" | "REVIEW" | "EXCLUDED", who: "admin" | "friend" = "admin") => {
    const ev = await post(`/api/shariah/assets/${assetId}/evidence`, { url: "https://example.invalid/fixture", title: "Synthetic fixture",
      publisher: "Test fixture", retrievedAt: FIXTURE_AT, excerpt: "Fixture only." }, who);
    assert.equal(ev.statusCode, 201, ev.body);
    const pub = await post(`/api/shariah/assets/${assetId}/publications`, { classification, reason: "LABELLED TEST FIXTURE — not research.",
      prohibitedCategories: classification === "EXCLUDED" ? ["GAMBLING_BETTING_CASINO"] : [],
      evidenceIds: [ev.json().id], reviewedAt: FIXTURE_AT }, who);
    assert.equal(pub.statusCode, 201, pub.body);
    return { evidenceId: String(ev.json().id), publicationId: String(pub.json().publicationId) };
  };

  for (const venue of ["coinbase-spot", "kraken-spot"]) {
    assert.equal((await post("/api/shariah/catalog/refresh", { venue })).statusCode, 200);
  }
  // Binance's registry identity for BTC (the sync's own function; Binance's network is not read here).
  const bnClient = await pool.connect();
  try { await upsertMapping(bnClient, "BTC"); } finally { bnClient.release(); }
  const binanceBtc = String((await query<{ asset_id: string }>("SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = 'BTC'")).rows[0]!.asset_id);
  const BN_BTC = id("BINANCE", "BTC", "USDT");
  const CB = { usd: id("COINBASE", "BTC", "USD"), eur: id("COINBASE", "BTC", "EUR"), wbtc: id("COINBASE", "WBTC", "USD"),
    lev: id("COINBASE", "BTC3L", "USD"), eth: id("COINBASE", "ETH", "USD") };
  const KR = { usd: id("KRAKEN", "XBT", "USD"), eur: id("KRAKEN", "XBT", "EUR"), btcTicker: id("KRAKEN", "BTC", "USD") };

  await t.test("export: Coinbase BTC and Kraken XBT subjects name the same verified underlying; WBTC, BTC3L and Kraken 'BTC' do not", async () => {
    const cb = await post("/api/shariah/research-batches", { venue: "coinbase-spot", fileCount: 1, instrumentIds: [CB.usd, CB.eur, CB.wbtc, CB.lev] });
    assert.equal(cb.statusCode, 201, cb.body);
    const kr = await post("/api/shariah/research-batches", { venue: "kraken-spot", fileCount: 1, instrumentIds: [KR.usd, KR.btcTicker] });
    assert.equal(kr.statusCode, 201, kr.body);
    type Subj = { baseAsset: string; listings: unknown[]; identity: Record<string, unknown> & { underlying?: { id: string; mappingVersion: string; sources: Array<{ venueId: string; url: string }> } } };
    const cbFile = JSON.parse((await get(`/api/shariah/research-batches/${cb.json().batchId}/files/1`)).body) as { assets: Subj[] };
    const krFile = JSON.parse((await get(`/api/shariah/research-batches/${kr.json().batchId}/files/1`)).body) as { assets: Subj[] };
    const cbBtc = cbFile.assets.find((a) => a.baseAsset === "BTC")!;
    const krXbt = krFile.assets.find((a) => a.baseAsset === "XBT")!;
    assert.equal(cbBtc.listings.length, 2, "BTC/USD and BTC/EUR on Coinbase stay one venue subject (R20-07)");
    assert.equal(cbBtc.identity.underlying!.id, "BTC");
    assert.equal(krXbt.identity.underlying!.id, "BTC");
    assert.equal(cbBtc.identity.underlying!.mappingVersion, UNDERLYING_IDENTITY_VERSION);
    assert.ok(krXbt.identity.underlying!.sources.some((s) => s.venueId === "COINBASE" && /coinbase\.com/.test(s.url)));
    // Unmapped subjects are exported exactly as before: no underlying, same identity keys.
    for (const s of [cbFile.assets.find((a) => a.baseAsset === "WBTC")!, cbFile.assets.find((a) => a.baseAsset === "BTC3L")!,
      krFile.assets.find((a) => a.baseAsset === "BTC")!]) {
      assert.deepEqual(Object.keys(s.identity).sort(), ["basis", "checks"], s.baseAsset);
    }
  });

  let cbUsdPub = "";
  let cbEvidence = "";
  await t.test("offers: only mapped spot listings, each with its status and the mapping's evidence; nothing transfers by itself", async () => {
    assert.equal((await btcOf()).targets.every((x) => x.status === "no_research"), true);
    const pub = await publish(await listingAsset(CB.usd), "ELIGIBLE");
    cbUsdPub = pub.publicationId;
    cbEvidence = pub.evidenceId;
    const btc = await btcOf();
    assert.deepEqual(btc.sources.map((s) => [s.venueId, s.pair, s.publicationId]), [["COINBASE", "BTC/USD", cbUsdPub]]);
    const status = Object.fromEntries(btc.targets.map((x) => [x.instrumentId, x.status]));
    assert.deepEqual(status, { [BN_BTC]: "adoptable", [CB.usd]: "source", [CB.eur]: "adoptable", [KR.usd]: "adoptable", [KR.eur]: "adoptable" });
    assert.equal(btc.targets.find((x) => x.instrumentId === KR.eur)!.assetId, null, "not in the registry until adopted");
    assert.ok(btc.listings.some((l) => l.venueId === "KRAKEN" && l.baseAsset === "XBT" && l.evidence.publisher === "Kraken" && /^\d{4}-/.test(l.evidence.date)));
    assert.ok((await overview()).notGrouped.some((n) => /WBTC/.test(n) && /BTC3L/.test(n)));
    assert.equal((await overview()).entries.find((e) => e.id === "ETH")!.targets.find((x) => x.instrumentId === CB.eth)!.status, "no_research");
    // No silent transfer: Kraken and Binance are still unresearched for this account.
    assert.equal(await buyAllowed(CB.usd, "coinbase", "BTC-USD"), true);
    assert.equal(await buyAllowed(KR.usd, "kraken", "XBT/USD"), false);
    assert.equal(await buyAllowed(BN_BTC, "binance", "BTCUSDT"), false);
  });

  let krUsdPub = "";
  await t.test("adoption is explicit per listing; unmapped, wrapped, leveraged, derivative and unresearched listings are refused", async () => {
    const res = await post("/api/shariah/cross-venue/adopt", { items: [
      { instrumentId: KR.usd, fromPublicationId: cbUsdPub },
      { instrumentId: BN_BTC, fromPublicationId: cbUsdPub },
      { instrumentId: CB.wbtc, fromPublicationId: cbUsdPub },
      { instrumentId: CB.lev, fromPublicationId: cbUsdPub },
      { instrumentId: KR.btcTicker, fromPublicationId: cbUsdPub },
      { instrumentId: "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual", fromPublicationId: cbUsdPub },
      { instrumentId: CB.eth, fromPublicationId: cbUsdPub },
      { instrumentId: CB.usd, fromPublicationId: cbUsdPub },
    ] });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { adopted: Array<{ instrumentId: string; publicationId: string; adoptedFromPublicationId: string }>;
      refused: Array<{ instrumentId: string; reason: string }> };
    assert.deepEqual(body.adopted.map((a) => a.instrumentId).sort(), [BN_BTC, KR.usd].sort());
    assert.ok(body.adopted.every((a) => a.adoptedFromPublicationId === cbUsdPub));
    krUsdPub = body.adopted.find((a) => a.instrumentId === KR.usd)!.publicationId;
    const why = Object.fromEntries(body.refused.map((r) => [r.instrumentId, r.reason]));
    assert.match(why[CB.wbtc]!, /not in the verified identity mapping/);
    assert.match(why[CB.lev]!, /not in the verified identity mapping/);
    assert.match(why[KR.btcTicker]!, /never treated as the same asset/, "a 'BTC' ticker on Kraken is not Kraken's XBT");
    assert.match(why["instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual"]!, /not spot ownership/);
    assert.match(why[CB.eth]!, /no finding for Ether/);
    assert.match(why[CB.usd]!, /Your own research/);
    // Only the named listings changed: Kraken XBT/EUR and Coinbase BTC/EUR still need their own adoption.
    assert.equal(await buyAllowed(KR.usd, "kraken", "XBT/USD"), true);
    assert.equal(await buyAllowed(BN_BTC, "binance", "BTCUSDT"), true);
    assert.equal(await buyAllowed(KR.eur, "kraken", "XBT/EUR"), false);
    assert.equal(await buyAllowed(CB.eur, "coinbase", "BTC-EUR"), false);
    const again = (await post("/api/shariah/cross-venue/adopt", { items: [{ instrumentId: KR.usd, fromPublicationId: cbUsdPub }] })).json();
    assert.equal(again.adopted.length, 0);
    assert.match(again.refused[0].reason, /Reused from your Coinbase BTC\/USD research/);
    // A stale or foreign publication id is refused, not trusted.
    const wrong = (await post("/api/shariah/cross-venue/adopt", { items: [{ instrumentId: KR.eur, fromPublicationId: krUsdPub }] })).json();
    assert.match(wrong.refused[0].reason, /is not your current finding/);
    assert.equal((await post("/api/shariah/cross-venue/adopt", { items: [] })).statusCode, 400);
  });

  await t.test("provenance: the reused decision names the original research, the mapping version and both sources", async () => {
    const krAsset = await listingAsset(KR.usd);
    const detail = (await get(`/api/shariah/assets/${krAsset}`)).json();
    const p = detail.publications[0];
    assert.equal(p.source, "cross_venue_adoption");
    assert.equal(p.adoptedFromPublicationId, cbUsdPub);
    assert.equal(p.identityMapping.version, UNDERLYING_IDENTITY_VERSION);
    assert.equal(p.identityMapping.entryId, "BTC");
    assert.deepEqual([p.identityMapping.from.venueId, p.identityMapping.from.baseAsset, p.identityMapping.to.venueId, p.identityMapping.to.baseAsset],
      ["COINBASE", "BTC", "KRAKEN", "XBT"]);
    assert.match(p.identityMapping.to.evidence.url, /kraken\.com/);
    assert.match(p.reason, /Reused from your research on Coinbase BTC\/USD/);
    assert.deepEqual(p.evidenceIds, [cbEvidence], "cites the original evidence rows");
    assert.deepEqual(detail.citedEvidence.map((e: { id: string }) => String(e.id)), [cbEvidence]);
    assert.equal(detail.evidence.length, 0, "the listing's own evidence is not padded with another asset's");
    // The original research is untouched.
    const original = (await get(`/api/shariah/assets/${await listingAsset(CB.usd)}`)).json();
    assert.deepEqual(original.publications.map((x: { publicationId: string; source: string }) => [x.publicationId, x.source]), [[cbUsdPub, "manual"]]);
    // The database refuses a reuse row without its mapping.
    await assert.rejects(query(
      `INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at, published_by, source, owner_user_id, adopted_from_publication_id)
       VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'x', now(), 'x', 'cross_venue_adoption', $2, $3)`, [krAsset, ADMIN, cbUsdPub]), /identity_mapping_shape_ck/);
  });

  await t.test("two accounts: another account sees none of this research and cannot reuse it", async () => {
    const btc = await btcOf("friend");
    assert.deepEqual(btc.sources, []);
    assert.ok(btc.targets.every((x) => x.status === "no_research"), JSON.stringify(btc.targets));
    const res = (await post("/api/shariah/cross-venue/adopt", { items: [{ instrumentId: KR.eur, fromPublicationId: cbUsdPub }] }, "friend")).json();
    assert.equal(res.adopted.length, 0);
    assert.match(res.refused[0].reason, /no finding for Bitcoin/);
    assert.equal(await buyAllowed(KR.usd, "kraken", "XBT/USD", FRIEND), false);
    const krAsset = await listingAsset(KR.usd);
    const detail = (await get(`/api/shariah/assets/${krAsset}`, "friend")).json();
    assert.deepEqual([detail.publications.length, detail.citedEvidence.length], [0, 0]);
  });

  await t.test("the account's own decision is never replaced, and differing findings stop all reuse", async () => {
    // A direct decision for Binance BTC (REVIEW) replaces the reuse there by the account's own act…
    await publish(binanceBtc, "REVIEW");
    const btc = await btcOf();
    assert.equal(btc.conflict, true);
    const status = Object.fromEntries(btc.targets.map((x) => [x.instrumentId, x.status]));
    assert.equal(status[BN_BTC], "source");
    // …and the findings now differ, so nothing more is offered until the account settles it.
    assert.equal(status[KR.eur], "conflict");
    assert.equal(status[CB.eur], "conflict");
    const res = (await post("/api/shariah/cross-venue/adopt", { items: [{ instrumentId: CB.eur, fromPublicationId: cbUsdPub }] })).json();
    assert.match(res.refused[0].reason, /differ between listings/);
    assert.equal(await buyAllowed(BN_BTC, "binance", "BTCUSDT"), false, "the account's own REVIEW decides Binance BTC");
  });
  const gate = async (instrumentId: string, venue: string, symbol: string, side: "BUY" | "SELL" = "BUY") =>
    evaluateShariahGate({ symbol, canonicalInstrumentId: instrumentId, venue, side, userId: ADMIN }, enforcing);
  const record = async (assetId: string) => (await query<{ classification: string; lifecycle: string; current_publication_id: string }>(
    "SELECT classification, lifecycle, current_publication_id::text FROM shariah_account_records WHERE user_id = $1 AND asset_id = $2",
    [ADMIN, assetId])).rows[0];

  let reusedNow = "";
  await t.test("review MEDIUM-1: when the reused finding changes, the reused listing reads REVIEW everywhere until re-adopted", async () => {
    const krAsset = await listingAsset(KR.usd);
    const before = await record(krAsset);
    assert.equal(before!.classification, "ELIGIBLE");
    assert.equal(await buyAllowed(KR.usd, "kraken", "XBT/USD"), true, "still in force while its source is current");
    // The account re-publishes the original Coinbase research as EXCLUDED.
    await publish(await listingAsset(CB.usd), "EXCLUDED");
    const refused = await gate(KR.usd, "kraken", "XBT/USD");
    assert.equal(refused.allowed, false);
    assert.equal(refused.context.effectiveStatus, "REVIEW");
    assert.match(refused.reason!, /the finding this reused has changed; review again/);
    assert.equal((await gate(KR.usd, "kraken", "XBT/USD", "SELL")).allowed, true, "exits stay allowed");
    assert.deepEqual(await record(krAsset), before, "no automatic write: the stored record is untouched");
    const detail = (await get(`/api/shariah/assets/${krAsset}`)).json();
    assert.equal(detail.asset.effectiveStatus, "REVIEW");
    assert.equal(detail.asset.reuseOutdated, true);
    const universe = (await get("/api/shariah/universe")).json();
    assert.equal(universe.assets.find((a: { assetId: string }) => a.assetId === binanceBtc).effectiveStatus, "REVIEW",
      "Binance BTC is the account's own REVIEW decision (not a reuse)");
    // Findings now differ (Coinbase EXCLUDED, Binance REVIEW): the account settles Binance as EXCLUDED too…
    const bn = await publish(binanceBtc, "EXCLUDED");
    const btc = await btcOf();
    const target = btc.targets.find((x) => x.instrumentId === KR.usd)!;
    assert.equal(target.status, "outdated");
    assert.equal(target.offerPublicationId, bn.publicationId);
    // …and re-adopting the newer finding is what restores a settled status: it now follows EXCLUDED.
    const res = (await post("/api/shariah/cross-venue/adopt", { items: [{ instrumentId: KR.usd, fromPublicationId: bn.publicationId }] })).json();
    assert.equal(res.adopted.length, 1, JSON.stringify(res));
    reusedNow = res.adopted[0].publicationId;
    const after = await gate(KR.usd, "kraken", "XBT/USD");
    assert.equal(after.context.effectiveStatus, "EXCLUDED");
    assert.match(after.reason!, /is EXCLUDED/);
    assert.equal((await get(`/api/shariah/assets/${krAsset}`)).json().asset.reuseOutdated, false);
    assert.equal((await btcOf()).targets.find((x) => x.instrumentId === KR.usd)!.status, "adopted");
  });

  await t.test("review MEDIUM-1/2: a gone source listing, unavailable targets and a relisted (STALE) target", async () => {
    const krAsset = await listingAsset(KR.usd);
    // The source listing (Binance BTC) is gone from Binance: the reuse no longer stands.
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = false WHERE asset_id = $1", [binanceBtc]);
    assert.equal((await get(`/api/shariah/assets/${krAsset}`)).json().asset.effectiveStatus, "REVIEW");
    assert.match((await gate(KR.usd, "kraken", "XBT/USD")).reason!, /the finding this reused has changed; review again/);
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = true WHERE asset_id = $1", [binanceBtc]);
    assert.equal((await gate(KR.usd, "kraken", "XBT/USD")).context.effectiveStatus, "EXCLUDED");

    // Kraken drops both XBT pairs: neither is offered, and naming one is refused.
    krakenGone.add(KR.usd); krakenGone.add(KR.eur);
    assert.equal((await post("/api/shariah/catalog/refresh", { venue: "kraken-spot" })).statusCode, 200);
    const gone = (await btcOf()).targets.map((x) => x.instrumentId);
    assert.ok(!gone.includes(KR.usd) && !gone.includes(KR.eur), JSON.stringify(gone));
    const refused = (await post("/api/shariah/cross-venue/adopt", { items: [{ instrumentId: KR.eur, fromPublicationId: reusedNow }] })).json();
    assert.match(refused.refused[0].reason, /not listed on Kraken now/);

    // XBT/USD comes back: the relisting makes its record STALE, and reuse is refused until it is researched again.
    krakenGone.clear();
    assert.equal((await post("/api/shariah/catalog/refresh", { venue: "kraken-spot" })).statusCode, 200);
    assert.equal((await record(krAsset))!.lifecycle, "STALE");
    const stale = (await btcOf()).targets.find((x) => x.instrumentId === KR.usd)!;
    assert.equal(stale.status, "stale");
    const offer = (await btcOf()).targets.find((x) => x.instrumentId === KR.eur)!.offerPublicationId!;
    const res = (await post("/api/shariah/cross-venue/adopt", { items: [{ instrumentId: KR.usd, fromPublicationId: offer }] })).json();
    assert.equal(res.adopted.length, 0);
    assert.match(res.refused[0].reason, /research it again/);
  });
});
