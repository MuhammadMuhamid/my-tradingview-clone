/**
 * The Shariah HTTP boundary: authentication, and the fact that a refused
 * publication never reaches the database.
 *
 * The auth assertion is the one that matters for the Research-facing contract.
 * `api/server.ts` gates every path that is not in `PUBLIC_PATHS`, so these
 * routes are protected by NOT being listed there — a property that is invisible
 * in this file and would be silently lost if someone added one. It is asserted
 * here against the real server rather than by reading the route file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import type { QueryResult, QueryResultRow } from "pg";
import type { PoolClient } from "pg";
import { config } from "../src/config";
import { buildServer } from "../src/api/server";
import { shariahRoutes } from "../src/api/routes/shariah";
import { SESSION_COOKIE, readCookie, signSession, signUserSession } from "../src/security/session";
import { useUserLoaderForTests } from "../src/security/requestUser";
import { authenticate } from "../src/api/routes/auth";
import { ADMIN_USER_ID } from "../src/repositories/users";
import type { LiveRunner } from "../src/engine/liveRunner";
import { TS_SHARIAH_V1 } from "../src/shariah/policy";
import { toPublication, type PublicationRow, type ShariahAssetState } from "../src/repositories/shariah";

const SHARIAH_PATHS: Array<{ method: "GET" | "POST" | "PUT"; url: string }> = [
  { method: "GET", url: "/api/shariah/universe" },
  // The registry's only production population path. It writes, so it being
  // absent from PUBLIC_PATHS is not a formality.
  { method: "POST", url: "/api/shariah/universe/sync" },
  { method: "GET", url: "/api/shariah/assets/1" },
  { method: "POST", url: "/api/shariah/assets/1/evidence" },
  { method: "POST", url: "/api/shariah/assets/1/publications" },
  { method: "POST", url: "/api/shariah/snapshots" },
  { method: "GET", url: "/api/shariah/snapshots" },
  { method: "GET", url: "/api/shariah/snapshots/latest" },
  { method: "GET", url: "/api/shariah/snapshots/1" },
  // The batch review workflow. The pack is the one route that produces a file
  // intended to leave the machine, so it being behind the session gate matters
  // as much as the publication routes do.
  { method: "GET", url: "/api/shariah/review-pack" },
  { method: "POST", url: "/api/shariah/review-results/preview" },
  { method: "POST", url: "/api/shariah/review-results/import" },
  { method: "GET", url: "/api/shariah/mode" },
  { method: "PUT", url: "/api/shariah/mode" },
  { method: "GET", url: "/api/shariah/status" },
];

test("every Shariah route — snapshot reads included — requires a session", async (t) => {
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  config.sessionSecret = "shariah-route-test-session-secret-000000000000";
  t.after(() => Object.assign(config, previous));

  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());

  for (const route of SHARIAH_PATHS) {
    const denied = await app.inject({ ...route, payload: route.method === "GET" ? undefined : {} });
    assert.equal(denied.statusCode, 401, `${route.method} ${route.url} was reachable without a session`);
    assert.deepEqual(denied.json(), { error: "not authenticated" });
  }

  // A signed-in administrator gets past the gate. Sessions are `u2.<userId>…`
  // tokens since accounts; this test used to sign a legacy `<username>.…`
  // cookie, which is exactly why a route that only understood the legacy shape
  // looked fine here while refusing every real browser. The id is malformed on
  // purpose: the route refuses it with its own 400 before any database read.
  useUserLoaderForTests(async (id) => (id === ADMIN_USER_ID ? { id, role: "admin", sessionVersion: 1 } : null));
  t.after(() => useUserLoaderForTests(null));
  const token = signUserSession(ADMIN_USER_ID, 1, config.sessionSecret);
  const allowed = await app.inject({
    method: "POST", url: "/api/shariah/assets/BTC/publications",
    headers: { cookie: `${SESSION_COOKIE}=${token}` }, payload: {},
  });
  assert.equal(allowed.statusCode, 400, allowed.body);
  assert.match(allowed.json().error, /assetId must be numeric/);
});

const ORDINARY_USER = "22222222-2222-4222-8222-222222222222";

// OWNER17:ACCT-B (rewritten from "an ordinary account's session is refused by the gate on every Shariah
// write"): every per-account Shariah write is in reach of an ordinary account (the handler then answers for
// THAT account — here its own validation 400s, so nothing is written); the installation-wide registry
// sync stays refused at the gate. Per-account ownership is proven in shariahAccountWritesDb.
test("the gate admits an ordinary account to its own Shariah writes and refuses the installation-wide sync", async (t) => {
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  config.sessionSecret = "shariah-route-test-session-secret-000000000000";
  t.after(() => Object.assign(config, previous));
  useUserLoaderForTests(async (id) => (id === ORDINARY_USER ? { id, role: "user", sessionVersion: 1 } : null));
  t.after(() => useUserLoaderForTests(null));
  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());

  const cookie = `${SESSION_COOKIE}=${signUserSession(ORDINARY_USER, 1, config.sessionSecret)}`;
  const sync = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: { cookie }, payload: {} });
  assert.equal(sync.statusCode, 403, "the shared registry sync is installation-wide");
  assert.match(sync.json().error, /installation-wide control/); // OWNER17:LANE-D: no "administrator" tier wording
  // Validation refusals that run before any database read: the gate let each one through.
  const own: Array<{ method: "POST" | "PUT"; url: string; payload: object }> = [
    { method: "POST", url: "/api/shariah/assets/BTC/evidence", payload: {} },
    { method: "POST", url: "/api/shariah/assets/BTC/publications", payload: {} },
    { method: "PUT", url: "/api/shariah/mode", payload: { mode: "sometimes" } },
    { method: "PUT", url: "/api/shariah/review-policy", payload: { reviewMaxAgeDays: -1 } },
    { method: "POST", url: "/api/shariah/legacy/adopt", payload: {} },
    { method: "POST", url: "/api/shariah/exchange/adopt", payload: {} },
  ];
  for (const route of own) {
    const res = await app.inject({ ...route, headers: { cookie } });
    assert.equal(res.statusCode, 400, `${route.method} ${route.url}: ${res.body}`);
  }
});

// ── Who is recorded as the operator, with authentication on ─────────────────

/** Answers the SQL of a publication, an import and a snapshot, and keeps every parameter. */
class AuditClient {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  private evidence = 0;
  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    this.calls.push({ sql: sql.trim(), params });
    const ok = (rows: unknown[]): QueryResult<T> =>
      ({ rows: rows as T[], rowCount: rows.length, command: "", oid: 0, fields: [] });
    if (/FROM shariah_asset_binance_mappings m/.test(sql)) {
      return ok([{ asset_id: "1", base_asset: "AAA", binance_available: true, lifecycle: "UNSCREENED", updated_at: null }]);
    }
    if (/INSERT INTO shariah_evidence/.test(sql)) return ok([{ id: String(100 + this.evidence++) }]);
    if (/SELECT id FROM shariah_evidence/.test(sql)) {
      return ok(Array.from({ length: this.evidence }, (_, i) => ({ id: String(100 + i) })));
    }
    if (/FROM shariah_assets a/.test(sql)) return ok([{ asset_id: "1", base_asset: "AAA", project_name: null }]);
    if (/INSERT INTO shariah_publications/.test(sql)) {
      return ok([{ publication_id: "77", published_at: "2026-09-02T00:00:00.000Z", reviewed_at: "2026-09-01T12:00:00.000Z" }]);
    }
    if (/INSERT INTO shariah_universe_snapshots/.test(sql)) {
      return ok([{ snapshot_id: "5", created_at: "2026-09-02T00:00:00.000Z" }]);
    }
    return ok([]);
  }
  /** The `published_by` of every publication row written. */
  publishedBy(): unknown[] {
    return this.calls.filter((c) => /INSERT INTO shariah_publications/.test(c.sql)).map((c) => c.params[8]);
  }
  createdBy(): unknown[] {
    return this.calls.filter((c) => /INSERT INTO shariah_universe_snapshots/.test(c.sql)).map((c) => c.params[3]);
  }
  release(): void { /* pooled client stand-in */ }
}

