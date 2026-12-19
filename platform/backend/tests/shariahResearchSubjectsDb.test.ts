/**
 * R20-07 against real PostgreSQL: one research subject per confirmed
 * underlying asset, venue-neutral V2 research files, per-listing adoption
 * through the existing review, two accounts kept apart, and a V1 batch
 * exported before R20-07 still imported under its own (per-listing) meaning.
 *
 * FIXTURES ONLY. Every venue catalogue is injected (no network). Tickers are
 * real-looking so the identity rules are legible (XRP across quotes, WBTC
 * beside BTC, a leveraged "BTC3L"), but every classification below is a
 * LABELLED TEST FIXTURE ("Synthetic fixture", example.invalid evidence) — not
 * research, and not a ruling on any asset.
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
import { TS_SHARIAH_V1 } from "../src/shariah/policy";
import { REVIEW_RESULTS_FORMAT } from "../src/shariah/reviewPack";
import { evaluateShariahGate } from "../src/shariah/gate";
import { upsertListingMapping, type BinanceSpotSymbolMeta } from "../src/shariah/sync";
import { buildBatchFile, serializeFile, sha256, type BatchFileAsset } from "../src/shariah/researchBatch";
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

/** Many synthetic quotes, so two subjects map more listings than one import carries (100). */
const MANY_QUOTES = Array.from({ length: 60 }, (_, i) => `Q${String(i + 1).padStart(3, "0")}`);
const catalogues: Record<string, () => readonly CanonicalInstrument[]> = {
  COINBASE: () => [
    spot("COINBASE", "XRP", "USD"), spot("COINBASE", "XRP", "EUR"), spot("COINBASE", "XRP", "USDT"),
    spot("COINBASE", "BTC", "USD"), spot("COINBASE", "WBTC", "USD"), spot("COINBASE", "BTC3L", "USD"),
    spot("COINBASE", "ADA", "USD"), spot("COINBASE", "ADA", "EUR"), spot("COINBASE", "WIF", "USD"),
  ],
  KRAKEN: () => [
    spot("KRAKEN", "XRP", "USD", "XRP/USD"), spot("KRAKEN", "XRP", "EUR", "XRP/EUR"),
    ...MANY_QUOTES.flatMap((q) => [spot("KRAKEN", "ZZA", q, `ZZA/${q}`), spot("KRAKEN", "ZZB", q, `ZZB/${q}`)]),
  ],
};

async function appFor(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = typeof who === "string" ? USERS[who] ?? null : null;
  });
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    exchangeSymbols: async (): Promise<readonly BinanceSpotSymbolMeta[]> => {
      throw new Error('Binance 451: {"code":0,"msg":"Service unavailable from a restricted location"}');
    },
    venueInstruments: async (venue: SpotResearchVenue) => catalogues[venue.venueId]!(),
    operatorAccount: async (userId: string) => ({ email: userId === FRIEND ? "friend@example.test" : "owner@example.test" }),
  });
  return app;
}

type Listing = Record<string, unknown> & { assetId: string; pair: string };
type Subject = { assetId: string; baseAsset: string; listings: Listing[]; identity: { basis: string; checks: string[] };
  requiresFullFreshScreening: boolean };
type V2File = { format: string; batchId: string; fileId: string; assetCount: number; listingCount: number;
  policy: { premises: string[]; questions: string[] }; instructions: string[]; assets: Subject[];
  resultContract: { example: { researchCompletedAt: string; results: Array<{ evidence: Array<{ url: string; retrievedAt: string }> }> } } };

const FIXTURE_AT = new Date(Date.now() - 60_000).toISOString();
const answers = () => ({ project: "Synthetic fixture project.", tokenFunction: "Synthetic fixture.", rightsExposure: "Synthetic fixture.",
  coreActivities: "Synthetic fixture.", prohibitedEvidence: "None found in the fixture.", evidenceSufficiency: "Fixture only." });
