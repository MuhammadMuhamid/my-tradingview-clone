/**
 * SHARIAH-01 end to end against real PostgreSQL: refresh the full catalog,
 * export a batch, import returned files in any order into a server-side draft,
 * and approve through the existing publication path.
 *
 * Bounded like shariahUniverseDb: it drops and recreates the configured test
 * database, applies the real migration set (including 062), uses SYNTHETIC
 * tickers only, and makes no network call — the exchange directory is
 * injected. Run with DATABASE_URL pointing at an isolated test database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool, type PoolClient } from "pg";
import { config } from "../src/config";
import { LEGACY_ACTOR, shariahRoutes } from "../src/api/routes/shariah";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { TS_SHARIAH_V1 } from "../src/shariah/policy";
import { REVIEW_RESULTS_FORMAT } from "../src/shariah/reviewPack";
import { sha256 } from "../src/shariah/researchBatch";
import { evaluateShariahGate } from "../src/shariah/gate";
import { createShariahUniverseSnapshot } from "../src/shariah/snapshot";
import { upsertMapping, type BinanceSpotSymbolMeta } from "../src/shariah/sync";
import { publishShariahDecisionWithin } from "../src/shariah/publication";
import type { RequestUser } from "../src/security/requestUser";

/** OWNER17 SH-01 B1: the acting account every gate intent names (the built-in admin the fixtures publish as). */
const GATE_ACCOUNT = "00000000-0000-4000-8000-000000000001";

const ADMIN = "00000000-0000-4000-8000-000000000001";
const ADMIN2 = "44444444-4444-4444-8444-444444444444";
const USER = "22222222-2222-4222-8222-222222222222";
const USERS: Record<string, RequestUser> = {
  admin: { id: ADMIN, role: "admin", sessionVersion: 1 },
  admin2: { id: ADMIN2, role: "admin", sessionVersion: 1 },
  user: { id: USER, role: "user", sessionVersion: 1 },
};
const EMAILS: Record<string, string> = { [ADMIN]: "owner@example.test", [ADMIN2]: "second@example.test", [USER]: "user@example.test" };

function maintenanceUrl(): string {
  const url = new URL(config.databaseUrl);
  url.pathname = "/postgres";
  return url.toString();
}