const OTHER_ADMIN = "44444444-4444-4444-8444-444444444444";
const ACCOUNTS: Record<string, { role: "admin" | "user"; email: string | null }> = {
  [ADMIN_USER_ID]: { role: "admin", email: null },
  [OTHER_ADMIN]: { role: "admin", email: "second.admin@example.test" },
  [ORDINARY_USER]: { role: "user", email: "standard@example.test" },
};

/**
 * The Shariah routes behind the real session resolution (`authenticate`, the
 * function the global gate calls), WITHOUT the gate's role refusal — so these
 * tests prove the route's own derivation of the operator and its own second
 * line of defence. The gate's 403 is the previous test.
 */
async function signedInApp(client: AuditClient, audit: Array<{ changedBy: string }> = []) {
  useUserLoaderForTests(async (id) => {
    const a = ACCOUNTS[id];
    return a ? { id, role: a.role, sessionVersion: 1 } : null;
  });
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    req.user = (await authenticate(readCookie(req.headers.cookie, SESSION_COOKIE)))?.user ?? null;
  });
  let stored: "off" | "enforce" = "enforce";
  await app.register(shariahRoutes, {
    connect: async () => client as unknown as PoolClient,
    operatorAccount: async (id: string) => (ACCOUNTS[id] ? { email: ACCOUNTS[id]!.email } : null),
    mode: { get: async () => stored, set: async (mode: "off" | "enforce") => { stored = mode; return mode; } },
    recordModeChange: async (input: { changedBy: string }) => { audit.push(input); },
    botEnforcement: { controlChannelConfigured: false },
  });
  return app;
}

