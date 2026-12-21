/**
 * R26 M-1 (owner decision 2026-12-21) against real PostgreSQL: the owning
 * account's scoped attestation for a third-party / custom automation receiver
 * — read, made (explicit statement + step-up), invalidated by an edit of the
 * receiver or pair, revoked, never another account's — and the live
 * test-signal path refusing an unattested BUY under Shariah Mode. Nothing is
 * delivered anywhere (the refused BUY stops before any network call).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_attestation`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(ownUrl.hostname)) return "loopback test database only";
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

const A = "00000000-0000-4000-8000-000000000001";
const B = "66666666-6666-4666-8666-666666666666";

test("R26 M-1: scoped receiver attestations", async (t) => {
  const unavailable = await prepare();
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: ${unavailable}`);
  const { config } = await import("../src/config");
  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const deploymentRepo = await import("../src/repositories/deployments");
  const { deploymentRoutes } = await import("../src/api/routes/deployments");
  const { ATTESTATION_STATEMENT_VERSION } = await import("../src/shariah/automationAttestation");
  const Fastify = (await import("fastify")).default;
  await migrate();
  const previous = { ...config };
  config.liveTestEnabled = true;
  t.after(async () => { Object.assign(config, previous); await closePool(); });
  await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, 'b@example.test', '', 'user') ON CONFLICT DO NOTHING", [B]);
  await query("INSERT INTO symbols (symbol, base_asset, quote_asset) VALUES ('BTCUSDT', 'BTC', 'USDT'), ('ETHUSDT', 'ETH', 'USDT') ON CONFLICT DO NOTHING");
  const strategy = (await query<{ id: number }>("SELECT id FROM strategies ORDER BY id LIMIT 1")).rows[0]!.id;
  const dep = await deploymentRepo.createDeployment({ strategyId: strategy, symbol: "BTCUSDT", timeframe: "15m",
    params: {} as never, delivery: "custom", webhookUrl: "https://receiver.example.test/hook",
    secret: "s".repeat(40), buyQuoteQty: 10, ownerUserId: A });
  const paper = await deploymentRepo.createDeployment({ strategyId: strategy, symbol: "BTCUSDT", timeframe: "15m",
    params: {} as never, delivery: "paper", buyQuoteQty: 10, ownerUserId: A });

  let stepUps = 0;
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = who === "b" ? { id: B, role: "user", sessionVersion: 1 } : { id: A, role: "admin", sessionVersion: 1 };
  });
  await app.register(deploymentRoutes((() => ({})) as never, {
    stepUp: async () => { stepUps += 1; return {} as never; },
    riskLimits: async () => ({ tradingHalted: false, haltedReason: null }),
    accountControls: async () => ({ halted: false, haltedReason: null, entriesPaused: false, entriesPausedReason: null }),
    shariah: { readMode: async () => "enforce" as const,
      lookupBaseAsset: async (b) => ({ assetId: "7", baseAsset: b, effectiveStatus: "ELIGIBLE", currentPublicationId: "9" }) },
  }));
  t.after(() => app.close());
  const call = (method: string, url: string, payload?: unknown, who: "a" | "b" = "a") =>
    app.inject({ method: method as "GET", url, headers: { "x-test-user": who }, payload: payload as Record<string, unknown> });
  const path = `/api/deployments/${dep.id}/shariah-attestation`;
  const testBuy = () => call("POST", `/api/deployments/${dep.id}/test-signal`, { action: "buy", confirmation: "LIVE_TEST" });

  await t.test("unattested: read says required; the live test BUY is refused with the reason", async () => {
    const read = (await call("GET", path)).json();
    assert.deepEqual([read.receiver, read.required, read.current, read.attestation], ["third_party", true, false, null]);
    assert.match(read.statement, /Spot, only this automation's pair/);
    const refused = await testBuy();
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(refused.json().code, "shariah_unattested_receiver");
    assert.match(refused.json().error, /no attestation/);
  });

  await t.test("making one needs the exact current statement and a step-up; another account cannot", async () => {
    assert.equal((await call("POST", path, { confirm: true })).statusCode, 400);
    assert.equal((await call("POST", path, { confirm: true, statementVersion: "TS_AUTOMATION_SPOT_LONG_V0" })).statusCode, 400);
    assert.equal(stepUps, 0, "no credential is asked before the statement is confirmed");
    assert.equal((await call("POST", path, { confirm: true, statementVersion: ATTESTATION_STATEMENT_VERSION }, "b")).statusCode, 404);
    assert.equal((await call("GET", path, undefined, "b")).statusCode, 404);
    const made = await call("POST", path, { confirm: true, statementVersion: ATTESTATION_STATEMENT_VERSION });
    assert.equal(made.statusCode, 201, made.body);
    assert.equal(stepUps, 1);
    assert.equal((await call("GET", path)).json().current, true);
    // The gate now passes: the route goes on to read a ticker, which this test does not serve.
    config.binanceMarketDataBaseUrl = "http://127.0.0.1:9";
    const passed = await testBuy();
    assert.notEqual(passed.statusCode, 403, passed.body);
  });

  await t.test("editing the receiver makes it stale (scoped); re-attesting restores it; revoking ends it", async () => {
    const before = (await deploymentRepo.getDeployment(dep.id))!;
    // The repository edit every PATCH ends in (the route's host allow-list is not what this tests).
    assert.ok(await deploymentRepo.updateDeployment(dep.id, { webhookUrl: "https://other-receiver.example.test/hook" },
      before.revision));
    const read = (await call("GET", path)).json();
    assert.equal(read.current, false);
    assert.match(read.staleBecause, /receiver changed/);
    assert.equal((await testBuy()).statusCode, 403);
    assert.equal((await call("POST", path, { confirm: true, statementVersion: ATTESTATION_STATEMENT_VERSION })).statusCode, 201);
    assert.equal((await call("GET", path)).json().current, true);
    assert.deepEqual((await call("DELETE", path)).json(), { revoked: 2 }, "every earlier attestation of it is revoked");
    assert.equal((await call("GET", path)).json().staleBecause, "it was revoked");
    assert.equal((await testBuy()).statusCode, 403);
    assert.deepEqual((await call("DELETE", path)).json(), { revoked: 0 }, "revoking twice is harmless");
  });

  await t.test("not applicable to paper (internal) receivers", async () => {
    const r = await call("POST", `/api/deployments/${paper.id}/shariah-attestation`,
      { confirm: true, statementVersion: ATTESTATION_STATEMENT_VERSION });
    assert.equal(r.statusCode, 409);
    assert.equal((await call("GET", `/api/deployments/${paper.id}/shariah-attestation`)).json().required, false);
  });
});
