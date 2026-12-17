/**
 * X-18 (AUTHX-01): Google's ID token is accepted only when it carries a valid
 * RS256 signature under a key Google publishes, then the claim checks. Every
 * key here is generated for the test; nothing reaches Google.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createSign } from "node:crypto";
import {
  GoogleSignInError, JwksCache, exchangeCode, verifyIdToken,
} from "../src/security/google";
import { googleTokenSigner, jwksFetch } from "./support/googleTokens";

const NOW = 1_800_000_000_000;
const CLIENT = "client-1";
const NONCE = "nonce-for-this-sign-in";
const claims = {
  iss: "https://accounts.google.com", aud: CLIENT, exp: NOW / 1000 + 600, iat: NOW / 1000,
  sub: "1234567890", email: "trader@example.com", email_verified: true, nonce: NONCE,
};
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

const google = googleTokenSigner("google-kid");
const verify = (token: string, overrides: Partial<Parameters<typeof verifyIdToken>[1]> = {}) =>
  verifyIdToken(token, { clientId: CLIENT, nonce: NONCE, now: NOW, keys: google.keys, ...overrides });

test("a token Google signed, for this client and this sign-in, is accepted", async () => {
  assert.equal((await verify(google.sign(claims))).sub, "1234567890");
});

test("forged tokens are refused: wrong key, alg none, HS256, tampered claims, no kid", async () => {
  const attacker = googleTokenSigner("google-kid"); // same kid, different key
  await assert.rejects(verify(attacker.sign(claims)), GoogleSignInError, "signed by another key");

  const none = `${enc({ alg: "none", kid: "google-kid" })}.${enc(claims)}.`;
  await assert.rejects(verify(none), GoogleSignInError, "alg none");
  const noneWithSig = `${enc({ alg: "none", kid: "google-kid" })}.${enc(claims)}.c2ln`;
  await assert.rejects(verify(noneWithSig), GoogleSignInError, "alg none with a signature");

  // Classic confusion: HMAC "signed" with Google's public key as the secret.
  const pem = google.publicKey.export({ type: "spki", format: "pem" });
  const hsBody = `${enc({ alg: "HS256", kid: "google-kid" })}.${enc(claims)}`;
  const hs = `${hsBody}.${createHmac("sha256", pem).update(hsBody).digest("base64url")}`;
  await assert.rejects(verify(hs), GoogleSignInError, "HS256");

  // RS512 under the right key is still not what Google signs with.
  const rsBody = `${enc({ alg: "RS512", kid: "google-kid" })}.${enc(claims)}`;
  const rs512 = `${rsBody}.${createSign("RSA-SHA512").update(rsBody).sign(google.privateKey).toString("base64url")}`;
  await assert.rejects(verify(rs512), GoogleSignInError, "RS512");

  const [h, , s] = google.sign(claims).split(".");
  await assert.rejects(verify(`${h}.${enc({ ...claims, sub: "someone-else" })}.${s}`), GoogleSignInError, "tampered");
  await assert.rejects(verify(google.sign(claims, { kid: undefined })), GoogleSignInError, "no kid");
  await assert.rejects(verify("a.b"), GoogleSignInError, "malformed");
  await assert.rejects(verify(`${h}.${enc(claims)}.`), GoogleSignInError, "empty signature");
});

test("a correctly signed token still fails on audience, issuer, expiry, issue time and nonce", async () => {
  for (const [bad, why] of [
    [{ ...claims, aud: "client-2" }, "wrong audience"],
    [{ ...claims, iss: "https://evil.example" }, "wrong issuer"],
    [{ ...claims, exp: NOW / 1000 - 1 }, "expired"],
    [{ ...claims, iat: NOW / 1000 + 3600 }, "issued in the future"],
    [{ ...claims, iat: undefined }, "no issue time"],
    [{ ...claims, nonce: "another-sign-in" }, "nonce mismatch"],
    [{ ...claims, nonce: undefined }, "no nonce"],
  ] as const) {
    await assert.rejects(verify(google.sign(bad)), GoogleSignInError, why);
  }
});

test("an unknown kid is refused; Google's JWKS is cached, and refetched (bounded) on an unknown kid", async () => {
  let clock = NOW;
  let published = [google.jwk()];
  const endpoint = jwksFetch(() => published, "public, max-age=21600");
  const cache = new JwksCache({ fetchImpl: endpoint.fetchImpl, now: () => clock, minRefetchMs: 60_000 });
  const viaCache = (token: string) => verify(token, { keys: cache });

  assert.equal((await viaCache(google.sign(claims))).sub, "1234567890");
  assert.equal((await viaCache(google.sign(claims))).sub, "1234567890");
  assert.equal(endpoint.calls(), 1, "fresh keys are not fetched again");

  // An unknown kid: one refetch, then refused — and a burst of them costs no more fetches.
  const stranger = googleTokenSigner("unknown-kid");
  await assert.rejects(viaCache(stranger.sign(claims)), GoogleSignInError, "just fetched: no refetch yet");
  assert.equal(endpoint.calls(), 1);
  clock += 61_000;
  await assert.rejects(viaCache(stranger.sign(claims)), GoogleSignInError);
  assert.equal(endpoint.calls(), 2);
  await Promise.all(Array.from({ length: 20 }, () => assert.rejects(viaCache(stranger.sign(claims)), GoogleSignInError)));
  assert.equal(endpoint.calls(), 2, "unknown kids within a minute do not refetch");

  // Google rotates: a new kid appears; after the minimum interval it is found.
  const rotated = googleTokenSigner("rotated-kid");
  published = [google.jwk(), rotated.jwk()];
  clock += 61_000;
  assert.equal((await viaCache(rotated.sign(claims, {}))).sub, "1234567890");
  assert.equal(endpoint.calls(), 3);

  // max-age (6 h) honoured: still fresh at 5 h, refetched after 6 h.
  clock += 5 * 3600_000;
  await viaCache(google.sign(claims));
  assert.equal(endpoint.calls(), 3);
  clock += 3600_000;
  await viaCache(google.sign(claims));
  assert.equal(endpoint.calls(), 4);
});

test("JWKS: max-age is clamped, an unreachable Google keeps known keys, bad keys are skipped", async () => {
  let clock = NOW;
  let up = true;
  const base = jwksFetch(() => [
    { kty: "EC", kid: "ec", crv: "P-256", x: "x", y: "y" },
    { ...google.jwk(), alg: "HS256", kid: "wrong-alg" },
    google.jwk(),
  ], "max-age=999999999");
  const fetchImpl = (async (...a: Parameters<typeof fetch>) => {
    if (!up) throw new Error("network down");
    return base.fetchImpl(...a);
  }) as typeof fetch;
  const cache = new JwksCache({ fetchImpl, now: () => clock });
  assert.ok(await cache.key("google-kid"));
  assert.equal(await cache.key("ec"), null, "only RSA keys");
  assert.equal(await cache.key("wrong-alg"), null, "only RS256 keys");
  clock += 25 * 3600_000; // beyond the 24 h ceiling
  up = false;
  assert.ok(await cache.key("google-kid"), "a key already held still verifies while Google is unreachable");
  clock += 120_000;
  await assert.rejects(cache.key("never-seen"), /network down/, "an unknown key with Google down is an outage, not a pass");
});

test("REVIEW L3: while Google is down, stale keys refetch at most once a minute, and stop at the hard expiry", async () => {
  let clock = NOW;
  let up = true;
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    if (!up) throw new Error("network down");
    return new Response(JSON.stringify({ keys: [google.jwk()] }), { headers: { "cache-control": "max-age=3600" } });
  }) as unknown as typeof fetch;
  const cache = new JwksCache({ fetchImpl, now: () => clock });
  assert.ok(await cache.key("google-kid"));
  assert.equal(calls, 1);
  up = false;
  clock += 2 * 3600_000; // stale (fresh for 1 h)
  assert.ok(await cache.key("google-kid"), "stale but known: still verifies");
  assert.equal(calls, 2);
  for (let i = 0; i < 10; i++) assert.ok(await cache.key("google-kid"));
  assert.equal(calls, 2, "no refetch storm while Google is down");
  clock += 61_000;
  assert.ok(await cache.key("google-kid"));
  assert.equal(calls, 3, "one retry a minute");
  clock = NOW + 3600_000 + 24 * 3600_000 + 1; // past freshness + 24 h
  await assert.rejects(cache.key("google-kid"), /network down|out of date/, "too old to trust without Google");
  up = true;
  clock += 61_000;
  assert.ok(await cache.key("google-kid"), "recovers once Google answers");
});

test("a cold start: concurrent lookups share the first fetch and all get the key", async () => {
  const endpoint = jwksFetch(() => [google.jwk()]);
  const cache = new JwksCache({ fetchImpl: endpoint.fetchImpl, now: () => NOW });
  const keys = await Promise.all(Array.from({ length: 5 }, () => cache.key("google-kid")));
  assert.ok(keys.every(Boolean));
  assert.equal(endpoint.calls(), 1);
});

test("exchangeCode verifies the signature of what the token endpoint returns", async () => {
  const forger = googleTokenSigner("google-kid");
  const endpoint = (token: string) => (async () => Response.json({ id_token: token })) as unknown as typeof fetch;
  const exchange = (token: string) => exchangeCode({
    code: "c", verifier: "v", nonce: NONCE, clientId: CLIENT, clientSecret: "s", redirectUri: "https://x/cb",
    fetchImpl: endpoint(token), now: NOW, keys: google.keys,
  });
  assert.equal((await exchange(google.sign(claims))).email, "trader@example.com");
  await assert.rejects(exchange(forger.sign(claims)), GoogleSignInError);
  await assert.rejects(exchange(`${enc({ alg: "none" })}.${enc(claims)}.`), GoogleSignInError);
});