function withAuthOn(t: { after: (fn: () => void) => void }) {
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  config.sessionSecret = "shariah-route-test-session-secret-000000000000";
  t.after(() => { Object.assign(config, previous); useUserLoaderForTests(null); });
}

const sessionFor = (id: string) => ({ cookie: `${SESSION_COOKIE}=${signUserSession(id, 1, config.sessionSecret)}` });

async function previewReceipt(app: FastifyInstance, payload: object, headers: Record<string, string> = {}) {
  const preview = await app.inject({ method: "POST", url: "/api/shariah/review-results/preview", headers, payload });
  assert.equal(preview.statusCode, 200, preview.body);
  return { ...headers, "x-shariah-review-receipt": preview.json<{ reviewReceipt: string }>().reviewReceipt };
}

const MANUAL_REVIEW = {
  classification: "REVIEW", reason: "Evidence is incomplete; kept in REVIEW.",
  reviewedAt: "2026-09-01T12:00:00.000Z", evidenceIds: [],
};

test("an administrator's account session publishes, imports and snapshots, attributed to that account", async (t) => {
  withAuthOn(t);
  const client = new AuditClient();
  const app = await signedInApp(client);
  t.after(() => app.close());

  // The built-in admin has no email: the configured admin name is the audit identity.
  const manual = await app.inject({
    method: "POST", url: "/api/shariah/assets/1/publications", headers: sessionFor(ADMIN_USER_ID), payload: MANUAL_REVIEW,
  });
  assert.equal(manual.statusCode, 201, manual.body);
  assert.equal(manual.json().publishedBy, "owner");

  const document = uncertainEligibleDocument();
  const imported = await app.inject({
    method: "POST", url: "/api/shariah/review-results/import?acknowledgedAssetIds=1",
    headers: await previewReceipt(app, document, sessionFor(ADMIN_USER_ID)), payload: document,
  });
  assert.equal(imported.statusCode, 201, imported.body);
  assert.equal(imported.json().importedCount, 1);

  const snapshot = await app.inject({ method: "POST", url: "/api/shariah/snapshots", headers: sessionFor(ADMIN_USER_ID) });
  assert.equal(snapshot.statusCode, 201, snapshot.body);
  assert.equal(snapshot.json().createdBy, "owner");

  // A second administrator account is recorded by its email, not as the owner.
  const second = await app.inject({
    method: "POST", url: "/api/shariah/assets/1/publications", headers: sessionFor(OTHER_ADMIN), payload: MANUAL_REVIEW,
  });
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().publishedBy, "second.admin@example.test");

  // What reached the database, not only what the reply says.
  assert.deepEqual(client.publishedBy(), ["owner", "owner", "second.admin@example.test"]);
  assert.deepEqual(client.createdBy(), ["owner"]);
});