async function prepareDatabase(): Promise<string | null> {
  const url = new URL(config.databaseUrl);
  const target = url.pathname.slice(1);
  if (!target) return "DATABASE_URL names no database";
  // This fixture drops and recreates the database it is given: loopback only.
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    return "This fixture only resets a loopback test database.";
  }
  const admin = new Pool({ connectionString: maintenanceUrl(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
  } catch (error) {
    return `no local PostgreSQL on ${maintenanceUrl()} (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
  await migrate();
  return null;
}

const ticker = (i: number): string => `SYN${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`;
/** 110 synthetic listings. Only 2 of them are tracked on the chart. */
const LISTED = Array.from({ length: 110 }, (_, i) => ticker(i));
const meta = (base: string, over: Partial<BinanceSpotSymbolMeta> = {}): BinanceSpotSymbolMeta =>
  ({ symbol: `${base}USDT`, baseAsset: base, quoteAsset: "USDT", status: "TRADING", ...over });

let directory: BinanceSpotSymbolMeta[] = [];
let directoryFails = false;

async function appFor(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = typeof who === "string" ? USERS[who] ?? null : null;
  });
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    exchangeSymbols: async () => {
      if (directoryFails) throw new Error("getaddrinfo ENOTFOUND api.binance.com");
      return directory;
    },
    operatorAccount: async (id: string) => ({ email: EMAILS[id] ?? null }),
  });
  return app;
}

function answers() {
  return {
    project: "A synthetic fixture project.", tokenFunction: "Unknown from the cited sources.",
    rightsExposure: "Unknown.", coreActivities: "Unknown.", prohibitedEvidence: "None found.",
    evidenceSufficiency: "Insufficient.",
  };
}

type PackFile = { batchId: string; fileId: string; assets: Array<{ assetId: string; baseAsset: string }> };

/** A complete, valid return for one exported file: REVIEW for every asset. */
function resultsFor(file: PackFile, over: Record<string, unknown> = {}, results?: unknown[]) {
  return {
    format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1,
    batchId: file.batchId, fileId: file.fileId,
    researchCompletedAt: "2026-12-01T12:00:00.000Z",
    results: results ?? file.assets.map((a) => ({
      assetId: a.assetId, baseAsset: a.baseAsset, policyVersion: TS_SHARIAH_V1, classification: "REVIEW",
      answers: answers(), reason: "The cited sources do not establish the token's function.",
      prohibitedCategories: [], evidence: [], unresolvedUncertainties: ["Token function not documented"],
    })),
    ...over,
  };
}

test("SHARIAH-01: catalog, batch export, multi-file draft import and approval on real PostgreSQL", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });

  const app = await appFor();
  t.after(() => app.close());
  const as = (who: string) => ({ "x-test-user": who });

  // Two pairs tracked on the chart; the other 108 listings are not.
  for (const base of [LISTED[0]!, LISTED[1]!]) {
    await query("INSERT INTO symbols (symbol, base_asset, quote_asset) VALUES ($1, $2, 'USDT')", [`${base}USDT`, base]);
  }

  await t.test("empty state before any refresh, then a visible refresh error that changes nothing", async () => {
    const empty = await app.inject({ method: "GET", url: "/api/shariah/catalog", headers: as("admin") });
    assert.equal(empty.statusCode, 200, empty.body);
    assert.deepEqual(empty.json().assets, []);
    assert.equal(empty.json().lastRefreshedAt, null);
    assert.equal(empty.json().venues[0].label, "Binance — Spot, USDT pairs");

    directoryFails = true;
    const failed = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as("admin") });
    directoryFails = false;
    assert.equal(failed.statusCode, 502);
    assert.match(failed.json().error, /Binance could not be reached, so the list was not changed/);

    directory = [meta("NOPE", { quoteAsset: "BTC", symbol: "NOPEBTC" })];
    const nothing = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as("admin") });
    assert.equal(nothing.statusCode, 502);
    assert.match(nothing.json().error, /no trading USDT pairs/);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_venue_listings")).rows[0]!.n, 0);
  });

  await t.test("refresh stores every trading USDT listing, independent of tracked chart symbols", async () => {
    directory = [
      ...LISTED.map((b) => meta(b)),
      meta("SYNHALT", { status: "BREAK" }),
      meta(LISTED[0]!, { symbol: `${LISTED[0]}BTC`, quoteAsset: "BTC" }),
    ];
    const refreshed = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as("admin") });
    assert.equal(refreshed.statusCode, 200, refreshed.body);
    assert.equal(refreshed.json().catalog.listed, 110);
    assert.equal(refreshed.json().catalog.added.length, 110);
    // The registry sync ran on the same answer, and still only admits tracked pairs.
    assert.deepEqual(refreshed.json().registry.created.sort(), [LISTED[0], LISTED[1]].sort());

    const catalog = (await app.inject({ method: "GET", url: "/api/shariah/catalog", headers: as("admin") })).json();
    assert.equal(catalog.assets.length, 110);
    assert.ok(catalog.lastRefreshedAt);
    const row = catalog.assets.find((a: { baseAsset: string }) => a.baseAsset === LISTED[50]);
    assert.deepEqual(
      { listed: row.listed, assetId: row.assetId, tracked: row.tracked, openBatch: row.openBatch },
      { listed: true, assetId: null, tracked: false, openBatch: null });
    assert.equal(catalog.assets.filter((a: { tracked: boolean }) => a.tracked).length, 2);
    // Catalog entries are not registry entries.
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_asset_binance_mappings")).rows[0]!.n, 2);
  });

  let batchId = "";
  const files: PackFile[] = [];
  const firstHundred = LISTED.slice(0, 100);

  await t.test("100 selected assets export as 4 files of 25 with a stable batch id", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: [...firstHundred].reverse(), fileCount: 4 },
    });
    assert.equal(created.statusCode, 201, created.body);
    const body = created.json();
    assert.match(body.batchId, /^SB-\d{4}-\d{2}-\d{2}-01$/);
    assert.deepEqual(body.files.map((f: { assetCount: number }) => f.assetCount), [25, 25, 25, 25]);
    assert.deepEqual(body.files.map((f: { fileId: string }) => f.fileId), [1, 2, 3, 4].map((n) => `${body.batchId}-F${n}`));
    assert.equal(body.addedToRegistry.length, 98, "selecting brings untracked assets into the registry");
    batchId = body.batchId;

    for (const f of body.files) {
      const res = await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}/files/${f.fileNo}`, headers: as("admin") });
      assert.equal(res.statusCode, 200);
      assert.equal(sha256(res.body), f.sha256, "the stored file matches its recorded hash");
      files.push(JSON.parse(res.body));
    }
    // Ordered by ticker, non-overlapping, covering the selection exactly.
    const all = files.flatMap((f) => f.assets.map((a) => a.baseAsset));
    assert.deepEqual(all, [...firstHundred].sort());
    assert.equal(new Set(all).size, 100);

    // New registry entries are UNSCREENED (REVIEW) and nothing else.
    const states = await query<{ lifecycle: string; n: number }>(
      "SELECT lifecycle, count(*)::int AS n FROM shariah_records GROUP BY lifecycle");
    assert.deepEqual(states.rows, [{ lifecycle: "UNSCREENED", n: 100 }]);
  });

  await t.test("re-download returns identical bytes, for each file and for the ZIP", async () => {
    for (const [i, f] of files.entries()) {
      const again = await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}/files/${i + 1}`, headers: as("admin") });
      assert.equal(again.body, `${JSON.stringify(f, null, 2)}\n`);
    }
    const zip1 = await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}/download`, headers: as("admin") });
    const zip2 = await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}/download`, headers: as("admin") });
    assert.equal(zip1.statusCode, 200);
    assert.equal(zip1.headers["content-type"], "application/zip");
    assert.equal(sha256(zip1.rawPayload), sha256(zip2.rawPayload));
    const names = zip1.rawPayload.toString("latin1");
    for (const name of ["READ_ME_FIRST.txt", "AI_RESEARCH_INSTRUCTIONS.md", "RETURN_TEMPLATE.json", `${batchId}-F4.json`]) {
      assert.ok(names.includes(name), name);
    }
  });

  await t.test("assets out in an open batch are not 'not yet exported' and need an explicit choice", async () => {
    const catalog = (await app.inject({ method: "GET", url: "/api/shariah/catalog", headers: as("admin") })).json();
    const notYetExported = catalog.assets.filter((a: { openBatch: unknown }) => a.openBatch === null);
    assert.deepEqual(notYetExported.map((a: { baseAsset: string }) => a.baseAsset), LISTED.slice(100));

    const again = await app.inject({
      method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: [LISTED[3], LISTED[104]], fileCount: 1 },
    });
    assert.equal(again.statusCode, 409);
    assert.match(again.json().error, /already out for research in SB-/);
    assert.deepEqual(again.json().alreadyOut, [{ baseAsset: LISTED[3], batchId }]);
    // Refusal writes nothing: LISTED[104] did not enter the registry.
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_asset_binance_mappings WHERE base_asset = $1", [LISTED[104]])).rows[0]!.n, 0);

    const split = await app.inject({
      method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: LISTED.slice(100, 103), fileCount: 4 },
    });
    assert.equal(split.statusCode, 400);
    assert.match(split.json().error, /You selected 3 assets; you cannot make 4 files/);
  });

  // OWNER17:ACCT-B: ordinary accounts now pass the gate on research writes; another account's batch
  // answers exactly like a missing one (404) to every account, so this proves isolation, not a role.
  await t.test("an ordinary account cannot see, upload to or approve another account's batch", async () => {
    const list = await app.inject({ method: "GET", url: "/api/shariah/research-batches", headers: as("user") });
    assert.deepEqual(list.json().batches, []);
    for (const url of [`/api/shariah/research-batches/${batchId}`, `/api/shariah/research-batches/${batchId}/draft`,
      `/api/shariah/research-batches/${batchId}/files/1`, `/api/shariah/research-batches/${batchId}/download`]) {
      const res = await app.inject({ method: "GET", url, headers: as("user") });
      assert.equal(res.statusCode, 404, url);
    }
    const catalog = (await app.inject({ method: "GET", url: "/api/shariah/catalog", headers: as("user") })).json();
    assert.ok(catalog.assets.every((a: { openBatch: unknown }) => a.openBatch === null), "no batch ids leak to a standard account");
    const approve = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/approve`, headers: as("user"),
      payload: { revision: "0".repeat(64) } });
    assert.equal(approve.statusCode, 404);
    const upload = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/results`, headers: as("user"),
      payload: { document: resultsFor(files[0]!) } });
    assert.equal(upload.statusCode, 404);
    const close = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/close`, headers: as("user") });
    assert.equal(close.statusCode, 404);
    // OWNER17 SH-01 B1: research belongs to the account that made it. This used
    // to assert that a second administrator sees the batch ("approval is a team
    // act"); under per-account ownership another administrator's approval would
    // publish this account's research as THEIR decision, so the batch is theirs
    // to neither see nor approve.
    const second = await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}`, headers: as("admin2") });
    assert.equal(second.statusCode, 404);
    const secondApprove = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/approve`,
      headers: as("admin2"), payload: { revision: "0".repeat(64) } });
    assert.equal(secondApprove.statusCode, 404);
  });

  const upload = (doc: unknown, fileName = "x.json") => app.inject({
    method: "POST", url: `/api/shariah/research-batches/${batchId}/results`, headers: as("admin"),
    payload: { fileName, document: doc },
  });

  await t.test("files import in any order; each problem is reported per file and per asset", async () => {
    // F3 first, then F1: order does not matter.
    const f3 = (await upload(resultsFor(files[2]!), "f3.json")).json();
    assert.equal(f3.status, "ready", JSON.stringify(f3));
    assert.equal(f3.fileNo, 3);

    // Missing asset.
    const f1 = files[0]!;
    const missing = (await upload(resultsFor(f1, {}, resultsFor(f1).results.slice(1)))).json();
    assert.equal(missing.status, "needs_attention");
    assert.match(missing.issues.map((i: { message: string }) => i.message).join("|"), new RegExp(`No answer for ${f1.assets[0]!.baseAsset}`));

    // An asset that belongs to another file (duplicate across files).
    const borrowed = resultsFor(files[2]!).results[0];
    const dup = (await upload(resultsFor(f1, {}, [...resultsFor(f1).results, borrowed]))).json();
    assert.equal(dup.status, "needs_attention");
    assert.match(dup.issues.map((i: { message: string }) => i.message).join("|"), new RegExp(`belongs to ${batchId}-F3, not ${batchId}-F1`));

    // An asset that is in no file of this batch.
    const outsider = { ...(resultsFor(f1).results[0] as Record<string, unknown>), assetId: "999999", baseAsset: "SYNOUT" };
    const extra = (await upload(resultsFor(f1, {}, [...resultsFor(f1).results, outsider]))).json();
    assert.match(extra.issues.map((i: { message: string }) => i.message).join("|"), /was not in this file\. Do not add assets/);

    // Ticker mismatch.
    const renamed = resultsFor(f1).results.map((r, i) => (i === 0 ? { ...(r as Record<string, unknown>), baseAsset: "SYNWRONG" } : r));
    const mismatch = (await upload(resultsFor(f1, {}, renamed))).json();
    assert.match(mismatch.issues.map((i: { message: string }) => i.message).join("|"), /Ticker mismatch/);

    // Wrong batch.
    const wrong = (await upload(resultsFor(f1, { batchId: "SB-2020-01-01-01" }))).json();
    assert.match(wrong.issues[0].message, /belongs to batch SB-2020-01-01-01, not SB-/);

    // Policy mismatch.
    const policy = (await upload(resultsFor(f1, { policyVersion: "TS_SHARIAH_V9" }))).json();
    assert.equal(policy.status, "needs_attention");
    assert.match(policy.issues.map((i: { message: string }) => i.message).join("|"), /different policy .*TS_SHARIAH_V9.*This batch uses TS_SHARIAH_V1/);

    // A failed attempt survives a reload as "needs attention" until a good file arrives.
    const detail = (await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}`, headers: as("admin") })).json();
    assert.deepEqual(detail.files.map((f: { state: string }) => f.state), ["needs_attention", "not_returned", "ready", "not_returned"]);

    // The corrected F1 alone.
    const good = (await upload(resultsFor(f1), "f1.json")).json();
    assert.equal(good.status, "ready");
    assert.equal(good.unchanged, false);
  });

  await t.test("re-importing the same file is idempotent", async () => {
    const again = (await upload(resultsFor(files[0]!))).json();
    assert.equal(again.status, "ready");
    assert.equal(again.unchanged, true);
    assert.match(again.notice, /nothing changed/);
    const returned = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shariah_research_batch_files WHERE batch_id = $1 AND result_text IS NOT NULL", [batchId]);
    assert.equal(returned.rows[0]!.n, 2);
  });

  await t.test("a legacy V1 file with no batch id is matched to its file by asset, with a notice", async () => {
    // Research completed before this batch was exported cannot be matched to it.
    const { batchId: _ob, fileId: _of, ...older } = resultsFor(files[1]!);
    const refused = (await upload(older, "older.json")).json();
    assert.equal(refused.status, "needs_attention");
    assert.match(refused.issues[0].message, /research was completed on .* before batch SB-.* was exported/);

    const { batchId: _b, fileId: _f, ...legacy } = resultsFor(files[1]!, { researchCompletedAt: new Date().toISOString() });
    const res = (await upload(legacy, "old.json")).json();
    assert.equal(res.status, "ready", JSON.stringify(res));
    assert.equal(res.legacy, true);
    assert.equal(res.fileNo, 2);
    assert.match(res.notice, /no batch id; it was matched by its assets to SB-.*-F2/);
  });

  await t.test("drafts are not publications: nothing is enforced before approval", async () => {
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_publications")).rows[0]!.n, 0);
    const draft = (await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}/draft`, headers: as("admin") })).json();
    assert.deepEqual(draft.files.map((f: { fileNo: number }) => f.fileNo), [1, 2, 3]);
  });

  let publisher = "";
  const getDraft = async () => {
    const response = await app.inject({ url: `/api/shariah/research-batches/${batchId}/draft`, headers: as("admin") });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ revision: string }>();
  };
  const approval = (payload: Record<string, unknown>, who = "admin") => app.inject({
    method: "POST", url: `/api/shariah/research-batches/${batchId}/approve`, headers: as(who), payload,
  });

  await t.test("a replacement or newly returned file invalidates the whole reviewed draft revision", async () => {
    const { revision } = await getDraft();
    assert.equal((await approval({})).statusCode, 409, "an old client may not publish blind");
    const changed = resultsFor(files[0]!);
    changed.results[0] = { ...(changed.results[0] as object), reason: "Changed after the operator reviewed." };
    assert.equal((await upload(changed)).json().status, "ready");
    const refused = await approval({ revision, fileNos: [1] });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(refused.json().error, /changed after review/);
    const afterReplacement = await getDraft();
    assert.notEqual(afterReplacement.revision, revision);
    assert.equal((await upload(resultsFor(files[3]!))).json().status, "ready");
    assert.equal((await approval(afterReplacement)).statusCode, 409);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_publications")).rows[0]!.n, 0);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_evidence")).rows[0]!.n, 0);
  });

  await t.test("approval goes through the existing publication path, file by file", async () => {
    // F4 has an ELIGIBLE with open uncertainties, which needs a per-asset acknowledgement.
    const f4 = files[3]!;
    const results = resultsFor(f4).results.map((r, i) => (i === 0 ? {
      ...(r as Record<string, unknown>), classification: "ELIGIBLE",
      evidence: [{ url: "https://example.invalid/synthetic", title: "Synthetic fixture", publisher: "Test fixture",
        retrievedAt: "2026-12-01T10:00:00.000Z", note: "Fixture only." }],
      unresolvedUncertainties: ["Team is pseudonymous"],
    } : r));
    assert.equal((await upload(resultsFor(f4, {}, results), "f4.json")).json().status, "ready");
    const eligibleId = f4.assets[0]!.assetId;

    const { revision } = await getDraft();
    const refused = await approval({ revision, fileNos: [4] });
    assert.equal(refused.statusCode, 200);
    assert.equal(refused.json().outcomes[0].ok, false);
    assert.match(refused.json().outcomes[0].error, /acknowledgement/);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_publications")).rows[0]!.n, 0);

    assert.equal((await approval({ revision, fileNos: [4, 99] })).statusCode, 409);
    const surplus = await approval({ revision, acknowledgedAssetIds: [files[0]!.assets[0]!.assetId] });
    assert.equal(surplus.statusCode, 400);

    // Race two administrators with the same reviewed bytes; exactly one wins.
    const attempts = await Promise.all([
      approval({ revision, acknowledgedAssetIds: [eligibleId] }),
      // OWNER17 SH-01 B1: the race is the batch owner's two tabs (another administrator cannot reach it).
      approval({ revision, acknowledgedAssetIds: [eligibleId] }),
    ]);
    assert.deepEqual(attempts.map((r) => r.statusCode).sort(), [200, 409]);
    const approved = attempts.find((r) => r.statusCode === 200)!;
    publisher = EMAILS[ADMIN]!;
    assert.equal(approved.statusCode, 200, approved.body);
    assert.deepEqual(approved.json().outcomes.map((o: { ok: boolean }) => o.ok), [true, true, true, true]);
    assert.equal(approved.json().status, "closed");

    const pubs = await query<{ source: string; published_by: string; n: number }>(
      "SELECT source, published_by, count(*)::int AS n FROM shariah_publications GROUP BY source, published_by");
    assert.deepEqual(pubs.rows, [{ source: "review_import", published_by: publisher, n: 100 }]);
    const eligible = await query<{ classification: string; lifecycle: string }>(
      // OWNER17 SH-01 B1: decisions are per account; read the publishing account's current record (the global row is the frozen legacy reference).
      "SELECT classification, lifecycle FROM shariah_account_records WHERE asset_id = $1 AND user_id = $2", [eligibleId, GATE_ACCOUNT]);
    assert.deepEqual(eligible.rows[0], { classification: "ELIGIBLE", lifecycle: "SCREENED" });
    const reason = await query<{ reason: string }>("SELECT reason FROM shariah_publications WHERE asset_id = $1", [eligibleId]);
    assert.match(reason.rows[0]!.reason, /explicitly acknowledged/);

    const states = await query<{ state: string; n: number }>(
      "SELECT state, count(*)::int AS n FROM shariah_research_batch_assets WHERE batch_id = $1 GROUP BY state", [batchId]);
    assert.deepEqual(states.rows, [{ state: "approved", n: 100 }]);
    // An approved file cannot be replaced by a different version.
    const replace = (await upload(resultsFor(files[0]!, { researchCompletedAt: "2026-12-02T00:00:00.000Z" }))).json();
    assert.equal(replace.status, "needs_attention");
  });

  await t.test("registry side effects: gate, snapshots and the sync treat research-added assets as before", async () => {
    const untracked = files[2]!.assets[0]!.baseAsset; // REVIEW, never on a chart
    const eligible = files[3]!.assets[0]!.baseAsset;
    // Gate: REVIEW refuses a BUY while enforcing; SELL always passes; mode off passes.
    const enforcing = { readMode: async () => "enforce" as const };
    assert.equal((await evaluateShariahGate({ symbol: `${untracked}USDT`, side: "BUY", userId: GATE_ACCOUNT }, enforcing)).allowed, false);
    assert.equal((await evaluateShariahGate({ symbol: `${untracked}USDT`, side: "SELL", userId: GATE_ACCOUNT }, enforcing)).allowed, true);
    assert.equal((await evaluateShariahGate({ symbol: `${eligible}USDT`, side: "BUY", userId: GATE_ACCOUNT }, enforcing)).allowed, true);
    assert.equal((await evaluateShariahGate({ symbol: `${untracked}USDT`, side: "BUY", userId: GATE_ACCOUNT }, { readMode: async () => "off" as const })).allowed, true);
    // A never-selected listing has no registry identity: BUY refused while enforcing, exactly as before.
    assert.equal((await evaluateShariahGate({ symbol: `${LISTED[105]}USDT`, side: "BUY", userId: GATE_ACCOUNT }, enforcing)).allowed, false);
    assert.equal((await evaluateShariahGate({ symbol: `${LISTED[105]}USDT`, side: "SELL", userId: GATE_ACCOUNT }, enforcing)).allowed, true);

    const canonical = `instrument:v1:BINANCE:spot:${eligible}:USDT:USDT:spot`;
    const decision = await evaluateShariahGate({ symbol: canonical, side: "BUY", userId: GATE_ACCOUNT }, enforcing);
    assert.equal(decision.allowed, true);
    assert.equal(String(decision.context.assetId), files[3]!.assets[0]!.assetId);
    assert.equal((await evaluateShariahGate({ symbol: canonical.replace("BINANCE", "COINBASE"), side: "BUY", userId: GATE_ACCOUNT }, enforcing)).allowed, false);
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = false WHERE base_asset = $1", [eligible]);
    const delisted = await evaluateShariahGate({ symbol: canonical, side: "BUY", userId: GATE_ACCOUNT }, enforcing);
    assert.equal(delisted.context.effectiveStatus, "REVIEW");
    assert.equal(delisted.allowed, false);
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = true WHERE base_asset = $1", [eligible]);

    // Snapshots: research-added assets appear as REVIEW (or their approved status); never-selected ones do not.
    const client = await pool.connect();
    try {
      const snap = await createShariahUniverseSnapshot(client, { ownerUserId: GATE_ACCOUNT, createdBy: "test" });
      const entries = new Map(snap.entries.map((e) => [e.baseAsset, e.effectiveStatus]));
      assert.equal(entries.get(untracked), "REVIEW");
      assert.equal(entries.get(eligible), "ELIGIBLE");
      assert.equal(entries.has(LISTED[105]!), false);
    } finally { client.release(); }

    // The old registry sync no longer marks research-selected assets unavailable.
    const synced = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: as("admin") });
    assert.equal(synced.statusCode, 200, synced.body);
    assert.deepEqual(synced.json().deactivated, []);
    const stillScreened = await query<{ lifecycle: string; binance_available: boolean }>(
      `SELECT r.lifecycle, m.binance_available FROM shariah_asset_binance_mappings m
         JOIN shariah_account_records r ON r.asset_id = m.asset_id AND r.user_id = $2 WHERE m.base_asset = $1`, [eligible, GATE_ACCOUNT]);
    assert.deepEqual(stillScreened.rows[0], { lifecycle: "SCREENED", binance_available: true });
  });

  // OWNER17:ACCT-B (rewritten from X-14 "a standard account sees 'Administrator'"): no role-based masking;
  // a shared legacy row names no person to ANY account, and an account's own rows name that account.
  await t.test("history: a shared legacy row names no one for every account; an account's own rows name it", async () => {
    const eligibleId = files[3]!.assets[0]!.assetId;
    // OWNER17 SH-01 B1: the administrator's publication is THEIR decision, so
    // another account does not see it at all. The legacy installation-wide
    // history is appended here as a pre-074 row would have been.
    const notTheirs = (await app.inject({ method: "GET", url: `/api/shariah/assets/${eligibleId}`, headers: as("user") })).json();
    assert.deepEqual(notTheirs.publications, []);
    assert.equal(notTheirs.asset.effectiveStatus, "REVIEW", "another account's ELIGIBLE is not this account's status");
    await query(
      `INSERT INTO shariah_publications (asset_id, policy_version, classification, reason, reviewed_at, published_by)
       VALUES ($1, 'TS_SHARIAH_V1', 'REVIEW', 'Synthetic legacy fixture.', now(), 'owner@example.test')`, [eligibleId]);
    const asUser = (await app.inject({ method: "GET", url: `/api/shariah/assets/${eligibleId}`, headers: as("user") })).json();
    assert.deepEqual(asUser.publications.map((p: { publishedBy: string; scope: string }) => [p.publishedBy, p.scope]),
      [[LEGACY_ACTOR, "legacy"]]);
    const asAdmin = (await app.inject({ method: "GET", url: `/api/shariah/assets/${eligibleId}`, headers: as("admin") })).json();
    assert.deepEqual(asAdmin.publications.map((p: { publishedBy: string }) => p.publishedBy), [LEGACY_ACTOR, publisher]);
    await query(
      `INSERT INTO shariah_mode_changes (from_mode, to_mode, changed_by, bot_floor_pushed, policy_version)
       VALUES ('off', 'enforce', 'owner@example.test', false, 'TS_SHARIAH_V1')`);
    const history = (await app.inject({ method: "GET", url: "/api/shariah/mode/history", headers: as("user") })).json();
    assert.deepEqual(history.changes.map((c: { changedBy: string }) => c.changedBy), [LEGACY_ACTOR]);
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/shariah/mode/history", headers: as("admin") })).json()
      .changes.map((c: { changedBy: string }) => c.changedBy), [LEGACY_ACTOR], "the same for the owner's account");
  });

  await t.test("the next batch that day gets the next number; 103 assets max 25 per file is 21,21,21,20,20", async () => {
    // Make 103 listings selectable: 10 not yet exported + 93 from the closed batch.
    const pick = [...LISTED.slice(100, 110), ...LISTED.slice(0, 93)];
    const created = await app.inject({
      method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: pick, maxPerFile: 25 },
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.match(created.json().batchId, /-02$/);
    assert.deepEqual(created.json().files.map((f: { assetCount: number }) => f.assetCount), [21, 21, 21, 20, 20]);
    batchId = created.json().batchId;
  });

  // ── F1: research older than what the registry now knows is never published ──
  const enforcing = { readMode: async () => "enforce" as const };
  const buyAllowed = async (base: string) =>
    (await evaluateShariahGate({ symbol: `${base}USDT`, side: "BUY", userId: GATE_ACCOUNT }, enforcing)).allowed;
  const evidence = (retrievedAt: string) => [{ url: "https://example.invalid/synthetic", title: "Synthetic fixture",
    publisher: "Test fixture", retrievedAt, note: "Fixture only." }];
  /** `file` returned with every asset REVIEW except `base`, answered as `classification`. */
  const answering = (file: PackFile, base: string, classification: "ELIGIBLE" | "EXCLUDED", at = "2026-12-01T10:00:00.000Z") =>
    resultsFor(file, { researchCompletedAt: at }, resultsFor(file).results.map((r) => {
      const row = r as Record<string, unknown>;
      return row.baseAsset !== base ? row : { ...row, classification, evidence: evidence(at), unresolvedUncertainties: [],
        prohibitedCategories: classification === "EXCLUDED" ? ["GAMBLING_BETTING_CASINO"] : [] };
    }));
  const batchFiles = async (id: string): Promise<PackFile[]> => {
    const detail = (await app.inject({ url: `/api/shariah/research-batches/${id}`, headers: as("admin") })).json();
    const out: PackFile[] = [];
    for (const f of detail.files as Array<{ fileNo: number }>) {
      out.push(JSON.parse((await app.inject({ url: `/api/shariah/research-batches/${id}/files/${f.fileNo}`, headers: as("admin") })).body));
    }
    return out;
  };
  const fileWith = (all: PackFile[], base: string) => all.find((f) => f.assets.some((a) => a.baseAsset === base))!;
  /** Delisted, then seen again by the next registry sync. */
  const relist = async (base: string) => {
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = false WHERE base_asset = $1", [base]);
    const synced = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: as("admin") });
    assert.equal(synced.statusCode, 200, synced.body);
    assert.ok(synced.json().reactivated.includes(base), synced.body);
  };
  /** A fresh one-asset batch (the asset is already out in batch 2), approved as EXCLUDED now. */
  const freshExcluded = async (base: string) => {
    const created = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: [base], fileCount: 1, includeAlreadyOut: true } });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().batchId as string;
    const [file] = await batchFiles(id);
    const at = new Date().toISOString();
    const up = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${id}/results`, headers: as("admin"),
      payload: { document: answering(file!, base, "EXCLUDED", at) } });
    assert.equal(up.json().status, "ready", up.body);
    const { revision } = (await app.inject({ url: `/api/shariah/research-batches/${id}/draft`, headers: as("admin") })).json();
    const approved = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${id}/approve`, headers: as("admin"),
      payload: { revision } });
    assert.deepEqual(approved.json().outcomes.map((o: { ok: boolean }) => o.ok), [true], approved.body);
  };
  const classificationOf = async (base: string) => (await query<{ classification: string; lifecycle: string }>(
    // OWNER17 SH-01 B1: decisions are per account; read the publishing account's current record (the global row is the frozen legacy reference).
    `SELECT COALESCE(r.classification, 'REVIEW') AS classification, COALESCE(r.lifecycle, 'UNSCREENED') AS lifecycle
       FROM shariah_asset_binance_mappings m
       LEFT JOIN shariah_account_records r ON r.asset_id = m.asset_id AND r.user_id = $2 WHERE m.base_asset = $1`,
    [base, GATE_ACCOUNT])).rows[0];
  const messages = (body: { issues?: Array<{ message: string }> }) => (body.issues ?? []).map((i) => i.message).join("|");

  await t.test("F1-A: an asset exported while UNSCREENED and relisted afterwards cannot be approved with that research", async () => {
    const base = LISTED[100]!; // added by batch 2, never screened
    const file = fileWith(await batchFiles(batchId), base);
    // Returned before the relisting: a valid draft.
    assert.equal((await upload(answering(file, base, "ELIGIBLE"))).json().status, "ready");
    await relist(base);
    assert.deepEqual(await classificationOf(base), { classification: "REVIEW", lifecycle: "UNSCREENED" },
      "an UNSCREENED record has nothing to mark STALE, which is why the relisting must be recorded on the mapping");

    const { revision } = await getDraft();
    const fileNo = Number(file.fileId.split("-F")[1]);
    const approved = await approval({ revision, fileNos: [fileNo] });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().outcomes[0].ok, false);
    assert.match(approved.json().outcomes[0].error, new RegExp(`${base} was relisted on Binance after this file was exported`));
    assert.equal(await buyAllowed(base), false, "BUY stays refused under enforce");

    const again = (await upload(answering(file, base, "ELIGIBLE"))).json();
    assert.equal(again.status, "needs_attention");
    assert.match(messages(again), new RegExp(`${base} was relisted on Binance after this file was exported`));
  });

  await t.test("F1-B: an older batch's file cannot replace a decision published after it was exported", async () => {
    // Two open batches hold the same asset; the newer one is approved first.
    const base = LISTED[5]!;
    const file = fileWith(await batchFiles(batchId), base);
    assert.equal((await upload(answering(file, base, "ELIGIBLE"))).json().status, "ready", "a valid draft before the newer decision");
    const batch2 = batchId;
    await freshExcluded(base);
    batchId = batch2;
    assert.deepEqual(await classificationOf(base), { classification: "EXCLUDED", lifecycle: "SCREENED" });

    const { revision } = await getDraft();
    const fileNo = Number(file.fileId.split("-F")[1]);
    const approved = await approval({ revision, fileNos: [fileNo] });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().outcomes[0].ok, false);
    assert.match(approved.json().outcomes[0].error, new RegExp(`A newer decision for ${base} was published on .* after this file was exported`));
    assert.deepEqual(await classificationOf(base), { classification: "EXCLUDED", lifecycle: "SCREENED" });
    assert.equal(await buyAllowed(base), false);

    const again = (await upload(answering(file, base, "ELIGIBLE"))).json();
    assert.equal(again.status, "needs_attention");
    assert.match(messages(again), /cannot replace it/);
  });

  await t.test("F1-B (relisted): pre-relisting research cannot overwrite a fresh post-relisting EXCLUDED", async () => {
    const base = LISTED[25]!;
    const file = fileWith(await batchFiles(batchId), base);
    await relist(base);
    assert.equal((await classificationOf(base))!.lifecycle, "STALE");
    const batch2 = batchId;
    await freshExcluded(base);
    batchId = batch2;
    assert.deepEqual(await classificationOf(base), { classification: "EXCLUDED", lifecycle: "SCREENED" });

    const stale = (await upload(answering(file, base, "ELIGIBLE"))).json();
    assert.equal(stale.status, "needs_attention", JSON.stringify(stale));
    assert.match(messages(stale), new RegExp(`${base} was relisted on Binance after this file was exported`));
    assert.deepEqual(await classificationOf(base), { classification: "EXCLUDED", lifecycle: "SCREENED" });
    assert.equal(await buyAllowed(base), false);
    // A SELL (exit) is never blocked.
    assert.equal((await evaluateShariahGate({ symbol: `${base}USDT`, side: "SELL", userId: GATE_ACCOUNT }, enforcing)).allowed, true);
  });

  await t.test("F2: removing a published asset from the chart does not mark it delisted; a real delisting still does", async () => {
    const base = "SYNTYPED"; // listed by Binance, never selected for research
    directory = [...directory, meta(base)];
    await query("INSERT INTO symbols (symbol, base_asset, quote_asset) VALUES ($1, $2, 'USDT')", [`${base}USDT`, base]);
    const synced = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: as("admin") });
    assert.ok(synced.json().created.includes(base), synced.body);
    const assetId = String((await query<{ asset_id: string }>(
      "SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = $1", [base])).rows[0]!.asset_id);
    const ev = await app.inject({ method: "POST", url: `/api/shariah/assets/${assetId}/evidence`, headers: as("admin"),
      payload: { url: "https://example.invalid/typed", title: "Synthetic", publisher: "Fixture", retrievedAt: "2026-12-01T10:00:00.000Z" } });
    assert.equal(ev.statusCode, 201, ev.body);
    const published = await app.inject({ method: "POST", url: `/api/shariah/assets/${assetId}/publications`, headers: as("admin"),
      payload: { classification: "ELIGIBLE", reason: "Typed fixture decision.", evidenceIds: [ev.json().id], reviewedAt: "2026-12-01T12:00:00.000Z" } });
    assert.equal(published.statusCode, 201, published.body);
    assert.equal(await buyAllowed(base), true);

    // Off the chart, still listed by Binance: stays available, decision intact.
    await query("DELETE FROM symbols WHERE symbol = $1", [`${base}USDT`]);
    const untracked = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: as("admin") });
    assert.equal(untracked.json().deactivated.includes(base), false, untracked.body);
    assert.deepEqual(await classificationOf(base), { classification: "ELIGIBLE", lifecycle: "SCREENED" });
    assert.equal(await buyAllowed(base), true);

    // Binance no longer lists it: deactivated, BUY refused, SELL still passes.
    const saved = directory;
    directory = directory.filter((m) => m.baseAsset !== base);
    const delisted = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: as("admin") });
    directory = saved;
    assert.ok(delisted.json().deactivated.includes(base), delisted.body);
    assert.equal(await buyAllowed(base), false);
    assert.equal((await evaluateShariahGate({ symbol: `${base}USDT`, side: "SELL", userId: GATE_ACCOUNT }, enforcing)).allowed, true);
  });

  await t.test("F4: a legacy preview receipt publishes once; replaying it is refused", async () => {
    const base = LISTED[50]!;
    const assetId = String((await query<{ asset_id: string }>(
      "SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = $1", [base])).rows[0]!.asset_id);
    const { batchId: _b, fileId: _f, ...doc } = resultsFor({ batchId, fileId: "", assets: [{ assetId, baseAsset: base }] });
    const preview = await app.inject({ method: "POST", url: "/api/shariah/review-results/preview", headers: as("admin"), payload: doc });
    assert.equal(preview.statusCode, 200, preview.body);
    const headers = { ...as("admin"), "x-shariah-review-receipt": preview.json().reviewReceipt as string };
    const count = async () => (await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shariah_publications WHERE asset_id = $1", [assetId])).rows[0]!.n;
    const before = await count();
    const first = await app.inject({ method: "POST", url: "/api/shariah/review-results/import", headers, payload: doc });
    assert.equal(first.statusCode, 201, first.body);
    const replay = await app.inject({ method: "POST", url: "/api/shariah/review-results/import", headers, payload: doc });
    assert.equal(replay.statusCode, 400, replay.body);
    assert.match(replay.json().error, new RegExp(`A decision for ${base} was published after this file was checked`));
    assert.equal(await count(), before + 1);
  });

  /** Resolves once some other session of this database is waiting on a row lock. */
  const someoneWaitsOnALock = async () => {
    for (let i = 0; i < 200; i += 1) {
      const { rows } = await query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
      if (rows[0]!.n > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("no session ever waited on a lock");
  };
  const assetIdOf = async (base: string) => String((await query<{ asset_id: string }>(
    "SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = $1", [base])).rows[0]!.asset_id);

  await t.test("a typed decision still uncommitted when an older batch is approved is not overwritten by it", async () => {
    const base = LISTED[70]!;
    const file = fileWith(await batchFiles(batchId), base);
    assert.equal((await upload(answering(file, base, "ELIGIBLE"))).json().status, "ready");
    const { revision } = await getDraft();
    const fileNo = Number(file.fileId.split("-F")[1]);

    const typed = await pool.connect();
    try {
      await typed.query("BEGIN");
      await publishShariahDecisionWithin(typed, { assetId: await assetIdOf(base), policyVersion: TS_SHARIAH_V1,
        classification: "REVIEW", reason: "Typed while the batch was being approved.",
        reviewedAt: new Date().toISOString(), publishedBy: "owner@example.test", ownerUserId: GATE_ACCOUNT });
      const approving = approval({ revision, fileNos: [fileNo] });
      await someoneWaitsOnALock();
      await typed.query("COMMIT");
      const approved = await approving;
      assert.equal(approved.statusCode, 200, approved.body);
      assert.equal(approved.json().outcomes[0].ok, false, approved.body);
      assert.match(approved.json().outcomes[0].error, new RegExp(`A newer decision for ${base} was published`));
    } finally {
      typed.release();
    }
    assert.deepEqual(await classificationOf(base), { classification: "REVIEW", lifecycle: "SCREENED" });
    assert.equal(await buyAllowed(base), false);
  });

  await t.test("a relisting whose transaction began before an export but committed after it is still 'after the export'", async () => {
    const base = LISTED[107]!;
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = false WHERE base_asset = $1", [base]);
    const sync = await pool.connect();
    let id = "";
    try {
      await sync.query("BEGIN");
      await sync.query("SELECT 1"); // the transaction's now() is fixed here, before the export
      await new Promise((r) => setTimeout(r, 20));
      const created = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
        payload: { baseAssets: [base], fileCount: 1, includeAlreadyOut: true } });
      assert.equal(created.statusCode, 201, created.body);
      id = created.json().batchId;
      await sync.query("SELECT m.asset_id FROM shariah_asset_binance_mappings m ORDER BY m.asset_id FOR UPDATE");
      assert.equal((await upsertMapping(sync, base)).reactivated, true);
      await sync.query("COMMIT");
    } finally {
      sync.release();
    }
    const [file] = await batchFiles(id);
    const up = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${id}/results`, headers: as("admin"),
      payload: { document: answering(file!, base, "ELIGIBLE") } });
    assert.equal(up.json().status, "needs_attention", up.body);
    assert.match(messages(up.json()), new RegExp(`${base} was relisted on Binance after this file was exported`));
  });
});
