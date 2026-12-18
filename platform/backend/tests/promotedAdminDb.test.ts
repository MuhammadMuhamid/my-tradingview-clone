/**
 * Accounts promoted to administrator by `scripts/setRole.ts`, through the real
 * API and session gate against a real PostgreSQL.
 *
 * A promoted administrator reaches the admin-only routes, but keeps the
 * password they signed up with: re-entering it confirms sensitive actions, and
 * they can change it. The server's ADMIN_PASSWORD_HASH stays the original
 * administrator's alone, and that account's role cannot be changed.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_promoted_admin`;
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

const ADMIN_PASSWORD = "owner password";
const USER_PASSWORD = "correct horse battery";

test("promoted administrators", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const { hashPassword } = await import("../src/security/session");
  const users = await import("../src/repositories/users");
  const { forgetUser } = await import("../src/security/requestUser");
  const { listAdminAudit } = await import("../src/repositories/adminAudit");
  const { setRole, argsOf } = await import("../src/scripts/setRole");
  const { passPassword } = await import("../src/api/routes/accountSecurity");
  const { hasPassword } = await import("../src/security/stepUp");

  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, cookieSecure: config.cookieSecure,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "promoted-admin-test-session-secret-0000000000", allowSignups: true,
    emailFrom: "", adminUsername: "owner", adminPasswordHash: hashPassword(ADMIN_PASSWORD), cookieSecure: false,
  });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  type Res = { headers: Record<string, unknown> };
  const session = (res: Res) => {
    const raw = [res.headers["set-cookie"]].flat().filter(Boolean) as string[];
    const value = raw.map((c) => /^srtrend_session=([^;]*)/.exec(c)?.[1]).find((v) => v !== undefined);
    return value ? `srtrend_session=${value}` : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: object) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: cookie ? { cookie } : {}, ...(payload ? { payload } : {}) });
  };
  const login = async (username: string, password: string) => {
    const res = await call(null, "POST", "/api/auth/login", { username, password });
    assert.equal(res.statusCode, 200, res.body);
    return session(res)!;
  };

  await t.test("arguments", () => {
    assert.deepEqual(argsOf(["--", " Ada@Example.com ", "admin"]), { email: "ada@example.com", role: "admin" });
    assert.deepEqual(argsOf(["ada@example.com", "user"]), { email: "ada@example.com", role: "user" });
    assert.equal(argsOf(["ada@example.com"]), null);
    assert.equal(argsOf(["ada@example.com", "owner"]), null);
    assert.equal(argsOf(["not-an-email", "admin"]), null);
  });

  const signup = await call(null, "POST", "/api/auth/signup", { email: "ada@example.com", password: USER_PASSWORD });
  assert.equal(signup.statusCode, 201, signup.body);
  const adaId = (signup.json() as { user: { id: string } }).user.id;
  const before = session(signup)!;

  // OWNER17 ACCT-C: the Bot notifications card is every account's own now; the operator view is the admin route.
  await t.test("an ordinary account is kept out of admin routes", async () => {
    assert.equal((await call(before, "GET", "/api/ops/status")).statusCode, 403);
  });

  await t.test("promotion ends the account's sessions and is audited", async () => {
    assert.deepEqual(await setRole("nobody@example.com", "admin"), { status: "not_found" });
    const result = await setRole("ADA@example.com", "admin");
    assert.equal(result.status, "changed");
    assert.deepEqual(await setRole("ada@example.com", "admin"), { status: "unchanged", userId: adaId });
    forgetUser(adaId);
    assert.equal((await call(before, "GET", "/api/watchlists")).statusCode, 401, "old session ended");
    const audit = (await listAdminAudit("auth.role.changed", 5))[0]!;
    assert.deepEqual([audit.actor, audit.target, audit.detail.from, audit.detail.to, audit.detail.by],
      [null, `user:${adaId}`, "user", "admin", "server_script"]);
  });

  await t.test("a promoted admin signs in with their own password and reaches admin routes", async () => {
    const ada = await login("ada@example.com", USER_PASSWORD);
    assert.notEqual((await call(ada, "GET", "/api/ops/status")).statusCode, 403);
    const me = (await call(ada, "GET", "/api/auth/me")).json() as {
      user: { role: string; hasPassword: boolean; passwordManagedByServer: boolean };
    };
    assert.deepEqual([me.user.role, me.user.hasPassword, me.user.passwordManagedByServer], ["admin", true, false]);
  });

  await t.test("re-entering a password checks the promoted admin's own, not the server's", async () => {
    const account = (await users.getUser(adaId))!;
    stepUpLimiter.reset(adaId);
    assert.equal(await hasPassword(account), true);
    assert.equal(await passPassword(account, USER_PASSWORD), "ok");
    assert.equal(await passPassword(account, ADMIN_PASSWORD), "wrong");
  });

  await t.test("a promoted admin can change their password; the original admin still cannot", async () => {
    const ada = await login("ada@example.com", USER_PASSWORD);
    const changed = await call(ada, "POST", "/api/auth/password",
      { currentPassword: USER_PASSWORD, newPassword: "a brand new password" });
    assert.equal(changed.statusCode, 200, changed.body);
    await login("ada@example.com", "a brand new password");

    const owner = await login("owner", ADMIN_PASSWORD);
    const refused = await call(owner, "POST", "/api/auth/password",
      { currentPassword: ADMIN_PASSWORD, newPassword: "a brand new password" });
    assert.equal(refused.statusCode, 400);
    assert.equal(await users.setPasswordIfCurrent(users.ADMIN_USER_ID, {
      expectedVersion: (await users.getUser(users.ADMIN_USER_ID))!.sessionVersion,
      expectedHash: null, newHash: hashPassword("x"),
    }), null);
  });

  await t.test("the original administrator's role cannot change; demotion works", async () => {
    const { query } = await import("../src/db/pool");
    await query("UPDATE users SET email = 'owner@example.com' WHERE id = $1", [users.ADMIN_USER_ID]);
    assert.deepEqual(await setRole("owner@example.com", "user"), { status: "original_admin" });
    assert.equal((await setRole("ada@example.com", "user")).status, "changed");
    forgetUser(adaId);
    const ada = await login("ada@example.com", "a brand new password");
    assert.equal((await call(ada, "GET", "/api/ops/status")).statusCode, 403);
  });
});
