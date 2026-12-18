/**
 * OWNER17 SH-01 slice B2 against real PostgreSQL: account A (administrator)
 * exports its completed Shariah decisions; account B (a second administrator)
 * imports, previews and deliberately adopts them into its own account; C, an
 * ordinary account, previews, adopts and publishes too — into ITSELF only
 * (OWNER17:ACCT-B: one equal personal account type).
 *
 * The contract proven here:
 *   - The export carries exact listing identity, policy, evidence, reason,
 *     classification and provenance — and no email, account id or row id.
 *   - Preview writes nothing and sorts every item: addition, duplicate,
 *     conflict, stale, incompatible (unknown or no-longer-listed listing) and
 *     invalid (tampered, wrong policy); an oversize or foreign file is refused.
 *   - Adoption is explicit: "all" never takes a conflict, a conflict needs its
 *     own choice, a no-longer-listed listing is recorded only as REVIEW, and
 *     the source and the adoption are recorded separately.
 *   - B's own gate then allows BUY only for the adopted ELIGIBLE listings (a
 *     USD-quoted one included: the "uncovered quote" rule was superseded by owner decision 2026-12-18); A's
 *     decisions and Mode are untouched; re-adopting the same file is a no-op.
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
import { shariahRoutes } from "../src/api/routes/shariah";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { evaluateShariahGate } from "../src/shariah/gate";
import { getShariahMode, setShariahMode } from "../src/shariah/mode";
import { publishShariahDecision } from "../src/shariah/publication";
import { upsertListingMapping, upsertMapping } from "../src/shariah/sync";
import { ADOPT_CHUNK, ShariahExchangeError, adoptDecisionImport, exchangeItemDigest, listingCanonicalId } from "../src/shariah/decisionExchange";
import type { RequestUser } from "../src/security/requestUser";

const A = "00000000-0000-4000-8000-000000000001";   // the built-in administrator (exporter)
const B = "77777777-7777-4777-8777-777777777777";   // a second administrator (recipient)
const C = "88888888-8888-4888-8888-888888888888";   // a standard account
const USERS: Record<string, RequestUser> = {
  a: { id: A, role: "admin", sessionVersion: 1 },
  b: { id: B, role: "admin", sessionVersion: 1 },
  c: { id: C, role: "user", sessionVersion: 1 },
};
const EMAILS: Record<string, string> = { [A]: "a@example.test", [B]: "b@example.test", [C]: "c@example.test" };
const as = (who: keyof typeof USERS) => ({ "x-test-user": who });
const FIXTURE_AT = "2026-12-10T10:00:00.000Z";
const OLD_AT = "2026-01-05T10:00:00.000Z";
const SOL_CB = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const ADA_CB = "instrument:v1:COINBASE:spot:ADA:USD:USD:spot";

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

/** A fixture decision owned by `owner`, through the one publication authority. */
async function fixtureDecision(owner: string, assetId: string, classification: "ELIGIBLE" | "EXCLUDED" | "REVIEW",
  reviewedAt = FIXTURE_AT): Promise<string> {
  const evidence = String((await query<{ id: string }>(
    `INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at, excerpt, created_by_user)
     VALUES ($1, 'https://example.invalid/fixture', 'Synthetic fixture', 'Test fixture', $2, 'LABELLED TEST FIXTURE', $3) RETURNING id`,
    [assetId, reviewedAt, owner])).rows[0]!.id);
  const client = await pool.connect();
  try {
    const p = await publishShariahDecision(client, {
      assetId, policyVersion: "TS_SHARIAH_V1", classification, reason: `LABELLED TEST FIXTURE — ${classification}, not research.`,
      prohibitedCategories: classification === "EXCLUDED" ? ["GAMBLING_BETTING_CASINO"] : [],
      evidenceIds: [evidence], reviewedAt, publishedBy: EMAILS[owner]!, ownerUserId: owner,
    });
    return p.publicationId;
  } finally { client.release(); }
}

/** A well-formed item for a listing this registry may not hold (digest recomputed, so only the content decides). */
function handMadeItem(listing: { venue: string; base: string; quote: string }, overrides: Record<string, unknown> = {}) {
  const body = {
    listing: { canonicalId: listingCanonicalId(listing.venue, listing.base, listing.quote), ...listing },
    projectName: null, policyVersion: "TS_SHARIAH_V1", classification: "ELIGIBLE",
    reason: "LABELLED TEST FIXTURE — not research.", prohibitedCategories: [],
    reviewedAt: FIXTURE_AT, publishedAt: FIXTURE_AT,
    evidence: [{ url: "https://example.invalid/x", title: "Synthetic", publisher: "Fixture", retrievedAt: FIXTURE_AT, note: null }],
    provenance: { decidedBy: "Alice research", origin: "manual", originalSource: null },
    ...overrides,
  };
  return { ...body, digest: exchangeItemDigest(body) };
}

