/**
 * Sign in with Google — OpenID Connect, authorization-code flow with PKCE.
 *
 * ── The round trip ─────────────────────────────────────────────────────────
 *
 *   /api/auth/google/start     makes a random `state` and PKCE verifier,
 *                              keeps them in a short-lived signed cookie, and
 *                              sends the browser to Google.
 *   /api/auth/google/callback  checks `state` against that cookie, trades the
 *                              code (with the verifier and the client secret)
 *                              for tokens at Google's token endpoint, and
 *                              reads the ID token.
 *
 * The ID token comes straight back from Google's token endpoint over TLS, in
 * response to a request this server authenticated with its client secret.
 * OpenID Connect Core §3.1.3.7 allows TLS server validation in place of
 * checking the token's signature in exactly that case; issuer, audience,
 * expiry and `email_verified` are still checked, because they are claims
 * about WHO, not about transport.
 *
 * UX-03 (X-18): a `nonce` rides along as defence in depth. It is sealed in the
 * same cookie as `state`, sent to Google, and must come back inside the ID
 * token, so an ID token minted for another sign-in attempt is refused even if
 * PKCE and `state` were somehow satisfied.
 *
 * AUTHX-01 (X-18): the signature is now checked too, against Google's
 * published keys (JWKS, RS256 only, looked up by `kid`). TLS alone stays a
 * valid basis per §3.1.3.7; the signature makes the token stand on its own if
 * this code is ever reached any other way (a proxy, a mocked endpoint, a
 * future flow that receives the token from the browser). Keys are cached for
 * the `max-age` Google sends (clamped to 5 min … 24 h); an unknown `kid`
 * refetches at most once a minute, so a stream of forged kids cannot turn this
 * server into a fetch loop against Google.
 *
 * Nothing here holds a Google access token past the callback: the platform
 * needs to know who signed in, not to act on their Google account.
 */
import { createHash, createHmac, createPublicKey, randomBytes, verify as verifySignature, type KeyObject } from "node:crypto";
import { safeEqual } from "./session";

export const OAUTH_COOKIE = "srtrend_oauth";
const OAUTH_TTL_MS = 10 * 60 * 1000;
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
/** Clock skew tolerated on `iat` (a token "issued" further in the future is refused). */
const IAT_SKEW_MS = 5 * 60 * 1000;

export interface OAuthState {
  state: string;
  verifier: string;
  /** Sent to Google and required back in the ID token (OIDC `nonce`). */
  nonce: string;
  /** Where to land afterwards — a path on this site, never a URL. */
  next: string;
  /** Set when a signed-in user is LINKING a provider, rather than signing in. */
  linkUserId: string | null;
  /**
   * The session version the link was started under. The callback links only
   * for a live session of that same account at that same version, so a state
   * held across a sign-out-everywhere, a password change or a reclaim is dead.
   */
  linkVersion: number | null;
  /**
   * OWNER17:INVITE-01: the invitation a NEW visitor is redeeming with this
   * sign-in (checked before they were sent to Google; redeemed, with the
   * account it creates, at the callback). Never set together with a link.
   */
  inviteId: string | null;
  exp: number;
}

const b64url = (buf: Buffer): string => buf.toString("base64url");

/** Only a path on this site: "/chart", never "//evil.example" or "https://…". */
export function safeNext(raw: unknown, fallback = "/chart"): string {
  if (typeof raw !== "string") return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return fallback;
  if (raw.startsWith("/api/") || raw.length > 512) return fallback;
  return raw;
}

export function newOAuthState(
  next: string, link: { userId: string; version: number } | null, now = Date.now(),
): OAuthState {
  return {
    state: b64url(randomBytes(24)),
    verifier: b64url(randomBytes(48)),
    nonce: b64url(randomBytes(24)),
    next: safeNext(next),
    linkUserId: link?.userId ?? null,
    linkVersion: link?.version ?? null,
    inviteId: null,
    exp: now + OAUTH_TTL_MS,
  };
}

export function sealState(s: OAuthState, secret: string): string {
  const body = b64url(Buffer.from(JSON.stringify(s), "utf8"));
  const mac = createHmac("sha256", secret).update(`oauth.${body}`).digest("base64url");
  return `${body}.${mac}`;
}

export function openState(sealed: string | null, secret: string, now = Date.now()): OAuthState | null {
  if (!sealed) return null;
  const [body, mac] = sealed.split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", secret).update(`oauth.${body}`).digest("base64url");
  if (!safeEqual(mac, expected)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OAuthState;
    // A state sealed before the nonce existed (at most ten minutes old) is
    // refused like an expired one: the person is asked to try again.
    if (typeof s.state !== "string" || typeof s.verifier !== "string" || typeof s.nonce !== "string"
      || !(s.exp > now)) return null;
    const linkUserId = typeof s.linkUserId === "string" ? s.linkUserId : null;
    const linkVersion = Number.isInteger(s.linkVersion) ? s.linkVersion : null;
    // A link state must say which session it belongs to (states sealed before
    // that was recorded included): otherwise it is no state at all.
    if (linkUserId !== null && linkVersion === null) return null;
    const inviteId = typeof s.inviteId === "string" ? s.inviteId : null;
    if (inviteId !== null && linkUserId !== null) return null;
    return { ...s, next: safeNext(s.next), linkUserId, linkVersion, inviteId };
  } catch {
    return null;
  }
}

