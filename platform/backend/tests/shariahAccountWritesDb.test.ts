/**
 * OWNER17:ACCT-B — every Shariah function is each account's OWN, for one
 * ordinary personal account type, through the REAL session gate
 * (`buildServer`, `USER_ROUTES`) against real PostgreSQL.
 *
 * Two ordinary accounts, A and B (signed up, role "user"). For every Shariah write
 * opened to ordinary accounts this proves A creates/reads/updates its own and
 * B is refused A's objects by id, by list, by import, by export, by adoption
 * and by Mode — and that each account's decisions decide only its own BUYs:
 *
 *   evidence + publications, legacy adoption, decision-file export/preview/
 *   adopt, single-file review-results preview/import, research batches
 *   (create/results/draft/approve/reject/close), snapshots, Mode, review
 *   policy (per account, migration 081), installation-wide sync/refresh still
 *   protected, per-account caps (review L3), legacy snapshots naming no one
 *   (review L4), and account deletion removing the account's own Shariah
 *   state and history (review L6, migration 082).
 *
 * FIXTURES ONLY. Every classification below is a LABELLED TEST FIXTURE
 * (example.invalid evidence), not research and not a ruling on any asset.
 * Runs in its OWN database (`<DATABASE_URL db>_acct_b_shariah`).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Pool, type PoolClient } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_acct_b_shariah`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) return "This fixture only resets a loopback test database.";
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

const FIXTURE_AT = "2026-12-10T10:00:00.000Z";
const ANSWERS = {
  project: "A synthetic fixture project.", tokenFunction: "Pays fees.", rightsExposure: "No claim.",
  coreActivities: "Operating a ledger.", prohibitedEvidence: "None found.", evidenceSufficiency: "Mostly consistent.",
};

test("OWNER17:ACCT-B: two ordinary accounts each own their Shariah work through the real gate", async (t) => {
  const skip = await prepare();
  if (skip) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${skip}`);

  const { migrate } = await import("../src/db/migrate");
  const { pool, closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { hashPassword } = await import("../src/security/session");
  const { loginLimiter } = await import("../src/security/rateLimit");
  const { upsertMapping } = await import("../src/shariah/sync");
  const { refreshCatalog } = await import("../src/shariah/catalog");
  const { evaluateShariahGate } = await import("../src/shariah/gate");
  const { deleteAccount } = await import("../src/repositories/accountDeletion");
  const { LEGACY_ACTOR } = await import("../src/api/routes/shariah");
  const { REVIEW_RESULTS_FORMAT } = await import("../src/shariah/reviewPack");
  const { TS_SHARIAH_V1 } = await import("../src/shariah/policy");
  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    adminUsername: config.adminUsername, adminPasswordHash: config.adminPasswordHash, emailFrom: config.emailFrom,
  };
  const SECRET = "acct-b-shariah-test-secret-000000000000000000";
  Object.assign(config, {
    authEnabled: true, sessionSecret: SECRET, allowSignups: true,
    adminUsername: "owner", adminPasswordHash: hashPassword("owner password"), emailFrom: "",
  });
  t.after(() => Object.assign(config, previous));
  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  const cookieOf = (res: { headers: Record<string, unknown> }) => {
    const found = [res.headers["set-cookie"]].flat().filter(Boolean)
      .map((c) => /^srtrend_session=([^;]+)/.exec(String(c))?.[1]).find(Boolean);
    return found ? `srtrend_session=${found}` : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({
      method: method as "GET", url,
      headers: { ...(cookie ? { cookie } : {}), ...headers },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  };
  interface Account { email: string; cookie: string; id: string }
  const signUp = async (name: string): Promise<Account> => {
    const email = `${name}@example.test`;
    const res = await call(null, "POST", "/api/auth/signup", { email, password: "correct horse battery", displayName: name });
    assert.equal(res.statusCode, 201, res.body);
    const user = (res.json() as { user: { id: string; role: string } }).user;
    assert.equal(user.role, "user", "an ordinary personal account");
    return { email, cookie: cookieOf(res)!, id: user.id };
  };
  const A = await signUp("alice");
  const B = await signUp("bob");

  // ── Registry + catalogue fixtures (installation-wide, nobody's decision) ──
  const ids: Record<string, string> = {};
  const client = await pool.connect() as PoolClient;
  try {
    await client.query("BEGIN");
    for (const b of ["BTC", "ETH", "XRP"]) {
      await upsertMapping(client, b);
      ids[b] = String((await client.query("SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = $1", [b])).rows[0]!.asset_id);
    }
    await refreshCatalog(client, ["BTC", "ETH", "XRP", "SYNA", "SYNB"].map((b) =>
      ({ symbol: `${b}USDT`, baseAsset: b, quoteAsset: "USDT", status: "TRADING" })));
    await client.query("COMMIT");
  } finally { client.release(); }
  // One legacy (pre-074, installation-wide) ELIGIBLE decision for ETH. LABELLED FIXTURE.
  const legacyEvidence = String((await query<{ id: string }>(
    `INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at)
     VALUES ($1, 'https://example.invalid/legacy', 'Synthetic legacy fixture', 'Test fixture', $2) RETURNING id`,
    [ids.ETH, FIXTURE_AT])).rows[0]!.id);
  const legacyPublication = String((await query<{ publication_id: string }>(
    `INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at, published_by, source,
       base_asset_at_publication)
     VALUES ($1, 'TS_SHARIAH_V1', 'ELIGIBLE', 'LABELLED TEST FIXTURE — legacy, not research.', $2, 'owner@example.test', 'manual', 'ETH')
     RETURNING publication_id`, [ids.ETH, FIXTURE_AT])).rows[0]!.publication_id);
  await query("INSERT INTO shariah_publication_evidence (publication_id, evidence_id) VALUES ($1, $2)", [legacyPublication, legacyEvidence]);
  await query(`UPDATE shariah_records SET classification = 'ELIGIBLE', lifecycle = 'SCREENED', reason = 'legacy',
    reviewed_at = $2, published_at = now(), current_publication_id = $3 WHERE asset_id = $1`, [ids.ETH, FIXTURE_AT, legacyPublication]);
  await query(`INSERT INTO shariah_mode_changes (from_mode, to_mode, changed_by, bot_floor_pushed, policy_version)
    VALUES ('off', 'enforce', 'owner@example.test', false, 'TS_SHARIAH_V1')`);

  const buy = (who: Account, base: string) => evaluateShariahGate({ symbol: `${base}USDT`, side: "BUY", userId: who.id });
  const recordOf = async (who: Account, assetId: string) => (await query<{ classification: string; lifecycle: string }>(
    "SELECT classification, lifecycle FROM shariah_account_records WHERE user_id = $1 AND asset_id = $2", [who.id, assetId])).rows[0] ?? null;
  const publicationsOf = async (who: Account) => (await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM shariah_publications WHERE owner_user_id = $1", [who.id])).rows[0]!.n;

  await t.test("Mode: each ordinary account turns its OWN Mode on; the other's is unchanged; histories are separate", async () => {
    const on = await call(A.cookie, "PUT", "/api/shariah/mode", { mode: "enforce" });
    assert.equal(on.statusCode, 200, on.body);
    assert.equal(on.json().mode, "enforce");
    assert.equal((await call(A.cookie, "GET", "/api/shariah/mode")).json().mode, "enforce");
    assert.equal((await call(B.cookie, "GET", "/api/shariah/mode")).json().mode, "off", "A's Mode never moves B's");
    assert.equal((await call(B.cookie, "PUT", "/api/shariah/mode", { mode: "enforce" })).statusCode, 200);
    const aHistory = (await call(A.cookie, "GET", "/api/shariah/mode/history")).json().changes;
    // The account's own change names the account (no role-based masking); the shared legacy row names no one.
    assert.deepEqual(aHistory.map((c: { scope: string; toMode: string; changedBy: string }) => [c.scope, c.toMode, c.changedBy]),
      [["account", "enforce", A.email], ["legacy", "enforce", LEGACY_ACTOR]]);
    const bHistory = (await call(B.cookie, "GET", "/api/shariah/mode/history")).json().changes;
    assert.deepEqual(bHistory.map((c: { changedBy: string }) => c.changedBy), [B.email, LEGACY_ACTOR], "B never sees A's change");
  });

  let aEvidence = "";
  let aPublication = "";
  await t.test("evidence + publication: A decides for A only; B cannot read or cite A's evidence", async () => {
    const evidence = await call(A.cookie, "POST", `/api/shariah/assets/${ids.BTC}/evidence`,
      { url: "https://example.invalid/a", title: "A's synthetic fixture", retrievedAt: FIXTURE_AT });
    assert.equal(evidence.statusCode, 201, evidence.body);
    aEvidence = String(evidence.json().id);
    const published = await call(A.cookie, "POST", `/api/shariah/assets/${ids.BTC}/publications`,
      { classification: "ELIGIBLE", reason: "LABELLED TEST FIXTURE — not research.", evidenceIds: [aEvidence], reviewedAt: FIXTURE_AT });
    assert.equal(published.statusCode, 201, published.body);
    aPublication = String(published.json().publicationId);
    assert.equal(published.json().publishedBy, A.email);
    assert.equal((await buy(A, "BTC")).allowed, true, "A's own ELIGIBLE clears A's BUY");
    assert.equal((await buy(B, "BTC")).allowed, false, "A's decision is never B's");

    const bView = (await call(B.cookie, "GET", `/api/shariah/assets/${ids.BTC}`)).json();
    assert.equal(bView.asset.effectiveStatus, "REVIEW");
    assert.deepEqual(bView.evidence, []);
    assert.deepEqual(bView.publications, []);
    const borrowed = await call(B.cookie, "POST", `/api/shariah/assets/${ids.BTC}/publications`,
      { classification: "ELIGIBLE", reason: "x", evidenceIds: [aEvidence], reviewedAt: FIXTURE_AT });
    assert.equal(borrowed.statusCode, 400);
    assert.match(borrowed.json().error, /evidence not found/);
    assert.equal(await recordOf(B, ids.BTC!), null, "B wrote nothing");
    const aView = (await call(A.cookie, "GET", `/api/shariah/assets/${ids.BTC}`)).json();
    assert.deepEqual(aView.publications.map((p: { publishedBy: string }) => p.publishedBy), [A.email]);
  });

  await t.test("legacy adoption: B adopts the shared legacy ETH decision into B only; the legacy row is untouched", async () => {
    const before = JSON.stringify((await query("SELECT * FROM shariah_publications WHERE owner_user_id IS NULL")).rows);
    const adopted = await call(B.cookie, "POST", "/api/shariah/legacy/adopt", { assetIds: [ids.ETH] });
    assert.equal(adopted.statusCode, 200, adopted.body);
    assert.equal(adopted.json().adopted[0].adoptedFromPublicationId, legacyPublication);
    assert.equal((await buy(B, "ETH")).allowed, true);
    assert.equal((await buy(A, "ETH")).allowed, false, "B's adoption is never A's decision");
    assert.equal(await recordOf(A, ids.ETH!), null);
    assert.equal(JSON.stringify((await query("SELECT * FROM shariah_publications WHERE owner_user_id IS NULL")).rows), before);
    // The shared legacy row names no person to any account.
    const aSees = (await call(A.cookie, "GET", `/api/shariah/assets/${ids.ETH}`)).json();
    assert.deepEqual(aSees.publications.map((p: { scope: string; publishedBy: string }) => [p.scope, p.publishedBy]),
      [["legacy", LEGACY_ACTOR]]);
    assert.equal((await call(A.cookie, "GET", "/api/shariah/universe")).json().counts.legacyAdoptable, 1, "still A's to adopt or not");
  });

  await t.test("decision files: A exports only A's; B previews and adopts into B only; A's records never change", async () => {
    // Before B decides anything of its own, B has nothing to export (it cannot export A's).
    const exported = await call(A.cookie, "GET", "/api/shariah/exchange/export?all=true");
    assert.equal(exported.statusCode, 200, exported.body);
    const doc = exported.json();
    assert.deepEqual(doc.items.map((i: { listing: { base: string } }) => i.listing.base), ["BTC"], "only A's own decision");
    assert.ok(!JSON.stringify(doc).includes(A.email) && !JSON.stringify(doc).includes(A.id), "no account identity in the file");
    const bList = (await call(B.cookie, "GET", "/api/shariah/exchange/decisions")).json().decisions;
    assert.deepEqual(bList.map((d: { baseAsset?: string; listing?: { base: string } }) => d.listing?.base ?? d.baseAsset), ["ETH"]);

    const aPubs = await publicationsOf(A);
    const look = await call(B.cookie, "POST", "/api/shariah/exchange/preview", doc);
    assert.equal(look.statusCode, 200, look.body);
    const take = await call(B.cookie, "POST", "/api/shariah/exchange/adopt", { document: doc, select: "all" });
    assert.equal(take.statusCode, 200, take.body);
    assert.equal((await recordOf(B, ids.BTC!))?.classification, "ELIGIBLE");
    assert.equal((await buy(B, "BTC")).allowed, true, "B's own adoption clears B's BUY");
    assert.equal(await publicationsOf(A), aPubs, "adopting never writes the exporter's records");
    const bPub = (await query<{ published_by: string; source: string }>(
      "SELECT published_by, import_export_id FROM shariah_publications WHERE owner_user_id = $1 AND asset_id = $2", [B.id, ids.BTC])).rows[0]!;
    assert.equal(bPub.published_by, B.email, "the receiving account's adoption is recorded as its own act");
  });

  await t.test("single-file review results: B's import decides for B only, and A's receipt is not B's", async () => {
    const document = {
      format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1,
      researchCompletedAt: "2026-12-01T12:00:00.000Z", packGeneratedAt: "2026-12-01T08:00:00.000Z",
      results: [{
        assetId: ids.XRP, baseAsset: "XRP", policyVersion: TS_SHARIAH_V1, classification: "ELIGIBLE", answers: ANSWERS,
        reason: "LABELLED TEST FIXTURE — not research.", prohibitedCategories: [],
        evidence: [{ url: "https://example.invalid/xrp", title: "Synthetic", publisher: "Fixture",
          retrievedAt: "2026-12-01T10:00:00.000Z", note: "LABELLED TEST FIXTURE" }],
        unresolvedUncertainties: [],
      }],
    };
    const aPreview = await call(A.cookie, "POST", "/api/shariah/review-results/preview", document);
    assert.equal(aPreview.statusCode, 200, aPreview.body);
    const stolen = await call(B.cookie, "POST", "/api/shariah/review-results/import", document,
      { "x-shariah-review-receipt": aPreview.json().reviewReceipt });
    assert.equal(stolen.statusCode, 409, "a receipt is bound to the account that checked the file");
    const bPreview = await call(B.cookie, "POST", "/api/shariah/review-results/preview", document);
    assert.equal(bPreview.statusCode, 200, bPreview.body);
    const imported = await call(B.cookie, "POST", "/api/shariah/review-results/import", document,
      { "x-shariah-review-receipt": bPreview.json().reviewReceipt });
    assert.equal(imported.statusCode, 201, imported.body);
    assert.equal((await recordOf(B, ids.XRP!))?.classification, "ELIGIBLE");
    assert.equal(await recordOf(A, ids.XRP!), null, "B's import never decides for A");
    assert.equal((await buy(A, "XRP")).allowed, false);
  });

  await t.test("research batches: A's batch is A's — B is refused it by id, list, results, approve, reject and close", async () => {
    const created = await call(A.cookie, "POST", "/api/shariah/research-batches", { baseAssets: ["SYNA"], fileCount: 1 });
    assert.equal(created.statusCode, 201, created.body);
    const batchId = created.json().batchId as string;
    const file = JSON.parse((await call(A.cookie, "GET", `/api/shariah/research-batches/${batchId}/files/1`)).body) as {
      batchId: string; fileId: string; assets: Array<{ assetId: string; baseAsset: string }> };
    const results = {
      format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1, batchId: file.batchId, fileId: file.fileId,
      researchCompletedAt: "2026-12-01T12:00:00.000Z",
      results: file.assets.map((a) => ({ assetId: a.assetId, baseAsset: a.baseAsset, policyVersion: TS_SHARIAH_V1,
        classification: "REVIEW", answers: ANSWERS, reason: "LABELLED TEST FIXTURE — sources do not establish the function.",
        prohibitedCategories: [], evidence: [], unresolvedUncertainties: ["Token function not documented"] })),
    };
    const synaId = file.assets[0]!.assetId;

    // B: nothing to list, and every read or write by id answers exactly like a missing batch.
    assert.deepEqual((await call(B.cookie, "GET", "/api/shariah/research-batches")).json().batches, []);
    for (const url of ["", "/draft", "/files/1", "/download"]) {
      assert.equal((await call(B.cookie, "GET", `/api/shariah/research-batches/${batchId}${url}`)).statusCode, 404, url);
    }
    for (const [action, body] of [["results", { document: results }], ["approve", { revision: "0".repeat(64) }],
      ["reject", { revision: "0".repeat(64), assetIds: [synaId], note: "x" }], ["close", {}]] as const) {
      const res = await call(B.cookie, "POST", `/api/shariah/research-batches/${batchId}/${action}`, body);
      assert.equal(res.statusCode, 404, `B ${action}: ${res.body}`);
    }
    assert.ok((await call(B.cookie, "GET", "/api/shariah/catalog")).json().assets
      .every((a: { openBatch: unknown }) => a.openBatch === null), "no batch of A's shows in B's catalogue");

    // A: return the file, review the draft, approve — A's decision, A's history.
    const upload = await call(A.cookie, "POST", `/api/shariah/research-batches/${batchId}/results`, { fileName: "f1.json", document: results });
    assert.equal(upload.statusCode, 200, upload.body);
    const { revision } = (await call(A.cookie, "GET", `/api/shariah/research-batches/${batchId}/draft`)).json();
    const approved = await call(A.cookie, "POST", `/api/shariah/research-batches/${batchId}/approve`, { revision });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.deepEqual(await recordOf(A, synaId), { classification: "REVIEW", lifecycle: "SCREENED" });
    assert.equal(await recordOf(B, synaId), null);
    const aDecisions = (await call(A.cookie, "GET", "/api/shariah/research-decisions")).json().decisions;
    assert.deepEqual(aDecisions.map((d: { decidedBy: string; decision: string }) => [d.decision, d.decidedBy]), [["approved", A.email]]);
    assert.deepEqual((await call(B.cookie, "GET", "/api/shariah/research-decisions")).json().decisions, []);
    const aBatches = (await call(A.cookie, "GET", "/api/shariah/research-batches")).json().batches;
    assert.equal(aBatches[0].createdBy, A.email, "the account's own batch names the account (no masking)");
  });

  await t.test("snapshots: A freezes A's decisions; B cannot read it by id or as latest", async () => {
    const snap = await call(A.cookie, "POST", "/api/shariah/snapshots");
    assert.equal(snap.statusCode, 201, snap.body);
    assert.equal(snap.json().entries.find((e: { assetId: string }) => e.assetId === ids.BTC).publicationId, aPublication);
    assert.equal((await call(B.cookie, "GET", `/api/shariah/snapshots/${snap.json().snapshotId}`)).statusCode, 404);
    assert.equal((await call(B.cookie, "GET", "/api/shariah/snapshots/latest")).statusCode, 404);
    assert.deepEqual((await call(B.cookie, "GET", "/api/shariah/snapshots")).json().snapshots, []);
  });

  await t.test("review L4: a legacy snapshot names no person to any account, like a legacy publication", async () => {
    const legacy = String((await query<{ snapshot_id: string }>(
      `INSERT INTO shariah_universe_snapshots (policy_version, content_hash, entry_count, created_by)
       VALUES ('TS_SHARIAH_V1', repeat('a', 64), 0, 'owner@example.test') RETURNING snapshot_id`)).rows[0]!.snapshot_id);
    for (const who of [A, B]) {
      const listed = (await call(who.cookie, "GET", "/api/shariah/snapshots")).json().snapshots
        .find((x: { snapshotId: string }) => String(x.snapshotId) === legacy);
      assert.equal(listed.createdBy, LEGACY_ACTOR);
      const byId = await call(who.cookie, "GET", `/api/shariah/snapshots/${legacy}`);
      assert.equal(byId.statusCode, 200, byId.body);
      assert.equal(byId.json().createdBy, LEGACY_ACTOR);
      assert.doesNotMatch(byId.body, /owner@example\.test/);
    }
    const own = (await call(A.cookie, "GET", "/api/shariah/snapshots/latest")).json();
    assert.equal(own.createdBy, A.email, "the account's own snapshot names the account");
  });

  await t.test("review policy is per account: A's change is A's; B keeps the starting value; the installation value is frozen", async () => {
    const start = (await query<{ d: number | null }>("SELECT review_max_age_days AS d FROM shariah_review_policy")).rows[0]!.d;
    assert.equal(start, 365, "migration 043's installation value");
    assert.deepEqual((await call(B.cookie, "GET", "/api/shariah/review-policy")).json(), { reviewMaxAgeDays: 365 });
    const set = await call(A.cookie, "PUT", "/api/shariah/review-policy", { reviewMaxAgeDays: 30 });
    assert.equal(set.statusCode, 200, set.body);
    assert.deepEqual((await call(A.cookie, "GET", "/api/shariah/review-policy")).json(), { reviewMaxAgeDays: 30 });
    assert.deepEqual((await call(B.cookie, "GET", "/api/shariah/review-policy")).json(), { reviewMaxAgeDays: 365 }, "A never moves B's");
    assert.equal((await call(A.cookie, "GET", "/api/shariah/universe")).json().reviewPolicy.reviewMaxAgeDays, 30);
    assert.equal((await call(B.cookie, "GET", "/api/shariah/universe")).json().reviewPolicy.reviewMaxAgeDays, 365);
    // Off is a choice of its own, kept as null (not "fall back to the installation value").
    assert.equal((await call(B.cookie, "PUT", "/api/shariah/review-policy", { reviewMaxAgeDays: null })).statusCode, 200);
    assert.deepEqual((await call(B.cookie, "GET", "/api/shariah/review-policy")).json(), { reviewMaxAgeDays: null });
    assert.deepEqual((await call(A.cookie, "GET", "/api/shariah/review-policy")).json(), { reviewMaxAgeDays: 30 });
    assert.equal((await query<{ d: number | null }>("SELECT review_max_age_days AS d FROM shariah_review_policy")).rows[0]!.d, 365,
      "no account writes the installation value");
    assert.equal((await call(A.cookie, "PUT", "/api/shariah/review-policy", { reviewMaxAgeDays: 0 })).statusCode, 400);
  });

  await t.test("migration 081 seeds every existing account from the installation value, is idempotent, and keeps own choices", async () => {
    const sql = fs.readFileSync(path.join(__dirname, "..", "src", "db", "migrations", "081_shariah_account_review_policy.sql"), "utf8");
    await query("UPDATE shariah_review_policy SET review_max_age_days = 200");
    const late = "66666666-6666-4666-8666-666666666666";
    await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, 'late@example.test', '', 'user')", [late]);
    await query(sql);
    await query(sql);
    const rows = Object.fromEntries((await query<{ user_id: string; d: number | null }>(
      "SELECT user_id, review_max_age_days AS d FROM shariah_account_review_policies")).rows.map((r) => [r.user_id, r.d]));
    assert.equal(rows[late], 200, "an account without its own value starts from the installation value");
    assert.equal(rows[A.id], 30, "an account's own choice is kept");
    assert.equal(rows[B.id], null, "an account's own 'off' is kept");
    await query("UPDATE shariah_review_policy SET review_max_age_days = 365");
  });

  await t.test("installation-wide Shariah actions stay protected from every ordinary account", async () => {
    for (const url of ["/api/shariah/universe/sync", "/api/shariah/catalog/refresh"]) {
      const res = await call(A.cookie, "POST", url, {});
      assert.equal(res.statusCode, 403, `${url}: ${res.body}`);
    }
    // (The operator capability reaching them is shariahResearchDb's; calling them here would read a real exchange.)
  });

  await t.test("review L3: each account's own Shariah writes are bounded, with a plain refusal; the other account is unaffected", async () => {
    const { MAX_EVIDENCE_PER_ACCOUNT, MAX_SNAPSHOTS_PER_ACCOUNT_PER_DAY } = await import("../src/api/routes/shariah");
    const { MAX_OPEN_BATCHES_PER_ACCOUNT } = await import("../src/shariah/researchBatch");
    // B's own (real) work first, under every cap: one batch and one snapshot (deletion below removes them).
    assert.equal((await call(B.cookie, "POST", "/api/shariah/research-batches", { baseAssets: ["SYNB"], fileCount: 1 })).statusCode, 201);
    assert.equal((await call(B.cookie, "POST", "/api/shariah/snapshots")).statusCode, 201);
    // Fill A to each cap with LABELLED FIXTURE rows.
    const have = (await query<{ n: number }>("SELECT count(*)::int AS n FROM shariah_evidence WHERE created_by_user = $1", [A.id])).rows[0]!.n;
    await query(`INSERT INTO shariah_evidence (asset_id, title, publisher, created_by_user)
      SELECT $1, 'Synthetic cap fixture', 'Test fixture', $2 FROM generate_series(1, $3::int)`,
    [ids.XRP, A.id, MAX_EVIDENCE_PER_ACCOUNT - have]);
    const evidence = await call(A.cookie, "POST", `/api/shariah/assets/${ids.XRP}/evidence`, { title: "one more" });
    assert.equal(evidence.statusCode, 409, evidence.body);
    assert.match(evidence.json().error, new RegExp(`already has ${MAX_EVIDENCE_PER_ACCOUNT} evidence notes`));
    assert.equal((await call(B.cookie, "POST", `/api/shariah/assets/${ids.XRP}/evidence`, { title: "B's own" })).statusCode, 201);

    // Recheck N2: the cap also holds where evidence arrives in bulk — a review-results import and a
    // decision-file adopt — refused before anything is stored.
    const aEvidence = async () => (await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shariah_evidence WHERE created_by_user = $1", [A.id])).rows[0]!.n;
    const aPublications = await publicationsOf(A);
    const reviewDoc = {
      format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1,
      researchCompletedAt: "2026-12-01T12:00:00.000Z", packGeneratedAt: "2026-12-01T08:00:00.000Z",
      results: [{
        assetId: ids.XRP, baseAsset: "XRP", policyVersion: TS_SHARIAH_V1, classification: "ELIGIBLE", answers: ANSWERS,
        reason: "LABELLED TEST FIXTURE — not research.", prohibitedCategories: [],
        evidence: [{ url: "https://example.invalid/xrp-cap", title: "Synthetic", publisher: "Fixture",
          retrievedAt: "2026-12-01T10:00:00.000Z", note: "LABELLED TEST FIXTURE" }],
        unresolvedUncertainties: [],
      }],
    };
    const capPreview = await call(A.cookie, "POST", "/api/shariah/review-results/preview", reviewDoc);
    assert.equal(capPreview.statusCode, 200, capPreview.body);
    const capImport = await call(A.cookie, "POST", "/api/shariah/review-results/import", reviewDoc,
      { "x-shariah-review-receipt": capPreview.json().reviewReceipt });
    assert.equal(capImport.statusCode, 400, capImport.body);
    assert.match(capImport.json().error, new RegExp(`at most ${MAX_EVIDENCE_PER_ACCOUNT}\\. These notes and their decisions were not stored`));
    const bFile = (await call(B.cookie, "GET", "/api/shariah/exchange/export?all=true")).json();
    assert.ok(bFile.items.some((i: { evidence: unknown[] }) => i.evidence.length > 0), "B's file carries evidence");
    const capAdopt = await call(A.cookie, "POST", "/api/shariah/exchange/adopt", { document: bFile, select: "all" });
    assert.equal(capAdopt.statusCode, 409, capAdopt.body);
    assert.match(capAdopt.json().error, new RegExp(`at most ${MAX_EVIDENCE_PER_ACCOUNT}\\. These notes and their decisions were not stored`));
    assert.equal(await aEvidence(), MAX_EVIDENCE_PER_ACCOUNT, "no evidence stored past the cap");
    assert.equal(await publicationsOf(A), aPublications, "no decision published by a refused import or adopt");
    assert.equal(await recordOf(A, ids.XRP!), null);

    const snaps = (await query<{ n: number }>("SELECT count(*)::int AS n FROM shariah_universe_snapshots WHERE owner_user_id = $1", [A.id])).rows[0]!.n;
    await query(`INSERT INTO shariah_universe_snapshots (policy_version, content_hash, entry_count, created_by, owner_user_id)
      SELECT 'TS_SHARIAH_V1', repeat('0', 64), 0, 'fixture', $1 FROM generate_series(1, $2::int)`,
    [A.id, MAX_SNAPSHOTS_PER_ACCOUNT_PER_DAY - snaps]);
    const snapshot = await call(A.cookie, "POST", "/api/shariah/snapshots");
    assert.equal(snapshot.statusCode, 429, snapshot.body);
    assert.match(snapshot.json().error, /in the last 24 hours/);
    assert.equal((await call(B.cookie, "POST", "/api/shariah/snapshots")).statusCode, 201);

    const open = (await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shariah_research_batches WHERE created_by_user = $1 AND status = 'open'", [A.id])).rows[0]!.n;
    await query(`INSERT INTO shariah_research_batches (batch_id, created_by_user, created_by, venue, policy_version, asset_count, file_count)
      SELECT 'SB-2000-01-01-' || lpad(g::text, 2, '0'), $1, 'fixture', 'binance', 'TS_SHARIAH_V1', 1, 1 FROM generate_series(1, $2::int) g`,
    [A.id, MAX_OPEN_BATCHES_PER_ACCOUNT - open]);
    const batch = await call(A.cookie, "POST", "/api/shariah/research-batches", { baseAssets: ["XRP"], fileCount: 1 });
    assert.equal(batch.statusCode, 409, batch.body);
    assert.match(batch.json().error, new RegExp(`already has ${MAX_OPEN_BATCHES_PER_ACCOUNT} open research batches. Finish or close one first`));
    assert.equal((await call(B.cookie, "POST", "/api/shariah/research-batches", { baseAssets: ["XRP"], fileCount: 1 })).statusCode, 201,
      "A's cap is A's");
  });

  await t.test("review L6: account deletion removes B's Shariah state AND B's own history, like its other personal work; A and legacy are untouched", async () => {
    const own = (who: Account) => query<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM shariah_publications WHERE owner_user_id = $1) AS publications,
              (SELECT count(*)::int FROM shariah_publication_evidence pe JOIN shariah_publications p USING (publication_id)
                 WHERE p.owner_user_id = $1) AS cited,
              (SELECT count(*)::int FROM shariah_evidence WHERE created_by_user = $1) AS evidence,
              (SELECT count(*)::int FROM shariah_universe_snapshots WHERE owner_user_id = $1) AS snapshots,
              (SELECT count(*)::int FROM shariah_research_batches WHERE created_by_user = $1::text) AS batches,
              (SELECT count(*)::int FROM shariah_research_batch_files f JOIN shariah_research_batches b USING (batch_id)
                 WHERE b.created_by_user = $1::text) AS files,
              (SELECT count(*)::int FROM shariah_mode_changes WHERE user_id = $1) AS modes`, [who.id]).then((r) => r.rows[0]!);
    const shared = async () => JSON.stringify((await query(
      `SELECT (SELECT json_agg(p ORDER BY publication_id) FROM shariah_publications p WHERE owner_user_id IS NULL) AS pubs,
              (SELECT count(*) FROM shariah_evidence WHERE created_by_user IS NULL) AS evidence,
              (SELECT count(*) FROM shariah_mode_changes WHERE user_id IS NULL) AS modes`)).rows[0]);
    const current = (who: Account) => query(
      `SELECT (SELECT json_agg(r ORDER BY asset_id) FROM shariah_account_records r WHERE user_id = $1) AS records,
              (SELECT mode FROM shariah_account_modes WHERE user_id = $1) AS mode,
              (SELECT review_max_age_days FROM shariah_account_review_policies WHERE user_id = $1) AS policy`, [who.id])
      .then((r) => JSON.stringify(r.rows[0]));
    const bBefore = await own(B);
    for (const k of ["publications", "cited", "evidence", "snapshots", "batches", "files", "modes"]) assert.ok(bBefore[k]! > 0, `B has ${k}`);
    const aBefore = { own: JSON.stringify(await own(A)), current: await current(A) };
    const sharedBefore = await shared();

    assert.equal(await deleteAccount(B.id), "deleted");
    for (const table of ["shariah_account_records", "shariah_account_modes", "shariah_account_review_policies"]) {
      assert.equal((await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [B.id])).rows[0]!.n, 0, table);
    }
    assert.deepEqual(await own(B), { publications: 0, cited: 0, evidence: 0, snapshots: 0, batches: 0, files: 0, modes: 0 });
    assert.equal(JSON.stringify(await own(A)), aBefore.own, "A's history is untouched");
    assert.equal(await current(A), aBefore.current, "A's current state is untouched");
    assert.equal(await shared(), sharedBefore, "the shared legacy history is untouched");
    assert.equal((await buy(A, "BTC")).allowed, true);

    // The append-only guard is still absolute outside that deleting transaction: no account's history
    // (A's, or the ownerless legacy) can be deleted or changed, even naming a deleted account.
    for (const sql of [
      "DELETE FROM shariah_publications WHERE owner_user_id = $1",
      "DELETE FROM shariah_publications WHERE owner_user_id IS NULL AND $1::uuid IS NOT NULL",
      "UPDATE shariah_publications SET reason = 'x' WHERE owner_user_id = $1",
    ]) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('shariah.erasing_account', $1, true)", [B.id]);
        await assert.rejects(c.query(sql, [A.id]), /append-only violation/, sql);
      } finally { await c.query("ROLLBACK"); c.release(); }
    }
  });

});