// OWNER17:ACCT-B (rewritten): an ordinary account publishes as ITSELF (its own email, never the owner's);
// a request with no session is still refused by the routes themselves and nothing is written.
// LANE-D review L3: the in-route second lock answers with the gate's own body (code + sentence).
test("the installation-wide registry sync, mounted without the gate, refuses an ordinary account with the gate's body", async (t) => {
  withAuthOn(t);
  const client = new AuditClient();
  const app = await signedInApp(client);
  t.after(() => app.close());
  const sync = await app.inject({ method: "POST", url: "/api/shariah/universe/sync", headers: sessionFor(ORDINARY_USER), payload: {} });
  assert.equal(sync.statusCode, 403, sync.body);
  assert.equal(sync.json().code, "installation_control");
  assert.match(sync.json().error, /installation-wide control\. Only this installation's operator can use it/);
  assert.equal(client.calls.length, 0, "the refused sync touched the database");
});

test("an ordinary account's own publication is attributed to it; no session is refused by the routes and writes nothing", async (t) => {
  withAuthOn(t);
  const mine = new AuditClient();
  const ordinary = await signedInApp(mine);
  t.after(() => ordinary.close());
  const published = await ordinary.inject({
    method: "POST", url: "/api/shariah/assets/1/publications", headers: sessionFor(ORDINARY_USER), payload: MANUAL_REVIEW,
  });
  assert.equal(published.statusCode, 201, published.body);
  assert.equal(published.json().publishedBy, "standard@example.test");
  assert.deepEqual(mine.publishedBy(), ["standard@example.test"]);
  assert.ok(mine.calls.some((c) => /INSERT INTO shariah_publications/.test(c.sql) && c.params.includes(ORDINARY_USER)),
    "recorded under the ordinary account's own id");

  const client = new AuditClient();
  const audit: Array<{ changedBy: string }> = [];
  const app = await signedInApp(client, audit);
  t.after(() => app.close());

  for (const [headers, status] of [[{}, 401]] as const) {
    const manual = await app.inject({
      method: "POST", url: "/api/shariah/assets/1/publications", headers, payload: MANUAL_REVIEW,
    });
    assert.equal(manual.statusCode, status, manual.body);
    const imported = await app.inject({
      method: "POST", url: "/api/shariah/review-results/import?acknowledgedAssetIds=1",
      headers, payload: uncertainEligibleDocument(),
    });
    assert.equal(imported.statusCode, status, imported.body);
    const snapshot = await app.inject({ method: "POST", url: "/api/shariah/snapshots", headers });
    assert.equal(snapshot.statusCode, status, snapshot.body);
    const mode = await app.inject({ method: "PUT", url: "/api/shariah/mode", headers, payload: { mode: "off" } });
    assert.equal(mode.statusCode, status, mode.body);
  }
  assert.deepEqual(client.calls, [], "a request without a session reached the database");
  assert.deepEqual(audit, [], "a refused mode change was recorded");
});

test("a pre-accounts admin cookie is resolved by the gate to the admin and publishes as the admin", async (t) => {
  withAuthOn(t);
  // R26 F-PLAT-3: legacy cookies are refused unless the explicit migration setting is on.
  config.acceptLegacyAdminSession = true;
  const client = new AuditClient();
  const app = await signedInApp(client);
  t.after(() => app.close());

  const legacy = { cookie: `${SESSION_COOKIE}=${signSession("owner", config.sessionSecret)}` };
  const manual = await app.inject({
    method: "POST", url: "/api/shariah/assets/1/publications", headers: legacy, payload: MANUAL_REVIEW,
  });
  assert.equal(manual.statusCode, 201, manual.body);
  assert.equal(manual.json().publishedBy, "owner");

  // A legacy-shaped cookie for any other name is not a session.
  const forged = { cookie: `${SESSION_COOKIE}=${signSession("someone-else", config.sessionSecret)}` };
  const refused = await app.inject({
    method: "POST", url: "/api/shariah/assets/1/publications", headers: forged, payload: MANUAL_REVIEW,
  });
  assert.equal(refused.statusCode, 401);
});

test("a mode change records the signed-in administrator, never an unknown operator", async (t) => {
  withAuthOn(t);
  const audit: Array<{ changedBy: string }> = [];
  const app = await signedInApp(new AuditClient(), audit);
  t.after(() => app.close());

  const off = await app.inject({ method: "PUT", url: "/api/shariah/mode", headers: sessionFor(OTHER_ADMIN), payload: { mode: "off" } });
  assert.equal(off.statusCode, 200, off.body);
  const on = await app.inject({ method: "PUT", url: "/api/shariah/mode", headers: sessionFor(ADMIN_USER_ID), payload: { mode: "enforce" } });
  assert.equal(on.statusCode, 200, on.body);
  assert.deepEqual(audit.map((a) => a.changedBy), ["second.admin@example.test", "owner"]);
});

/** Records every statement, so "nothing reached the database" is checkable. */
class RecordingClient {
  readonly statements: string[] = [];
  async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
    this.statements.push(sql);
    return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
  }
  release(): void { /* pooled client stand-in */ }
}

