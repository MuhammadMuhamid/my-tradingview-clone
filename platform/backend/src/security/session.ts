/**
 * Cookie session authentication.
 *
 * Replaces HTTP Basic Auth, which was the cause of the constant sign-outs:
 * browsers hold basic-auth credentials only for the lifetime of the browsing
 * session, drop them whenever the tab or app is closed, and on iOS re-prompt
 * unpredictably — and a PWA installed to the Home Screen, plus the service
 * worker that Web Push depends on, make that behaviour worse still.
 *
 * A signed, long-lived HttpOnly cookie survives restarts, works from the
 * installed app, and is sent with service-worker requests.
 *
 * No new dependency: HMAC and scrypt both come from node:crypto.
 */
import {
  createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual,
} from "node:crypto";
import bcrypt from "bcryptjs";

/** 90 days. Long enough that the user is never asked again in practice. */
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = "srtrend_session";

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };

/** `scrypt$<saltHex>$<keyHex>` — the format stored in ADMIN_PASSWORD_HASH. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, SCRYPT_PARAMS.keylen, SCRYPT_PARAMS);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

/**
 * Accepts both hash formats.
 *
 * `$2a$`/`$2b$`/`$2y$` is bcrypt, the format Caddy's basic_auth used. Existing
 * deployments already have one of those in ADMIN_PASSWORD_HASH, and rejecting
 * it would lock the user out of their own app on the first deploy — so the old
 * password keeps working, and `hashPassword` emits scrypt for anything new.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (/^\$2[aby]?\$/.test(stored)) {
    try {
      return await bcrypt.compare(password, stored);
    } catch {
      return false;
    }
  }
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  let salt: Buffer, expected: Buffer;
  try {
    salt = Buffer.from(parts[1]!, "hex");
    expected = Buffer.from(parts[2]!, "hex");
  } catch {
    return false;
  }
  if (expected.length !== SCRYPT_PARAMS.keylen) return false;
  const actual = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, SCRYPT_PARAMS.keylen, SCRYPT_PARAMS, (error, key) => {
      if (error) reject(error); else resolve(key);
    });
  });
  return timingSafeEqual(actual, expected);
}

/** Constant-time string compare that tolerates differing lengths. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // Still do the work, so length is not leaked through timing.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Token format: `<username>.<expiryMs>.<hmac>`, all base64url. */
export function signSession(username: string, secret: string, now = Date.now()): string {
  const expiry = now + SESSION_TTL_MS;
  const body = `${Buffer.from(username, "utf8").toString("base64url")}.${expiry}`;
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export interface SessionClaims {
  username: string;
  expiresAt: number;
}

/**
 * `expectedUsername` is not optional in spirit: a token is only valid for the
 * account that is currently configured. Without that check a session signed for
 * a username that has since been changed stays valid for the full 90-day TTL,
 * because these tokens are stateless and there is no revocation list.
 */
export function verifySession(
  token: string,
  secret: string,
  opts: { expectedUsername?: string; now?: number } = {}
): SessionClaims | null {
  const now = opts.now ?? Date.now();
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [userPart, expiryPart, mac] = parts as [string, string, string];
  const expected = createHmac("sha256", secret)
    .update(`${userPart}.${expiryPart}`)
    .digest("base64url");
  if (!safeEqual(mac, expected)) return null;
  const expiresAt = Number(expiryPart);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;
  let username: string;
  try {
    username = Buffer.from(userPart, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (opts.expectedUsername !== undefined && !safeEqual(username, opts.expectedUsername)) {
    return null;
  }
  return { username, expiresAt };
}

/**
 * A session for one ACCOUNT: `u3.<userId>.<sessionVersion>.<sessionId>.<expiryMs>.<hmac>`
 * (R25 F-PLAT-4; `u2.<userId>.<sessionVersion>.<expiryMs>.<hmac>`, without the
 * session id, is still read).
 *
 * The session id names ONE browser's sign-in and is kept across renewals, so
 * signing out on that browser can revoke exactly it (`revoked_sessions`)
 * while the account's other devices stay signed in.
 *
 * The user id, not a name, is what the session is for — an email can change,
 * an id cannot. The session version is the revocation handle the stateless
 * token otherwise lacks: "sign out everywhere" bumps the user's version, and
 * every token issued under the old one stops verifying at the next request.
 *
 * Tokens in the old `<username>.<expiry>.<hmac>` shape are still read by
 * `verifySession`, for the admin's existing browsers; the gate re-issues them
 * in this shape on their next request.
 */
export function signUserSession(
  userId: string, version: number, secret: string, now = Date.now(), sessionId: string = newSessionId(),
): string {
  if (!SESSION_ID_SHAPE.test(sessionId)) throw new Error("malformed session id");
  const expiry = now + SESSION_TTL_MS;
  const body = `u3.${userId}.${version}.${sessionId}.${expiry}`;
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export interface UserSessionClaims {
  userId: string;
  version: number;
  expiresAt: number;
  /** This browser's sign-in, kept across renewals; null for a `u2` token from before it existed. */
  sessionId: string | null;
}

const SESSION_ID_SHAPE = /^[A-Za-z0-9_-]{22}$/;

/** A fresh sign-in's id: 128 random bits. */
export function newSessionId(): string {
  return randomBytes(16).toString("base64url");
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function verifyUserSession(
  token: string, secret: string, now = Date.now(),
): UserSessionClaims | null {
  const parts = token.split(".");
  let userId: string, versionPart: string, expiryPart: string, mac: string, sessionId: string | null;
  if (parts.length === 5 && parts[0] === "u2") {
    [, userId, versionPart, expiryPart, mac] = parts as [string, string, string, string, string];
    sessionId = null;
  } else if (parts.length === 6 && parts[0] === "u3") {
    [, userId, versionPart, sessionId, expiryPart, mac] = parts as [string, string, string, string, string, string];
  } else {
    return null;
  }
  const signed = sessionId === null
    ? `u2.${userId}.${versionPart}.${expiryPart}`
    : `u3.${userId}.${versionPart}.${sessionId}.${expiryPart}`;
  const expected = createHmac("sha256", secret).update(signed).digest("base64url");
  if (!safeEqual(mac, expected)) return null;
  if (!UUID_SHAPE.test(userId)) return null;
  if (sessionId !== null && !SESSION_ID_SHAPE.test(sessionId)) return null;
  const version = Number(versionPart);
  const expiresAt = Number(expiryPart);
  if (!Number.isInteger(version) || version < 1) return null;
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;
  return { userId, version, expiresAt, sessionId };
}

/** Minimal Cookie-header parser — avoids pulling in a cookie plugin. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); }
    catch { return null; }
  }
  return null;
}

/**
 * `Secure` is omitted when the deployment is plain HTTP (local development),
 * because a Secure cookie is silently dropped there and the user would appear
 * to be signed out immediately — the exact bug this replaces.
 */
export function sessionCookie(token: string, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearCookie(secure: boolean): string {
  const attrs = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

if (require.main === module) {
  // `npm run hash-password -- 'my password'` → paste into ADMIN_PASSWORD_HASH.
  const pw = process.argv[2];
  if (!pw) {
    console.error("usage: tsx src/security/session.ts '<password>'");
    process.exit(1);
  }
  console.log(hashPassword(pw));
}