/** The cookie that carries the state across the round trip, scoped to it. */
export function oauthCookie(value: string, secure: boolean, path = "/api/auth/google"): string {
  const attrs = [`${OAUTH_COOKIE}=${value}`, `Path=${path}`, "HttpOnly",
    // Lax: Google sends the user BACK with a top-level GET, which Strict would
    // strip the cookie from.
    "SameSite=Lax", `Max-Age=${Math.floor(OAUTH_TTL_MS / 1000)}`];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearOauthCookie(secure: boolean, path = "/api/auth/google"): string {
  const attrs = [`${OAUTH_COOKIE}=`, `Path=${path}`, "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function authorizeUrl(opts: {
  clientId: string; redirectUri: string; state: OAuthState;
}): string {
  const challenge = b64url(createHash("sha256").update(opts.state.verifier).digest());
  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", opts.state.state);
  url.searchParams.set("nonce", opts.state.nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string;
  picture: string | null;
}

export class GoogleSignInError extends Error {}

/** Exchange the code, and read who signed in. */
export async function exchangeCode(opts: {
  code: string; verifier: string; nonce: string; clientId: string; clientSecret: string; redirectUri: string;
  fetchImpl?: typeof fetch; now?: number;
  /** Where Google's signing keys come from; the process-wide cache by default. */
  keys?: GoogleKeySource;
}): Promise<GoogleIdentity> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: opts.code,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      grant_type: "authorization_code",
      code_verifier: opts.verifier,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new GoogleSignInError(`Google refused the sign-in (${res.status})`);
  const body = await res.json() as { id_token?: unknown };
  if (typeof body.id_token !== "string") throw new GoogleSignInError("Google sent no identity");
  return verifyIdToken(body.id_token, {
    clientId: opts.clientId, nonce: opts.nonce, now: opts.now ?? Date.now(), keys: opts.keys ?? googleKeys,
  });
}

/**
 * A source of Google's public signing keys, by key id. `null`: no such key,
 * even after looking again. A thrown error: the keys could not be fetched at
 * all (Google unreachable), which the callback reports as "unavailable".
 */
export interface GoogleKeySource {
  key(kid: string): Promise<KeyObject | null>;
}

const MIN_KEYS_TTL_MS = 5 * 60 * 1000;
const MAX_KEYS_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_KEYS_TTL_MS = 60 * 60 * 1000;
const MAX_JWKS_BYTES = 64 * 1024;
const MAX_JWKS_KEYS = 20;

/**
 * Google's JWKS, cached. Fresh for the response's `max-age` (clamped); an
 * unknown `kid` within that time refetches once (Google rotated), but no more
 * often than `minRefetchMs`, and concurrent lookups share one fetch. If a
 * refetch fails, keys already held keep working until a fetch succeeds.
 */
export class JwksCache implements GoogleKeySource {
  private keys = new Map<string, KeyObject>();
  private freshUntil = 0;
  private lastFetchAt = -Infinity;
  private inFlight: Promise<void> | null = null;

  constructor(private readonly opts: {
    url?: string; fetchImpl?: typeof fetch; now?: () => number; minRefetchMs?: number;
  } = {}) {}

  private now(): number { return (this.opts.now ?? Date.now)(); }

  async key(kid: string): Promise<KeyObject | null> {
    // A fetch already under way (a cold start, say): wait for it rather than answer without keys.
    if (this.inFlight) await this.inFlight.catch(() => undefined);
    const now = this.now();
    // Stale or unknown: fetch, but never more than once per `minRefetchMs`,
    // even while Google is unreachable (REVIEW-AUTHX-01 L3).
    const due = now - this.lastFetchAt >= (this.opts.minRefetchMs ?? 60_000);
    if (due && (now >= this.freshUntil || !this.keys.has(kid))) {
      try {
        await this.refresh();
      } catch (err) {
        // Google unreachable: a key we already hold is still Google's key, until the hard expiry below.
        if (!this.keys.has(kid) || !this.usable(now)) throw err;
      }
    }
    if (this.keys.size > 0 && !this.usable(now)) {
      throw new Error("Google's signing keys are out of date and could not be refreshed");
    }
    return this.keys.get(kid) ?? null;
  }

  /** Stale keys are used for at most one more ceiling (24 h) past freshness. */
  private usable(now: number): boolean { return now < this.freshUntil + MAX_KEYS_TTL_MS; }

  private refresh(): Promise<void> {
    this.inFlight ??= this.fetchKeys().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async fetchKeys(): Promise<void> {
    this.lastFetchAt = this.now();
    const res = await (this.opts.fetchImpl ?? fetch)(this.opts.url ?? GOOGLE_JWKS_URL, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`Google's signing keys could not be fetched (${res.status})`);
    const text = await res.text();
    if (text.length > MAX_JWKS_BYTES) throw new Error("Google's signing keys response is too large");
    const parsed = JSON.parse(text) as { keys?: unknown };
    if (!Array.isArray(parsed.keys)) throw new Error("Google's signing keys response has no keys");
    const next = new Map<string, KeyObject>();
    for (const jwk of parsed.keys.slice(0, MAX_JWKS_KEYS) as Array<Record<string, unknown>>) {
      if (!jwk || jwk.kty !== "RSA" || typeof jwk.kid !== "string" || typeof jwk.n !== "string"
        || typeof jwk.e !== "string") continue;
      if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
      if (jwk.use !== undefined && jwk.use !== "sig") continue;
      try {
        next.set(jwk.kid, createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" }));
      } catch { /* a malformed key is skipped, not trusted */ }
    }
    if (next.size === 0) throw new Error("Google's signing keys response has no usable key");
    const maxAge = /(?:^|[,\s])max-age=(\d+)/i.exec(res.headers.get("cache-control") ?? "");
    const ttl = maxAge ? Number(maxAge[1]) * 1000 : DEFAULT_KEYS_TTL_MS;
    this.keys = next;
    this.freshUntil = this.lastFetchAt + Math.min(MAX_KEYS_TTL_MS, Math.max(MIN_KEYS_TTL_MS, ttl));
  }
}

/** The process-wide cache the callback uses. */
export const googleKeys = new JwksCache();

/**
 * The ID token, signature first, then its claims. Only RS256 under a key
 * Google publishes is accepted: `none`, HS256 (a token "signed" with the
 * public key as an HMAC secret) and any other algorithm are refused before a
 * key is looked up.
 */
export async function verifyIdToken(idToken: string, opts: {
  clientId: string; nonce: string; now: number; keys: GoogleKeySource;
}): Promise<GoogleIdentity> {
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new GoogleSignInError("malformed identity token");
  }
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new GoogleSignInError("malformed identity token");
  }
  if (header.alg !== "RS256") throw new GoogleSignInError("identity token is not signed the way Google signs");
  if (typeof header.kid !== "string" || !header.kid || header.kid.length > 256) {
    throw new GoogleSignInError("identity token names no signing key");
  }
  const key = await opts.keys.key(header.kid);
  if (!key) throw new GoogleSignInError("identity token signed with a key Google does not publish");
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
  const signature = Buffer.from(parts[2], "base64url");
  if (!verifySignature("RSA-SHA256", signed, key, signature)) {
    throw new GoogleSignInError("identity token signature is not Google's");
  }
  return readIdToken(idToken, opts.clientId, opts.now, opts.nonce);
}

/** The ID token's claims, checked (the signature is `verifyIdToken`'s job). Exported for tests. */
export function readIdToken(idToken: string, clientId: string, now: number, nonce?: string): GoogleIdentity {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new GoogleSignInError("malformed identity token");
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new GoogleSignInError("malformed identity token");
  }
  if (!ISSUERS.has(String(claims.iss))) throw new GoogleSignInError("identity token from the wrong issuer");
  const aud = claims.aud;
  const audOk = aud === clientId || (Array.isArray(aud) && aud.includes(clientId));
  if (!audOk) throw new GoogleSignInError("identity token for another application");
  // Several audiences: OIDC Core §3.1.3.7 step 4-5, this client must be the authorized party.
  if (Array.isArray(aud) && aud.length > 1 && claims.azp !== clientId) {
    throw new GoogleSignInError("identity token for another application");
  }
  if (!(typeof claims.exp === "number" && claims.exp * 1000 > now)) {
    throw new GoogleSignInError("identity token has expired");
  }
  if (!(typeof claims.iat === "number" && claims.iat * 1000 <= now + IAT_SKEW_MS && claims.iat < claims.exp)) {
    throw new GoogleSignInError("identity token has no valid issue time");
  }
  if (typeof claims.sub !== "string" || !claims.sub) throw new GoogleSignInError("identity token has no subject");
  if (nonce !== undefined && (typeof claims.nonce !== "string" || !safeEqual(claims.nonce, nonce))) {
    throw new GoogleSignInError("identity token was not issued for this sign-in");
  }
  if (typeof claims.email !== "string" || claims.email_verified !== true) {
    throw new GoogleSignInError("Google has not verified this account's email address");
  }
  const picture = typeof claims.picture === "string" && claims.picture.startsWith("https://")
    ? claims.picture.slice(0, 2048) : null;
  return {
    sub: claims.sub,
    email: claims.email.trim().toLowerCase(),
    name: typeof claims.name === "string" ? claims.name.slice(0, 80) : "",
    picture,
  };
}