async function routeApp(client: RecordingClient) {
  const app = Fastify({ logger: false });
  await app.register(shariahRoutes, {
    connect: async () => client as unknown as PoolClient,
  });
  return app;
}

test("an incomplete publication is refused as a 400 without touching the database", async (t) => {
  const previous = { ...config };
  config.authEnabled = false;
  t.after(() => Object.assign(config, previous));

  const client = new RecordingClient();
  const app = await routeApp(client);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/shariah/assets/7/publications",
    payload: { classification: "ELIGIBLE" },
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /requires a reason/);
  assert.deepEqual(client.statements, []);
});

test("a non-numeric asset or snapshot id is refused before any lookup", async (t) => {
  const previous = { ...config };
  config.authEnabled = false;
  t.after(() => Object.assign(config, previous));

  const client = new RecordingClient();
  const app = await routeApp(client);
  t.after(() => app.close());

  for (const url of [
    "/api/shariah/assets/BTC/publications",
    "/api/shariah/assets/1;DROP/publications",
  ]) {
    const response = await app.inject({ method: "POST", url, payload: { classification: "REVIEW" } });
    assert.equal(response.statusCode, 400, url);
    assert.match(response.json().error, /assetId must be numeric/);
  }

  const snapshot = await app.inject({ method: "GET", url: "/api/shariah/snapshots/abc" });
  assert.equal(snapshot.statusCode, 400);
  assert.deepEqual(client.statements, []);
});

// ── The batch review workflow at the HTTP boundary ─────────────────────────