type Verdict = "ELIGIBLE" | "EXCLUDED" | "REVIEW" | "ELIGIBLE?";
/** One result per research SUBJECT (LABELLED FIXTURE). "ELIGIBLE?" is ELIGIBLE with an open uncertainty. */
function result(assetId: string, baseAsset: string, verdict: Verdict, at = FIXTURE_AT) {
  const classification = verdict === "ELIGIBLE?" ? "ELIGIBLE" : verdict;
  return {
    assetId, baseAsset, policyVersion: TS_SHARIAH_V1, classification, answers: answers(),
    reason: "LABELLED TEST FIXTURE — not research.",
    prohibitedCategories: classification === "EXCLUDED" ? ["GAMBLING_BETTING_CASINO"] : [],
    evidence: classification === "REVIEW" ? [] : [{ url: "https://example.invalid/fixture", title: "Synthetic fixture",
      publisher: "Test fixture", retrievedAt: at, note: "Fixture only." }],
    unresolvedUncertainties: verdict === "ELIGIBLE?" || classification === "REVIEW" ? ["Fixture uncertainty"] : [],
  };
}
function resultsFor(file: Pick<V2File, "batchId" | "fileId" | "assets">, verdicts: Record<string, Verdict>, at = FIXTURE_AT) {
  return {
    format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1, batchId: file.batchId, fileId: file.fileId,
    researchCompletedAt: at,
    results: file.assets.map((a) => result(a.assetId, a.baseAsset, verdicts[a.baseAsset] ?? "REVIEW", at)),
  };
}

