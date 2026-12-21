/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * R25 security audit F-PLAT-4: "Sign out" revokes this browser's session on
 * the server — a copy of its cookie stops working — while the account's other
 * devices stay signed in. Through the real API and session gate against a real
 * PostgreSQL, in its OWN database (see `accountsDb.test.ts`).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_session_revocation`;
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

test("sign-out revokes this browser's session server-side", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { loginLimiter } = await import("../src/security/rateLimit");
  const { signUserSession, verifyUserSession, SESSION_TTL_MS } = await import("../src/security/session");
  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, publicBaseUrl: config.publicBaseUrl,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "session-revocation-test-secret-0000000000000", allowSignups: true,
    emailFrom: "no-reply@example.test", publicBaseUrl: "https://app.example.test",
  });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});
  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  type Res = { headers: Record<string, unknown>; statusCode: number; body: string; json: () => any };
  const sessionOf = (res: Res) => {
    const found = ([res.headers["set-cookie"]].flat().filter(Boolean) as string[])
      .map((c) => /^srtrend_session=([^;]*)/.exec(c)?.[1]).find((v) => v !== undefined);
    return found ? `srtrend_session=${found}` : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: object) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: cookie ? { cookie } : {}, ...(payload ? { payload } : {}) }) as unknown as Promise<Res>;
  };
  const meOk = async (cookie: string) => (await call(cookie, "GET", "/api/auth/me")).json().authenticated === true;
  const sidOf = (cookie: string) => verifyUserSession(cookie.replace(/^srtrend_session=/, ""), config.sessionSecret)?.sessionId;

  const signedUp = await call(null, "POST", "/api/auth/signup", { email: "revoke@example.test", password: PASSWORD });
  assert.equal(signedUp.statusCode, 201, signedUp.body);
  const userId = signedUp.json().user.id as string;
  const laptop = sessionOf(signedUp)!;
  const login = await call(null, "POST", "/api/auth/login", { username: "revoke@example.test", password: PASSWORD });
  assert.equal(login.statusCode, 200, login.body);
  const phone = sessionOf(login)!;
  assert.ok(sidOf(laptop) && sidOf(phone) && sidOf(laptop) !== sidOf(phone), "each sign-in has its own session id");

  await t.test("renewal keeps the browser's session id", async () => {
    const res = await call(laptop, "GET", "/api/auth/me");
    const renewed = sessionOf(res);
    assert.ok(renewed, "the gate renews the cookie");
    assert.equal(sidOf(renewed!), sidOf(laptop));
  });

  await t.test("after sign-out a copy of the cookie (and its renewals) is refused; the other device stays signed in", async () => {
    const copied = sessionOf(await call(laptop, "GET", "/api/auth/me"))!; // what a thief renewed earlier
    const out = await call(laptop, "POST", "/api/auth/logout");
    assert.equal(out.statusCode, 200, out.body);
    assert.equal(await meOk(laptop), false, "the signed-out cookie itself");
    assert.equal(await meOk(copied), false, "a renewed copy of it");
    assert.equal((await call(copied, "GET", "/api/watchlists")).statusCode, 401);
    assert.equal(await meOk(phone), true, "the account's other device is untouched");
    const rows = await query<{ expires_at: Date }>("SELECT expires_at FROM revoked_sessions WHERE user_id = $1", [userId]);
    assert.equal(rows.rowCount, 1);
    const ttl = rows.rows[0]!.expires_at.getTime() - Date.now();
    // One session lifetime plus a day's pad (a renewal on another instance within its cache window).
    const PAD = 24 * 60 * 60 * 1000;
    assert.ok(ttl > SESSION_TTL_MS + PAD - 60_000 && ttl <= SESSION_TTL_MS + PAD + 1_000,
      "kept as long as any token of that sign-in could verify, plus the pad");
  });

  await t.test("a sign-out with a bad or foreign cookie revokes nothing and still clears the cookie", async () => {
    const before = Number((await query<{ n: string }>("SELECT count(*) AS n FROM revoked_sessions")).rows[0]!.n);
    const forged = `srtrend_session=${signUserSession(userId, 1, "another-secret-entirely-000000000000000000")}`;
    for (const cookie of [forged, "srtrend_session=nonsense", null]) {
      const res = await call(cookie, "POST", "/api/auth/logout");
      assert.equal(res.statusCode, 200, res.body);
    }
    assert.equal(Number((await query<{ n: string }>("SELECT count(*) AS n FROM revoked_sessions")).rows[0]!.n), before);
    assert.equal(await meOk(phone), true);
  });

  await t.test("a u2 cookie from before session ids still works and is re-issued with one", async () => {
    const { createHmac } = await import("node:crypto");
    const version = (await query<{ session_version: number }>("SELECT session_version FROM users WHERE id = $1", [userId])).rows[0]!.session_version;
    const body = `u2.${userId}.${version}.${Date.now() + 3_600_000}`;
    const u2 = `srtrend_session=${body}.${createHmac("sha256", config.sessionSecret).update(body).digest("base64url")}`;
    const res = await call(u2, "GET", "/api/auth/me");
    assert.equal(res.json().authenticated, true);
    assert.ok(sidOf(sessionOf(res)!), "the renewed cookie carries a session id");
  });

  await t.test("sign out everywhere still ends every session", async () => {
    const res = await call(phone, "POST", "/api/auth/logout-all");
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await meOk(phone), false);
  });
});