function registryAsset(over: Partial<ShariahAssetState> & { assetId: string; baseAsset: string }): ShariahAssetState {
  return {
    projectName: null, binanceAvailable: true, classification: "REVIEW", lifecycle: "UNSCREENED",
    effectiveStatus: "REVIEW", policyVersion: TS_SHARIAH_V1, reason: null, prohibitedCategories: [],
    reviewedAt: null, publishedAt: null, updatedAt: "2026-08-01T00:00:00.000Z",
    currentPublicationId: null, legacyReference: null, ...over,
  };
}

const PACK_REGISTRY: ShariahAssetState[] = [
  registryAsset({ assetId: "5", baseAsset: "ZZZ", lifecycle: "SCREENED", classification: "ELIGIBLE",
    effectiveStatus: "ELIGIBLE", reviewedAt: "2026-08-01T00:00:00.000Z" }),
  registryAsset({ assetId: "1", baseAsset: "AAA" }),
  registryAsset({ assetId: "3", baseAsset: "CCC", lifecycle: "STALE", classification: "EXCLUDED" }),
  registryAsset({ assetId: "2", baseAsset: "BBB" }),
];

async function packApp(reads: { calls: number }) {
  const app = Fastify({ logger: false });
  await app.register(shariahRoutes, {
    connect: async () => { throw new Error("the review pack must not take a pooled connection"); },
    reviewPackReads: {
      listAllAssets: async () => { reads.calls += 1; return PACK_REGISTRY; },
      loadReviewPackContext: async () => ({ publications: new Map(), evidence: new Map() }),
      getReviewPolicy: async () => ({ reviewMaxAgeDays: null }),
    },
  });
  return app;
}

test("a review pack can be exactly the assets the operator chose, in the queue's own priority", async (t) => {
  const reads = { calls: 0 };
  const app = await packApp(reads);
  t.after(() => app.close());

  const response = await app.inject({ method: "GET", url: "/api/shariah/review-pack?assetIds=5,1,3" });
  assert.equal(response.statusCode, 200, response.body);
  const pack = response.json() as { assets: Array<{ assetId: string }>; assetCount: number; batchSize: number };
  // STALE first, then UNSCREENED, then the settled ELIGIBLE the operator asked
  // for by name — BBB was not chosen and is not there.
  assert.deepEqual(pack.assets.map((a) => a.assetId), ["3", "1", "5"]);
  assert.equal(pack.assetCount, 3);
  assert.equal(pack.batchSize, 3);

  // The queue path is unchanged: settled ZZZ is not in it, and size applies.
  const queue = await app.inject({ method: "GET", url: "/api/shariah/review-pack?size=2" });
  assert.deepEqual((queue.json() as { assets: Array<{ assetId: string }> }).assets.map((a) => a.assetId), ["3", "1"]);
  const settled = await app.inject({ method: "GET", url: "/api/shariah/review-pack?includeSettled=true" });
  assert.ok((settled.json() as { assets: Array<{ assetId: string }> }).assets.some((a) => a.assetId === "5"));
});

test("an unknown, malformed, oversized or size-capped selection is a 400 that names the problem", async (t) => {
  const reads = { calls: 0 };
  const app = await packApp(reads);
  t.after(() => app.close());

  const unknown = await app.inject({ method: "GET", url: "/api/shariah/review-pack?assetIds=1,404,3,405" });
  assert.equal(unknown.statusCode, 400);
  assert.match(unknown.json().error, /unknown assetIds: 404, 405/);
  assert.deepEqual(unknown.json().unknownAssetIds, ["404", "405"]);

  const before = reads.calls;
  for (const url of [
    "/api/shariah/review-pack?assetIds=1,BTC",
    "/api/shariah/review-pack?assetIds=1,1",
    "/api/shariah/review-pack?assetIds=",
    `/api/shariah/review-pack?assetIds=${Array.from({ length: 101 }, (_, i) => i + 1).join(",")}`,
    "/api/shariah/review-pack?assetIds=1,3&size=1",
  ]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 400, url);
  }
  assert.equal(reads.calls, before, "a refused selection still read the registry");
});