test("R20-07: one research subject per confirmed underlying asset, V2 files, per-listing adoption, two accounts, V1 kept", async (t) => {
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
  const assetIdOf = async (instrumentId: string) => String((await query<{ asset_id: string }>(
    "SELECT asset_id FROM shariah_asset_listing_mappings WHERE instrument_id = $1", [instrumentId])).rows[0]?.asset_id ?? "");
  const fileOf = async (batchId: string, n: number, who: "admin" | "friend" = "admin") =>
    JSON.parse((await get(`/api/shariah/research-batches/${batchId}/files/${n}`, who)).body) as V2File;
  const draftOf = async (batchId: string, who: "admin" | "friend" = "admin") =>
    (await get(`/api/shariah/research-batches/${batchId}/draft`, who)).json();
  const upload = async (batchId: string, document: unknown, who: "admin" | "friend" = "admin") =>
    (await post(`/api/shariah/research-batches/${batchId}/results`, { fileName: "r.json", document }, who)).json();
  const enforcing = { readMode: async () => "enforce" as const };
  const buyAllowed = async (instrumentId: string, venue: string, symbol: string, userId = ADMIN) =>
    (await evaluateShariahGate({ symbol, canonicalInstrumentId: instrumentId, venue, side: "BUY", userId }, enforcing)).allowed;

  for (const venue of ["coinbase-spot", "kraken-spot"]) {
    const res = await post("/api/shariah/catalog/refresh", { venue });
    assert.equal(res.statusCode, 200, res.body);
  }

  await t.test("the list shows research subjects beside listings, identity checks, and which markets hold a list", async () => {
    const cb = (await get("/api/shariah/catalog?venue=coinbase-spot")).json();
    const rows = cb.assets as Array<{ pair: string; subjectKey: string; identityChecks?: string[] }>;
    assert.equal(rows.length, 9);
    assert.equal(new Set(rows.map((r) => r.subjectKey)).size, 6, "9 listings are 6 research subjects");
    assert.deepEqual(rows.filter((r) => r.subjectKey === "COINBASE:XRP").map((r) => r.pair).sort(), ["XRP/EUR", "XRP/USD", "XRP/USDT"]);
    assert.match(rows.find((r) => r.pair === "WBTC/USD")!.identityChecks!.join(" "), /wrapped, bridged or liquid-staking form of BTC/);
    assert.match(rows.find((r) => r.pair === "BTC3L/USD")!.identityChecks!.join(" "), /leveraged or derivative token on BTC/);
    for (const pair of ["BTC/USD", "XRP/USD", "WIF/USD"]) assert.equal(rows.find((r) => r.pair === pair)!.identityChecks, undefined, pair);
    const venues = cb.venues as Array<{ id: string; supported: boolean; listedCount?: number }>;
    assert.equal(venues.find((v) => v.id === "binance-spot-usdt")!.listedCount, 0, "Binance refused: its list is empty here");
    assert.equal(venues.find((v) => v.id === "coinbase-spot")!.listedCount, 9);
    assert.equal(venues.find((v) => v.id === "kraken-spot")!.listedCount, 122);
    // Decision-relevant facts are required, never optional; optional fields are metadata.
    assert.deepEqual(cb.researchFields.optional.map((f: { key: string }) => f.key), ["officialWebsite", "whitepaper", "issuer", "governance", "supply"]);
    assert.ok(cb.researchFields.required.some((r: string) => /lending, borrowing, interest, yield or staking/.test(r)));
  });

  let cbBatch = "";
  let f1: V2File;
  let f2: V2File;
  const XRP = { usd: id("COINBASE", "XRP", "USD"), eur: id("COINBASE", "XRP", "EUR"), usdt: id("COINBASE", "XRP", "USDT") };

  await t.test("export: XRP across USD/EUR/USDT is ONE subject; WBTC and BTC3L stay apart with identity checks", async () => {
    const res = await post("/api/shariah/research-batches", { venue: "coinbase-spot", fileCount: 2,
      researchFields: ["officialWebsite"],
      instrumentIds: [XRP.usd, XRP.eur, XRP.usdt, id("COINBASE", "BTC", "USD"), id("COINBASE", "WBTC", "USD"), id("COINBASE", "BTC3L", "USD")] });
    assert.equal(res.statusCode, 201, res.body);
    cbBatch = res.json().batchId;
    assert.deepEqual([res.json().assetCount, res.json().subjectCount, res.json().fileCount], [6, 4, 2]);
    f1 = await fileOf(cbBatch, 1);
    f2 = await fileOf(cbBatch, 2);
    assert.equal(f1.format, "TS_SHARIAH_REVIEW_PACK_V2");
    assert.deepEqual(f1.assets.map((a) => a.baseAsset), ["BTC", "BTC3L"]);
    assert.deepEqual(f2.assets.map((a) => a.baseAsset), ["WBTC", "XRP"]);
    const xrp = f2.assets.find((a) => a.baseAsset === "XRP")!;
    assert.deepEqual(xrp.listings.map((l) => l.pair).sort(), ["XRP/EUR", "XRP/USD", "XRP/USDT"]);
    assert.equal(xrp.assetId, xrp.listings[0]!.assetId, "a subject is keyed by its first listing");
    assert.deepEqual([f2.assetCount, f2.listingCount], [2, 4]);
    assert.match(f2.assets.find((a) => a.baseAsset === "WBTC")!.identity.checks[0]!, /form of BTC/);
    assert.match(f1.assets.find((a) => a.baseAsset === "BTC3L")!.identity.checks[0]!, /leveraged or derivative token on BTC/);
    // Venue-neutral, accurately scoped premises; the substantive policy is TS_SHARIAH_V1's own, verbatim.
    assert.ok(f2.policy.premises[0]!.startsWith("Venue: Coinbase — Spot."));
    assert.ok(!JSON.stringify(f2.policy.premises).includes("Binance"));
    assert.ok(f2.policy.premises.some((p) => /USDT as a quote only/.test(p)));
    assert.ok(f2.instructions.some((i) => /one per research subject, not one per listing/.test(i)));
    assert.ok(f2.instructions.some((i) => /A null optional field is normal and is never by itself a reason for REVIEW/.test(i)));
    // The example carries placeholders, not dates or a "source" that could be copied into an answer.
    assert.match(f2.resultContract.example.researchCompletedAt, /^</);
    assert.match(f2.resultContract.example.results[0]!.evidence[0]!.url, /^</);
    // One row per listing is recorded, each mapped to its subject.
    const rows = (await query<{ asset_id: string; subject_asset_id: string }>(
      "SELECT asset_id::text, subject_asset_id::text FROM shariah_research_batch_assets WHERE batch_id = $1", [cbBatch])).rows;
    assert.equal(rows.length, 6);
    assert.deepEqual(rows.filter((r) => r.subject_asset_id === xrp.assetId).length, 3);
    const detail = (await get(`/api/shariah/research-batches/${cbBatch}`)).json();
    assert.deepEqual([detail.assetCount, detail.subjectCount, detail.files[1].subjectCount, detail.files[1].assetCount], [6, 4, 2, 4]);
  });

  let krBatch = "";
  await t.test("the same ticker on another venue is never grouped across venues", async () => {
    const res = await post("/api/shariah/research-batches", { venue: "kraken-spot", fileCount: 1,
      instrumentIds: [id("KRAKEN", "XRP", "USD"), id("KRAKEN", "XRP", "EUR")] });
    assert.equal(res.statusCode, 201, res.body);
    krBatch = res.json().batchId;
    const file = await fileOf(krBatch, 1);
    assert.equal(file.assets.length, 1, "Kraken's two XRP pairs are one Kraken subject");
    const cbXrp = f2.assets.find((a) => a.baseAsset === "XRP")!;
    assert.notEqual(file.assets[0]!.assetId, cbXrp.assetId);
    assert.ok(file.assets[0]!.listings.every((l) => !cbXrp.listings.some((c) => c.assetId === l.assetId)));
    assert.ok(file.policy.premises[0]!.startsWith("Venue: Kraken — Spot."));
  });

  await t.test("import: malformed, partial, duplicate, listing-instead-of-subject and foreign files are refused; reordered is fine", async () => {
    const good = resultsFor(f2, { XRP: "ELIGIBLE", WBTC: "REVIEW" });
    const xrp = f2.assets.find((a) => a.baseAsset === "XRP")!;
    const messages = (r: { issues: Array<{ message: string }> }) => r.issues.map((i) => i.message).join(" | ");

    const partial = await upload(cbBatch, { ...good, results: good.results.filter((r) => r.baseAsset === "XRP") });
    assert.equal(partial.status, "needs_attention");
    assert.match(messages(partial), /No answer for WBTC/);

    const duplicate = await upload(cbBatch, { ...good, results: [...good.results, good.results[1]] });
    assert.equal(duplicate.status, "needs_attention");
    assert.match(messages(duplicate), /answered twice/);

    const otherListing = xrp.listings.find((l) => l.assetId !== xrp.assetId)!.assetId;
    const wrongKey = await upload(cbBatch, { ...good, results: good.results.map((r) => r.baseAsset === "XRP" ? { ...r, assetId: otherListing } : r) });
    assert.equal(wrongKey.status, "needs_attention");
    assert.match(messages(wrongKey), new RegExp(`Asset ${otherListing} is one listing of the research subject ${xrp.assetId}`));

    const malformed = await upload(cbBatch, { ...good, results: good.results.map((r) => ({ ...r, answers: { ...r.answers, project: "" } })) });
    assert.equal(malformed.status, "needs_attention");
    assert.match(messages(malformed), /Every one of the six policy questions needs an answer/);

    const foreign = await upload(cbBatch, { ...good, batchId: krBatch });
    assert.equal(foreign.status, "needs_attention");
    assert.match(messages(foreign), /belongs to batch/);

    const reordered = await upload(cbBatch, { ...good, results: [...good.results].reverse() });
    assert.equal(reordered.status, "ready", JSON.stringify(reordered));
    const again = await upload(cbBatch, { ...good, results: [...good.results].reverse() });
    assert.equal(again.unchanged, true);
  });

  await t.test("stale: a listing of a subject relisted after export refuses the file, naming the asset", async () => {
    const file = await fileOf(krBatch, 1);
    const full = catalogues.KRAKEN!;
    catalogues.KRAKEN = () => full().filter((i) => i.listing.providerSymbol !== "XRP/EUR");
    assert.equal((await post("/api/shariah/catalog/refresh", { venue: "kraken-spot" })).statusCode, 200);
    catalogues.KRAKEN = full;
    assert.equal((await post("/api/shariah/catalog/refresh", { venue: "kraken-spot" })).statusCode, 200);
    const res = await upload(krBatch, resultsFor(file, { XRP: "ELIGIBLE" }));
    assert.equal(res.status, "needs_attention");
    assert.match(res.issues.map((i: { message: string }) => i.message).join(" "), /XRP was relisted on Kraken after this file was exported/);
  });

  await t.test("review: one subject result shows per listing; one listing rejected; the rest adopted in one approval", async () => {
    assert.equal((await upload(cbBatch, resultsFor(f1, { BTC: "ELIGIBLE?", BTC3L: "REVIEW" }))).status, "ready");
    let draft = await draftOf(cbBatch);
    const results = draft.files.flatMap((f: { results: unknown[] }) => f.results) as Array<{
      assetId: string; baseAsset: string; subjectAssetId: string; listing: { venue: string; pair: string };
      classification: string; requiresAcknowledgement: boolean }>;
    assert.equal(results.length, 6, "every listing is shown for review");
    const xrpRows = results.filter((r) => r.baseAsset === "XRP");
    assert.deepEqual(xrpRows.map((r) => r.listing.pair).sort(), ["XRP/EUR", "XRP/USD", "XRP/USDT"]);
    assert.ok(xrpRows.every((r) => r.subjectAssetId === f2.assets.find((a) => a.baseAsset === "XRP")!.assetId && r.classification === "ELIGIBLE"));
    assert.equal(results.find((r) => r.baseAsset === "BTC")!.requiresAcknowledgement, true);

    // An identity exception: the reviewer rejects XRP/EUR alone.
    const eur = await assetIdOf(XRP.eur);
    const rejected = await post(`/api/shariah/research-batches/${cbBatch}/reject`,
      { revision: draft.revision, assetIds: [eur], note: "LABELLED FIXTURE: identity exception for this pair." });
    assert.equal(rejected.statusCode, 200, rejected.body);
    draft = await draftOf(cbBatch);
    const btc = results.find((r) => r.baseAsset === "BTC")!.assetId;
    // Without the acknowledgement, the BTC file is refused and the XRP/WBTC file goes through.
    const first = await post(`/api/shariah/research-batches/${cbBatch}/approve`, { revision: draft.revision, acknowledgedAssetIds: [] });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json().outcomes.map((o: { fileNo: number; ok: boolean }) => [o.fileNo, o.ok]), [[1, false], [2, true]]);
    assert.equal(first.json().outcomes[1].summary.importedCount, 3, "XRP/USD, XRP/USDT and WBTC");
    draft = await draftOf(cbBatch);
    const second = await post(`/api/shariah/research-batches/${cbBatch}/approve`, { revision: draft.revision, acknowledgedAssetIds: [btc] });
    assert.deepEqual(second.json().outcomes.map((o: { ok: boolean }) => o.ok), [true], second.body);
    assert.equal(second.json().status, "closed");

    const published = new Map((await query<{ asset_id: string; classification: string }>(
      "SELECT asset_id::text, classification FROM shariah_publications WHERE owner_user_id = $1", [ADMIN])).rows.map((r) => [r.asset_id, r.classification]));
    assert.equal(published.get(await assetIdOf(XRP.usd)), "ELIGIBLE");
    assert.equal(published.get(await assetIdOf(XRP.usdt)), "ELIGIBLE");
    assert.equal(published.has(eur), false, "the rejected listing is not published");
    assert.equal(published.get(btc), "ELIGIBLE");
    assert.equal(published.get(await assetIdOf(id("COINBASE", "BTC3L", "USD"))), "REVIEW");
    const history = (await get(`/api/shariah/research-decisions?batchId=${cbBatch}`)).json().decisions as Array<{
      decision: string; listing: { pair: string } }>;
    assert.equal(history.length, 6);
    assert.deepEqual(history.filter((d) => d.decision === "rejected").map((d) => d.listing.pair), ["XRP/EUR"]);
  });

  await t.test("enforcement: each adopted listing clears its own BUY; the rejected pair and the other venue do not", async () => {
    assert.equal(await buyAllowed(XRP.usd, "coinbase", "XRP-USD"), true);
    assert.equal(await buyAllowed(XRP.usdt, "coinbase", "XRP-USDT"), true);
    assert.equal(await buyAllowed(XRP.eur, "coinbase", "XRP-EUR"), false, "rejected: not adopted");
    assert.equal(await buyAllowed(id("KRAKEN", "XRP", "USD"), "kraken", "XRP/USD"), false, "no cross-venue propagation");
    assert.equal(await buyAllowed(id("COINBASE", "WBTC", "USD"), "coinbase", "WBTC-USD"), false, "REVIEW");
  });

  await t.test("two accounts: research, adoption and status stay each account's own", async () => {
    // The admin's open/closed batch neither blocks nor shows to the friend.
    assert.equal((await get(`/api/shariah/research-batches/${cbBatch}`, "friend")).statusCode, 404);
    assert.equal((await get(`/api/shariah/research-decisions?batchId=${cbBatch}`, "friend")).json().decisions.length, 0);
    const before = (await get("/api/shariah/catalog?venue=coinbase-spot", "friend")).json().assets as Array<{ pair: string; effectiveStatus: string | null; lifecycle: string | null }>;
    assert.notEqual(before.find((a) => a.pair === "XRP/USD")!.effectiveStatus, "ELIGIBLE", "the admin's adoption did not propagate");
    assert.equal(await buyAllowed(XRP.usd, "coinbase", "XRP-USD", FRIEND), false);

    const res = await post("/api/shariah/research-batches", { venue: "coinbase-spot", fileCount: 1,
      instrumentIds: [XRP.usd, XRP.eur, XRP.usdt] }, "friend");
    assert.equal(res.statusCode, 201, res.body);
    const fb = res.json().batchId;
    const file = await fileOf(fb, 1, "friend");
    assert.equal(file.assets.length, 1);
    // The friend's file carries no prior context from the admin's decisions.
    assert.ok(file.assets[0]!.listings.every((l) => l.priorPublication === null && l.lifecycle === "UNSCREENED"));
    assert.equal((await upload(fb, resultsFor(file, { XRP: "EXCLUDED" }), "friend")).status, "ready");
    const draft = await draftOf(fb, "friend");
    const ok = await post(`/api/shariah/research-batches/${fb}/approve`, { revision: draft.revision, acknowledgedAssetIds: [] }, "friend");
    assert.deepEqual(ok.json().outcomes.map((o: { ok: boolean }) => o.ok), [true], ok.body);
    const own = async (userId: string, instrumentId: string) => (await query<{ classification: string }>(
      "SELECT classification FROM shariah_account_records WHERE user_id = $1 AND asset_id = $2", [userId, await assetIdOf(instrumentId)])).rows[0]?.classification;
    assert.equal(await own(FRIEND, XRP.usd), "EXCLUDED");
    assert.equal(await own(FRIEND, XRP.eur), "EXCLUDED", "the friend adopted all three in their own review");
    assert.equal(await own(ADMIN, XRP.usd), "ELIGIBLE", "the friend's decision did not touch the admin's");
    assert.equal(await own(ADMIN, XRP.eur), undefined);
    assert.equal(await buyAllowed(XRP.usd, "coinbase", "XRP-USD"), true);
    assert.equal(await buyAllowed(XRP.usd, "coinbase", "XRP-USD", FRIEND), false);
  });

  await t.test("a file whose subjects map more than 100 listings is published in parts, all or nothing", async () => {
    const ids = MANY_QUOTES.flatMap((q) => [id("KRAKEN", "ZZA", q), id("KRAKEN", "ZZB", q)]);
    const res = await post("/api/shariah/research-batches", { venue: "kraken-spot", fileCount: 1, instrumentIds: ids });
    assert.equal(res.statusCode, 201, res.body);
    const b = res.json().batchId;
    const file = await fileOf(b, 1);
    assert.deepEqual([file.assetCount, file.listingCount], [2, 120]);
    assert.equal((await upload(b, resultsFor(file, { ZZA: "ELIGIBLE", ZZB: "REVIEW" }))).status, "ready");
    const draft = await draftOf(b);
    const ok = await post(`/api/shariah/research-batches/${b}/approve`, { revision: draft.revision, acknowledgedAssetIds: [] });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().outcomes[0].ok, true, ok.body);
    assert.equal(ok.json().outcomes[0].summary.importedCount, 120);
    assert.deepEqual(ok.json().outcomes[0].summary.counts, { ELIGIBLE: 60, EXCLUDED: 0, REVIEW: 60 });
  });

  await t.test("a V1 batch exported before R20-07 is still imported under its own per-listing meaning", async () => {
    // LABELLED LEGACY FIXTURE: a pending V1 batch written exactly as the pre-R20-07 export wrote it
    // (V1 file bytes, one entry per listing, subject_asset_id NULL, the owner's eight optional fields).
    const client = await pool.connect();
    const v1 = "SB-2026-12-18-07";
    let text = "";
    const legacy: BatchFileAsset[] = [];
    try {
      for (const quote of ["USD", "EUR"]) {
        const { assetId } = await upsertListingMapping(client, { venueId: "COINBASE", baseAsset: "ADA", quoteAsset: quote,
          symbol: `ADA-${quote}`, instrumentId: id("COINBASE", "ADA", quote) });
        legacy.push({ assetId, baseAsset: "ADA", projectName: null, binanceAvailable: true, classification: "REVIEW",
          lifecycle: "UNSCREENED", effectiveStatus: "REVIEW", policyVersion: TS_SHARIAH_V1, updatedAt: null,
          priorPublication: null, priorEvidence: [],
          venueListing: { venueId: "COINBASE", quoteAsset: quote, symbol: `ADA-${quote}`, instrumentId: id("COINBASE", "ADA", quote) } });
      }
      const fields = ["instrumentType", "officialWebsite", "whitepaper", "issuer", "revenueModel", "yieldFeatures", "governance", "supply"];
      const createdAt = new Date(Date.now() - 3_600_000).toISOString();
      text = serializeFile(buildBatchFile({ batchId: v1, fileNo: 1, fileCount: 1, generatedAt: createdAt, needsReviewTotal: 2,
        assets: legacy, researchFields: fields, venue: { id: "coinbase-spot", label: "Coinbase — Spot" } }));
      await client.query(`INSERT INTO shariah_research_batches
          (batch_id, created_by_user, created_by, created_at, venue, policy_version, asset_count, file_count, research_fields)
        VALUES ($1, $2, 'owner', $3, 'coinbase-spot', $4, 2, 1, $5)`, [v1, ADMIN, createdAt, TS_SHARIAH_V1, fields]);
      await client.query(`INSERT INTO shariah_research_batch_files (batch_id, file_no, file_id, asset_count, pack_text, pack_sha256)
        VALUES ($1, 1, $2, 2, $3, $4)`, [v1, `${v1}-F1`, text, sha256(text)]);
      for (const a of legacy) {
        await client.query("INSERT INTO shariah_research_batch_assets (batch_id, file_no, asset_id, base_asset) VALUES ($1, 1, $2, 'ADA')", [v1, a.assetId]);
      }
    } finally { client.release(); }

    // Served byte for byte as exported; its read-me still describes per-listing research.
    const served = await get(`/api/shariah/research-batches/${v1}/files/1`);
    assert.equal(served.body, text);
    const pack = JSON.parse(text) as { format: string; policy: { premises: string[] }; assets: Array<{ assetId: string; baseAsset: string }> };
    assert.equal(pack.format, "TS_SHARIAH_REVIEW_PACK_V1");
    assert.ok(pack.policy.premises.includes("Venue is Binance Spot."), "the stored V1 text is not rewritten");
    const zip = (await get(`/api/shariah/research-batches/${v1}/download`)).rawPayload.toString("utf8");
    assert.match(zip, /exact Coinbase — Spot listings \(each pair is its own asset\)/);
    assert.equal((await get(`/api/shariah/research-batches/${v1}`)).json().subjectCount, 2, "V1: each listing is its own result");

    // V1 semantics: one answer per listing. A single "subject" answer is incomplete for a V1 file.
    const envelope = { format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1, batchId: v1, fileId: `${v1}-F1`, researchCompletedAt: FIXTURE_AT };
    const one = await upload(v1, { ...envelope, results: [result(pack.assets[0]!.assetId, "ADA", "ELIGIBLE")] });
    assert.equal(one.status, "needs_attention");
    assert.match(one.issues.map((i: { message: string }) => i.message).join(" "), /No answer for ADA/);
    const extra = (r: ReturnType<typeof result>) => ({ ...r, additionalFields: { instrumentType: null, officialWebsite: null } });
    const both = await upload(v1, { ...envelope, results: pack.assets.map((a) => extra(result(a.assetId, a.baseAsset, "ELIGIBLE"))) });
    assert.equal(both.status, "ready", JSON.stringify(both));
    const draft = await draftOf(v1);
    assert.equal(draft.files[0].results.length, 2);
    const ok = await post(`/api/shariah/research-batches/${v1}/approve`, { revision: draft.revision, acknowledgedAssetIds: [] });
    assert.deepEqual(ok.json().outcomes.map((o: { ok: boolean; summary?: { importedCount: number } }) => [o.ok, o.summary?.importedCount]), [[true, 2]], ok.body);
  });
});
