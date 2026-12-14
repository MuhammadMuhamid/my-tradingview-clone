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
import { shariahRoutes } from "../src/api/routes/shariah";
import { migrate } from "../src/db/migrate";
import { pool, closePool, query } from "../src/db/pool";
import { TS_SHARIAH_V1 } from "../src/shariah/policy";
import { REVIEW_RESULTS_FORMAT } from "../src/shariah/reviewPack";
import { sha256 } from "../src/shariah/researchBatch";
import { evaluateShariahGate } from "../src/shariah/gate";
import { createShariahUniverseSnapshot } from "../src/shariah/snapshot";
import type { BinanceSpotSymbolMeta } from "../src/shariah/sync";
import type { RequestUser } from "../src/security/requestUser";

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

  await t.test("a standard account cannot see another account's batch or draft, and cannot approve", async () => {
    const list = await app.inject({ method: "GET", url: "/api/shariah/research-batches", headers: as("user") });
    assert.deepEqual(list.json().batches, []);
    for (const url of [`/api/shariah/research-batches/${batchId}`, `/api/shariah/research-batches/${batchId}/draft`,
      `/api/shariah/research-batches/${batchId}/files/1`, `/api/shariah/research-batches/${batchId}/download`]) {
      const res = await app.inject({ method: "GET", url, headers: as("user") });
      assert.equal(res.statusCode, 404, url);
    }
    const catalog = (await app.inject({ method: "GET", url: "/api/shariah/catalog", headers: as("user") })).json();
    assert.ok(catalog.assets.every((a: { openBatch: unknown }) => a.openBatch === null), "no batch ids leak to a standard account");
    const approve = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/approve`, headers: as("user"), payload: {} });
    assert.equal(approve.statusCode, 403);
    const upload = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/results`, headers: as("user"),
      payload: { document: resultsFor(files[0]!) } });
    assert.equal(upload.statusCode, 403);
    // A second administrator does see it (approval is a team act).
    const second = await app.inject({ method: "GET", url: `/api/shariah/research-batches/${batchId}`, headers: as("admin2") });
    assert.equal(second.statusCode, 200);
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
    const { batchId: _b, fileId: _f, ...legacy } = resultsFor(files[1]!);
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
      approval({ revision, acknowledgedAssetIds: [eligibleId] }, "admin2"),
    ]);
    assert.deepEqual(attempts.map((r) => r.statusCode).sort(), [200, 409]);
    const approved = attempts.find((r) => r.statusCode === 200)!;
    publisher = approved === attempts[0] ? EMAILS[ADMIN]! : EMAILS[ADMIN2]!;
    assert.equal(approved.statusCode, 200, approved.body);
    assert.deepEqual(approved.json().outcomes.map((o: { ok: boolean }) => o.ok), [true, true, true, true]);
    assert.equal(approved.json().status, "closed");

    const pubs = await query<{ source: string; published_by: string; n: number }>(
      "SELECT source, published_by, count(*)::int AS n FROM shariah_publications GROUP BY source, published_by");
    assert.deepEqual(pubs.rows, [{ source: "review_import", published_by: publisher, n: 100 }]);
    const eligible = await query<{ classification: string; lifecycle: string }>(
      "SELECT classification, lifecycle FROM shariah_records WHERE asset_id = $1", [eligibleId]);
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
    assert.equal((await evaluateShariahGate({ symbol: `${untracked}USDT`, side: "BUY" }, enforcing)).allowed, false);
    assert.equal((await evaluateShariahGate({ symbol: `${untracked}USDT`, side: "SELL" }, enforcing)).allowed, true);
    assert.equal((await evaluateShariahGate({ symbol: `${eligible}USDT`, side: "BUY" }, enforcing)).allowed, true);
    assert.equal((await evaluateShariahGate({ symbol: `${untracked}USDT`, side: "BUY" }, { readMode: async () => "off" as const })).allowed, true);
    // A never-selected listing has no registry identity: BUY refused while enforcing, exactly as before.
    assert.equal((await evaluateShariahGate({ symbol: `${LISTED[105]}USDT`, side: "BUY" }, enforcing)).allowed, false);
    assert.equal((await evaluateShariahGate({ symbol: `${LISTED[105]}USDT`, side: "SELL" }, enforcing)).allowed, true);

    const canonical = `instrument:v1:BINANCE:spot:${eligible}:USDT:USDT:spot`;
    const decision = await evaluateShariahGate({ symbol: canonical, side: "BUY" }, enforcing);
    assert.equal(decision.allowed, true);
    assert.equal(String(decision.context.assetId), files[3]!.assets[0]!.assetId);
    assert.equal((await evaluateShariahGate({ symbol: canonical.replace("BINANCE", "COINBASE"), side: "BUY" }, enforcing)).allowed, false);
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = false WHERE base_asset = $1", [eligible]);
    const delisted = await evaluateShariahGate({ symbol: canonical, side: "BUY" }, enforcing);
    assert.equal(delisted.context.effectiveStatus, "REVIEW");
    assert.equal(delisted.allowed, false);
    await query("UPDATE shariah_asset_binance_mappings SET binance_available = true WHERE base_asset = $1", [eligible]);

    // Snapshots: research-added assets appear as REVIEW (or their approved status); never-selected ones do not.
    const client = await pool.connect();
    try {
      const snap = await createShariahUniverseSnapshot(client, { createdBy: "test" });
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
         JOIN shariah_records r ON r.asset_id = m.asset_id WHERE m.base_asset = $1`, [eligible]);
    assert.deepEqual(stillScreened.rows[0], { lifecycle: "SCREENED", binance_available: true });
  });

  await t.test("X-14: a standard account sees 'Administrator' in Shariah history", async () => {
    const eligibleId = files[3]!.assets[0]!.assetId;
    const asUser = (await app.inject({ method: "GET", url: `/api/shariah/assets/${eligibleId}`, headers: as("user") })).json();
    assert.deepEqual(asUser.publications.map((p: { publishedBy: string }) => p.publishedBy), ["Administrator"]);
    const asAdmin = (await app.inject({ method: "GET", url: `/api/shariah/assets/${eligibleId}`, headers: as("admin") })).json();
    assert.deepEqual(asAdmin.publications.map((p: { publishedBy: string }) => p.publishedBy), [publisher]);
    await query(
      `INSERT INTO shariah_mode_changes (from_mode, to_mode, changed_by, bot_floor_pushed, policy_version)
       VALUES ('off', 'enforce', 'owner@example.test', false, 'TS_SHARIAH_V1')`);
    const history = (await app.inject({ method: "GET", url: "/api/shariah/mode/history", headers: as("user") })).json();
    assert.deepEqual(history.changes.map((c: { changedBy: string }) => c.changedBy), ["Administrator"]);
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
  });
});
