/**
 * OWNER17:INVITE-01 (owner mission §8.2): invite-only Google onboarding,
 * through the real API, session gate and maintenance command against a real
 * PostgreSQL. Google is a mock local identity: global fetch is replaced and
 * the ID token is signed with a generated key (`support/googleTokens`), as
 * `accountProviderLinkDb.test.ts` does. No real OAuth client, no real codes.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_invitations`;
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

test("invite-only Google onboarding", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { hashPassword } = await import("../src/security/session");
  const { loginLimiter, invitationLimiter, invitationCodeLimiter } = await import("../src/security/rateLimit");
  const invitations = await import("../src/repositories/invitations");
  const script = await import("../src/scripts/invitations");
  const users = await import("../src/repositories/users");
  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    inviteOnly: config.inviteOnly, publicBaseUrl: config.publicBaseUrl, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, githubClientId: config.githubClientId,
    githubClientSecret: config.githubClientSecret, googleClientId: config.googleClientId,
    googleClientSecret: config.googleClientSecret,
  };
  // ALLOW_SIGNUPS=invite, as config.ts parses it.
  Object.assign(config, {
    authEnabled: true, sessionSecret: "invitations-test-secret-000000000000000000", allowSignups: false, inviteOnly: true,
    publicBaseUrl: "https://app.example.test", adminUsername: "owner", adminPasswordHash: hashPassword("owner password"),
    githubClientId: "gh-id", githubClientSecret: "gh-secret", googleClientId: "google-id", googleClientSecret: "google-secret",
  });
  t.after(() => { Object.assign(config, previous); });

  // ── mock Google (and GitHub) ───────────────────────────────────────────────
  let google = { sub: "", email: "" };
  let github = { id: 0, email: "" };
  let googleNonce: string | null = null;
  const { googleTokenSigner } = await import("./support/googleTokens");
  const signer = googleTokenSigner("invite-google-kid");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [signer.jwk()] });
    if (u.includes("oauth2.googleapis.com/token")) {
      const now = Math.floor(Date.now() / 1000);
      return Response.json({ id_token: signer.sign({ iss: "https://accounts.google.com", aud: "google-id", exp: now + 600,
        iat: now, sub: google.sub, email: google.email, email_verified: true, name: "Invitee",
        ...(googleNonce ? { nonce: googleNonce } : {}) }) });
    }
    if (u.includes("github.com/login/oauth/access_token")) return Response.json({ access_token: "t" });
    if (u.endsWith("api.github.com/user")) return Response.json({ id: github.id, login: "octo" });
    if (u.endsWith("api.github.com/user/emails")) return Response.json([{ email: github.email, primary: true, verified: true }]);
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  // ── helpers ────────────────────────────────────────────────────────────────
  const cookiesOf = (res: { headers: Record<string, unknown> }) => ([res.headers["set-cookie"]].flat().filter(Boolean) as string[]);
  const cookie = (res: Res, name: string) => {
    const found = cookiesOf(res).map((c) => new RegExp(`^${name}=([^;]+)`).exec(c)?.[1]).find(Boolean);
    return found ? `${name}=${found}` : null;
  };
  const call = (jar: string | null, method: string, url: string, payload?: object, remoteAddress = "127.0.0.1"): Promise<Res> => {
    loginLimiter.reset(remoteAddress);
    return app.inject({ method: method as "POST", url, remoteAddress, ...(jar ? { headers: { cookie: jar } } : {}),
      ...(payload ? { payload } : {}) }) as unknown as Promise<Res>;
  };
  const resetLimits = () => { invitationLimiter.reset("127.0.0.1"); };
  /** Type a code at the sign-in page: the Google address and the sealed state's cookie, or the refusal. */
  const enter = async (code: string) => {
    resetLimits();
    const res = await call(null, "POST", "/api/auth/google/invite", { code, next: "/chart" });
    if (res.statusCode !== 200) return { res, state: null, oauth: null };
    const location = (res.json() as { location: string }).location;
    assert.ok(location.startsWith("https://accounts.google.com/"), location);
    const url = new URL(location);
    return { res, state: url.searchParams.get("state"), oauth: cookie(res, "srtrend_oauth"), nonce: url.searchParams.get("nonce") };
  };
  /** Come back from Google as `identity`. */
  const callback = async (started: { state: string | null; oauth: string | null; nonce?: string | null }, identity: typeof google) => {
    assert.ok(started.state && started.oauth, "the code was accepted");
    google = identity;
    googleNonce = started.nonce ?? null;
    return call(started.oauth, "GET", `/api/auth/google/callback?code=c&state=${started.state}`);
  };
  /** An ordinary Google sign-in, no code. */
  const googleSignIn = async (identity: typeof google) => {
    const res = await call(null, "GET", "/api/auth/google/start?next=/chart");
    assert.equal(res.statusCode, 302, res.body);
    const url = new URL(String(res.headers.location));
    return callback({ state: url.searchParams.get("state"), oauth: cookie(res, "srtrend_oauth"), nonce: url.searchParams.get("nonce") }, identity);
  };
  const errorOf = (res: Res) => new URL(String(res.headers.location), "https://x").searchParams.get("error");
  const me = async (jar: string) => (await call(jar, "GET", "/api/auth/me")).json() as { authenticated: boolean; user: { id: string; email: string } | null };
  const userCount = async () => Number((await query<{ n: string }>("SELECT count(*) AS n FROM users")).rows[0]!.n);
  const make = async (count = 1, extra: { label?: string; expiresAt?: Date } = {}) => invitations.generateInvitations({ count, ...extra });

  // ── making codes ───────────────────────────────────────────────────────────

  await t.test("generate: a batch of 200 unpredictable codes, stored only as hashes, audited without them", async () => {
    const made = await make(200, { label: "batch-200" });
    assert.equal(made.length, 200);
    assert.equal(new Set(made.map((m) => m.code)).size, 200, "all different");
    for (const m of made) assert.match(m.code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    const { rows } = await query<{ row: string }>("SELECT row_to_json(i)::text AS row FROM invitations i WHERE label = 'batch-200'");
    assert.equal(rows.length, 200);
    const stored = rows.map((r) => r.row).join("\n");
    for (const m of made) {
      assert.ok(!stored.includes(m.code) && !stored.includes(m.code.replace(/-/g, "")), "no code is stored in the clear");
    }
    const audit = await query<{ action: string; detail: { count: number; ids: string[] } ; text: string }>(
      "SELECT action, detail, detail::text AS text FROM admin_audit WHERE action = 'auth.invitation.generated' ORDER BY id DESC LIMIT 1");
    assert.equal(audit.rows[0]!.detail.count, 200);
    assert.equal(audit.rows[0]!.detail.ids.length, 200);
    for (const m of made.slice(0, 20)) assert.ok(!audit.rows[0]!.text.includes(m.code.replace(/-/g, "")));
    await assert.rejects(make(invitations.MAX_BATCH + 1), RangeError);
    await assert.rejects(make(1, { expiresAt: new Date(Date.now() - 1000) }), RangeError);
  });

  await t.test("a code is read as typed: case, spaces and dashes ignored, O/I/L as 0/1/1; anything else is no code", async () => {
    const [m] = await make();
    const raw = m!.code.replace(/-/g, "");
    assert.equal(invitations.normaliseCode(m!.code.toLowerCase()), raw);
    assert.equal(invitations.normaliseCode(` ${raw.slice(0, 10)} ${raw.slice(10)} `), raw);
    assert.equal(invitations.normaliseCode("O".repeat(20)), "0".repeat(20));
    assert.equal(invitations.normaliseCode("too short"), null);
    assert.equal(invitations.normaliseCode("U".repeat(20)), null);
    assert.equal(invitations.normaliseCode(42), null);
    assert.equal((await invitations.checkCode(m!.code.toLowerCase())).status, "active");
  });

  // ── the journey ────────────────────────────────────────────────────────────

  let invitee: { id: string; cookie: string };
  await t.test("redeem: code, verified Google identity, one new account and a used code, atomically; then Google with no code", async () => {
    const me0 = (await call(null, "GET", "/api/auth/me")).json() as { providers: { invitations: boolean; signups: boolean } };
    assert.equal(me0.providers.invitations, true, "the sign-in page offers the code step");
    assert.equal(me0.providers.signups, false);

    const [m] = await make(1, { label: "journey" });
    const before = await userCount();
    const started = await enter(m!.code);
    assert.equal(started.res.statusCode, 200, started.res.body);
    const done = await callback(started, { sub: "g-invitee", email: "Invitee@Example.com" });
    assert.equal(done.statusCode, 302, done.body);
    assert.match(String(done.headers.location), /^\/onboarding\?next=/);
    const session = cookie(done, "srtrend_session");
    assert.ok(session, "signed in");
    const who = await me(session);
    assert.equal(who.user?.email, "invitee@example.com");
    assert.equal(await userCount(), before + 1);

    const row = (await invitations.findInvitation(m!.code))!;
    assert.equal(row.status, "redeemed");
    assert.equal(row.redeemedBy, who.user!.id);
    const account = (await users.getUser(who.user!.id))!;
    assert.equal(account.role, "user", "an ordinary account");
    assert.equal(account.emailVerified, true);
    assert.equal(account.googleLinked, true);
    const audit = await query<{ actor: string; target: string }>(
      "SELECT actor, target FROM admin_audit WHERE action = 'auth.invitation.redeemed' ORDER BY id DESC LIMIT 1");
    assert.deepEqual(audit.rows[0], { actor: who.user!.id, target: `user:${who.user!.id}` });

    // Recurring sign-in: Google alone, the same account, no code, nothing new.
    const again = await googleSignIn({ sub: "g-invitee", email: "invitee@example.com" });
    assert.equal(again.statusCode, 302, again.body);
    const second = cookie(again, "srtrend_session");
    assert.ok(second);
    assert.equal((await me(second)).user?.id, who.user!.id);
    assert.equal(await userCount(), before + 1);
    invitee = { id: who.user!.id, cookie: second };
  });

  await t.test("replay: a used code is refused before Google, and a state sealed before it was used redeems nothing", async () => {
    const [m] = await make();
    const first = await enter(m!.code);
    const second = await enter(m!.code); // both accepted: the code is still unused
    assert.ok(first.state && second.state);
    assert.equal((await callback(first, { sub: "g-replay-1", email: "replay1@example.com" })).statusCode, 302);
    const before = await userCount();
    const late = await callback(second, { sub: "g-replay-2", email: "replay2@example.com" });
    assert.equal(errorOf(late), "invite_redeemed");
    assert.equal(cookie(late, "srtrend_session"), null, "no session");
    assert.equal(await userCount(), before, "no second account");
    const retyped = await enter(m!.code);
    assert.equal(retyped.res.statusCode, 409);
    assert.deepEqual(retyped.res.json(), { code: "invite_redeemed", error: "That invitation code has already been used. Each code works once." });
    // The OAuth state itself is single-use too (existing replay guard).
    const reused = await call(first.oauth, "GET", `/api/auth/google/callback?code=c&state=${first.state}`);
    assert.equal(errorOf(reused), "google_expired");
  });

  await t.test("race: two redeemers of one code at once get exactly one account between them", async () => {
    for (const [a, b] of [[
      { sub: "g-race-a", email: "race-a@example.com" }, { sub: "g-race-b", email: "race-b@example.com" },
    ], [
      // The same person twice (a double-clicked callback in two tabs).
      { sub: "g-race-same", email: "race-same@example.com" }, { sub: "g-race-same", email: "race-same@example.com" },
    ]] as const) {
      const [m] = await make();
      const id = (await invitations.findInvitation(m!.code))!.id;
      const before = await userCount();
      const results = await Promise.all([
        invitations.redeemForGoogle(id, { ...a, name: "A", picture: null }),
        invitations.redeemForGoogle(id, { ...b, name: "B", picture: null }),
      ]);
      const statuses = results.map((r) => r.status).sort();
      assert.equal(statuses.filter((s) => s === "created").length, 1, JSON.stringify(statuses));
      assert.ok(["redeemed", "account_exists"].includes(statuses.find((s) => s !== "created")!), JSON.stringify(statuses));
      assert.equal(await userCount(), before + 1);
      const winner = results.find((r) => r.status === "created") as { user: { id: string } };
      assert.equal((await invitations.findInvitation(id))!.redeemedBy, winner.user.id);
    }
  });

  await t.test("revoked and expired codes are refused in plain words, before and after Google", async () => {
    const [revoked, expiring, held] = await make(3);
    // Revoked before it was typed.
    await invitations.revokeInvitations({ id: (await invitations.findInvitation(revoked!.code))!.id });
    const r = await enter(revoked!.code);
    assert.equal(r.res.statusCode, 409);
    assert.deepEqual(r.res.json(), { code: "invite_revoked", error: "That invitation code was withdrawn and no longer works." });
    // Expired (moved into the past here: generate refuses a past expiry).
    await query("UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE code_hash = $1",
      [invitations.hashCode(invitations.normaliseCode(expiring!.code)!)]);
    const e = await enter(expiring!.code);
    assert.equal(e.res.statusCode, 409);
    assert.deepEqual(e.res.json(), { code: "invite_expired", error: "That invitation code has expired." });
    // Revoked while the visitor was at Google: nothing is created.
    const started = await enter(held!.code);
    assert.equal(started.res.statusCode, 200);
    await invitations.revokeInvitations({ id: (await invitations.findInvitation(held!.code))!.id });
    const before = await userCount();
    const back = await callback(started, { sub: "g-held", email: "held@example.com" });
    assert.equal(errorOf(back), "invite_revoked");
    assert.equal(await userCount(), before);
    // Unknown and malformed codes.
    const unknown = await enter("ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ");
    assert.equal(unknown.res.statusCode, 400);
    assert.equal((unknown.res.json() as { code: string }).code, "invite_unknown");
    const junk = await enter("hello");
    assert.equal((junk.res.json() as { code: string }).code, "invite_invalid");
  });

  await t.test("rate limits: per address, and per code whatever address it comes from", async () => {
    invitationLimiter.reset("10.0.0.1");
    let last: Res | null = null;
    for (let i = 0; i < 11; i++) {
      last = await call(null, "POST", "/api/auth/google/invite", { code: `guess-${i}` }, "10.0.0.1");
    }
    assert.equal(last!.statusCode, 429);
    assert.equal((last!.json() as { code: string }).code, "rate_limited");
    assert.ok(last!.headers["retry-after"]);

    const [m] = await make();
    invitationCodeLimiter.reset(invitations.hashCode(invitations.normaliseCode(m!.code)!));
    const tries: number[] = [];
    for (let i = 0; i < 6; i++) {
      tries.push((await call(null, "POST", "/api/auth/google/invite", { code: m!.code }, `10.0.1.${i}`)).statusCode);
    }
    assert.deepEqual(tries, [200, 200, 200, 200, 200, 429]);
    assert.equal((await invitations.findInvitation(m!.code))!.status, "active", "checking never uses a code");
  });

  // ── no takeover, no attaching ──────────────────────────────────────────────

  await t.test("a code never attaches to an existing account: not by Google id, not by matching email", async () => {
    const existing = await users.createUser({ email: "existing@example.com", displayName: "Existing", passwordHash: hashPassword("pw-existing-1") });
    for (const identity of [
      { sub: "g-new-for-existing", email: "existing@example.com" }, // email match (unverified password account)
      { sub: "g-invitee", email: "someone-else@example.com" }, // the invitee's own Google id
    ]) {
      const [m] = await make();
      const before = await userCount();
      const back = await callback(await enter(m!.code), identity);
      assert.equal(errorOf(back), "invite_account_exists");
      assert.equal(cookie(back, "srtrend_session"), null, "no session for anyone");
      assert.equal(await userCount(), before);
      assert.equal((await invitations.findInvitation(m!.code))!.status, "active", "the code stays unused");
    }
    const after = (await query<{ google_sub: string | null; password_hash: string | null }>(
      "SELECT google_sub, password_hash FROM users WHERE id = $1", [existing.id])).rows[0]!;
    assert.equal(after.google_sub, null, "nothing was linked to the existing account");
    assert.ok(after.password_hash, "its password is untouched");
    assert.equal((await users.getUserByGoogleSub("g-invitee"))!.id, invitee.id);
    assert.equal((await users.getUserByEmail("someone-else@example.com")), null);
  });

  await t.test("without a valid invitation an unknown identity is refused: Google, GitHub and password sign-up", async () => {
    const before = await userCount();
    const g = await googleSignIn({ sub: "g-stranger", email: "stranger@example.com" });
    assert.equal(errorOf(g), "invite_required");
    github = { id: 4242, email: "stranger-gh@example.com" };
    const start = await call(null, "GET", "/api/auth/github/start?next=/chart");
    const url = new URL(String(start.headers.location));
    const gh = await call(cookie(start, "srtrend_oauth"), "GET", `/api/auth/github/callback?code=c&state=${url.searchParams.get("state")}`);
    assert.equal(errorOf(gh), "invite_required");
    const pw = await call(null, "POST", "/api/auth/signup", { email: "stranger-pw@example.com", password: "a long password" });
    assert.equal(pw.statusCode, 403);
    assert.match(pw.body, /invitation code/);
    assert.equal(await userCount(), before);
    // A sealed invitation state cannot be carried into the GitHub callback.
    const [m] = await make();
    const s = await enter(m!.code);
    const crossed = await call(`srtrend_oauth=${s.oauth!.split("=")[1]}`, "GET", `/api/auth/github/callback?code=c&state=${s.state}`);
    assert.equal(errorOf(crossed), "invite_closed");
    assert.equal((await invitations.findInvitation(m!.code))!.status, "active");
    assert.equal(await userCount(), before);
  });

  await t.test("REVIEW H1: invite-only, an unlinked Google or GitHub identity never joins or reclaims an account by email", async () => {
    const githubSignIn = async (identity: { id: number; email: string }) => {
      github = identity;
      const start = await call(null, "GET", "/api/auth/github/start?next=/chart");
      const url = new URL(String(start.headers.location));
      return call(cookie(start, "srtrend_oauth"), "GET", `/api/auth/github/callback?code=c&state=${url.searchParams.get("state")}`);
    };
    const snapshot = async (id: string) => (await query<{ row: string }>(
      "SELECT row_to_json(u)::text AS row FROM users u WHERE id = $1", [id])).rows[0]!.row;
    const victims = {
      verified: await users.createUser({ email: "victim-v@example.com", displayName: "V", passwordHash: hashPassword("victim pw 1"),
        googleSub: "g-victim-v", emailVerified: true }),
      unverified: await users.createUser({ email: "victim-u@example.com", displayName: "U", passwordHash: hashPassword("victim pw 2") }),
      verifiedGh: await users.createUser({ email: "victim-gv@example.com", displayName: "GV", passwordHash: hashPassword("victim pw 3"),
        githubId: "777", emailVerified: true }),
      unverifiedGh: await users.createUser({ email: "victim-gu@example.com", displayName: "GU", passwordHash: hashPassword("victim pw 4") }),
    };
    const attempts: [keyof typeof victims, () => Promise<Res>, string][] = [
      ["verified", () => googleSignIn({ sub: "g-attacker-1", email: "victim-v@example.com" }), "google_link_from_profile"],
      ["unverified", () => googleSignIn({ sub: "g-attacker-2", email: "victim-u@example.com" }), "google_link_from_profile"],
      ["verifiedGh", () => githubSignIn({ id: 9001, email: "victim-gv@example.com" }), "github_link_from_profile"],
      ["unverifiedGh", () => githubSignIn({ id: 9002, email: "victim-gu@example.com" }), "github_link_from_profile"],
      // The verified Google victim through GitHub, and the GitHub victim through Google.
      ["verified", () => githubSignIn({ id: 9003, email: "victim-v@example.com" }), "github_link_from_profile"],
      ["verifiedGh", () => googleSignIn({ sub: "g-attacker-3", email: "victim-gv@example.com" }), "google_link_from_profile"],
    ];
    for (const [who, attempt, expected] of attempts) {
      const before = await snapshot(victims[who].id);
      const res = await attempt();
      assert.equal(errorOf(res), expected, who);
      assert.equal(cookie(res, "srtrend_session"), null, `${who}: no session`);
      assert.equal(cookie(res, "srtrend_2fa"), null, `${who}: no pending sign-in either`);
      assert.equal(await snapshot(victims[who].id), before, `${who}: identity, password and links unchanged`);
    }
    for (const sub of ["g-attacker-1", "g-attacker-2", "g-attacker-3"]) assert.equal(await users.getUserByGoogleSub(sub), null);
    for (const id of ["9001", "9002", "9003"]) assert.equal(await users.getUserByGithubId(id), null);
    // The victims' own identities still sign them in.
    const own = await googleSignIn({ sub: "g-victim-v", email: "victim-v@example.com" });
    assert.equal((await me(cookie(own, "srtrend_session")!)).user?.id, victims.verified.id);
  });

  await t.test("invitations off, or sign-in off, cannot be bypassed by redeeming — even with a state sealed before", async () => {
    const [m] = await make();
    const started = await enter(m!.code);
    assert.equal(started.res.statusCode, 200);
    const before = await userCount();

    config.authEnabled = false;
    try {
      resetLimits();
      const off = await call(null, "POST", "/api/auth/google/invite", { code: m!.code });
      assert.equal(off.statusCode, 403);
      assert.equal((off.json() as { code: string }).code, "auth_disabled");
      const back = await callback(started, { sub: "g-off", email: "off@example.com" });
      assert.equal(errorOf(back), "invite_closed");
    } finally { config.authEnabled = true; }

    const again = await enter(m!.code);
    config.inviteOnly = false;
    try {
      resetLimits();
      const closed = await call(null, "POST", "/api/auth/google/invite", { code: m!.code });
      assert.equal((closed.json() as { code: string }).code, "invitations_off");
      const back = await callback(again, { sub: "g-closed", email: "closed@example.com" });
      assert.equal(errorOf(back), "invite_closed");
    } finally { config.inviteOnly = true; }
    assert.equal(await userCount(), before);
    assert.equal((await invitations.findInvitation(m!.code))!.status, "active");
  });

  await t.test("an invitee's account keeps two-factor sign-in on later Google sign-ins", async () => {
    await query("UPDATE users SET totp_enabled_at = now(), totp_secret_enc = 'x' WHERE id = $1", [invitee.id]);
    try {
      const back = await googleSignIn({ sub: "g-invitee", email: "invitee@example.com" });
      assert.match(String(back.headers.location), /^\/login\?step=2fa/);
      assert.equal(cookie(back, "srtrend_session"), null, "no session before the second factor");
      assert.ok(cookie(back, "srtrend_2fa"));
    } finally {
      await query("UPDATE users SET totp_enabled_at = NULL, totp_secret_enc = NULL WHERE id = $1", [invitee.id]);
    }
  });

  await t.test("a deleted account's code stays used, and its Google identity needs a new invitation", async () => {
    const [m] = await make();
    const done = await callback(await enter(m!.code), { sub: "g-deleted", email: "deleted@example.com" });
    const id = (await me(cookie(done, "srtrend_session")!)).user!.id;
    await query("DELETE FROM users WHERE id = $1", [id]); // the foreign key's rule, as account deletion leaves it
    const row = (await invitations.findInvitation(m!.code))!;
    assert.equal(row.status, "redeemed");
    assert.equal(row.redeemedBy, null);
    assert.equal(errorOf(await googleSignIn({ sub: "g-deleted", email: "deleted@example.com" })), "invite_required");
  });

  // ── the maintenance command ────────────────────────────────────────────────

  await t.test("command: generate prints codes once (stdout), list/status/revoke never print a code", async () => {
    assert.equal(script.parseArgs(["generate", "0"]), null);
    assert.equal(script.parseArgs(["generate", "1001"]), null);
    assert.equal(script.parseArgs(["generate", "--expires-days", "-1"]), null);
    assert.equal(script.parseArgs(["status", "ABCDE-12345-FGHJK-67890"]), null, "a code is never taken on the command line");
    assert.equal(script.parseArgs(["revoke", "ABCDE-12345-FGHJK-67890"]), null);
    assert.deepEqual(script.parseArgs(["revoke"]), { kind: "revoke", id: null, label: null }, "no id: the code comes from stdin");
    assert.deepEqual(script.parseArgs(["status"]), { kind: "status", id: null });
    assert.equal(script.parseArgs(["frobnicate"]), null);
    assert.deepEqual(script.parseArgs(["--", "generate", "3", "--expires-days", "30", "--label", "cli"]),
      { kind: "generate", count: 3, expiresDays: 30, label: "cli" });

    const out: string[] = []; const err: string[] = [];
    const io = [(s: string) => out.push(s), (s: string) => err.push(s)] as const;
    assert.equal(await script.run(script.parseArgs(["generate", "3", "--expires-days", "30", "--label", "cli"])!, ...io), 0);
    assert.equal(out.length, 3);
    const codes = [...out];
    for (const c of codes) assert.equal((await invitations.checkCode(c)).status, "active");
    const exp = (await invitations.findInvitation(codes[0]!))!.expiresAt!;
    assert.ok(Math.abs(Date.parse(exp) - (Date.now() + 30 * 86_400_000)) < 60_000);

    out.length = 0;
    assert.equal(await script.run(script.parseArgs(["list", "--label", "cli"])!, ...io), 0);
    assert.equal(out.length, 3);
    const stdin = (code: string) => async () => code;
    assert.equal(await script.run(script.parseArgs(["status"])!, ...io, stdin(codes[0]!)), 0);
    const firstId = (await invitations.findInvitation(codes[0]!))!.id;
    assert.equal(await script.run(script.parseArgs(["status", firstId])!, ...io), 0);
    const printed = out.join("\n");
    for (const c of codes) assert.ok(!printed.includes(c) && !printed.includes(c.replace(/-/g, "")), "a code is printed only at generate");

    assert.equal(await script.run(script.parseArgs(["revoke"])!, ...io, stdin(codes[0]!)), 0);
    assert.equal((await invitations.checkCode(codes[0])).status, "revoked");
    assert.equal(await script.run(script.parseArgs(["revoke", "--label", "cli"])!, ...io), 0);
    assert.match(err.at(-1)!, /^2 unused invitation\(s\) labelled "cli" revoked\./);
    const audit = await query<{ n: string }>("SELECT count(*) AS n FROM admin_audit WHERE action = 'auth.invitation.revoked'");
    assert.ok(Number(audit.rows[0]!.n) >= 3);

    // A used code cannot be revoked (it would not remove the account).
    const used = (await query<{ id: string }>("SELECT id FROM invitations WHERE redeemed_by = $1", [invitee.id])).rows[0]!.id;
    assert.equal(await script.run({ kind: "revoke", id: used, label: null }, ...io), 1);
    assert.match(err.at(-1)!, /already used/);
    assert.equal((await invitations.findInvitation(used))!.status, "redeemed");
    assert.equal(await script.run({ kind: "status", id: null }, ...io, stdin("ZZZZZ-ZZZZZ-ZZZZZ-ZZZZY")), 1);
  });
});
