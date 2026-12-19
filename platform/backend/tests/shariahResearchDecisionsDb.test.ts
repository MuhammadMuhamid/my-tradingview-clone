/**
 * SHARIAH-02 against real PostgreSQL: chosen research fields, rejecting a
 * returned classification (bound to the reviewed revision, nothing
 * published), the append-only decision history (who, when, which revision),
 * and plain-language validation messages.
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
import { evaluateShariahGate } from "../src/shariah/gate";
import { refuseOlderThanRejections } from "../src/shariah/researchBatch";
import type { BinanceSpotSymbolMeta } from "../src/shariah/sync";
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


test("SHARIAH-02: research fields, reject path and decision history on real PostgreSQL", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });
  const app = await appFor();
  t.after(() => app.close());
  const as = (who: string) => ({ "x-test-user": who });
  const enforcing = { readMode: async () => "enforce" as const };
  const buyAllowed = async (base: string) =>
    (await evaluateShariahGate({ symbol: `${base}USDT`, side: "BUY", userId: GATE_ACCOUNT }, enforcing)).allowed;

  directory = LISTED.slice(0, 12).map((b) => meta(b));
  const refreshed = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: as("admin") });
  assert.equal(refreshed.statusCode, 200, refreshed.body);

  let batchId = "";
  let files: Array<PackFile & Record<string, unknown>> = [];
  const upload = (doc: unknown, fileName = "x.json") => app.inject({
    method: "POST", url: `/api/shariah/research-batches/${batchId}/results`, headers: as("admin"),
    payload: { fileName, document: doc },
  });
  const draft = async () => (await app.inject({ url: `/api/shariah/research-batches/${batchId}/draft`, headers: as("admin") })).json();
  const withFields = (file: PackFile, fields: Record<string, unknown>) => {
    const doc = resultsFor(file);
    return { ...doc, results: doc.results.map((r) => ({ ...(r as Record<string, unknown>), additionalFields: fields })) };
  };

  await t.test("the catalog lists the required and optional research fields; an unknown field is refused", async () => {
    const catalog = (await app.inject({ url: "/api/shariah/catalog", headers: as("admin") })).json();
    assert.ok(catalog.researchFields.required.length >= 6);
    assert.ok(catalog.researchFields.optional.some((f: { key: string }) => f.key === "officialWebsite"));
    const bad = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: LISTED.slice(0, 4), fileCount: 2, researchFields: ["shoeSize"] } });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /"shoeSize" is not one of the research fields/);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_research_batches")).rows[0]!.n, 0);
  });

  await t.test("the chosen fields and the exact listing go into every research file and the return template", async () => {
    const created = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: LISTED.slice(0, 4), fileCount: 2, researchFields: ["officialWebsite", "instrumentType"] } });
    assert.equal(created.statusCode, 201, created.body);
    batchId = created.json().batchId;
    // Stored in catalog order, whatever order they were chosen in.
    assert.deepEqual(created.json().researchFields, ["instrumentType", "officialWebsite"]);
    files = [];
    for (const n of [1, 2]) {
      files.push(JSON.parse((await app.inject({ url: `/api/shariah/research-batches/${batchId}/files/${n}`, headers: as("admin") })).body));
    }
    const f1 = files[0]! as unknown as {
      researchFields: { required: string[]; optional: Array<{ key: string }> };
      // R20-07: a V2 file — each entry is one research subject with its exact listings.
      assets: Array<{ baseAsset: string; listings: Array<{ instrumentId: string; pair: string }> }>;
      resultContract: { required: string[] };
    };
    assert.deepEqual(f1.researchFields.optional.map((f) => f.key), ["instrumentType", "officialWebsite"]);
    assert.ok(f1.researchFields.required.length >= 6);
    assert.ok(f1.resultContract.required.some((line) => line.startsWith("additionalFields")));
    const a0 = f1.assets[0]!;
    assert.equal(a0.listings.length, 1, "Binance Spot USDT: one listing per subject");
    assert.equal(a0.listings[0]!.instrumentId, `instrument:v1:BINANCE:spot:${a0.baseAsset}:USDT:USDT:spot`);
    assert.equal(a0.listings[0]!.pair, `${a0.baseAsset}/USDT`);
    const detail = (await app.inject({ url: `/api/shariah/research-batches/${batchId}`, headers: as("admin") })).json();
    assert.deepEqual(detail.researchFields.map((f: { key: string }) => f.key), ["instrumentType", "officialWebsite"]);
    const zip = (await app.inject({ url: `/api/shariah/research-batches/${batchId}/download`, headers: as("admin") })).rawPayload.toString("latin1");
    assert.match(zip, /"additionalFields"/);
  });

  await t.test("extra answers are accepted only for the fields asked; problems read in plain English", async () => {
    const asked = (await upload(withFields(files[0]!, { officialWebsite: "https://example.invalid", instrumentType: null }), "f1.json")).json();
    assert.equal(asked.status, "ready", JSON.stringify(asked));
    const d = await draft();
    assert.deepEqual(d.files[0].results[0].additionalFields, { officialWebsite: "https://example.invalid", instrumentType: null });
    assert.deepEqual(d.researchFields.map((f: { key: string }) => f.key), ["instrumentType", "officialWebsite"]);

    const unasked = (await upload(withFields(files[1]!, { shoeSize: "42" }), "f2.json")).json();
    assert.equal(unasked.status, "needs_attention");
    assert.match(unasked.issues.map((i: { message: string }) => i.message).join("|"),
      /additionalFields has "shoeSize", which this batch did not ask for/);

    // A malformed result: the technical validator sentences come back plain.
    const broken = resultsFor(files[1]!);
    const r0 = broken.results[0] as Record<string, unknown>;
    broken.results[0] = { ...r0, answers: { ...(r0.answers as object), tokenFunction: "" }, classification: "MAYBE",
      evidence: [{ url: "ftp://x", title: "t", publisher: "p", retrievedAt: "yesterday", note: "n" }] };
    const plain = (await upload(broken, "broken.json")).json();
    const text = plain.issues.map((i: { message: string }) => i.message).join("|");
    assert.equal(plain.status, "needs_attention");
    assert.match(text, /The answer to "What does the token do\?" is missing/);
    assert.match(text, /The classification must be ELIGIBLE, EXCLUDED or REVIEW; the file says "MAYBE"/);
    assert.match(text, /Source 1: the link is not a valid web address/);
    assert.match(text, /Source 1: the date it was read is missing or not a date/);
    assert.doesNotMatch(text, /must not be empty|must be http\(s\)|ISO-8601 timestamp$/);

    const good = (await upload(withFields(files[1]!, { officialWebsite: null }), "f2.json")).json();
    assert.equal(good.status, "ready", JSON.stringify(good));
  });

  const target = () => files[0]!.assets[0]!;
  const keep = () => files[0]!.assets[1]!;

  await t.test("rejecting a classification is the batch owner's only, needs a note and the reviewed revision, and publishes nothing", async () => {
    const d = await draft();
    const reject = (who: string, payload: Record<string, unknown>) => app.inject({
      method: "POST", url: `/api/shariah/research-batches/${batchId}/reject`, headers: as(who), payload });
    // OWNER17:ACCT-B (rewritten from a 403 role refusal): another account is refused the batch as if it
    // did not exist — even holding the real reviewed revision — and nothing is recorded.
    assert.equal((await reject("user", { revision: d.revision, assetIds: [target().assetId], note: "x" })).statusCode, 404);
    const stale = await reject("admin", { revision: "0".repeat(64), assetIds: [target().assetId], note: "Sources do not support it." });
    assert.equal(stale.statusCode, 409);
    const noNote = await reject("admin", { revision: d.revision, assetIds: [target().assetId], note: "  " });
    assert.equal(noNote.statusCode, 400);
    assert.match(noNote.json().error, /Say why/);
    const stranger = await reject("admin", { revision: d.revision, assetIds: ["999999"], note: "No." });
    assert.equal(stranger.statusCode, 409);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_research_decisions")).rows[0]!.n, 0);

    const publicationsBefore = (await query("SELECT count(*)::int AS n FROM shariah_publications")).rows[0]!.n;
    const ok = await reject("admin", { revision: d.revision, assetIds: [target().assetId], note: "The cited page does not describe the token." });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(ok.json().rejected, [{ assetId: target().assetId, baseAsset: target().baseAsset, fileId: `${batchId}-F1` }]);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_publications")).rows[0]!.n, publicationsBefore);
    const record = await query<{ lifecycle: string }>("SELECT lifecycle FROM shariah_records WHERE asset_id = $1", [target().assetId]);
    assert.equal(record.rows[0]!.lifecycle, "UNSCREENED", "a rejection changes no status");
    assert.equal(await buyAllowed(target().baseAsset), false);

    // The draft no longer offers it, and the earlier revision is spent.
    const after = await draft();
    assert.notEqual(after.revision, d.revision);
    assert.ok(!after.files.flatMap((f: { results: Array<{ assetId: string }> }) => f.results).some((r: { assetId: string }) => r.assetId === target().assetId));
    const approveOld = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/approve`, headers: as("admin"),
      payload: { revision: d.revision, acknowledgedAssetIds: [] } });
    assert.equal(approveOld.statusCode, 409);
    // Re-rejecting is refused: it is no longer waiting.
    assert.equal((await reject("admin", { revision: after.revision, assetIds: [target().assetId], note: "again" })).statusCode, 409);
  });

  await t.test("approval publishes everything else exactly as reviewed and records who, when and which revision", async () => {
    const d = await draft();
    const approved = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/approve`, headers: as("admin"),
      payload: { revision: d.revision, acknowledgedAssetIds: [] } });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.ok(approved.json().outcomes.every((o: { ok: boolean }) => o.ok), approved.body);
    assert.equal(approved.json().status, "closed");
    const published = await query<{ base: string }>(
      "SELECT base_asset_at_publication AS base FROM shariah_publications ORDER BY base_asset_at_publication");
    assert.deepEqual(published.rows.map((r) => r.base), LISTED.slice(0, 4).filter((b) => b !== target().baseAsset).sort());

    const history = (await app.inject({ url: `/api/shariah/research-decisions?batchId=${batchId}`, headers: as("admin") })).json().decisions;
    assert.equal(history.length, 4);
    const rejected = history.find((h: { decision: string }) => h.decision === "rejected");
    assert.deepEqual({ asset: rejected.baseAsset, by: rejected.decidedBy, pub: rejected.publicationId, note: rejected.note, cls: rejected.classification },
      { asset: target().baseAsset, by: "owner@example.test", pub: null, note: "The cited page does not describe the token.", cls: "REVIEW" });
    const approvedRow = history.find((h: { baseAsset: string }) => h.baseAsset === keep().baseAsset);
    assert.equal(approvedRow.decision, "approved");
    assert.equal(approvedRow.decidedBy, "owner@example.test");
    assert.equal(approvedRow.revision, d.revision);
    assert.match(approvedRow.resultSha256, /^[a-f0-9]{64}$/);
    assert.ok(approvedRow.publicationId);
    assert.ok(Date.parse(approvedRow.decidedAt) > 0);

    // A standard account sees nobody's history but its own batches (none).
    const theirs = (await app.inject({ url: "/api/shariah/research-decisions", headers: as("user") })).json().decisions;
    assert.deepEqual(theirs, []);

    // The history cannot be rewritten.
    await assert.rejects(query("UPDATE shariah_research_decisions SET note = 'edited'"), /append-only/);
    await assert.rejects(query("DELETE FROM shariah_research_decisions"), /append-only/);
  });

  await t.test("a rejected asset is no longer out for research and can be exported again", async () => {
    const catalog = (await app.inject({ url: "/api/shariah/catalog", headers: as("admin") })).json();
    assert.equal(catalog.assets.find((a: { baseAsset: string }) => a.baseAsset === target().baseAsset).openBatch, null);
    const again = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: [target().baseAsset], fileCount: 1 } });
    assert.equal(again.statusCode, 201, again.body);
    // Without optional fields the file carries none of the new keys.
    const pack = JSON.parse((await app.inject({ url: `/api/shariah/research-batches/${again.json().batchId}/files/1`, headers: as("admin") })).body);
    assert.equal(pack.researchFields, undefined);
  });

  await t.test("rejecting every asset of a file closes it out; a re-upload of it is refused plainly", async () => {
    const created = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: LISTED.slice(6, 8), fileCount: 2 } });
    assert.equal(created.statusCode, 201, created.body);
    batchId = created.json().batchId;
    files = [];
    for (const n of [1, 2]) files.push(JSON.parse((await app.inject({ url: `/api/shariah/research-batches/${batchId}/files/${n}`, headers: as("admin") })).body));
    assert.equal((await upload(resultsFor(files[0]!))).json().status, "ready");
    const d = await draft();
    const all = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${batchId}/reject`, headers: as("admin"),
      payload: { revision: d.revision, assetIds: files[0]!.assets.map((a) => a.assetId), note: "Wrong project researched." } });
    assert.equal(all.statusCode, 200, all.body);
    assert.equal(all.json().status, "open", "F2 is still out");
    const detail = (await app.inject({ url: `/api/shariah/research-batches/${batchId}`, headers: as("admin") })).json();
    assert.deepEqual(detail.files.map((f: { state: string }) => f.state), ["rejected", "not_returned"]);
    const reupload = (await upload(resultsFor(files[0]!, { researchCompletedAt: "2026-12-02T00:00:00.000Z" }))).json();
    assert.equal(reupload.status, "needs_attention");
    assert.match(reupload.issues[0].message, /was already rejected/);
    const list = (await app.inject({ url: "/api/shariah/research-batches", headers: as("admin") })).json().batches;
    assert.equal(list.find((b: { batchId: string }) => b.batchId === batchId).counts.rejected, 1);
  });

  // ── review F1: a newer REJECTION in another batch must stop older research ──
  const exportBatch = async (bases: string[], includeAlreadyOut = false) => {
    const created = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: as("admin"),
      payload: { baseAssets: bases, fileCount: 1, includeAlreadyOut } });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().batchId as string;
    const pack = JSON.parse((await app.inject({ url: `/api/shariah/research-batches/${id}/files/1`, headers: as("admin") })).body) as PackFile;
    return { id, pack };
  };
  const eligible = (pack: PackFile) => resultsFor(pack, {}, resultsFor(pack).results.map((r) => ({
    ...(r as Record<string, unknown>), classification: "ELIGIBLE", unresolvedUncertainties: [],
    evidence: [{ url: "https://example.invalid/fixture", title: "Fixture", publisher: "Test", retrievedAt: "2026-12-01T11:00:00.000Z", note: "Synthetic." }],
  })));
  const uploadTo = (id: string, doc: unknown, who = "admin") => app.inject({
    method: "POST", url: `/api/shariah/research-batches/${id}/results`, headers: as(who), payload: { fileName: "r.json", document: doc } });
  const draftOf = async (id: string) => (await app.inject({ url: `/api/shariah/research-batches/${id}/draft`, headers: as("admin") })).json();
  const rejectIn = async (id: string, assetId: string, note: string, who = "admin") => {
    const res = await app.inject({ method: "POST", url: `/api/shariah/research-batches/${id}/reject`, headers: as(who),
      payload: { revision: (await draftOf(id)).revision, assetIds: [assetId], note } });
    assert.equal(res.statusCode, 200, res.body);
  };
  // OWNER17 SH-01 B1: the batch's own account approves (another administrator cannot reach it).
  const approveAll = async (id: string, who = "admin") => app.inject({ method: "POST", url: `/api/shariah/research-batches/${id}/approve`,
    headers: as(who), payload: { revision: (await draftOf(id)).revision, acknowledgedAssetIds: [] } });

  await t.test("F1: an older batch's result cannot be uploaded or approved over a newer rejection in another batch", async () => {
    const synx = LISTED[9]!;
    const a = await exportBatch([synx]);                 // older research
    const b = await exportBatch([synx], true);           // newer, "include anyway"
    assert.equal((await uploadTo(b.id, eligible(b.pack))).json().status, "ready");
    await rejectIn(b.id, b.pack.assets[0]!.assetId, "Evidence does not support ELIGIBLE; lending protocol.");

    const late = (await uploadTo(a.id, eligible(a.pack))).json();
    assert.equal(late.status, "needs_attention", JSON.stringify(late));
    assert.match(late.issues[0].message, new RegExp(`A newer review of ${synx} was rejected on .* in ${b.id} by owner@example\\.test \\("Evidence does not support ELIGIBLE; lending protocol\\."\\), after this file was exported`));
    assert.equal(await buyAllowed(synx), false);
    assert.equal((await query("SELECT count(*)::int AS n FROM shariah_publications p JOIN shariah_assets s USING (asset_id) WHERE p.base_asset_at_publication = $1", [synx])).rows[0]!.n, 0);
  });

  await t.test("F1: a draft uploaded before the other batch's rejection is refused at approval, under the locks", async () => {
    const syny = LISTED[10]!;
    const a = await exportBatch([syny]);
    const b = await exportBatch([syny], true);
    assert.equal((await uploadTo(a.id, eligible(a.pack))).json().status, "ready", "uploaded while nothing newer existed");
    assert.equal((await uploadTo(b.id, eligible(b.pack))).json().status, "ready");
    await rejectIn(b.id, b.pack.assets[0]!.assetId, "Sources describe a different token.");
    const approved = await approveAll(a.id);
    assert.equal(approved.statusCode, 200, approved.body);
    const outcome = approved.json().outcomes[0];
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /A newer review of .* was rejected on .*cannot replace that decision/);
    assert.equal(await buyAllowed(syny), false);
  });

  await t.test("F1 reverse order: a rejection OLDER than this export does not block, and the approver is shown it", async () => {
    const synz = LISTED[11]!;
    const c = await exportBatch([synz]);
    assert.equal((await uploadTo(c.id, eligible(c.pack))).json().status, "ready");
    await rejectIn(c.id, c.pack.assets[0]!.assetId, "First research cited no primary source.");
    const d = await exportBatch([synz]);                 // fresh research, exported after the rejection
    assert.equal((await uploadTo(d.id, eligible(d.pack))).json().status, "ready");
    const shown = (await draftOf(d.id)).files[0].results[0].rejectedElsewhere;
    assert.equal(shown.length, 1);
    assert.deepEqual({ batchId: shown[0].batchId, by: shown[0].decidedBy, note: shown[0].note },
      { batchId: c.id, by: "owner@example.test", note: "First research cited no primary source." });
    const approved = await approveAll(d.id);
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().outcomes[0].ok, true, approved.body);
    assert.equal(await buyAllowed(synz), true);

    // F3: the actor is recorded exactly as on the publication, plus the account id.
    const row = await query<{ decided_by: string; decided_by_user: string; published_by: string }>(
      `SELECT d.decided_by, d.decided_by_user, p.published_by FROM shariah_research_decisions d
         JOIN shariah_publications p ON p.publication_id = d.publication_id WHERE d.batch_id = $1`, [d.id]);
    assert.equal(row.rows[0]!.decided_by, row.rows[0]!.published_by);
    assert.equal(row.rows[0]!.decided_by, "owner@example.test");
    assert.equal(row.rows[0]!.decided_by_user, ADMIN);
  });

  // ── review R2: the legacy single-file import obeys the same rule ──
  const legacy = (pack: PackFile, dates: Record<string, string>) => {
    const { batchId: _b, fileId: _f, ...doc } = { ...eligible(pack), ...dates };
    return doc;
  };
  const legacyPreview = (doc: object) =>
    app.inject({ method: "POST", url: "/api/shariah/review-results/preview", headers: as("admin"), payload: doc });
  const legacyImport = (doc: object, receipt: string) => app.inject({ method: "POST", url: "/api/shariah/review-results/import",
    headers: { ...as("admin"), "x-shariah-review-receipt": receipt }, payload: doc });
  const publications = async (base: string) => (await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM shariah_publications WHERE base_asset_at_publication = $1", [base])).rows[0]!.n;

  await t.test("R2: the legacy preview refuses older research over a batch rejection, dated by packGeneratedAt ?? researchCompletedAt", async () => {
    const synx = LISTED[9]!;                             // rejected in F1 above
    const pack = (await exportBatch([synx], true)).pack;
    const older = await legacyPreview(legacy(pack, { researchCompletedAt: "2026-12-01T12:00:00.000Z" }));
    assert.equal(older.statusCode, 400, older.body);
    assert.match(older.json().issues[0].message,
      new RegExp(`A review of ${synx} was rejected on .* by owner@example\\.test \\("Evidence does not support ELIGIBLE; lending protocol\\."\\)\\. This file's research is dated 2026-12-01 12:00:00 UTC, which is not newer`));
    // A pack generated before the rejection stays older even if the research finished later.
    const now = new Date().toISOString();
    const oldPack = await legacyPreview(legacy(pack, { packGeneratedAt: "2026-12-01T00:00:00.000Z", researchCompletedAt: now }));
    assert.equal(oldPack.statusCode, 400, oldPack.body);
    // Research genuinely newer than the rejection is not blocked.
    const newer = await legacyPreview(legacy(pack, { packGeneratedAt: now, researchCompletedAt: now }));
    assert.equal(newer.statusCode, 200, newer.body);
    assert.equal(await publications(synx), 0);
  });

  await t.test("R2: a rejection recorded after the legacy preview refuses the import, under the locks, publishing nothing", async () => {
    const synz = LISTED[11]!;                            // approved in d above, not out any more
    const e = await exportBatch([synz]);
    assert.equal((await uploadTo(e.id, eligible(e.pack))).json().status, "ready");
    const doc = legacy(e.pack, { researchCompletedAt: new Date().toISOString() });
    const preview = await legacyPreview(doc);
    assert.equal(preview.statusCode, 200, preview.body);
    await rejectIn(e.id, e.pack.assets[0]!.assetId, "Sources are about a different issuer.");
    const before = await publications(synz);
    const imported = await legacyImport(doc, preview.json().reviewReceipt as string);
    assert.equal(imported.statusCode, 400, imported.body);
    assert.match(imported.json().issues[0].message, new RegExp(`A review of ${synz} was rejected on .* in ${e.id} .*Nothing was published`));
    assert.equal(await publications(synz), before);
  });

  await t.test("R2: a file with no usable date counts as older than any rejection", async () => {
    const synx = LISTED[9]!;
    const assetId = String((await query<{ asset_id: string }>(
      "SELECT asset_id FROM shariah_asset_binance_mappings WHERE base_asset = $1", [synx])).rows[0]!.asset_id);
    await assert.rejects(
      refuseOlderThanRejections(pool, { packGeneratedAt: null, researchCompletedAt: "",
        results: [{ assetId, baseAsset: synx }] as never }, GATE_ACCOUNT),
      /This file's research is undated, so it counts as older/);
  });

  await t.test("R1: the draft marks which rejections in other batches block approval, matching the server", async () => {
    const syny = LISTED[10]!;
    const h = await exportBatch([syny], true);
    const k = await exportBatch([syny], true);
    assert.equal((await uploadTo(h.id, eligible(h.pack))).json().status, "ready");
    assert.equal((await uploadTo(k.id, eligible(k.pack))).json().status, "ready");
    await rejectIn(k.id, k.pack.assets[0]!.assetId, "Still no primary source.");
    type Shown = Array<{ batchId: string; blocks: boolean }>;
    const inH = (await draftOf(h.id)).files[0].results[0].rejectedElsewhere as Shown;
    assert.equal(inH.find((x) => x.batchId === k.id)?.blocks, true, JSON.stringify(inH));
    const approved = (await approveAll(h.id)).json();
    assert.equal(approved.outcomes[0].ok, false, "and the server does refuse it");

    const later = await exportBatch([syny], true);       // exported after every rejection
    assert.equal((await uploadTo(later.id, eligible(later.pack))).json().status, "ready");
    const inLater = (await draftOf(later.id)).files[0].results[0].rejectedElsewhere as Shown;
    assert.ok(inLater.length >= 2 && inLater.every((x) => x.blocks === false), JSON.stringify(inLater));
  });
});
