/**
 * Accounts: sessions, reach, and Google's identity token — the parts that need
 * no database. `accountsDb.test.ts` proves the data separation itself.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  signUserSession, verifyUserSession, SESSION_COOKIE, signSession,
} from "../src/security/session";
import { forgetUser, userMayReach, useUserLoaderForTests } from "../src/security/requestUser";
import {
  openState, readIdToken, safeNext, sealState, newOAuthState, GoogleSignInError, authorizeUrl, exchangeCode,
} from "../src/security/google";
import { config } from "../src/config";
import { googleTokenSigner } from "./support/googleTokens";
import { buildServer } from "../src/api/server";
import { ADMIN_USER_ID } from "../src/repositories/users";
import type { LiveRunner } from "../src/engine/liveRunner";

const SECRET = "accounts-test-secret-0000000000000000000000";
const USER = "22222222-2222-4222-8222-222222222222";

test("a session names one account and the version it was issued under", () => {
  const now = 1_800_000_000_000;
  const token = signUserSession(USER, 3, SECRET, now);
  const { sessionId, ...claims } = verifyUserSession(token, SECRET, now + 1)!;
  assert.deepEqual(claims, { userId: USER, version: 3, expiresAt: now + 90 * 24 * 3600 * 1000 });
  // R25 F-PLAT-4: a per-sign-in id, kept when the gate renews the token, and signed.
  assert.match(sessionId ?? "", /^[A-Za-z0-9_-]{22}$/);
  assert.equal(verifyUserSession(signUserSession(USER, 3, SECRET, now, sessionId!), SECRET, now)!.sessionId, sessionId);
  assert.equal(verifyUserSession(token.replace(sessionId!, "A".repeat(22)), SECRET, now), null,
    "the session id cannot be swapped under the signature");
  assert.equal(verifyUserSession(token, "another-secret-000000000000000000000", now), null);
  assert.equal(verifyUserSession(token.replace(USER, ADMIN_USER_ID), SECRET, now), null,
    "the account cannot be swapped under the signature");
  assert.equal(verifyUserSession(token.replace(".3.", ".4."), SECRET, now), null);
  assert.equal(verifyUserSession(token, SECRET, now + 91 * 24 * 3600 * 1000), null, "expired");
  assert.equal(verifyUserSession(signSession("admin", SECRET, now), SECRET, now), null,
    "the old single-admin shape is not an account session");
});

test("an ordinary account reaches the chart and its own things, nothing that moves money", () => {
  for (const [method, path] of [
    ["GET", "/api/symbols"], ["GET", "/api/symbols/BTCUSDT/candles"], ["POST", "/api/symbols"],
    ["POST", "/api/data/backfill"], ["GET", "/api/data/trades"], ["GET", "/api/market/v1/search"],
    ["GET", "/api/pine"], ["POST", "/api/pine/run"], ["DELETE", "/api/pine/abc"],
    ["GET", "/api/layouts"], ["PATCH", "/api/layouts/abc"], ["GET", "/api/watchlists"],
    ["PUT", "/api/chart-state/drawings/BTCUSDT"], ["POST", "/api/ma-alerts"], ["POST", "/api/ma-alerts/bulk"],
    ["POST", "/api/push/subscribe"], ["GET", "/api/scanner"], ["POST", "/api/scanner/patterns/analyze"],
    ["GET", "/api/shariah/universe"], ["POST", "/api/shariah/exchange/preview"],
    ["GET", "/api/shariah/exchange/export"], ["PATCH", "/api/auth/profile"], ["POST", "/api/auth/logout-all"],
    // OWNER17:ACCT-B: every account's OWN Shariah writes (scoped in routes/shariah*.ts).
    ["PUT", "/api/shariah/mode"], ["PUT", "/api/shariah/review-policy"], ["POST", "/api/shariah/legacy/adopt"],
    ["POST", "/api/shariah/exchange/adopt"], ["POST", "/api/shariah/assets/1/publications"], ["POST", "/api/shariah/assets/1/evidence"],
    ["POST", "/api/shariah/snapshots"], ["POST", "/api/shariah/review-results/import"], ["POST", "/api/shariah/research-batches"],
    ["POST", "/api/shariah/research-batches/SB-2026-12-14-01/approve"],
    ["GET", "/api/optimizer/runs"], ["POST", "/api/optimizer/runs/preview"], ["POST", "/api/optimizer/runs"],
    ["GET", "/api/optimizer/runs/strategies"], ["POST", "/api/optimizer/runs/0b4c3a8e-1111-4222-8333-444455556666/cancel"],
    // RESFIN-01: their own single backtests (scoped in routes/backtests.ts).
    ["POST", "/api/backtests"], ["GET", "/api/backtests/x"],
    // OWNER17:ACCT-A (was admin-only): Stress, recipes, the strategy catalog and their own configs, each scoped
    // in its route (stressOwnershipDb, researchGatewayDb, tenUserIsolationDb (h)); the owner's leaderboards are
    // reachable at the gate and refused in the route to every account but the installation owner's.
    ["POST", "/api/stress/runs"], ["DELETE", "/api/stress/runs/x"], ["GET", "/api/strategies"], ["PATCH", "/api/configs/x"],
    ["GET", "/api/optimizer/leaderboard"], ["GET", "/api/optimizer/trees"], ["GET", "/api/optimizer/best/BTCUSDT"],
    ["GET", "/api/research/optimize/recipes"], ["POST", "/api/research/optimize/runs"],
  ] as const) {
    assert.ok(userMayReach(method, path), `${method} ${path} should be reachable`);
  }
  // OWNER17:ACCT-C: Trading is each account's own (owner-scoped, signed per account) —
  // superseded the admin-only entries; the installation-wide Bot controls stay out.
  for (const [method, path] of [
    ["GET", "/api/deployments"], ["POST", "/api/deployments/x/activate"], ["GET", "/api/alerts"],
    ["POST", "/api/manual-trading/orders"], ["GET", "/api/manual-trading/state"],
    ["GET", "/api/bot/summary"], ["GET", "/api/bot/bots"], ["GET", "/api/bot/trades"],
    ["GET", "/api/journal"], ["GET", "/api/trading-overlays"], ["POST", "/api/layouts/sync-deployments"],
    ["GET", "/api/bot/control/status"], ["POST", "/api/bot/account/halt"], ["GET", "/api/bot/manage/accounts"],
  ] as const) {
    assert.ok(userMayReach(method, path), `${method} ${path} is the account's own`);
  }
  for (const [method, path] of [
    ["POST", "/api/bot/control/halt"], ["POST", "/api/bot/control/resume"], ["PATCH", "/api/bot/control/risk-limits"],
    ["GET", "/api/bot/control/risk-limits"], ["POST", "/api/bot/control/entries"],
    ["POST", "/api/spot-execution/v1/orders"], ["POST", "/api/derivative-execution/v1/orders"],
    ["POST", "/api/ops/halt"], ["GET", "/api/ops/status"], ["GET", "/api/backtests/x/parity"],
    ["DELETE", "/api/strategies"], ["GET", "/api/configs"],
    ["PATCH", "/api/scanner/config"], ["POST", "/api/scanner/refresh"], ["POST", "/api/scanner/presets"],
    // Installation-wide Shariah actions, and anything not listed, stay out (OWNER17:ACCT-B).
    ["POST", "/api/shariah/universe/sync"], ["POST", "/api/shariah/catalog/refresh"], ["POST", "/api/shariah/exchange/other"],
    ["DELETE", "/api/shariah/research-batches/x"], ["POST", "/api/shariah/research-batches/x/approve/more"],
    ["PUT", "/api/shariah/universe"], ["POST", "/api/shariah/assets/1/publications/2"],
    ["POST", "/api/symbols/x"], ["PATCH", "/api/symbols/BTCUSDT"],
    ["POST", "/api/data/sync-filters"], ["GET", "/api/some-route-added-later"],
    ["GET", "/api/optimizer/runsx"], ["DELETE", "/api/stress/runs/x/benchmark"], ["GET", "/api/research/jobs"],
    ["POST", "/api/optimizer/trees"], ["PATCH", "/api/backtests/x"],
  ] as const) {
    assert.ok(!userMayReach(method, path), `${method} ${path} must be admin-only`);
  }
});

test("the gate: no cookie is 401, an installation-wide control is 403 for an ordinary account, the operator is not limited", async (t) => {
  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret };
  config.authEnabled = true;
  config.sessionSecret = SECRET;
  t.after(() => Object.assign(config, previous));
  const versions = new Map([[USER, 2], [ADMIN_USER_ID, 1]]);
  useUserLoaderForTests(async (id) => versions.has(id)
    ? { id, role: id === ADMIN_USER_ID ? "admin" : "user", sessionVersion: versions.get(id)! } : null);
  t.after(() => useUserLoaderForTests(null));
  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());

  const as = (id: string, version: number) =>
    ({ cookie: `${SESSION_COOKIE}=${signUserSession(id, version, SECRET)}` });

  assert.equal((await app.inject({ method: "GET", url: "/api/ops/status" })).statusCode, 401);
  const userOps = await app.inject({ method: "GET", url: "/api/ops/status", headers: as(USER, 2) });
  assert.equal(userOps.statusCode, 403);
  // OWNER17:LANE-D superseded "/administrator/" (a product tier): the refusal names the control as installation-wide.
  assert.equal(userOps.json().code, "installation_control");
  assert.match(userOps.json().error, /installation-wide control\. Only this installation's operator can use it/);
  assert.doesNotMatch(userOps.body, /administrator|standard/i);
  // OWNER17 ACCT-C: automations are the account's own (an empty body is the route's 400);
  // an installation control is still the gate's 403.
  const userDeploy = await app.inject({ method: "POST", url: "/api/deployments", headers: as(USER, 2), payload: {} });
  assert.equal(userDeploy.statusCode, 400);
  const userHalt = await app.inject({ method: "POST", url: "/api/ops/halt", headers: as(USER, 2), payload: {} });
  assert.equal(userHalt.statusCode, 403);
  // A revoked session (an older version) is not a session at all.
  assert.equal((await app.inject({ method: "GET", url: "/api/ops/status", headers: as(USER, 1) })).statusCode, 401);
  // An account that no longer exists is not signed in.
  assert.equal((await app.inject({
    method: "GET", url: "/api/ops/status",
    headers: as("33333333-3333-4333-8333-333333333333", 1),
  })).statusCode, 401);
  // The admin passes the gate (whatever the route itself then says).
  const adminOps = await app.inject({ method: "GET", url: "/api/ops/status", headers: as(ADMIN_USER_ID, 1) });
  assert.notEqual(adminOps.statusCode, 401);
  assert.notEqual(adminOps.statusCode, 403);
});

test("with LEGACY_ADMIN_SESSION=accept, a cookie from before accounts signs in as the admin and is moved to the new shape", async (t) => {
  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, adminUsername: config.adminUsername,
    acceptLegacyAdminSession: config.acceptLegacyAdminSession,
  };
  config.authEnabled = true;
  config.sessionSecret = SECRET;
  config.adminUsername = "owner";
  config.acceptLegacyAdminSession = true;
  t.after(() => Object.assign(config, previous));
  forgetUser(ADMIN_USER_ID);
  t.after(() => forgetUser(ADMIN_USER_ID));
  useUserLoaderForTests(async (id) => id === ADMIN_USER_ID ? { id, role: "admin", sessionVersion: 1 } : null);
  t.after(() => useUserLoaderForTests(null));
  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());

  const res = await app.inject({
    method: "GET", url: "/api/ops/status",
    headers: { cookie: `${SESSION_COOKIE}=${signSession("owner", SECRET)}` },
  });
  assert.notEqual(res.statusCode, 401);
  const renewed = /srtrend_session=([^;]+)/.exec(String(res.headers["set-cookie"]))![1]!;
  assert.deepEqual(verifyUserSession(renewed, SECRET)?.userId, ADMIN_USER_ID);
  assert.equal(verifyUserSession(renewed, SECRET)?.version, 1);
  // A cookie signed for another name is not the admin's.
  const other = await app.inject({
    method: "GET", url: "/api/ops/status",
    headers: { cookie: `${SESSION_COOKIE}=${signSession("someone", SECRET)}` },
  });
  assert.equal(other.statusCode, 401);
});

test("X-06(a) / R26 F-PLAT-3: the pre-accounts admin cookie is refused by default; accept is explicit and ends at the first version bump", async (t) => {
  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, adminUsername: config.adminUsername,
    acceptLegacyAdminSession: config.acceptLegacyAdminSession,
  };
  assert.equal(previous.acceptLegacyAdminSession, false, "secure default: the legacy cookie is refused");
  config.authEnabled = true;
  config.sessionSecret = SECRET;
  config.adminUsername = "owner";
  t.after(() => Object.assign(config, previous));
  let adminVersion = 1;
  forgetUser(ADMIN_USER_ID);
  t.after(() => forgetUser(ADMIN_USER_ID));
  useUserLoaderForTests(async (id) => id === ADMIN_USER_ID ? { id, role: "admin", sessionVersion: adminVersion } : null);
  t.after(() => useUserLoaderForTests(null));
  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());
  const legacy = { cookie: `${SESSION_COOKIE}=${signSession("owner", SECRET)}` };
  const current = () => ({ cookie: `${SESSION_COOKIE}=${signUserSession(ADMIN_USER_ID, adminVersion, SECRET)}` });

  // Default (no setting): refused, and not renewed into an account session.
  const byDefault = await app.inject({ method: "GET", url: "/api/ops/status", headers: legacy });
  assert.equal(byDefault.statusCode, 401, "the legacy cookie signs no one in by default");
  assert.equal(/srtrend_session=[^;]+/.test(String(byDefault.headers["set-cookie"] ?? "")), false);

  // Explicit migration setting: accepted while the admin has never bumped the session version,
  // and moved onto a u3 account session.
  config.acceptLegacyAdminSession = true;
  const migrated = await app.inject({ method: "GET", url: "/api/ops/status", headers: legacy });
  assert.notEqual(migrated.statusCode, 401, migrated.body);
  assert.match(String(migrated.headers["set-cookie"]), /srtrend_session=u3\./, "re-issued as an account session");

  // Sign-out everywhere (or a password / 2FA / role change) bumps the version: the legacy copy dies too.
  adminVersion = 2;
  forgetUser(ADMIN_USER_ID); // what logout-all / a password change does
  assert.equal((await app.inject({ method: "GET", url: "/api/ops/status", headers: legacy })).statusCode, 401,
    "a version bump ends every legacy cookie even with accept on");
  assert.notEqual((await app.inject({ method: "GET", url: "/api/ops/status", headers: current() })).statusCode, 401);

  adminVersion = 1;
  forgetUser(ADMIN_USER_ID);
  config.acceptLegacyAdminSession = false;
  const refused = await app.inject({ method: "GET", url: "/api/ops/status", headers: legacy });
  assert.equal(refused.statusCode, 401, "the legacy cookie no longer signs anyone in");
  assert.equal(/srtrend_session=[^;]+/.test(String(refused.headers["set-cookie"] ?? "")), false, "nor is it renewed");
  assert.notEqual((await app.inject({ method: "GET", url: "/api/ops/status", headers: current() })).statusCode, 401,
    "an account session still works");
});

test("X-22(b): with sign-in off, money and role changes that need a confirmed actor are refused", async (t) => {
  const previous = { authEnabled: config.authEnabled, adminPasswordHash: config.adminPasswordHash };
  Object.assign(config, { authEnabled: false, adminPasswordHash: "" });
  t.after(() => Object.assign(config, previous));
  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());
  // OWNER17:PKG: deposits are retired (410); a withdrawal (paying out a settled cohort) still needs a confirmed actor.
  const payout = await app.inject({
    method: "POST", url: `/api/admin/memberships/${USER}/withdrawals`,
    payload: { amount: "100", reference: "bank ref", idempotencyKey: "11111111-1111-4111-8111-111111111111" },
  });
  assert.equal(payout.statusCode, 403, payout.body);
  assert.equal((payout.json() as { code: string }).code, "auth_disabled");
});

test("REVIEW L2: LEGACY_ADMIN_SESSION accepts only accept/reject; anything else stops the process", async () => {
  const { parseLegacyAdminSession } = await import("../src/config");
  assert.equal(parseLegacyAdminSession(undefined), false, "R26 F-PLAT-3: unset refuses");
  assert.equal(parseLegacyAdminSession(""), false);
  assert.equal(parseLegacyAdminSession("accept"), true);
  assert.equal(parseLegacyAdminSession("reject"), false);
  for (const bad of ["REJECT", "false", "true", "no", "rejected"]) {
    assert.throws(() => parseLegacyAdminSession(bad), /LEGACY_ADMIN_SESSION must be "accept" or "reject"/, bad);
  }
});

function idToken(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "RS256" })}.${enc(claims)}.sig`;
}

test("Google's identity token is checked for issuer, audience, expiry and a verified email", () => {
  const now = 1_800_000_000_000;
  const good = {
    iss: "https://accounts.google.com", aud: "client-1", exp: now / 1000 + 600, iat: now / 1000 - 5,
    sub: "1234567890", email: "Trader@Example.com", email_verified: true,
    name: "A Trader", picture: "https://lh3.googleusercontent.com/a/x",
  };
  assert.deepEqual(readIdToken(idToken(good), "client-1", now), {
    sub: "1234567890", email: "trader@example.com", name: "A Trader",
    picture: "https://lh3.googleusercontent.com/a/x",
  });
  for (const [bad, why] of [
    [{ ...good, iss: "https://evil.example" }, "issuer"],
    [{ ...good, aud: "client-2" }, "audience"],
    [{ ...good, exp: now / 1000 - 1 }, "expiry"],
    [{ ...good, email_verified: false }, "unverified email"],
    [{ ...good, sub: "" }, "subject"],
    [{ ...good, iat: undefined }, "no issue time"],
    [{ ...good, iat: now / 1000 + 3600 }, "issued in the future"],
    [{ ...good, aud: ["client-1", "client-2"], azp: "client-2" }, "another authorized party"],
  ] as const) {
    assert.throws(() => readIdToken(idToken(bad), "client-1", now), GoogleSignInError, why);
  }
  assert.equal(readIdToken(idToken({ ...good, picture: "http://insecure" }), "client-1", now).picture, null);
});

test("X-18: Google sign-in carries a nonce, and an ID token without this sign-in's nonce is refused", async () => {
  const now = 1_800_000_000_000;
  const state = newOAuthState("/chart", null, now);
  assert.match(state.nonce, /^[A-Za-z0-9_-]{32}$/, "a fresh random nonce per sign-in");
  assert.notEqual(newOAuthState("/chart", null, now).nonce, state.nonce);
  const url = new URL(authorizeUrl({ clientId: "client-1", redirectUri: "https://x/cb", state }));
  assert.equal(url.searchParams.get("nonce"), state.nonce, "Google is not asked to bind the token to this sign-in");
  // It survives the round trip in the sealed cookie; a state sealed without one is refused.
  assert.equal(openState(sealState(state, SECRET), SECRET, now + 1_000)?.nonce, state.nonce);
  const { nonce: _gone, ...legacy } = state;
  assert.equal(openState(sealState(legacy as typeof state, SECRET), SECRET, now + 1_000), null);

  const claims = {
    iss: "https://accounts.google.com", aud: "client-1", exp: now / 1000 + 600, iat: now / 1000,
    sub: "1234567890", email: "trader@example.com", email_verified: true, nonce: state.nonce,
  };
  const signer = googleTokenSigner();
  const google = (c: Record<string, unknown>) => (async () => Response.json({ id_token: signer.sign(c) })) as unknown as typeof fetch;
  const exchange = (c: Record<string, unknown>) => exchangeCode({
    code: "c", verifier: state.verifier, nonce: state.nonce, clientId: "client-1", clientSecret: "s",
    redirectUri: "https://x/cb", fetchImpl: google(c), now, keys: signer.keys,
  });
  assert.equal((await exchange(claims)).sub, "1234567890");
  await assert.rejects(exchange({ ...claims, nonce: "another-sign-in" }), GoogleSignInError);
  const { nonce: _n, ...noNonce } = claims;
  await assert.rejects(exchange(noNonce), GoogleSignInError);
});

test("the OAuth state is sealed, expires, and only ever sends the user to a path on this site", () => {
  const s = newOAuthState("/chart?symbol=BTCUSDT", null, 1_000);
  const sealed = sealState(s, SECRET);
  assert.equal(openState(sealed, SECRET, 2_000)?.state, s.state);
  assert.equal(openState(sealed, "other-secret-0000000000000000000000000", 2_000), null);
  assert.equal(openState(sealed.replace(/.$/, (c) => (c === "A" ? "B" : "A")), SECRET, 2_000), null);
  assert.equal(openState(sealed, SECRET, 1_000 + 11 * 60_000), null, "expired");
  assert.equal(safeNext("/alerts"), "/alerts");
  for (const bad of ["https://evil.example", "//evil.example", "/\\evil", "/api/auth/logout", "javascript:x", 5]) {
    assert.equal(safeNext(bad), "/chart", String(bad));
  }
});