test("OWNER17 SH-01 B2: export, preview and deliberate adoption of Shariah decisions between accounts", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });
  await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, $2, '', 'admin'), ($3, $4, '', 'user')",
    [B, EMAILS[B], C, EMAILS[C]]);

  // Registry: Binance BTC, ETH, XRP; Coinbase SOL-USDT and ADA-USD (exact listings, their own assets).
  const ids: Record<string, string> = {};
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const base of ["BTC", "ETH", "XRP", "LTC", "DOGE", "AVAX", "UNI"]) {
      await upsertMapping(client, base);
      ids[base] = String((await client.query("SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = $1", [base])).rows[0]!.asset_id);
    }
    ids.SOL = (await upsertListingMapping(client, { venueId: "COINBASE", baseAsset: "SOL", quoteAsset: "USDT", symbol: "SOL-USDT", instrumentId: SOL_CB })).assetId;
    ids.ADA = (await upsertListingMapping(client, { venueId: "COINBASE", baseAsset: "ADA", quoteAsset: "USD", symbol: "ADA-USD", instrumentId: ADA_CB })).assetId;
    await client.query("COMMIT");
  } finally { client.release(); }
  // The installation's re-review horizon (the existing freshness rule): 180 days.
  await query("INSERT INTO shariah_review_policy (id, review_max_age_days) VALUES (true, 180) ON CONFLICT (id) DO UPDATE SET review_max_age_days = 180");

  // A's completed decisions (LABELLED FIXTURES).
  await fixtureDecision(A, ids.BTC!, "ELIGIBLE");
  await fixtureDecision(A, ids.ETH!, "EXCLUDED");
  await fixtureDecision(A, ids.XRP!, "ELIGIBLE", OLD_AT);
  await fixtureDecision(A, ids.SOL!, "ELIGIBLE");
  await fixtureDecision(A, ids.ADA!, "ELIGIBLE");
  // B already decided two of them itself: ETH differently (conflict), SOL the same (duplicate).
  await fixtureDecision(B, ids.ETH!, "REVIEW");
  await fixtureDecision(B, ids.SOL!, "ELIGIBLE");
  await setShariahMode(A, "off");
  await setShariahMode(B, "enforce");

  const aState = async () => JSON.stringify((await query(
    `SELECT (SELECT json_agg(r ORDER BY asset_id) FROM shariah_account_records r WHERE user_id = $1) AS records,
            (SELECT json_agg(p.publication_id ORDER BY publication_id) FROM shariah_publications p WHERE owner_user_id = $1) AS pubs,
            (SELECT mode FROM shariah_account_modes WHERE user_id = $1) AS mode`, [A])).rows[0]);
  const aBefore = await aState();
  const bPublications = async () => (await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM shariah_publications WHERE owner_user_id = $1", [B])).rows[0]!.n;

  const app = await shariahApp();
  t.after(() => app.close());

  await t.test("migration 075 is additive and idempotent, and an account import must carry its source", async () => {
    const sql = fs.readFileSync(path.join(__dirname, "..", "src", "db", "migrations", "075_shariah_decision_exchange.sql"), "utf8");
    const before = JSON.stringify((await query("SELECT json_agg(p ORDER BY publication_id) AS j FROM shariah_publications p")).rows[0]);
    await query(sql);
    await query(sql);
    assert.equal(JSON.stringify((await query("SELECT json_agg(p ORDER BY publication_id) AS j FROM shariah_publications p")).rows[0]), before);
    await assert.rejects(query(`INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at,
      published_by, source) VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'x', now(), 'x', 'account_import')`, [ids.BTC]), /account_import_shape/);
    await assert.rejects(query(`INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at,
      published_by, source, import_export_id, import_item_digest, import_source)
      VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'x', now(), 'x', 'manual', gen_random_uuid(), $2, '{}')`, [ids.BTC, "a".repeat(64)]),
    /account_import_shape|import_columns_only/);
    // Review F5: a non-import row carries none of the three, not even one (NULL source included).
    await assert.rejects(query(`INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at,
      published_by, source, import_source) VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'x', now(), 'x', 'manual', '{}')`, [ids.BTC]),
    /import_columns_only/);
    await assert.rejects(query(`INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at,
      published_by, source, import_export_id, import_item_digest, import_source)
      VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'x', now(), 'x', NULL, gen_random_uuid(), $2, '{}')`, [ids.BTC, "a".repeat(64)]),
    /import_columns_only/);
    // Existing rows (manual and NULL-source, as before 043) pass the re-applied checks.
    await query(`INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at, published_by, source)
      VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'LABELLED TEST FIXTURE — legacy NULL source', now(), 'owner', NULL)`, [ids.LTC]);
    await query(sql);
  });

  let doc: Record<string, unknown> & { items: Record<string, unknown>[]; exportId: string } = { items: [], exportId: "" };
  await t.test("A exports its whole completed catalogue: identity, policy, evidence, provenance — no identities", async () => {
    const res = await app.inject({ url: "/api/shariah/exchange/export?all=true&label=Alice%20research", headers: as("a") });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers["content-disposition"]), /attachment; filename="shariah-decisions-/);
    doc = res.json();
    assert.equal(doc.format, "TS_SHARIAH_DECISIONS_EXPORT_V1");
    assert.equal(doc.itemCount, 5);
    const btc = doc.items.find((i) => (i.listing as { base: string }).base === "BTC")!;
    assert.deepEqual(btc.listing, { canonicalId: "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot", venue: "BINANCE", base: "BTC", quote: "USDT" });
    assert.equal(btc.policyVersion, "TS_SHARIAH_V1");
    assert.equal(btc.classification, "ELIGIBLE");
    assert.equal(btc.reviewedAt, FIXTURE_AT);
    assert.deepEqual(btc.evidence, [{ url: "https://example.invalid/fixture", title: "Synthetic fixture", publisher: "Test fixture",
      retrievedAt: FIXTURE_AT, note: "LABELLED TEST FIXTURE" }]);
    assert.deepEqual(btc.provenance, { decidedBy: "Alice research", origin: "manual", originalSource: null });
    const text = res.body;
    for (const secret of [EMAILS[A]!, A, B, EMAILS[B]!]) assert.ok(!text.includes(secret), `the export must not contain ${secret}`);
    assert.ok(!/"(assetId|publicationId|evidenceId|userId)"/.test(text), "no installation row ids");
    // B's own decisions are never in A's export: A's ETH is EXCLUDED, B's is REVIEW.
    assert.equal(doc.items.find((i) => (i.listing as { base: string }).base === "ETH")!.classification, "EXCLUDED");
    // Selected export; another account's (or an undecided) asset is refused, not silently dropped.
    const one = await app.inject({ url: `/api/shariah/exchange/export?assetIds=${ids.BTC}`, headers: as("a") });
    assert.equal(one.json().itemCount, 1);
    const notMine = await app.inject({ url: `/api/shariah/exchange/export?assetIds=${ids.LTC}`, headers: as("a") });
    assert.equal(notMine.statusCode, 400);
    assert.match(notMine.json().error, /Not one of your completed decisions/);
    const email = await app.inject({ url: "/api/shariah/exchange/export?all=true&label=a%40example.test", headers: as("a") });
    assert.equal(email.statusCode, 400, "an email cannot be used as the source name");
  });

  const fileFor = () => {
    const items = [...doc.items.map((i) => structuredClone(i))];
    // A tampered copy: BTC's item re-pointed at LTC after export, digest left as it was.
    const btcCopy = items.findIndex((i) => (i.listing as { base: string }).base === "BTC");
    const forged = { ...structuredClone(items[btcCopy]!), listing: { canonicalId: listingCanonicalId("BINANCE", "LTC", "USDT"),
      venue: "BINANCE", base: "LTC", quote: "USDT" } };
    items.push(forged);
    items.push(handMadeItem({ venue: "KRAKEN", base: "DOT", quote: "USDT" }));
    items.push(handMadeItem({ venue: "BINANCE", base: "ETC", quote: "USDT" }, { policyVersion: "TS_SHARIAH_V2" }));
    return { ...doc, itemCount: items.length, items };
  };

  type PreviewItem = { listing: { base: string } | null; category: string; adoptAs: string | null; reasons: string[]; digest: string; inBulk: boolean };
  let preview: { counts: Record<string, number>; items: PreviewItem[] } = { counts: {}, items: [] };
  const byBase = (base: string) => preview.items.find((i) => i.listing?.base === base)!;

  await t.test("B previews: every category, with reasons and the source's grounds; nothing is written", async () => {
    const pubs = await bPublications();
    const res = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"), payload: fileFor() });
    assert.equal(res.statusCode, 200, res.body);
    preview = res.json();
    assert.equal(await bPublications(), pubs, "a preview adopts nothing");
    assert.deepEqual([byBase("BTC").category, byBase("BTC").adoptAs], ["addition", "ELIGIBLE"]);
    assert.deepEqual([byBase("SOL").category, byBase("SOL").adoptAs], ["duplicate", null]);
    assert.deepEqual([byBase("ETH").category, byBase("ETH").adoptAs, byBase("ETH").inBulk], ["conflict", "EXCLUDED", false]);
    assert.deepEqual([byBase("XRP").category, byBase("XRP").adoptAs], ["stale", "ELIGIBLE"]);
    assert.match(byBase("XRP").reasons.join(" "), /past the 180-day re-review horizon/);
    // The "uncovered quote: REVIEW only" rule is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    // ADA-USD used to be "incompatible", adoptable only as REVIEW ("does not cover USD-quoted pairs").
    assert.deepEqual([byBase("ADA").category, byBase("ADA").adoptAs], ["addition", "ELIGIBLE"], "a USD-quoted listing is an ordinary addition");
    assert.doesNotMatch(byBase("ADA").reasons.join(" "), /does not cover|quoted pairs/);
    assert.deepEqual([byBase("DOT").category, byBase("DOT").adoptAs], ["incompatible", null], "an unknown listing cannot be adopted");
    assert.deepEqual([byBase("LTC").category, byBase("LTC").adoptAs], ["invalid", null]);
    assert.match(byBase("LTC").reasons.join(" "), /changed after it was exported/);
    assert.deepEqual([byBase("ETC").category], ["invalid"]);
    assert.match(byBase("ETC").reasons.join(" "), /policy "TS_SHARIAH_V2"/);
    // Was { addition: 1, ..., incompatible: 2 } before the uncovered-quote rule was superseded by owner decision 2026-12-18.
    assert.deepEqual(preview.counts, { addition: 2, duplicate: 1, conflict: 1, stale: 1, incompatible: 1, invalid: 2 });
    // Review F2: the recipient reads the source's grounds before adopting.
    const btc = res.json().items.find((i: PreviewItem) => i.listing?.base === "BTC");
    assert.equal(btc.reason, "LABELLED TEST FIXTURE — ELIGIBLE, not research.");
    assert.equal(btc.policyVersion, "TS_SHARIAH_V1");
    assert.deepEqual(btc.evidence, [{ url: "https://example.invalid/fixture", title: "Synthetic fixture", publisher: "Test fixture",
      retrievedAt: FIXTURE_AT, note: "LABELLED TEST FIXTURE" }]);
    assert.deepEqual(btc.provenance, { decidedBy: "Alice research", origin: "manual", originalSource: null });
    assert.equal(res.json().exportId, doc.exportId);
  });

  // OWNER17:ACCT-B (rewritten from "a standard account may preview but not adopt"): adopting is open to
  // every account, and it writes ONLY the adopting account's records — never the exporter's or anyone else's.
  await t.test("an ordinary account previews and adopts into ITS OWN account only; A's and B's records never move", async () => {
    const pubs = (await query<{ n: number }>("SELECT count(*)::int AS n FROM shariah_publications WHERE owner_user_id = $1", [C])).rows[0]!.n;
    const othersBefore = JSON.stringify((await query(
      "SELECT user_id, asset_id, classification, current_publication_id FROM shariah_account_records WHERE user_id <> $1 ORDER BY 1, 2", [C])).rows);
    const look = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("c"), payload: fileFor() });
    assert.equal(look.statusCode, 200, look.body);
    const take = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("c"),
      payload: { document: fileFor(), select: "all" } });
    assert.equal(take.statusCode, 200, take.body);
    const after = (await query<{ n: number }>("SELECT count(*)::int AS n FROM shariah_publications WHERE owner_user_id = $1", [C])).rows[0]!.n;
    assert.ok(after > pubs, "C's adoption is recorded as C's own publications");
    assert.equal((await query<{ published_by: string }>(
      "SELECT DISTINCT published_by FROM shariah_publications WHERE owner_user_id = $1", [C])).rows.map((r) => r.published_by).join(),
    EMAILS[C], "attributed to the adopting account");
    assert.equal(JSON.stringify((await query(
      "SELECT user_id, asset_id, classification, current_publication_id FROM shariah_account_records WHERE user_id <> $1 ORDER BY 1, 2", [C])).rows),
    othersBefore, "no other account's decision changed");
  });

  await t.test("a file that is too big, foreign or under another policy is refused whole", async () => {
    const huge = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"),
      payload: { ...doc, notice: "x".repeat(4 * 1024 * 1024 + 10) } });
    assert.equal(huge.statusCode, 413);
    const foreign = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"),
      payload: { format: "TS_SHARIAH_REVIEW_RESULTS_V1", results: [] } });
    assert.equal(foreign.statusCode, 400);
    const policy = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"),
      payload: { ...doc, policyVersion: "OTHER_POLICY" } });
    assert.equal(policy.statusCode, 400);
    assert.match(policy.json().error, /this installation applies TS_SHARIAH_V1/);
    const anon = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", payload: doc });
    assert.equal(anon.statusCode, 401);
    // Review F3: a deeply nested value is a plain 400, never a stack overflow.
    const deep = `${"[".repeat(100_000)}1${"]".repeat(100_000)}`;
    const nested = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview",
      payload: JSON.stringify({ ...doc, items: [{ ...doc.items[0], junk: "DEEP" }] }).replace('"DEEP"', deep),
      headers: { ...as("b"), "content-type": "application/json" } });
    assert.equal(nested.statusCode, 400, nested.body);
    assert.match(nested.json().error, /nested deeper than a Shariah decisions file can be/);
    // Review F4: limits per file, per decision and in all, in words.
    const many = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"),
      payload: { ...doc, items: Array.from({ length: 1001 }, () => doc.items[0]) } });
    assert.equal(many.statusCode, 400);
    assert.match(many.json().error, /more than the 1000 one import can take/);
    const ev = (doc.items[0]!.evidence as unknown[])[0];
    const heavy = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"),
      payload: { ...doc, items: [{ ...doc.items[0], evidence: Array.from({ length: 21 }, () => ev) }] } });
    assert.equal(heavy.statusCode, 400);
    assert.match(heavy.json().error, /Decision 1 cites 21 evidence entries, more than the 20/);
    const total = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"),
      payload: { ...doc, items: Array.from({ length: 251 }, () => ({ ...doc.items[0], evidence: Array.from({ length: 20 }, () => ev) })) } });
    assert.equal(total.statusCode, 400);
    assert.match(total.json().error, /cites 5020 evidence entries, more than the 5000/);
  });

  await t.test("B adopts all: additions (a USD-quoted listing included) and stale items; never a conflict; source and adoption recorded apart", async () => {
    const res = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"),
      payload: { document: fileFor(), select: "all" } });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { adopted: { assetId: string; classification: string }[]; skipped: { category: string; reason: string }[] };
    // ADA-USD was adopted as REVIEW before the uncovered-quote rule was superseded by owner decision 2026-12-18.
    assert.deepEqual(body.adopted.map((a) => [a.assetId, a.classification]).sort(),
      [[ids.BTC, "ELIGIBLE"], [ids.XRP, "ELIGIBLE"], [ids.ADA, "ELIGIBLE"]].sort());
    assert.ok(body.skipped.some((s) => s.category === "conflict" && s.reason === "Your decision was kept."));
    const eth = (await query("SELECT classification FROM shariah_account_records WHERE user_id = $1 AND asset_id = $2", [B, ids.ETH])).rows[0]!;
    assert.equal(eth.classification, "REVIEW", "B's own conflicting decision is kept");

    const row = (await query(`SELECT source, published_by, owner_user_id, import_export_id::text AS export_id, import_source, adopted_from_publication_id
      FROM shariah_publications WHERE owner_user_id = $1 AND asset_id = $2`, [B, ids.BTC])).rows[0]!;
    assert.equal(row.source, "account_import");
    assert.equal(row.published_by, EMAILS[B], "the adoption is B's act");
    assert.equal(row.owner_user_id, B);
    assert.equal(row.export_id, doc.exportId);
    assert.equal(row.adopted_from_publication_id, null, "never a pointer into another account's rows");
    assert.equal(row.import_source.sourceLabel, "Alice research");
    assert.equal(row.import_source.classification, "ELIGIBLE");
    assert.equal(row.import_source.reviewedAt, FIXTURE_AT);
    const ada = (await query("SELECT reason, import_source FROM shariah_publications WHERE owner_user_id = $1 AND asset_id = $2", [B, ids.ADA])).rows[0]!;
    // Was "Adopted as REVIEW (research evidence only)" / adoptedAs REVIEW (superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON).
    assert.equal(ada.reason, "LABELLED TEST FIXTURE — ELIGIBLE, not research.", "adopted unchanged, with the source's own reason");
    assert.equal(ada.import_source.classification, "ELIGIBLE");
    assert.equal(ada.import_source.adoptedAs, "ELIGIBLE");
    // The evidence became B's own copy.
    const ev = (await query(`SELECT count(*)::int AS n FROM shariah_evidence WHERE asset_id = $1 AND created_by_user = $2`, [ids.BTC, B])).rows[0]!;
    assert.equal(ev.n, 1);
  });

  await t.test("a conflict is adopted only by its own explicit choice", async () => {
    const ethDigest = byBase("ETH").digest;
    const res = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"),
      payload: { document: fileFor(), select: [], replace: [ethDigest] } });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().adopted.map((a: { assetId: string; classification: string }) => [a.assetId, a.classification]), [[ids.ETH, "EXCLUDED"]]);
    const bad = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"),
      payload: { document: fileFor(), select: ["f".repeat(64)] } });
    assert.equal(bad.statusCode, 400, "an item that is not in the file is refused");
  });

  await t.test("B's own gate uses the adoption; A is unaffected; re-importing the same file is idempotent", async () => {
    assert.equal((await evaluateShariahGate({ symbol: "BTCUSDT", side: "BUY", userId: B })).allowed, true, "adopted covered ELIGIBLE");
    assert.equal((await evaluateShariahGate({ symbol: "ETHUSDT", side: "BUY", userId: B })).allowed, false, "adopted EXCLUDED");
    assert.equal((await evaluateShariahGate({ symbol: "LTCUSDT", side: "BUY", userId: B })).allowed, false, "not adopted");
    // Was refused ("uncovered quote: REVIEW only, never BUY"); superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    assert.equal((await evaluateShariahGate({ symbol: "ADA-USD", canonicalInstrumentId: ADA_CB, venue: "coinbase", side: "BUY", userId: B })).allowed,
      true, "B's adopted ELIGIBLE for the exact ADA-USD listing clears a BUY");
    assert.equal((await evaluateShariahGate({ symbol: "ETHUSDT", side: "SELL", userId: B })).allowed, true, "SELL is never blocked");

    assert.equal(await aState(), aBefore, "A's decisions, publications and Mode are unchanged");
    assert.equal(await getShariahMode(A), "off");

    const pubs = await bPublications();
    const again = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"),
      payload: { document: fileFor(), select: "all", replace: preview.items.filter((i) => i.category === "conflict").map((i) => i.digest) } });
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json().adopted, []);
    assert.equal(await bPublications(), pubs, "nothing adopted twice");
    const re = (await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"), payload: fileFor() })).json();
    const reBtc = re.items.find((i: PreviewItem) => i.listing?.base === "BTC");
    assert.deepEqual([reBtc.category, reBtc.reasons], ["duplicate", ["Already adopted from this file."]]);
  });

  await t.test("B can share onward: its export names the first source; an ordinary account's publication is its own", async () => {
    const res = await app.inject({ url: `/api/shariah/exchange/export?assetIds=${ids.BTC}&label=Bob`, headers: as("b") });
    assert.equal(res.statusCode, 200, res.body);
    const item = res.json().items[0];
    assert.deepEqual(item.provenance, { decidedBy: "Bob", origin: "account_import",
      originalSource: { label: "Alice research", exportId: doc.exportId, origin: "manual", publishedAt: (doc.items.find(
        (i) => (i.listing as { base: string }).base === "BTC")!.publishedAt) } });
    assert.ok(!res.body.includes(EMAILS[B]!) && !res.body.includes(B));
    // OWNER17:ACCT-B (rewritten from "publishing stays the administrator's"): C publishes for C only.
    const bLtc = (await app.inject({ url: `/api/shariah/assets/${ids.LTC}`, headers: as("b") })).json();
    const publish = await app.inject({ method: "POST", url: `/api/shariah/assets/${ids.LTC}/publications`, headers: as("c"),
      payload: { classification: "REVIEW", reason: "x", reviewedAt: FIXTURE_AT } });
    assert.equal(publish.statusCode, 201, publish.body);
    assert.equal(publish.json().publishedBy, EMAILS[C]);
    assert.deepEqual((await app.inject({ url: `/api/shariah/assets/${ids.LTC}`, headers: as("b") })).json(), bLtc,
      "C's publication is invisible to B and changes nothing of B's");
    const detail = (await app.inject({ url: `/api/shariah/assets/${ids.BTC}`, headers: as("b") })).json();
    const own = detail.publications.find((p: { source: string }) => p.source === "account_import");
    assert.equal(own.importedFrom.sourceLabel, "Alice research");
  });

  await t.test("review F6: unsafe links refused; delisted and relisted listings only as REVIEW; concurrent adopts never duplicate", async () => {
    const fileOf = (items: unknown[]) => ({ ...doc, exportId: crypto.randomUUID(), itemCount: items.length, items });
    const bad = (link: string) => [{ url: link, title: "Synthetic", publisher: "Fixture", retrievedAt: FIXTURE_AT, note: null }];
    const links = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"), payload: fileOf([
      handMadeItem({ venue: "BINANCE", base: "UNI", quote: "USDT" }, { evidence: bad("javascript:alert(1)") }),
      handMadeItem({ venue: "BINANCE", base: "LTC", quote: "USDT" }, { evidence: bad("data:text/html,<b>x</b>") }),
    ]) });
    assert.equal(links.statusCode, 200, links.body);
    for (const item of links.json().items as PreviewItem[]) {
      assert.equal(item.category, "invalid");
      assert.match(item.reasons.join(" "), /evidence 1 link must be an http\(s\) link/);
    }

    await query("UPDATE shariah_asset_binance_mappings SET binance_available = false WHERE base_asset = 'DOGE'");
    await query("UPDATE shariah_asset_binance_mappings SET reactivated_at = now() WHERE base_asset = 'AVAX'");
    const listings = fileOf([handMadeItem({ venue: "BINANCE", base: "DOGE", quote: "USDT" }),
      handMadeItem({ venue: "BINANCE", base: "AVAX", quote: "USDT" })]);
    const seen = (await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"), payload: listings })).json();
    const of = (base: string) => (seen.items as PreviewItem[]).find((i) => i.listing?.base === base)!;
    assert.deepEqual([of("DOGE").category, of("DOGE").adoptAs], ["incompatible", "REVIEW"]);
    assert.match(of("DOGE").reasons.join(" "), /BINANCE no longer lists DOGE\/USDT/);
    assert.deepEqual([of("AVAX").category, of("AVAX").adoptAs], ["stale", "REVIEW"]);
    assert.match(of("AVAX").reasons.join(" "), /relisted after this research was done/);
    const took = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"), payload: { document: listings, select: "all" } });
    assert.deepEqual(took.json().adopted.map((a: { classification: string }) => a.classification), ["REVIEW", "REVIEW"]);
    assert.equal((await evaluateShariahGate({ symbol: "AVAXUSDT", side: "BUY", userId: B })).allowed, false, "relisted: REVIEW, no BUY");

    const once = fileOf([handMadeItem({ venue: "BINANCE", base: "UNI", quote: "USDT" })]);
    const both = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"),
      payload: { document: once, select: "all" } })));
    for (const r of both) assert.equal(r.statusCode, 200, r.body);
    assert.equal(both.reduce((n, r) => n + r.json().adopted.length, 0), 1, "exactly one of two concurrent adopts adopts");
    const rows = (await query<{ n: number }>("SELECT count(*)::int AS n FROM shariah_publications WHERE owner_user_id = $1 AND import_export_id = $2",
      [B, once.exportId])).rows[0]!.n;
    assert.equal(rows, 1, "no duplicate publication");
  });

  await t.test("review F4: a file larger than one adopt chunk adopts every chosen item exactly once, across chunks", async () => {
    // 2 × ADOPT_CHUNK + 5 fixture listings, so the adopt walks three transactions.
    const bases = Array.from({ length: 2 * ADOPT_CHUNK + 5 }, (_, i) => `FXCHUNK${String(i).padStart(2, "0")}`);
    const seed = await pool.connect();
    try {
      await seed.query("BEGIN");
      for (const base of bases) await upsertMapping(seed, base);
      await seed.query("COMMIT");
    } finally { seed.release(); }
    const file = { ...doc, exportId: crypto.randomUUID(), itemCount: bases.length,
      items: bases.map((base) => handMadeItem({ venue: "BINANCE", base, quote: "USDT" })) };
    const adopt = async (select: unknown) => {
      const r = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"), payload: { document: file, select } });
      assert.equal(r.statusCode, 200, r.body);
      return r.json() as { adopted: { index: number }[]; skipped: { index: number; category: string }[] };
    };
    const imported = async () => (await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shariah_publications WHERE owner_user_id = $1 AND import_export_id = $2", [B, file.exportId])).rows[0]!.n;

    // Two chosen items in different chunks: only those, with their own indices.
    const picked = [3, ADOPT_CHUNK + 7];
    const first = await adopt(picked.map((i) => (file.items[i] as { digest: string }).digest));
    assert.deepEqual(first.adopted.map((a) => a.index), picked);
    assert.equal(await imported(), 2);

    // Then "all": every remaining item across the three chunks; the two above are duplicates.
    const rest = await adopt("all");
    assert.equal(rest.adopted.length, bases.length - 2);
    assert.deepEqual(rest.skipped.map((s) => [s.index, s.category]), picked.map((i) => [i, "duplicate"]));
    assert.equal(await imported(), bases.length);

    // Once more: nothing.
    assert.equal((await adopt("all")).adopted.length, 0);
    assert.equal(await imported(), bases.length, "no duplicate publication across chunks");
  });
  await t.test("recheck R1: a NUL in one item makes only that item invalid; a part-way stop says what was kept, never a bare 500", async () => {
    const seedBases = async (prefix: string, n: number) => {
      const bases = Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(2, "0")}`);
      const seed = await pool.connect();
      try {
        await seed.query("BEGIN");
        for (const base of bases) await upsertMapping(seed, base);
        await seed.query("COMMIT");
      } finally { seed.release(); }
      return bases;
    };
    const fileOf = (items: unknown[]) => ({ ...doc, exportId: crypto.randomUUID(), itemCount: items.length, items });
    const imported = async (exportId: string) => (await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shariah_publications WHERE owner_user_id = $1 AND import_export_id = $2", [B, exportId])).rows[0]!.n;

    // (a) A NUL in item 28 (chunk 2): the preview marks it invalid; "all" adopts every other item.
    const nulBases = await seedBases("FXNUL", ADOPT_CHUNK + 5);
    const bad = ADOPT_CHUNK + 2;
    const nulFile = fileOf(nulBases.map((base, i) => handMadeItem({ venue: "BINANCE", base, quote: "USDT" },
      i === bad ? { reason: "LABELLED TEST FIXTURE \u0000 hidden" } : {})));
    const seen = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"), payload: nulFile });
    assert.equal(seen.statusCode, 200, seen.body);
    const flagged = (seen.json().items as (PreviewItem & { index: number })[]).find((i) => i.index === bad)!;
    assert.equal(flagged.category, "invalid");
    assert.match(flagged.reasons.join(" "), /control character \(such as NUL\)/);
    const took = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"), payload: { document: nulFile, select: "all" } });
    assert.equal(took.statusCode, 200, took.body);
    assert.equal(took.json().adopted.length, nulBases.length - 1);
    assert.equal(await imported(nulFile.exportId), nulBases.length - 1);
    const header = await app.inject({ method: "POST", url: "/api/shariah/exchange/preview", headers: as("b"),
      payload: { ...nulFile, source: { label: "Alice\u0000" } } });
    assert.equal(header.statusCode, 400, header.body);

    // (b) Any failure after a committed chunk is a 409 naming what was kept (simulated storage failure in chunk 2).
    const stopBases = await seedBases("FXSTOP", ADOPT_CHUNK + 5);
    const stopFile = fileOf(stopBases.map((base) => handMadeItem({ venue: "BINANCE", base, quote: "USDT" })));
    const client = await pool.connect();
    let evidenceInserts = 0;
    const failing = { query: (sql: string, params?: unknown[]) => {
      if (/INSERT INTO shariah_evidence/.test(sql) && ++evidenceInserts === ADOPT_CHUNK + 2) throw new Error("simulated storage failure");
      return client.query(sql, params);
    } } as unknown as PoolClient;
    try {
      await assert.rejects(adoptDecisionImport(failing, { document: stopFile, userId: B, adoptedBy: EMAILS[B]!, request: { select: "all", replace: [] } }),
        (e: unknown) => {
          assert.ok(e instanceof ShariahExchangeError);
          assert.equal(e.status, 409);
          assert.match(e.message, new RegExp(`^Adopting stopped part-way: one of them could not be stored\\. ${ADOPT_CHUNK} decisions were adopted before this and kept`));
          assert.equal((e.cause as Error).message, "simulated storage failure");
          return true;
        });
    } finally { client.release(); }
    assert.equal(await imported(stopFile.exportId), ADOPT_CHUNK, "the committed chunk is kept; the failed chunk rolled back whole");
    const rest = await app.inject({ method: "POST", url: "/api/shariah/exchange/adopt", headers: as("b"), payload: { document: stopFile, select: "all" } });
    assert.equal(rest.statusCode, 200, rest.body);
    assert.equal(rest.json().adopted.length, stopBases.length - ADOPT_CHUNK, "adopting again takes exactly the rest");
    assert.equal(await imported(stopFile.exportId), stopBases.length);
  });
});
