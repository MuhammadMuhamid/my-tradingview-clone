/**
 * Package routes through the real API and session gate, against PostgreSQL,
 * since Packages were retired (owner mission §8.4, X-21): every route that
 * would start new pooled activity or manage members answers 410 for every
 * account, the owner included, and changes nothing; the reads stay; and the
 * money already recorded can still be wound down (a cohort holding it can be
 * advanced, a settled cohort's value paid out with a re-entered credential).
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_package_routes`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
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

test("package routes", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { hashPassword } = await import("../src/security/session");
  const { loginLimiter, twoFactorLimiter } = await import("../src/security/rateLimit");
  const { startTotpSetup, enableTotp } = await import("../src/repositories/accountSecurity");
  const { totpCode, totpStepAt } = await import("../src/security/twoFactor");
  const { forgetUser } = await import("../src/security/requestUser");
  const repo = await import("../src/repositories/packages");
  const { RETIRED_PACKAGE_ROUTES } = await import("../src/api/routes/packages");
  after(() => closePool());
  await migrate();

  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    adminUsername: config.adminUsername, adminPasswordHash: config.adminPasswordHash, emailFrom: config.emailFrom };
  Object.assign(config, { authEnabled: true, sessionSecret: "package-routes-test-secret-00000000000000000",
    allowSignups: true, adminUsername: "owner", adminPasswordHash: hashPassword("owner password"), emailFrom: "" });
  t.after(() => Object.assign(config, previous));
  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  const cookieOf = (res: { headers: Record<string, unknown> }) =>
    `srtrend_session=${/srtrend_session=([^;]+)/.exec(String(res.headers["set-cookie"]))![1]}`;
  const call = (cookie: string | null, method: string, url: string, payload?: object) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, ...(cookie ? { headers: { cookie } } : {}), ...(payload ? { payload } : {}) });
  };
  const admin = cookieOf(await call(null, "POST", "/api/auth/login", { username: "owner", password: "owner password" }));
  const signUp = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: "correct horse battery" });
    return { cookie: cookieOf(res), id: (res.json() as { user: { id: string } }).user.id };
  };
  const secure = async (userId: string) => {
    await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [userId]);
    await startTotpSetup(userId, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    await enableTotp(userId);
    forgetUser(userId);
  };

  const alice = await signUp("alice@example.com");
  const bob = await signUp("bob@example.com");
  await query("INSERT INTO symbols (symbol) VALUES ('BTCUSDT') ON CONFLICT DO NOTHING").catch(() => undefined);
  const strategyId = (await query<{ id: number }>("SELECT id FROM strategies ORDER BY id LIMIT 1")).rows[0]!.id;
  const deployment = (await query<{ id: string }>(
    "INSERT INTO deployments (strategy_id, symbol, timeframe, params) VALUES ($1, 'BTCUSDT', '15m', '{}') RETURNING id",
    [strategyId])).rows[0]!.id;

  const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
  // Records as an earlier release would have left them (written through the
  // ledger directly; no route can create them any more): an active package
  // with an upcoming cohort holding Alice's join request and Bob's deposit,
  // and a cohort that has already ended, with Bob's money in it.
  const packageId = await repo.createPackage({ name: "Trend 1M", term: "month", minAmount: "100", tradePercent: "25",
    joinInstructions: "Send USDT on TRC20.", actor: ADMIN_ID });
  await repo.attachDeployment(packageId, deployment, ADMIN_ID);
  await repo.setPackageStatus(packageId, "active", ADMIN_ID);
  const cohortId = await repo.scheduleNextCohort(packageId, new Date());
  const emptyCohort = await repo.scheduleNextCohort(packageId, new Date());
  await secure(alice.id);
  const aliceM = await repo.requestMembership(alice.id, cohortId);
  const bobM = await repo.addMember(bob.id, cohortId, ADMIN_ID);
  await repo.recordDeposit({ membershipId: bobM, amount: "500", reference: "trc20-tx-1", actor: ADMIN_ID, idempotencyKey: "deposit-bob-1" });
  const old = await repo.createPackage({ name: "Old", term: "month", minAmount: "0", tradePercent: "25", actor: ADMIN_ID });
  const past = new Date("2026-01-10T00:00:00Z");
  const endedCohort = await repo.scheduleNextCohort(old, past);
  const bobOld = await repo.addMember(bob.id, endedCohort, ADMIN_ID, past);
  await repo.recordDeposit({ membershipId: bobOld, amount: "300", reference: "trc20-tx-0", actor: ADMIN_ID,
    idempotencyKey: "deposit-bob-0", now: past });
  // The next (also past) term of the old package: nobody funded it.
  const pastEmpty = await repo.scheduleNextCohort(old, past);

  const snapshot = async () => {
    const out: Record<string, unknown> = {};
    for (const table of ["packages", "package_deployments", "cohorts", "memberships", "ledger_entries", "admin_audit"]) {
      out[table] = (await query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
    }
    return JSON.stringify(out);
  };
  const urlFor = (url: string) => url
    .replace("/api/admin/packages/:id", `/api/admin/packages/${packageId}`)
    .replace("/api/admin/cohorts/:id", `/api/admin/cohorts/${cohortId}`)
    .replace("/api/packages/cohorts/:id", `/api/packages/cohorts/${cohortId}`)
    .replace("/api/admin/memberships/:id", `/api/admin/memberships/${aliceM}`);
  // Bodies that the old routes would have accepted, credential included.
  const validBody: Record<string, object> = {
    "/api/admin/packages": { name: "New", term: "month", minAmount: "100", tradePercent: "25" },
    "/api/admin/packages/:id/status": { status: "paused", password: "owner password" },
    "/api/admin/packages/:id/deployments": { deploymentId: deployment },
    "/api/admin/cohorts/:id/members": { email: "alice@example.com" },
    "/api/admin/memberships/:id/decision": { approve: true },
    "/api/admin/memberships/:id/deposits": { amount: "500", reference: "trc20-tx-9", idempotencyKey: "deposit-new-1", password: "owner password" },
  };

  await t.test("an ordinary account gets 403 on every admin route", async () => {
    for (const [method, url] of [["GET", "/api/admin/packages"], ["POST", "/api/admin/packages"], ["GET", "/api/admin/audit"],
      ["POST", "/api/admin/memberships/00000000-0000-4000-8000-000000000009/deposits"],
      ["POST", "/api/admin/memberships/00000000-0000-4000-8000-000000000009/withdrawals"],
      ["POST", `/api/admin/cohorts/${cohortId}/advance`],
      ["GET", "/api/admin/cohorts/00000000-0000-4000-8000-000000000009"]] as const) {
      assert.equal((await call(alice.cookie, method, url, {})).statusCode, 403, `${method} ${url}`);
    }
    assert.equal((await call(null, "GET", "/api/packages")).statusCode, 401);
  });

  await t.test("every route that would start new pooled activity or manage members answers 410 for every account, and changes nothing", async () => {
    assert.equal(RETIRED_PACKAGE_ROUTES.length, 9);
    const before = await snapshot();
    for (const [method, url] of RETIRED_PACKAGE_ROUTES) {
      twoFactorLimiter.reset(ADMIN_ID);
      const owner = await call(admin, method, urlFor(url), method === "GET" ? undefined : validBody[url] ?? {});
      assert.equal(owner.statusCode, 410, `owner ${method} ${url}: ${owner.body}`);
      assert.equal(owner.json().code, "packages_retired");
      assert.match(owner.json().error, /retired for now/);
    }
    // The two an ordinary account could reach: browsing and joining, for a
    // member with a verified email and two-factor on, as joining required.
    for (const [method, url] of RETIRED_PACKAGE_ROUTES.filter(([, u]) => u.startsWith("/api/packages"))) {
      const member = await call(alice.cookie, method, urlFor(url), method === "GET" ? undefined : {});
      assert.equal(member.statusCode, 410, `member ${method} ${url}: ${member.body}`);
      assert.equal(member.json().code, "packages_retired");
    }
    assert.equal(await snapshot(), before, "no package, cohort, membership, ledger or audit row changed");
  });

  await t.test("the reads stay: the owner sees packages, a cohort and the audit log; a member only their own", async () => {
    const listed = (await call(admin, "GET", "/api/admin/packages")).json().packages;
    assert.deepEqual(listed.map((p: { name: string }) => p.name).sort(), ["Old", "Trend 1M"]);
    const detail = (await call(admin, "GET", `/api/admin/cohorts/${cohortId}`)).json();
    assert.equal(detail.members.find((m: { email: string }) => m.email === "bob@example.com").capitalIn, "500.00000000");
    assert.equal(detail.equity, "500.00000000");
    const actions = (await call(admin, "GET", "/api/admin/audit")).json().entries.map((e: { action: string }) => e.action);
    for (const action of ["package.create", "package.attach_deployment", "package.status", "membership.add", "deposit.record"]) {
      assert.ok(actions.includes(action), action);
    }
    const bobs = (await call(bob.cookie, "GET", "/api/portfolio")).json();
    assert.deepEqual(bobs.holdings.map((h: { capitalIn: string }) => h.capitalIn).sort(), ["300.00000000", "500.00000000"]);
    const alices = (await call(alice.cookie, "GET", "/api/portfolio")).json();
    assert.equal(alices.holdings.length, 0);
    assert.equal(alices.pending[0].status, "requested", "her old request is kept as it was");
    assert.equal(JSON.stringify(alices).includes("bob"), false);
  });

  await t.test("advancing by hand is refused for an unfunded cohort not yet started, cancels one past its start, and works for one with money", async () => {
    const empty = await call(admin, "POST", `/api/admin/cohorts/${emptyCohort}/advance`);
    assert.equal(empty.statusCode, 410, empty.body);
    assert.equal(empty.json().code, "packages_retired");
    // REVIEW M1: past its start, an unfunded cohort is cancelled as before, with no ledger row.
    const entries = (await query("SELECT 1 FROM ledger_entries")).rowCount;
    assert.equal((await call(admin, "POST", `/api/admin/cohorts/${pastEmpty}/advance`)).json().status, "cancelled");
    assert.equal((await query("SELECT 1 FROM ledger_entries")).rowCount, entries);
    // The ended cohort with Bob's 300: open → running → settled, as before.
    assert.equal((await call(admin, "POST", `/api/admin/cohorts/${endedCohort}/advance`)).json().status, "running");
    assert.equal((await call(admin, "POST", `/api/admin/cohorts/${endedCohort}/advance`)).json().status, "settled");
  });

  await t.test("a payout of a settled cohort's value is still recorded, once, only with a re-entered credential", async () => {
    const withdraw = (membershipId: string, extra: object) => {
      twoFactorLimiter.reset(ADMIN_ID);
      return call(admin, "POST", `/api/admin/memberships/${membershipId}/withdrawals`,
        { amount: "300", reference: "payout-1", idempotencyKey: "withdraw-bob-1", ...extra });
    };
    const early = await withdraw(bobM, { password: "owner password", idempotencyKey: "withdraw-bob-early" });
    assert.equal(early.statusCode, 409, "the upcoming cohort hasn't settled");
    assert.equal((await withdraw(bobOld, {})).statusCode, 400, "no password");
    assert.equal((await withdraw(bobOld, { password: "wrong" })).statusCode, 400);
    assert.equal((await withdraw(bobOld, { amount: "300.5", password: "owner password", idempotencyKey: "withdraw-bob-x" })).statusCode, 409,
      "no more than the member's value");
    assert.equal((await withdraw(bobOld, { password: "owner password" })).statusCode, 201);
    assert.equal((await withdraw(bobOld, { password: "owner password" })).statusCode, 200, "the same key again records nothing new");
    assert.deepEqual(await repo.memberMoneyStillHeld(), { unfinished: 1, unpaid: 0 }, "only the upcoming cohort's 500 is still held");
  });

  await t.test("an administrator with two-factor on confirms a payout with a code instead", async () => {
    await startTotpSetup(ADMIN_ID, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    await enableTotp(ADMIN_ID);
    forgetUser(ADMIN_ID);
    twoFactorLimiter.reset(ADMIN_ID);
    const body = { amount: "1", reference: "payout-2", idempotencyKey: "withdraw-bob-2" };
    const withPassword = await call(admin, "POST", `/api/admin/memberships/${bobOld}/withdrawals`, { ...body, password: "owner password" });
    assert.equal(withPassword.statusCode, 400);
    assert.match(withPassword.json().error, /code/);
    const code = totpCode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", totpStepAt(Date.now()));
    const withCode = await call(admin, "POST", `/api/admin/memberships/${bobOld}/withdrawals`, { ...body, code });
    assert.equal(withCode.statusCode, 409, "the code was accepted; nothing is left to pay out");
    assert.match(withCode.json().error, /Nothing is left/);
    await query("UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL WHERE id = $1", [ADMIN_ID]);
    forgetUser(ADMIN_ID);
  });
});
