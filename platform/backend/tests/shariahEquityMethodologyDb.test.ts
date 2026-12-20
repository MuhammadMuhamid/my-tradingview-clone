/**
 * Owner decision item 6 (R20-08) against real PostgreSQL: the personal stock
 * methodology setting, the account's own equity facts (import → explicit
 * adoption), and the gate reading them — per account, never across accounts,
 * never touching crypto Mode or decisions.
 *
 * SYNTHETIC FIXTURES ONLY (tests/shariahAaoifi.test.ts `cleanFacts`): no real
 * company is classified. The fixture drops and recreates the configured
 * loopback test database.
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
import { getShariahMode } from "../src/shariah/mode";
import type { RequestUser } from "../src/security/requestUser";
import { cleanFacts } from "./support/aaoifiFixtures";

const ADMIN = "00000000-0000-4000-8000-000000000001";
const FRIEND = "55555555-5555-4555-8555-555555555555";
const USERS: Record<string, RequestUser> = {
  admin: { id: ADMIN, role: "admin", sessionVersion: 1 },
  friend: { id: FRIEND, role: "user", sessionVersion: 1 },
};
const STOCK = "instrument:v1:NASDAQ:stock:FIXT:USD:USD:cash";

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

async function appFor(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    req.user = typeof who === "string" ? USERS[who] ?? null : null;
  });
  await app.register(shariahRoutes, {
    connect: () => pool.connect() as Promise<PoolClient>,
    operatorAccount: async (userId: string) => ({ email: userId === FRIEND ? "friend@example.test" : "owner@example.test" }),
  });
  return app;
}

test("R20-08 AAOIFI: personal methodology, explicit fact adoption, per-account gate", async (t) => {
  const unavailable = await prepareDatabase().catch((error: Error) => error.message);
  if (unavailable) throw new Error(`VALIDATION INCOMPLETE: PostgreSQL prerequisite unavailable: ${unavailable}`);
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  t.after(async () => { Object.assign(config, previous); await closePool(); });
  await query("INSERT INTO users (id, email, display_name, role) VALUES ($1, 'friend@example.test', '', 'user') ON CONFLICT DO NOTHING", [FRIEND]);
  const app = await appFor();
  t.after(() => app.close());
  type Who = "admin" | "friend";
  const send = (method: "GET" | "POST" | "PUT", url: string, who: Who, payload?: unknown) =>
    app.inject({ method, url, headers: { "x-test-user": who }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  const enforce = { readMode: async () => "enforce" as const };
  const buy = (userId: string, symbol = STOCK) => evaluateShariahGate({ symbol, side: "BUY", userId }, enforce);

  await t.test("default: no methodology for any account; stocks stay unassessed exactly as before", async () => {
    for (const who of ["admin", "friend"] as const) {
      const res = await send("GET", "/api/shariah/equity-methodology", who);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().selected, null);
      assert.equal(res.json().profiles[0].id, "AAOIFI_SS21_TS1");
    }
    const r = await buy(ADMIN);
    assert.equal(r.allowed, false);
    assert.equal(r.instrumentRule, "equity_fund_unassessed");
  });

  let adminFactSet = "";
  await t.test("import stores facts NOT in force; adoption is explicit and per account", async () => {
    const bad = await send("POST", "/api/shariah/equity-facts/import", "admin", { facts: cleanFacts((f) => { f.financials.interestBearingDebt = "-1"; }) });
    assert.equal(bad.statusCode, 400);
    assert.ok(bad.json().problems.some((p: string) => /non-negative decimal/.test(p)));
    const imp = await send("POST", "/api/shariah/equity-facts/import", "admin", { facts: cleanFacts(), sourceLabel: "synthetic fixture" });
    assert.equal(imp.statusCode, 200, imp.body);
    adminFactSet = imp.json().factSet.factSetId;
    assert.equal(imp.json().factSet.state, "imported");
    assert.equal(imp.json().factSet.preview.status, "ELIGIBLE", "preview only");
    // Same document again: the same row, not a duplicate.
    assert.equal((await send("POST", "/api/shariah/equity-facts/import", "admin", { facts: cleanFacts() })).json().factSet.factSetId, adminFactSet);
    // Selecting AAOIFI without adopting: still REVIEW (imported facts are not in force).
    assert.equal((await send("PUT", "/api/shariah/equity-methodology", "admin", { methodology: "AAOIFI_SS21_TS1" })).statusCode, 400,
      "selection needs confirm: true");
    const sel = await send("PUT", "/api/shariah/equity-methodology", "admin", { methodology: "AAOIFI_SS21_TS1", confirm: true });
    assert.equal(sel.statusCode, 200, sel.body);
    assert.deepEqual(sel.json(), { selected: "AAOIFI_SS21_TS1", previous: null });
    const before = await buy(ADMIN);
    assert.equal(before.allowed, false);
    assert.equal(before.instrumentRule, "equity_methodology");
    assert.match(before.reason!, /No adopted facts for this exact listing/);
    // The friend cannot see or adopt the admin's facts.
    assert.equal((await send("POST", `/api/shariah/equity-facts/${adminFactSet}/adopt`, "friend")).statusCode, 404);
    assert.deepEqual((await send("GET", "/api/shariah/equity-facts", "friend")).json().factSets, []);
    const adopt = await send("POST", `/api/shariah/equity-facts/${adminFactSet}/adopt`, "admin");
    assert.equal(adopt.statusCode, 200, adopt.body);
    assert.equal(adopt.json().factSet.state, "adopted");
    assert.equal(adopt.json().factSet.adoptedBy, "owner@example.test");
    const after = await buy(ADMIN);
    assert.equal(after.allowed, true, "AAOIFI ELIGIBLE (synthetic, cited market values) clears the admin's BUY");
    assert.equal(after.equity?.factSetId, adminFactSet);
  });

  await t.test("two accounts: the friend (none selected) is unchanged even after importing and adopting the same facts", async () => {
    const imp = await send("POST", "/api/shariah/equity-facts/import", "friend", { facts: cleanFacts() });
    assert.equal(imp.statusCode, 200, imp.body);
    assert.notEqual(imp.json().factSet.factSetId, adminFactSet, "each account holds its own copy");
    assert.equal((await send("POST", `/api/shariah/equity-facts/${imp.json().factSet.factSetId}/adopt`, "friend")).statusCode, 200);
    const friend = await buy(FRIEND);
    assert.equal(friend.allowed, false);
    assert.equal(friend.instrumentRule, "equity_fund_unassessed", "no methodology selected → unassessed");
    // And the status read agrees, per account.
    const status = await send("GET", `/api/shariah/status?symbol=${encodeURIComponent(STOCK)}`, "friend");
    assert.equal(status.json().equity, null);
    const adminStatus = await send("GET", `/api/shariah/status?symbols=${encodeURIComponent(STOCK)}`, "admin");
    assert.equal(adminStatus.json().statuses[0].equity.evaluation.status, "ELIGIBLE");
    assert.equal(adminStatus.json().statuses[0].instrumentRule, "equity_methodology");
  });

  await t.test("a newer document supersedes; an older one cannot replace it; facts are immutable", async () => {
    const newer = cleanFacts((f) => { f.financials.balanceSheetDate = "2026-09-30"; f.financials.incomePeriodStart = "2025-10-01";
      f.financials.incomePeriodEnd = "2026-09-30"; f.financials.statementKind = "latest_reported";
      f.marketCap.asOf = "2026-09-30"; f.financials.interestBearingDebt = "350"; });
    const imp = await send("POST", "/api/shariah/equity-facts/import", "admin", { facts: newer });
    const newerId = imp.json().factSet.factSetId;
    assert.equal(imp.json().factSet.preview.status, "EXCLUDED");
    assert.equal((await buy(ADMIN)).allowed, true, "importing alone changes nothing");
    assert.equal((await send("POST", `/api/shariah/equity-facts/${newerId}/adopt`, "admin")).statusCode, 200);
    const now = await buy(ADMIN);
    assert.equal(now.allowed, false);
    assert.equal(now.context.effectiveStatus, "EXCLUDED");
    assert.match(now.reason!, /§3\/4\/2/);
    const list = (await send("GET", "/api/shariah/equity-facts", "admin")).json().factSets as Array<{ factSetId: string; state: string }>;
    assert.equal(list.find((r) => r.factSetId === adminFactSet)!.state, "superseded");
    // Re-import of the old document is a new row, but adopting it over a newer balance sheet is refused.
    const old = await send("POST", "/api/shariah/equity-facts/import", "admin", { facts: cleanFacts() });
    const superseded = await send("POST", `/api/shariah/equity-facts/${adminFactSet}/adopt`, "admin");
    assert.equal(superseded.statusCode, 409);
    assert.match(superseded.json().error, /superseded by later adopted facts.*at least as recent/);
    const refused = await send("POST", `/api/shariah/equity-facts/${old.json().factSet.factSetId}/adopt`, "admin");
    assert.equal(refused.statusCode, 409);
    assert.match(refused.json().error, /older document cannot replace/);
    await assert.rejects(query("UPDATE shariah_equity_fact_sets SET facts = '{}'::jsonb WHERE fact_set_id = $1", [newerId]),
      /immutable/);
  });

  await t.test("switching back to none: stocks unassessed again; nothing re-approved; crypto Mode untouched; history kept", async () => {
    const modeBefore = await getShariahMode(ADMIN);
    const none = await send("PUT", "/api/shariah/equity-methodology", "admin", { methodology: null, confirm: true });
    assert.deepEqual(none.json(), { selected: null, previous: "AAOIFI_SS21_TS1" });
    assert.equal((await buy(ADMIN)).instrumentRule, "equity_fund_unassessed");
    assert.equal(await getShariahMode(ADMIN), modeBefore, "the crypto Mode is not changed by the stock methodology");
    // A crypto listing's answer is untouched (no decision → REVIEW, as before).
    const btc = await evaluateShariahGate({ symbol: "BTCUSDT", side: "BUY", userId: ADMIN }, enforce);
    assert.equal(btc.equity, null);
    assert.equal(btc.instrumentRule, null);
    const changes = (await send("GET", "/api/shariah/equity-methodology", "admin")).json().changes;
    assert.deepEqual(changes.map((c: { from: string | null; to: string | null }) => [c.from, c.to]),
      [["AAOIFI_SS21_TS1", null], [null, "AAOIFI_SS21_TS1"]]);
    assert.equal((await send("GET", "/api/shariah/equity-methodology", "friend")).json().changes.length, 0);
    // The adopted facts stay adopted (re-selecting needs no new research round).
    await send("PUT", "/api/shariah/equity-methodology", "admin", { methodology: "AAOIFI_SS21_TS1", confirm: true });
    assert.equal((await buy(ADMIN)).context.effectiveStatus, "EXCLUDED");
  });

  await t.test("deleting the friend's account deletes its methodology and facts only", async () => {
    await send("PUT", "/api/shariah/equity-methodology", "friend", { methodology: "AAOIFI_SS21_TS1", confirm: true });
    await query("DELETE FROM users WHERE id = $1", [FRIEND]);
    for (const table of ["shariah_account_equity_methodology", "shariah_equity_methodology_changes", "shariah_equity_fact_sets"]) {
      assert.equal((await query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [FRIEND])).rowCount, 0, table);
      assert.ok(((await query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [ADMIN])).rowCount ?? 0) > 0, `${table} (admin kept)`);
    }
  });
});
