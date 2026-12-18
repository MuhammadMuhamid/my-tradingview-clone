/**
 * PRIV-01 against a real PostgreSQL, through the real API and session gate:
 *
 *   - X-19: cookie-authenticated writes from another site are refused before
 *     the route; the app's own (proxied, same-origin) writes are not — and the
 *     Members page (Mahamid, f78fc1e) keeps every rule it had: ordinary
 *     accounts are kept out, a promoted administrator reaches admin routes but
 *     not the owner's promote/demote, and a demotion is in force on the next
 *     request (immediately after the route's `forgetUser`; within the 15 s role
 *     cache otherwise).
 *   - X-04: one browser push subscription has one owner — whoever registered
 *     it last — so a shared device stops receiving the previous account's
 *     alerts as soon as the next account's page re-registers it.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_origin_guard`;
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

const PASSWORD = "correct horse battery";
const REFUSED = "This request came from another website and was refused.";
/** What the browser sends through Caddy → Next `/api` rewrite in production. */
const OWN_SITE = { origin: "https://trade.example.com", "sec-fetch-site": "same-origin", "x-forwarded-host": "trade.example.com" };
/** A sibling subdomain: same-site, so `SameSite=Lax` sends the cookie. */
const SIBLING = { origin: "https://bot.example.com", "sec-fetch-site": "same-site", "x-forwarded-host": "trade.example.com" };
const DEVICE = {
  endpoint: "https://fcm.googleapis.com/fcm/send/shared-laptop",
  keys: {
    p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
    auth: "tBHItJI5svbpez7KI4CCXg",
  },
};