/** Answers just enough of the import's SQL for one UNSCREENED asset, AAA (#1). */
class ImportClient {
  readonly statements: string[] = [];
  private readonly inserted: string[] = [];
  async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
    this.statements.push(sql.trim());
    const ok = (rows: unknown[]): QueryResult<T> =>
      ({ rows: rows as T[], rowCount: rows.length, command: "", oid: 0, fields: [] });
    if (/FROM shariah_asset_binance_mappings m/.test(sql)) {
      return ok([{ asset_id: "1", base_asset: "AAA", binance_available: true, lifecycle: "UNSCREENED", updated_at: null }]);
    }
    if (/INSERT INTO shariah_evidence/.test(sql)) {
      const id = String(100 + this.inserted.length);
      this.inserted.push(id);
      return ok([{ id }]);
    }
    if (/SELECT id FROM shariah_evidence/.test(sql)) return ok(this.inserted.map((id) => ({ id })));
    if (/FROM shariah_assets a/.test(sql)) return ok([{ asset_id: "1", base_asset: "AAA", project_name: null }]);
    if (/INSERT INTO shariah_publications/.test(sql)) {
      return ok([{ publication_id: "77", published_at: "2026-09-02T00:00:00.000Z", reviewed_at: "2026-09-01T12:00:00.000Z" }]);
    }
    return ok([]);
  }
  release(): void { /* pooled client stand-in */ }
}

function uncertainEligibleDocument(): Record<string, unknown> {
  return {
    format: "TS_SHARIAH_REVIEW_RESULTS_V1", policyVersion: TS_SHARIAH_V1,
    researchCompletedAt: "2026-09-01T12:00:00.000Z", packGeneratedAt: "2026-09-01T08:00:00.000Z",
    results: [{
      assetId: "1", baseAsset: "AAA", policyVersion: TS_SHARIAH_V1, classification: "ELIGIBLE",
      answers: {
        project: "A synthetic ledger.", tokenFunction: "Pays fees.", rightsExposure: "No claim.",
        coreActivities: "Operating a ledger.", prohibitedEvidence: "None found.",
        evidenceSufficiency: "Mostly consistent.",
      },
      reason: "Core activity is a neutral ledger.",
      prohibitedCategories: [],
      evidence: [{ url: "https://example.com/docs", title: "Docs", publisher: "Example",
        retrievedAt: "2026-09-01T10:00:00.000Z", note: "Describes the ledger." }],
      unresolvedUncertainties: ["Treasury use of funds is undisclosed."],
    }],
  };
}

async function importApp(client: ImportClient, connects: { n: number }) {
  const app = Fastify({ logger: false });
  await app.register(shariahRoutes, {
    connect: async () => { connects.n += 1; return client as unknown as PoolClient; },
  });
  return app;
}

test("the preview shows the whole decision, and flags an ELIGIBLE that lists open questions", async (t) => {
  const previous = { ...config };
  config.authEnabled = false;
  t.after(() => Object.assign(config, previous));
  const client = new ImportClient();
  const app = await importApp(client, { n: 0 });
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/shariah/review-results/preview", payload: uncertainEligibleDocument(),
  });
  assert.equal(response.statusCode, 200, response.body);
  const preview = response.json();
  assert.equal(preview.packGeneratedAt, "2026-09-01T08:00:00.000Z");
  assert.deepEqual(preview.acknowledgementRequired, ["1"]);
  const row = preview.results[0];
  assert.equal(row.reason, "Core activity is a neutral ledger.");
  assert.equal(row.answers.coreActivities, "Operating a ledger.");
  assert.deepEqual(row.evidence[0], { url: "https://example.com/docs", title: "Docs", publisher: "Example",
    retrievedAt: "2026-09-01T10:00:00.000Z", note: "Describes the ledger." });
  assert.deepEqual(row.unresolvedUncertainties, ["Treasury use of funds is undisclosed."]);
  assert.equal(row.requiresAcknowledgement, true);
  assert.equal(client.statements.some((s) => /^(INSERT|BEGIN)/.test(s)), false, "a preview wrote");
});

