/**
 * The Members page (`api/routes/members.ts`) through the real API and session
 * gate against a real PostgreSQL: only the main administrator (OWNER_EMAIL,
 * verified, an administrator) lists accounts and changes roles, and each change
 * asks for their password or code.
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

test("members page", async (t) => {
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

  await t.test("before the owner is a verified administrator, nobody reaches it", async () => {
    assert.equal((await call(boss.cookie, "GET", "/api/admin/members")).statusCode, 403, "ordinary account");
    await setRole("boss@example.com", "admin");
    forgetUser(boss.id);
    const bossCookie = await login("boss@example.com", USER_PASSWORD);
    const res = await call(bossCookie, "GET", "/api/admin/members");
    assert.equal(res.statusCode, 403, "email not verified yet");
    assert.equal((res.json() as { code: string }).code, "owner_only");
  });

  await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [boss.id]);
  forgetUser(boss.id);
  const bossCookie = await login("boss@example.com", USER_PASSWORD);

  await t.test("the owner sees every account, newest first, and is flagged owner", async () => {
    const me = (await call(bossCookie, "GET", "/api/auth/me")).json() as { user: { owner: boolean } };
    assert.equal(me.user.owner, true);
    const res = await call(bossCookie, "GET", "/api/admin/members");
    assert.equal(res.statusCode, 200, res.body);
    const { members, you } = res.json() as { members: { id: string; email: string; role: string; signedUpWith: string[]; original: boolean }[]; you: string };
    assert.equal(you, boss.id);
    assert.deepEqual(members.slice(0, 3).map((m) => m.email), ["bob@example.com", "ada@example.com", "boss@example.com"]);
    assert.deepEqual(members[0]!.signedUpWith, ["password"]);
    assert.ok(members.some((m) => m.original));
  });

  await t.test("promoting asks for the owner's password and is audited", async () => {
    assert.equal((await rolePost(bossCookie, ada.id, { role: "admin" })).statusCode, 400, "no password");
    assert.equal((await rolePost(bossCookie, ada.id, { role: "admin", password: "wrong" })).statusCode, 400);
    assert.equal((await users.getUser(ada.id))!.role, "user");
    const ok = await rolePost(bossCookie, ada.id, { role: "admin", password: USER_PASSWORD });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(ok.json(), { ok: true, changed: true });
    assert.equal((await users.getUser(ada.id))!.role, "admin");
    assert.equal((await call(ada.cookie, "GET", "/api/watchlists")).statusCode, 401, "her old session ended");
    const audit = (await listAdminAudit("auth.role.changed", 5))[0]!;
    assert.deepEqual([audit.actor, audit.target, audit.detail.to, audit.detail.by],
      [boss.id, `user:${ada.id}`, "admin", "members_page"]);
  });

  await t.test("another administrator cannot list or promote", async () => {
    const adaCookie = await login("ada@example.com", USER_PASSWORD);
    assert.equal((await call(adaCookie, "GET", "/api/admin/members")).statusCode, 403);
    stepUpLimiter.reset(ada.id);
    assert.equal((await call(adaCookie, "POST", `/api/admin/members/${bob.id}/role`,
      { role: "admin", password: USER_PASSWORD })).statusCode, 403);
    const owner = await login("owner", ADMIN_PASSWORD);
    assert.equal((await call(owner, "GET", "/api/admin/members")).statusCode, 403, "nor the original administrator");
    assert.equal((await users.getUser(bob.id))!.role, "user");
  });

  await t.test("ordinary accounts are refused, and the owner's own and the original roles stay", async () => {
    assert.equal((await call(bob.cookie, "GET", "/api/admin/members")).statusCode, 403);
    assert.equal((await rolePost(bossCookie, boss.id, { role: "user", password: USER_PASSWORD })).statusCode, 400);
    assert.equal((await rolePost(bossCookie, users.ADMIN_USER_ID, { role: "user", password: USER_PASSWORD })).statusCode, 400);
    assert.equal((await rolePost(bossCookie, "not-a-uuid", { role: "admin", password: USER_PASSWORD })).statusCode, 400);
    assert.equal((await rolePost(bossCookie, bob.id, { role: "owner", password: USER_PASSWORD })).statusCode, 400);
  });

  await t.test("the owner can demote", async () => {
    const res = await rolePost(bossCookie, ada.id, { role: "user", password: USER_PASSWORD });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await users.getUser(ada.id))!.role, "user");
  });
});