test("origin guard and push ownership", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const { hashPassword } = await import("../src/security/session");
  const users = await import("../src/repositories/users");
  const pushRepo = await import("../src/repositories/pushSubscriptions");
  const { forgetUser, loadRequestUser } = await import("../src/security/requestUser");
  const { setRole } = await import("../src/scripts/setRole");

  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, ownerEmail: config.ownerEmail, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, cookieSecure: config.cookieSecure, publicBaseUrl: config.publicBaseUrl,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "origin-guard-test-session-secret-000000000000", allowSignups: true,
    emailFrom: "", ownerEmail: "boss@example.com", adminUsername: "owner", adminPasswordHash: hashPassword("owner password"),
    cookieSecure: false, publicBaseUrl: "",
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
  const call = (cookie: string | null, method: string, url: string, payload?: object, headers: Record<string, string> = OWN_SITE) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({
      method: method as "POST", url, headers: { ...headers, ...(cookie ? { cookie } : {}) },
      ...(payload ? { payload } : {}),
    });
  };
  const signupAs = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    return { id: (res.json() as { user: { id: string } }).user.id, cookie: session(res)! };
  };
  const login = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/login", { username: email, password: PASSWORD });
    assert.equal(res.statusCode, 200, res.body);
    return session(res)!;
  };

  const boss = await signupAs("boss@example.com");
  const ada = await signupAs("ada@example.com");
  const bob = await signupAs("bob@example.com");
  await setRole("boss@example.com", "admin");
  await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [boss.id]);
  forgetUser(boss.id);
  const bossCookie = await login("boss@example.com");
  const rolePost = (cookie: string, id: string, payload: object, headers = OWN_SITE) => {
    stepUpLimiter.reset(boss.id);
    return call(cookie, "POST", `/api/admin/members/${id}/role`, payload, headers);
  };

  await t.test("sign-in and sign-up from another site are refused (login CSRF); from this site they work", async () => {
    const res = await call(null, "POST", "/api/auth/login", { username: "bob@example.com", password: PASSWORD }, SIBLING);
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, REFUSED);
    assert.equal((await call(null, "POST", "/api/auth/signup", { email: "x@example.com", password: PASSWORD }, SIBLING)).statusCode, 403);
  });

  await t.test("an ordinary account cannot reach the Members routes, from anywhere", async () => {
    assert.equal((await call(bob.cookie, "GET", "/api/admin/members")).statusCode, 403);
    assert.equal((await rolePost(bob.cookie, ada.id, { role: "admin", password: PASSWORD })).statusCode, 403);
    assert.equal((await users.getUser(ada.id))!.role, "user");
  });

  await t.test("the owner's promote from another site is refused before the route; from this site the retired route answers 410", async () => {
    const forged = await rolePost(bossCookie, ada.id, { role: "admin", password: PASSWORD }, SIBLING);
    assert.equal(forged.statusCode, 403);
    assert.equal(forged.json().error, REFUSED);
    assert.equal((await users.getUser(ada.id))!.role, "user", "nothing changed");
    // OWNER17:PKG: the Members page is retired (§8.4); the maintenance command changes roles.
    const retired = await rolePost(bossCookie, ada.id, { role: "admin", password: PASSWORD });
    assert.equal(retired.statusCode, 410, retired.body);
    assert.equal((await users.getUser(ada.id))!.role, "user");
    await setRole("ada@example.com", "admin");
    forgetUser(ada.id);
    assert.equal((await users.getUser(ada.id))!.role, "admin");
  });

  await t.test("a promoted administrator reaches admin writes but not the retired promote/demote", async () => {
    const adaCookie = await login("ada@example.com");
    // An admin-only write: the gate lets it through (the route then validates the empty body).
    const write = await call(adaCookie, "POST", "/api/deployments", {});
    assert.notEqual(write.statusCode, 403, write.body);
    assert.notEqual(write.statusCode, 401, write.body);
    stepUpLimiter.reset(ada.id);
    const promote = await call(adaCookie, "POST", `/api/admin/members/${bob.id}/role`, { role: "admin", password: PASSWORD });
    assert.equal(promote.statusCode, 410);
    assert.equal((promote.json() as { code: string }).code, "members_retired");
    assert.equal((await users.getUser(bob.id))!.role, "user");
    // The same admin write from a sibling site is refused.
    assert.equal((await call(adaCookie, "POST", "/api/deployments", {}, SIBLING)).json().error, REFUSED);

    // Demotion (the maintenance command, as this process sees it) ends her sessions: the very next write is refused.
    assert.equal((await setRole("ada@example.com", "user")).status, "changed");
    forgetUser(ada.id);
    assert.equal((await call(adaCookie, "POST", "/api/deployments", {})).statusCode, 401);
  });

  await t.test("a demotion made outside this process (setRole) is in force once the 15 s role cache has passed", async () => {
    await setRole("ada@example.com", "admin");
    forgetUser(ada.id);
    const now = Date.now();
    assert.equal((await loadRequestUser(ada.id, now))!.role, "admin");
    await setRole("ada@example.com", "user"); // another process would not call forgetUser here
    assert.equal((await loadRequestUser(ada.id, now + 1_000))!.role, "admin", "still cached inside the window");
    assert.equal((await loadRequestUser(ada.id, now + 15_001))!.role, "user", "re-read after the window");
    forgetUser(ada.id);
  });

  await t.test("one push subscription, one owner: the next account to register a device takes it over", async () => {
    const adaCookie = await login("ada@example.com");
    assert.equal((await call(adaCookie, "POST", "/api/push/subscribe", DEVICE)).statusCode, 201);
    assert.deepEqual((await pushRepo.listSubscriptions(ada.id)).map((s) => s.endpoint), [DEVICE.endpoint]);
    // Bob signs in on the same laptop; his page re-registers the browser's subscription.
    assert.equal((await call(bob.cookie, "POST", "/api/push/subscribe", DEVICE)).statusCode, 201);
    assert.deepEqual((await pushRepo.listSubscriptions(bob.id)).map((s) => s.endpoint), [DEVICE.endpoint]);
    assert.deepEqual(await pushRepo.listSubscriptions(ada.id), [], "Ada's alerts no longer reach Bob's device");
    // Re-registering is still idempotent for the owner.
    assert.equal((await call(bob.cookie, "POST", "/api/push/subscribe", DEVICE)).json().devices, 1);
    // Sign-out's unsubscribe removes it.
    assert.equal((await call(bob.cookie, "POST", "/api/push/unsubscribe", { endpoint: DEVICE.endpoint })).statusCode, 200);
    assert.deepEqual(await pushRepo.listSubscriptions(bob.id), []);
    // A cross-site subscribe is refused like any other write.
    assert.equal((await call(bob.cookie, "POST", "/api/push/subscribe", DEVICE, SIBLING)).statusCode, 403);
  });
});
