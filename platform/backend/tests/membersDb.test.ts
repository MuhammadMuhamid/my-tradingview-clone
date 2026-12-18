/**
 * The retired Members page (`api/routes/members.ts`, owner mission §8.2/§8.4)
 * through the real API and session gate against a real PostgreSQL: its list
 * and role change answer 410 for every account, the main administrator
 * included, even with the right password, and change nothing. The audited
 * maintenance command (`scripts/setRole.ts`) does what the page did.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_members_page`;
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

test("members page (retired)", async (t) => {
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
  const { setRole } = await import("../src/scripts/setRole");

  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, ownerEmail: config.ownerEmail, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, cookieSecure: config.cookieSecure,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "promoted-admin-test-session-secret-0000000000", allowSignups: true,
    emailFrom: "", ownerEmail: "boss@example.com", adminUsername: "owner", adminPasswordHash: hashPassword(ADMIN_PASSWORD), cookieSecure: false,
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

  const { query } = await import("../src/db/pool");
  const signupAs = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: USER_PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    return { id: (res.json() as { user: { id: string } }).user.id, cookie: session(res)! };
  };
  const boss = await signupAs("boss@example.com");
  const ada = await signupAs("ada@example.com");
  const bob = await signupAs("bob@example.com");
  const rolePost = (cookie: string, id: string, payload: object) => {
    stepUpLimiter.reset(boss.id);
    return call(cookie, "POST", `/api/admin/members/${id}/role`, payload);
  };

  const roleChanges = async () => (await listAdminAudit("auth.role.changed", 50)).length;
  const expectRetired = (res: { statusCode: number; body: string; json(): unknown }, what: string) => {
    assert.equal(res.statusCode, 410, `${what}: ${res.body}`);
    assert.deepEqual(res.json(), { code: "members_retired",
      error: "The Members page is retired. Roles are changed with the server's maintenance command (npm run set-role)." }, what);
  };

  await t.test("ordinary accounts are still refused at the gate", async () => {
    assert.equal((await call(bob.cookie, "GET", "/api/admin/members")).statusCode, 403);
    assert.equal((await rolePost(bob.cookie, ada.id, { role: "admin", password: USER_PASSWORD })).statusCode, 403);
    assert.equal((await users.getUser(ada.id))!.role, "user");
  });

  await setRole("boss@example.com", "admin");
  await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [boss.id]);
  forgetUser(boss.id);
  const bossCookie = await login("boss@example.com", USER_PASSWORD);

  await t.test("the main administrator gets 410 for the list and for every role change, and nothing changes", async () => {
    const me = (await call(bossCookie, "GET", "/api/auth/me")).json() as { user: { owner: boolean } };
    assert.equal(me.user.owner, true, "the account itself is unchanged");
    const audits = await roleChanges();
    expectRetired(await call(bossCookie, "GET", "/api/admin/members"), "list");
    for (const [target, role] of [[ada.id, "admin"], [bob.id, "admin"], [boss.id, "user"], [users.ADMIN_USER_ID, "user"]] as const) {
      expectRetired(await rolePost(bossCookie, target, { role, password: USER_PASSWORD }), `${role} ${target}`);
    }
    assert.equal((await users.getUser(ada.id))!.role, "user");
    assert.equal((await users.getUser(bob.id))!.role, "user");
    assert.equal((await users.getUser(boss.id))!.role, "admin");
    assert.equal((await call(ada.cookie, "GET", "/api/watchlists")).statusCode, 200, "nobody was signed out");
    assert.equal(await roleChanges(), audits, "no role change was audited, because none happened");
  });

  await t.test("another administrator and the original administrator get 410 too", async () => {
    await setRole("ada@example.com", "admin");
    forgetUser(ada.id);
    const adaCookie = await login("ada@example.com", USER_PASSWORD);
    expectRetired(await call(adaCookie, "GET", "/api/admin/members"), "another admin's list");
    stepUpLimiter.reset(ada.id);
    expectRetired(await call(adaCookie, "POST", `/api/admin/members/${bob.id}/role`, { role: "admin", password: USER_PASSWORD }),
      "another admin's promote");
    const owner = await login("owner", ADMIN_PASSWORD);
    expectRetired(await call(owner, "GET", "/api/admin/members"), "the original administrator's list");
    assert.equal((await users.getUser(bob.id))!.role, "user");
  });

  await t.test("the maintenance command does what the page did: ends sessions, audits, keeps the original administrator", async () => {
    const adaCookie = await login("ada@example.com", USER_PASSWORD);
    const demoted = await setRole("ada@example.com", "user");
    assert.equal(demoted.status, "changed");
    forgetUser(ada.id);
    assert.equal((await users.getUser(ada.id))!.role, "user");
    assert.equal((await call(adaCookie, "GET", "/api/watchlists")).statusCode, 401, "her old session ended");
    const audit = (await listAdminAudit("auth.role.changed", 5))[0]!;
    assert.deepEqual([audit.actor, audit.target, audit.detail.to, audit.detail.by],
      [null, `user:${ada.id}`, "user", "server_script"]);
    const { changeRole } = await import("../src/repositories/roles");
    assert.equal((await changeRole({ id: users.ADMIN_USER_ID }, "user", { actor: null, via: "server_script" })).status, "original_admin");
  });
});