test("an import refuses an unacknowledged ELIGIBLE-with-uncertainties as a 400 naming the asset and field", async (t) => {
  const previous = { ...config };
  config.authEnabled = false;
  t.after(() => Object.assign(config, previous));
  const client = new ImportClient();
  const connects = { n: 0 };
  const app = await importApp(client, connects);
  t.after(() => app.close());

  const document = uncertainEligibleDocument();
  const headers = await previewReceipt(app, document);
  const refused = await app.inject({
    method: "POST", url: "/api/shariah/review-results/import", headers, payload: document,
  });
  assert.equal(refused.statusCode, 400);
  const issue = refused.json().issues.find((i: { field?: string }) => i.field === "unresolvedUncertainties");
  assert.ok(issue, refused.body);
  assert.equal(issue.assetId, "1");
  assert.equal(issue.baseAsset, "AAA");
  assert.equal(client.statements.some((s) => /^(INSERT|BEGIN)/.test(s)), false, "a refused import wrote");

  // A malformed acknowledgement is refused before a connection is even taken.
  const before = connects.n;
  const malformed = await app.inject({
    method: "POST", url: "/api/shariah/review-results/import?acknowledgedAssetIds=AAA",
    headers, payload: document,
  });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.json().issues[0].field, "acknowledgedAssetIds");
  assert.equal(connects.n, before);

  // And with the operator's acknowledgement, the same file publishes.
  const accepted = await app.inject({
    method: "POST", url: "/api/shariah/review-results/import?acknowledgedAssetIds=1",
    headers, payload: document,
  });
  assert.equal(accepted.statusCode, 201, accepted.body);
  assert.equal(accepted.json().importedCount, 1);
});

test("legacy import refuses missing receipts, changed documents, and another administrator's receipt", async (t) => {
  withAuthOn(t);
  const client = new AuditClient();
  const app = await signedInApp(client);
  t.after(() => app.close());
  const document = uncertainEligibleDocument();
  const owner = sessionFor(ADMIN_USER_ID);
  const receipt = await previewReceipt(app, document, owner);
  const edited = uncertainEligibleDocument();
  (edited.results as Array<Record<string, unknown>>)[0]!.reason = "Changed after preview.";
  const url = "/api/shariah/review-results/import?acknowledgedAssetIds=1";
  for (const [headers, payload] of [[owner, document], [receipt, edited],
    [{ ...receipt, ...sessionFor(OTHER_ADMIN) }, document]] as const) {
    const response = await app.inject({ method: "POST", url, headers, payload });
    assert.equal(response.statusCode, 409, response.body);
  }
  assert.deepEqual(client.publishedBy(), []);
});

test("a publication's source is read back: manual, review_import, or unknown for old rows", () => {
  const row = (source: string | null): PublicationRow => ({
    publication_id: "9", asset_id: "1", policy_version: TS_SHARIAH_V1, classification: "REVIEW",
    reason: "r", prohibited_categories: null, base_asset_at_publication: "AAA",
    project_name_at_publication: null, reviewed_at: "2026-09-01T00:00:00.000Z",
    published_at: "2026-09-01T00:00:00.000Z", published_by: "owner", source, evidence_ids: null,
  });
  assert.equal(toPublication(row("manual")).source, "manual");
  assert.equal(toPublication(row("review_import")).source, "review_import");
  // Rows from before migration 043 are NULL, and stay unknown rather than guessed.
  assert.equal(toPublication(row(null)).source, null);
  assert.equal(toPublication(row("something-else")).source, null);
});
