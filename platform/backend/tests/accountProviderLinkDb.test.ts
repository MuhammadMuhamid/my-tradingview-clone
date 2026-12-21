/**
 * Provider links (Google, GitHub), through the real API and session gate against
 * a real PostgreSQL. Both providers are faked by replacing global fetch, as
 * `accountSecurityDb.test.ts` does.
 *
 * Owner decision 9 (2026-12-20): an existing account is never joined or
 * reclaimed by a provider identity's matching email, in any mode. An existing
 * account gets a provider only through "Link Google/GitHub" from a signed-in
 * Profile. (This file used to pin the A1 reclaim defect and the reclaim itself;
 * the reclaim is gone, so those cases now assert the refusal.)
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_provider_link`;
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

type Res = { statusCode: number; body: string; headers: Record<string, unknown>; json: () => unknown };

test("provider links; no joining or reclaiming by email", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { loginLimiter, twoFactorLimiter } = await import("../src/security/rateLimit");
  const { totpCode, totpStepAt } = await import("../src/security/twoFactor");
  const { hashPassword } = await import("../src/security/session");
  const { saveSubscription } = await import("../src/repositories/pushSubscriptions");
  const users = await import("../src/repositories/users");
  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, publicBaseUrl: config.publicBaseUrl, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, githubClientId: config.githubClientId,
    githubClientSecret: config.githubClientSecret, googleClientId: config.googleClientId,
    googleClientSecret: config.googleClientSecret,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "provider-link-test-secret-0000000000000000", allowSignups: true,
    emailFrom: "no-reply@example.test", publicBaseUrl: "https://app.example.test",
    adminUsername: "owner", adminPasswordHash: hashPassword("owner password"),
    githubClientId: "gh-id", githubClientSecret: "gh-secret",
    googleClientId: "google-id", googleClientSecret: "google-secret",
  });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });

  const inbox: { to: string; text: string }[] = [];
  useEmailTransportForTests(async (message) => { inbox.push({ to: message.to, text: message.text }); });
  const tokenFrom = (text: string) => decodeURIComponent(/token=([^\s]+)/.exec(text)![1]!);

  // ── fake providers ─────────────────────────────────────────────────────────
  let github: { id: number; email: string; avatar?: string } = { id: 0, email: "" };
  let google: { sub: string; email: string; picture?: string } = { sub: "", email: "" };
  let tokenExchanges = 0;
  /** X-18: what Google was asked to bind the ID token to, echoed back as Google does. */
  let googleNonce: string | null = null;
  // X-18: Google's ID token is signature-checked against its JWKS, so the fake
  // Google signs with a generated key and publishes that key's public half.
  const { googleTokenSigner } = await import("./support/googleTokens");
  const googleSigner = googleTokenSigner("fake-google-kid");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [googleSigner.jwk()] });
    if (u.includes("github.com/login/oauth/access_token")) { tokenExchanges += 1; return Response.json({ access_token: "t" }); }
    if (u.endsWith("api.github.com/user")) return Response.json({ id: github.id, login: "octo", avatar_url: github.avatar });
    if (u.endsWith("api.github.com/user/emails")) return Response.json([{ email: github.email, primary: true, verified: true }]);
    if (u.includes("oauth2.googleapis.com/token")) {
      tokenExchanges += 1;
      const claims = { iss: "https://accounts.google.com", aud: "google-id", exp: Math.floor(Date.now() / 1000) + 600,
        iat: Math.floor(Date.now() / 1000), sub: google.sub, email: google.email, email_verified: true, name: "Owner", picture: google.picture,
        ...(googleNonce ? { nonce: googleNonce } : {}) };
      return Response.json({ id_token: googleSigner.sign(claims) });
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  // ── helpers ────────────────────────────────────────────────────────────────
  const cookiesOf = (res: { headers: Record<string, unknown> }) => ([res.headers["set-cookie"]].flat().filter(Boolean) as string[]);
  const session = (res: { headers: Record<string, unknown> }) => {
    const found = cookiesOf(res).map((c) => /^srtrend_session=([^;]+)/.exec(c)?.[1]).find(Boolean);
    return found ? `srtrend_session=${found}` : null;
  };
  const pending = (res: { headers: Record<string, unknown> }) => {
    const found = cookiesOf(res).map((c) => /^srtrend_2fa=([^;]+)/.exec(c)?.[1]).find(Boolean);
    return found ? `srtrend_2fa=${found}` : null;
  };
  /** Who and which version a session cookie is for: `u3.<id>.<version>.<sessionId>.<expiry>.<mac>` (or `u2.<id>.<version>.…`). */
  const claims = (cookie: string | null) => {
    if (!cookie) return null;
    const parts = cookie.replace(/^srtrend_session=/, "").split(".");
    return parts[0] === "u2" || parts[0] === "u3" ? { id: parts[1]!, version: Number(parts[2]) } : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: object): Promise<Res> => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, ...(cookie ? { headers: { cookie } } : {}), ...(payload ? { payload } : {}) }) as unknown as Promise<Res>;
  };
  const me = async (cookie: string) => (await call(cookie, "GET", "/api/auth/me")).json() as {
    authenticated: boolean; user: Record<string, unknown> | null };
  const signUp = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: "correct horse battery" });
    assert.equal(res.statusCode, 201, res.body);
    return { cookie: session(res)!, id: (res.json() as { user: { id: string } }).user.id };
  };
  const verify = async (to: string) => {
    const mail = [...inbox].reverse().find((m) => m.to === to)!;
    const res = await call(null, "POST", "/api/auth/email/verify", { token: tokenFrom(mail.text) });
    assert.equal(res.statusCode, 200, res.body);
  };
  const verifiedUser = async (email: string) => { const u = await signUp(email); await verify(email); return u; };
  const row = async (id: string) => (await query<{
    password_hash: string | null; google_sub: string | null; github_id: string | null; avatar_url: string | null;
    email_verified_at: Date | null; totp_secret_enc: string | null; totp_enabled_at: Date | null;
    totp_last_step: number; session_version: number; email: string | null;
  }>("SELECT * FROM users WHERE id = $1", [id])).rows[0]!;
  const count = async (table: string, id: string) =>
    Number((await query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [id])).rows[0]!.n);

  type Provider = "github" | "google";
  const begin = async (provider: Provider, cookie: string | null, mode?: "link") => {
    const res = await call(cookie, "GET", `/api/auth/${provider}/start?next=/chart${mode ? "&mode=link" : ""}`);
    assert.equal(res.statusCode, 302, res.body);
    const location = String(res.headers.location);
    const oauth = cookiesOf(res).map((c) => /^srtrend_oauth=([^;]+)/.exec(c)?.[1]).find(Boolean);
    if (location.startsWith("https://accounts.google.com")) googleNonce = new URL(location).searchParams.get("nonce");
    return {
      res, location,
      state: location.startsWith("https://") ? new URL(location).searchParams.get("state") : null,
      oauth: oauth ? `srtrend_oauth=${oauth}` : null,
    };
  };
  const finish = (provider: Provider, started: { state: string | null; oauth: string | null }, cookie: string | null) => {
    assert.ok(started.state && started.oauth, "the start must have issued a state");
    const jar = [started.oauth, ...(cookie ? [cookie] : [])].join("; ");
    return call(jar, "GET", `/api/auth/${provider}/callback?code=c&state=${started.state}`);
  };
  /** A whole round trip. Link mode carries the session cookie both ways, as a browser would. */
  const oauth = async (provider: Provider, cookie: string | null, mode?: "link") =>
    finish(provider, await begin(provider, cookie, mode), mode ? cookie : null);
  const withSignupsClosed = async <T>(work: () => Promise<T>): Promise<T> => {
    config.allowSignups = false;
    try { return await work(); } finally { config.allowSignups = true; }
  };

  const nextCode = (secret: string) => totpCode(secret, totpStepAt(Date.now()) + 1);
  const enable2fa = async (cookie: string, id: string) => {
    twoFactorLimiter.reset(id);
    const setup = await call(cookie, "POST", "/api/auth/2fa/setup", { password: "correct horse battery" });
    assert.equal(setup.statusCode, 200, setup.body);
    const { secret } = setup.json() as { secret: string };
    const enabled = await call(cookie, "POST", "/api/auth/2fa/enable", { code: totpCode(secret, totpStepAt(Date.now())) });
    assert.equal(enabled.statusCode, 200, enabled.body);
    // OD-2: turning it on ends every other session and re-issues this one.
    return { secret, cookie: session(enabled)! };
  };

  // ── 1. No joining or reclaiming by email (owner decision 9, 2026-12-20) ────
  //
  // Previously (A1 / "reclaim") a provider sign-in whose verified email matched
  // an UNVERIFIED account took that account back, and matched a VERIFIED one
  // joined it. Now neither happens in any mode: the identity is refused with
  // `<kind>_link_from_profile`, no session is issued, nothing is written.

  await t.test("owner decision 9: a provider sign-in never reclaims an unverified account by its email; nothing on it changes", async () => {
    const squatter = await signUp("victim2@example.com");
    assert.equal((await call(squatter.cookie, "PATCH", "/api/auth/profile", { avatarUrl: "https://evil.test/track.png" })).statusCode, 200);
    await saveSubscription(squatter.id, { endpoint: "https://fcm.googleapis.com/fcm/send/squatter-phone", p256dh: "p", auth: "a" });
    // An account poisoned before the A1 fix may still carry its own provider link.
    await query("UPDATE users SET google_sub = 'google-sub-squatter2' WHERE id = $1", [squatter.id]);
    const before = await row(squatter.id);
    const logins = await count("login_events", squatter.id);
    const tokens = await count("email_verification_tokens", squatter.id);

    for (const [provider, set] of [
      ["github", () => { github = { id: 501, email: "victim2@example.com", avatar: "https://avatars.githubusercontent.com/u/501" }; }],
      ["google", () => { google = { sub: "google-sub-victim2", email: "VICTIM2@example.com" }; }],
    ] as const) {
      set();
      const refused = await oauth(provider, null);
      assert.equal(String(refused.headers.location), `/login?error=${provider}_link_from_profile`, provider);
      assert.equal(session(refused), null, `${provider}: no session`);
      assert.equal(pending(refused), null, `${provider}: no second-factor step either`);
    }
    // Signups closed changes nothing: still the Profile-link answer, not "closed".
    github = { id: 501, email: "victim2@example.com" };
    const closed = await withSignupsClosed(() => oauth("github", null));
    assert.equal(String(closed.headers.location), "/login?error=github_link_from_profile");

    assert.deepEqual(await row(squatter.id), before, "no account changed: password, links, 2FA, avatar, version");
    assert.equal(await count("login_events", squatter.id), logins, "no sign-in recorded");
    assert.equal(await count("push_subscriptions", squatter.id), 1, "devices untouched");
    assert.equal(await count("email_verification_tokens", squatter.id), tokens, "verification links untouched");
    assert.equal((await call(squatter.cookie, "GET", "/api/watchlists")).statusCode, 200, "the registrant's session carries on");
    assert.equal((await query("SELECT 1 FROM users WHERE github_id = '501' OR google_sub = 'google-sub-victim2'")).rowCount, 0,
      "the provider identities were linked nowhere");
  });

  await t.test("owner decision 9: the users repository no longer offers a join-by-email path", async () => {
    assert.equal((users as unknown as Record<string, unknown>).joinProviderByEmail, undefined);
  });

  // ── 3. Link mode needs a verified email ────────────────────────────────────

  await t.test("link mode is refused for an unverified account unless the provider proves the same address", async () => {
    const u = await signUp("unverified3@example.com");
    const logins = await count("login_events", u.id);

    github = { id: 300, email: "someone-else@example.com" };
    const refused = await oauth("github", u.cookie, "link");
    assert.equal(refused.statusCode, 302);
    assert.match(String(refused.headers.location), /^\/login\?error=github_link_unverified/);
    assert.equal((await row(u.id)).github_id, null, "not linked");
    assert.equal(await count("login_events", u.id), logins, "no sign-in was recorded");
    assert.equal((await row(u.id)).email_verified_at, null, "still unverified");

    google = { sub: "google-sub-other3", email: "someone-else@example.com" };
    const refusedGoogle = await oauth("google", u.cookie, "link");
    assert.match(String(refusedGoogle.headers.location), /^\/login\?error=google_link_unverified/);
    assert.equal((await row(u.id)).google_sub, null, "not linked");

    // The provider proves this very address: linking works and verifies it.
    github = { id: 301, email: "unverified3@example.com" };
    const linked = await oauth("github", u.cookie, "link");
    assert.equal(linked.statusCode, 302);
    assert.doesNotMatch(String(linked.headers.location), /error=/);
    const after = await row(u.id);
    assert.equal(after.github_id, "301");
    assert.ok(after.email_verified_at, "the matching provider email verifies the account");
    assert.equal(await count("login_events", u.id), logins, "linking is not a sign-in");
    assert.equal((await me(u.cookie)).user?.githubLinked, true, "the existing session carries on");

    // The administrator has no email and links as before.
    const adminCookie = session(await call(null, "POST", "/api/auth/login", { username: "owner", password: "owner password" }))!;
    github = { id: 777, email: "admin-gh@example.com" };
    const adminLinked = await oauth("github", adminCookie, "link");
    assert.doesNotMatch(String(adminLinked.headers.location), /error=/);
    assert.equal((await row(users.ADMIN_USER_ID)).github_id, "777");
    await query("UPDATE users SET github_id = NULL WHERE id = $1", [users.ADMIN_USER_ID]);
  });

  // ── 4. A held link state needs the same live session ───────────────────────

  await t.test("a held link state is refused without the same live session at the same version", async () => {
    const v = await verifiedUser("holder4@example.com");
    const w = await verifiedUser("other4@example.com");
    github = { id: 400, email: "holder4-gh@example.com" };

    // No session at all.
    const noSession = await finish("github", await begin("github", v.cookie, "link"), null);
    assert.match(String(noSession.headers.location), /error=/);
    assert.equal(session(noSession), null, "no session");
    assert.equal((await row(v.id)).github_id, null);

    // Somebody else's session.
    const otherSession = await finish("github", await begin("github", v.cookie, "link"), w.cookie);
    assert.match(String(otherSession.headers.location), /error=/);
    assert.notEqual(claims(session(otherSession))?.id, v.id, "no session for the account in the state");
    assert.equal((await row(v.id)).github_id, null);
    assert.equal((await row(w.id)).github_id, null);

    // A session that has since changed version (here: a password change).
    const held = await begin("github", v.cookie, "link");
    const changed = await call(v.cookie, "POST", "/api/auth/password",
      { currentPassword: "correct horse battery", newPassword: "another horse battery" });
    assert.equal(changed.statusCode, 200, changed.body);
    const newCookie = session(changed)!;
    const stale = await finish("github", held, newCookie);
    assert.match(String(stale.headers.location), /error=/);
    assert.equal((await row(v.id)).github_id, null, "a state from an older session version is refused");

    // After signing out everywhere.
    const heldAgain = await begin("github", newCookie, "link");
    assert.equal((await call(newCookie, "POST", "/api/auth/logout-all")).statusCode, 200);
    const afterLogout = await finish("github", heldAgain, newCookie);
    assert.match(String(afterLogout.headers.location), /error=/);
    assert.equal(session(afterLogout), null, "no session after sign-out-everywhere");
    assert.equal((await row(v.id)).github_id, null);

    // The same live session works, and keeps that session rather than minting one.
    const fresh = session(await call(null, "POST", "/api/auth/login", { email: "holder4@example.com", password: "another horse battery" }))!;
    const before = claims(fresh)!;
    const ok = await oauth("github", fresh, "link");
    assert.doesNotMatch(String(ok.headers.location), /error=/);
    assert.equal((await row(v.id)).github_id, "400");
    const issued = claims(session(ok));
    if (issued) assert.deepEqual(issued, before, "only the existing session, renewed");
    assert.equal((await me(fresh)).user?.githubLinked, true);
  });

  // ── 5. A verified user keeps both links ────────────────────────────────────

  await t.test("a verified account is not joined by its email; linked from Profile it keeps both links and signs in with each", async () => {
    const k = await verifiedUser("keeper5@example.com");
    github = { id: 500, email: "keeper5-gh@example.com" };
    await oauth("github", k.cookie, "link");
    assert.equal((await row(k.id)).github_id, "500");

    // Owner decision 9: the matching verified email no longer joins Google to it.
    google = { sub: "google-sub-keeper5", email: "keeper5@example.com" };
    const before = await row(k.id);
    const refused = await oauth("google", null);
    assert.equal(String(refused.headers.location), "/login?error=google_link_from_profile");
    assert.equal(session(refused), null, "no session");
    assert.deepEqual(await row(k.id), before, "nothing linked, nothing changed");

    // The explicit link from the signed-in Profile still works, then Google signs in.
    const linked = await oauth("google", k.cookie, "link");
    assert.doesNotMatch(String(linked.headers.location), /error=/);
    const g = await oauth("google", null);
    assert.equal((await me(session(g)!)).user?.id, k.id);
    const after = await row(k.id);
    assert.equal(after.github_id, "500");
    assert.equal(after.google_sub, "google-sub-keeper5");
    assert.ok(after.password_hash, "a verified account keeps its password");
    assert.equal((await call(null, "POST", "/api/auth/login", { email: "keeper5@example.com", password: "correct horse battery" })).statusCode, 200);
    github = { id: 500, email: "keeper5-gh@example.com" };
    assert.equal((await me(session(await oauth("github", null))!)).user?.id, k.id);
  });

  // ── 6. Never merge two people ──────────────────────────────────────────────

  await t.test("two unrelated verified people are never merged, a case-variant email included", async () => {
    const alice = await verifiedUser("alice6@example.com");
    const bob = await verifiedUser("bob6@example.com");

    // A case variant of an existing address is the same address: no second account.
    assert.equal((await call(null, "POST", "/api/auth/signup", { email: "Alice6@EXAMPLE.com", password: "correct horse battery" })).statusCode, 409);
    // A different address (a dot) is a different person.
    github = { id: 600, email: "alice.6@example.com" };
    const other = await oauth("github", null);
    const otherId = (await me(session(other)!)).user?.id;
    assert.ok(otherId);
    assert.notEqual(otherId, alice.id);
    assert.notEqual(otherId, bob.id);

    // Alice links a GitHub account whose email is Bob's: only Alice gets it,
    // and signing in with it is always Alice, never Bob (two-account isolation).
    const bobBefore = await row(bob.id);
    github = { id: 601, email: "BOB6@example.com" };
    await oauth("github", alice.cookie, "link");
    assert.equal((await row(alice.id)).github_id, "601");
    assert.equal((await row(bob.id)).github_id, null);
    assert.equal((await me(session(await oauth("github", null))!)).user?.id, alice.id);
    assert.deepEqual(await row(bob.id), bobBefore, "Bob's account is untouched");
    // Bob's own Google, with his address, is not joined to Bob either: he links it himself.
    google = { sub: "google-sub-bob6", email: "bob6@example.com" };
    assert.equal(String((await oauth("google", null)).headers.location), "/login?error=google_link_from_profile");
    assert.deepEqual(await row(bob.id), bobBefore);

    // Bob can't take that GitHub id.
    const taken = await oauth("github", bob.cookie, "link");
    assert.match(String(taken.headers.location), /error=github_in_use/);
    assert.equal((await row(bob.id)).github_id, null);
    assert.equal((await row(alice.id)).github_id, "601");
  });

  // ── 7. Replays ─────────────────────────────────────────────────────────────

  await t.test("a duplicate callback or a replayed state is refused", async () => {
    const r = await verifiedUser("replay7@example.com");
    // A brand-new account (an address nobody has), so the first callback signs in.
    github = { id: 700, email: "replay7-gh@example.com" };
    const started = await begin("github", null);
    const first = await finish("github", started, null);
    assert.ok(session(first), first.headers.location as string);
    const exchanges = tokenExchanges;
    const second = await finish("github", started, null);
    assert.equal(session(second), null, "a replayed sign-in gets no session");
    assert.match(String(second.headers.location), /error=github_expired/);
    assert.equal(tokenExchanges, exchanges, "the replay never reaches the provider");

    google = { sub: "google-sub-replay7", email: "replay7-google@example.com" };
    const link = await begin("google", r.cookie, "link");
    await finish("google", link, r.cookie);
    assert.equal((await row(r.id)).google_sub, "google-sub-replay7");
    await query("UPDATE users SET google_sub = NULL WHERE id = $1", [r.id]);
    const replayedLink = await finish("google", link, r.cookie);
    assert.match(String(replayedLink.headers.location), /error=google_expired/);
    assert.equal((await row(r.id)).google_sub, null, "a replayed link does nothing");
  });

  // ── 8. Two-factor ──────────────────────────────────────────────────────────

  await t.test("a provider sign-in to a 2FA account still asks for the code; linking mints no session", async () => {
    const f = await verifiedUser("factor8@example.com");
    const { secret, cookie: renewed } = await enable2fa(f.cookie, f.id);
    f.cookie = renewed;

    github = { id: 800, email: "factor8-gh@example.com" };
    const logins = await count("login_events", f.id);
    const linked = await oauth("github", f.cookie, "link");
    assert.doesNotMatch(String(linked.headers.location), /error=/);
    assert.equal((await row(f.id)).github_id, "800");
    const issued = claims(session(linked));
    if (issued) assert.deepEqual(issued, claims(f.cookie), "only the existing session, renewed");
    assert.equal(await count("login_events", f.id), logins, "linking is not a sign-in");

    const byId = await oauth("github", null);
    assert.match(String(byId.headers.location), /^\/login\?step=2fa/);
    assert.equal(session(byId), null);

    twoFactorLimiter.reset(f.id);
    const byIdDone = await call(pending(byId), "POST", "/api/auth/2fa/login", { code: nextCode(secret) });
    assert.equal(byIdDone.statusCode, 200, byIdDone.body);
    assert.equal(claims(session(byIdDone))?.id, f.id, "the already-linked identity signs in after the code");

    // Owner decision 9: a Google identity with the account's email is not
    // joined, and gets no second-factor step to finish a join with.
    google = { sub: "google-sub-factor8", email: "factor8@example.com" };
    const byEmail = await oauth("google", null);
    assert.equal(String(byEmail.headers.location), "/login?error=google_link_from_profile");
    assert.equal(session(byEmail), null);
    assert.equal(pending(byEmail), null);
    assert.equal((await row(f.id)).google_sub, null);
  });

  await t.test("REVIEW-O17-INVITE-01 M1 + decision 9: an identity already linked is never replaced by email", async () => {
    const g = await verifiedUser("m1-google@example.com");
    await query("UPDATE users SET google_sub = 'g-own-m1' WHERE id = $1", [g.id]);
    const gh = await verifiedUser("m1-github@example.com");
    await query("UPDATE users SET github_id = '5150' WHERE id = $1", [gh.id]);
    const beforeG = await row(g.id);
    const beforeGh = await row(gh.id);

    google = { sub: "g-other-m1", email: "m1-google@example.com" };
    const viaGoogle = await oauth("google", null);
    assert.equal(String(viaGoogle.headers.location), "/login?error=google_link_from_profile");
    assert.equal(session(viaGoogle), null);
    github = { id: 5151, email: "m1-github@example.com" };
    const viaGithub = await oauth("github", null);
    assert.equal(String(viaGithub.headers.location), "/login?error=github_link_from_profile");
    assert.equal(session(viaGithub), null);
    assert.deepEqual(await row(g.id), beforeG, "the linked Google identity stays");
    assert.deepEqual(await row(gh.id), beforeGh, "the linked GitHub identity stays");
  });

  await t.test("decision 9: a join sealed into a second-factor step before the change is refused in every mode", async () => {
    const { sealPendingSignIn } = await import("../src/security/twoFactor");
    const f = await verifiedUser("m1-switch@example.com");
    const { secret } = await enable2fa(f.cookie, f.id);
    const before = await row(f.id);
    // What the callback used to seal for a verified two-factor account matched by email.
    const legacy = () => `srtrend_2fa=${sealPendingSignIn({
      userId: f.id, version: before.session_version, method: "google",
      join: { kind: "google", providerId: "g-m1-switch", email: "m1-switch@example.com", avatarUrl: null },
    }, config.sessionSecret)}`;
    for (const inviteOnly of [false, true]) {
      config.inviteOnly = inviteOnly;
      config.allowSignups = !inviteOnly;
      try {
        twoFactorLimiter.reset(f.id);
        const refused = await call(legacy(), "POST", "/api/auth/2fa/login", { code: nextCode(secret) });
        assert.equal(refused.statusCode, 403, refused.body);
        assert.equal((refused.json() as { code: string }).code, "google_link_from_profile");
        assert.equal(session(refused), null, "no session");
        assert.deepEqual(await row(f.id), before, "nothing written, the code not spent");
      } finally {
        config.inviteOnly = false;
        config.allowSignups = true;
      }
    }
    // The account's own sign-in (no join) still passes its second factor in either mode.
    const own = await call(null, "POST", "/api/auth/login", { email: "m1-switch@example.com", password: "correct horse battery" });
    config.inviteOnly = true;
    try {
      twoFactorLimiter.reset(f.id);
      const ok = await call(pending(own), "POST", "/api/auth/2fa/login", { code: nextCode(secret) });
      assert.equal(ok.statusCode, 200, ok.body);
    } finally { config.inviteOnly = false; }
  });

  // ── 8b. X-06(b): a password-less account proves itself to its provider ─────

  await t.test("X-06(b): a provider-only account sets up 2FA only after a recent sign-in with its own provider", async () => {
    const { sealProviderReauth } = await import("../src/security/twoFactor");
    const reauthOf = (res: { headers: Record<string, unknown> }) => {
      const found = cookiesOf(res).map((c) => /^srtrend_reauth=([^;]+)/.exec(c)?.[1]).find(Boolean);
      return found ? `srtrend_reauth=${found}` : null;
    };
    const setup = (cookie: string, password = "anything at all") =>
      call(cookie, "POST", "/api/auth/2fa/setup", { password });

    google = { sub: "google-sub-x06b", email: "x06b@example.com" };
    const signedIn = await oauth("google", null);
    const cookie = session(signedIn)!;
    const id = claims(cookie)!.id;
    assert.equal((await row(id)).password_hash, null, "a Google-only account");
    const marker = reauthOf(signedIn);
    assert.ok(marker, "a provider sign-in records the re-authentication");
    twoFactorLimiter.reset(id);

    // The session alone, with any password, no longer turns two-factor on.
    const bare = await setup(cookie);
    assert.equal(bare.statusCode, 403, bare.body);
    assert.equal((bare.json() as { code: string }).code, "provider_reauth_required");
    assert.deepEqual((bare.json() as { providers: unknown }).providers, { google: true, github: false });
    assert.equal((await row(id)).totp_secret_enc, null, "nothing was started");

    // Forged, stale, or another account's marker: refused.
    const seal = (m: { userId: string; version: number; at: number }) =>
      `srtrend_reauth=${sealProviderReauth({ ...m, method: "google" }, config.sessionSecret)}`;
    const version = claims(cookie)!.version;
    for (const [bad, why] of [
      [seal({ userId: id, version, at: Date.now() - 11 * 60_000 }), "older than ten minutes"],
      [seal({ userId: "22222222-2222-4222-8222-222222222222", version, at: Date.now() }), "another account"],
      [seal({ userId: id, version: version + 1, at: Date.now() }), "another session version"],
      [`srtrend_reauth=${sealProviderReauth({ userId: id, version, at: Date.now(), method: "google" }, "x".repeat(40))}`, "forged"],
    ] as const) {
      assert.equal((await setup(`${cookie}; ${bad}`)).statusCode, 403, why);
    }

    // REVIEW-AUTHX-01 H1: a password-less account links another provider only
    // with the recent sign-in; and that new link is not itself a re-authentication.
    github = { id: 806, email: "x06b-gh@example.com" };
    const refusedLink = await oauth("github", cookie, "link");
    assert.equal(String(refusedLink.headers.location), "/login?error=github_reauth_required");
    assert.equal((await row(id)).github_id, null);
    const started = await begin("github", cookie, "link");
    const linked = await finish("github", started, `${cookie}; ${marker}`);
    assert.doesNotMatch(String(linked.headers.location), /error=/);
    assert.equal((await row(id)).github_id, "806");
    assert.equal(reauthOf(linked), null, "a newly linked provider proves nothing about the account");

    // The recent sign-in works; so does re-confirming the already-linked Google from the profile.
    const ok = await setup(`${cookie}; ${marker}`);
    assert.equal(ok.statusCode, 200, ok.body);
    const relinked = await oauth("google", cookie, "link");
    assert.doesNotMatch(String(relinked.headers.location), /error=/);
    const again = reauthOf(relinked);
    assert.ok(again, "confirming the linked Google records a re-authentication");
    assert.equal((await setup(`${cookie}; ${again}`)).statusCode, 200);

    // Accounts with a password are unchanged: the password is what they confirm with.
    const p = await verifiedUser("x06b-password@example.com");
    twoFactorLimiter.reset(p.id);
    assert.equal((await setup(p.cookie, "wrong")).statusCode, 400);
    assert.equal((await setup(p.cookie, "correct horse battery")).statusCode, 200);
  });

  // ── 8c. REVIEW-AUTHX-01 H1 regressions (were the reviewer's BYPASS repros) ──

  await t.test("H1: a stolen session cannot set a FIRST password to get around the 2FA gate", async () => {
    google = { sub: "google-sub-bypass1", email: "bypass1@example.com" };
    const signedIn = await oauth("google", null);
    const stolen = session(signedIn)!; // the thief holds only the session cookie, no srtrend_reauth
    const id = claims(stolen)!.id;
    assert.equal((await row(id)).password_hash, null, "a Google-only account");
    twoFactorLimiter.reset(id);
    assert.equal((await call(stolen, "POST", "/api/auth/2fa/setup", { password: "x" })).statusCode, 403);
    const pw = await call(stolen, "POST", "/api/auth/password", { newPassword: "thief password 123" });
    assert.equal(pw.statusCode, 403, pw.body);
    assert.equal((pw.json() as { code: string }).code, "provider_reauth_required");
    assert.equal((await row(id)).password_hash, null, "no password was set");
    const owner = await oauth("google", null);
    assert.doesNotMatch(String(owner.headers.location), /step=2fa/, "the owner still signs straight in");
  });

  await t.test("H1: a stolen session cannot replace the linked Google with the thief's, nor mint a marker with it", async () => {
    google = { sub: "google-sub-owner2", email: "bypass2@example.com" };
    const stolen = session(await oauth("google", null))!;
    const id = claims(stolen)!.id;
    google = { sub: "google-sub-THIEF", email: "thief@evil.test" };
    const first = await oauth("google", stolen, "link");
    assert.match(String(first.headers.location), /error=google_reauth_required/);
    assert.equal((await row(id)).google_sub, "google-sub-owner2", "the owner's Google is kept");
    assert.equal(cookiesOf(first).some((c) => c.startsWith("srtrend_reauth=")), false);
    twoFactorLimiter.reset(id);
    assert.equal((await call(stolen, "POST", "/api/auth/2fa/setup", {})).statusCode, 403);
  });

  await t.test("H1: even with a valid marker, a linked identity is never replaced by another of the same kind", async () => {
    google = { sub: "google-sub-owner3", email: "replace3@example.com" };
    const signedIn = await oauth("google", null);
    const cookie = session(signedIn)!;
    const id = claims(cookie)!.id;
    const marker = cookiesOf(signedIn).map((c) => /^(srtrend_reauth=[^;]+)/.exec(c)?.[1]).find(Boolean)!;
    google = { sub: "google-sub-other3", email: "other3@example.com" };
    const started = await begin("google", cookie, "link");
    const res = await finish("google", started, `${cookie}; ${marker}`);
    assert.equal(String(res.headers.location), "/login?error=google_already_linked");
    assert.equal((await row(id)).google_sub, "google-sub-owner3");
    // A password account is refused the replacement the same way (no silent swap).
    const p = await verifiedUser("replace3-pw@example.com");
    github = { id: 3301, email: "replace3-gh1@example.com" };
    assert.doesNotMatch(String((await oauth("github", p.cookie, "link")).headers.location), /error=/);
    github = { id: 3302, email: "replace3-gh2@example.com" };
    assert.equal(String((await oauth("github", p.cookie, "link")).headers.location), "/login?error=github_already_linked");
    assert.equal((await row(p.id)).github_id, "3301");
  });

  // ── 10. Password change is compare-and-set ─────────────────────────────────

  await t.test("a password change under a session version that has moved on is refused with 401", async () => {
    const p = await signUp("stale10@example.com");
    // Warm the gate's short cache, then move the version on underneath it: the
    // window a concurrent sign-out-everywhere lands in mid-request.
    assert.equal((await me(p.cookie)).authenticated, true);
    await query("UPDATE users SET session_version = session_version + 1 WHERE id = $1", [p.id]);
    const before = await row(p.id);
    const res = await call(p.cookie, "POST", "/api/auth/password",
      { currentPassword: "correct horse battery", newPassword: "squatter keeps this" });
    assert.equal(res.statusCode, 401, res.body);
    const issued = claims(session(res));
    assert.ok(!issued || issued.version < before.session_version, "no session at the current version");
    const after = await row(p.id);
    assert.equal(after.password_hash, before.password_hash, "the password is unchanged");
    assert.equal(after.session_version, before.session_version);

    const cas = (users as unknown as Record<string, unknown>).setPasswordIfCurrent as
      ((id: string, input: object) => Promise<number | null>) | undefined;
    assert.equal(typeof cas, "function", "users.setPasswordIfCurrent exists");
    assert.equal(await cas!(p.id, { expectedVersion: after.session_version, expectedHash: "scrypt$00$00", newHash: hashPassword("x".repeat(9)) }), null,
      "a hash that changed underneath is refused");
    assert.equal((await row(p.id)).password_hash, before.password_hash);
  });
});
