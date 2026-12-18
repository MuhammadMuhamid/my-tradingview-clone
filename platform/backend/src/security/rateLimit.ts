/**
 * Fixed-window rate limiter, in process.
 *
 * Each caller creates a limiter for a specific operation. Ordinary requests
 * and the sliding-session behavior that keeps a browser signed in are unaffected.
 *
 * Single-process only. A multi-instance deployment needs a shared store; that
 * is recorded rather than pretended away.
 */
export interface RateLimitDecision {
  allowed: boolean;
  /** Attempts left in the current window. */
  remaining: number;
  /** Seconds until the window resets. */
  retryAfterSec: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export class FixedWindowLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    /** Cap on distinct keys, so a spray of forged client IPs cannot grow this without bound. */
    private readonly maxKeys = 10_000
  ) {}

  /** Count one attempt against `key`. */
  hit(key: string, now = Date.now()): RateLimitDecision {
    this.prune(now);
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      if (this.buckets.size >= this.maxKeys) this.evictOldest();
      this.buckets.set(key, bucket);
    }
    bucket.count++;
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return {
      allowed: bucket.count <= this.limit,
      remaining: Math.max(0, this.limit - bucket.count),
      retryAfterSec,
    };
  }

  /** Whether `key` is already over the limit, without counting an attempt. */
  blocked(key: string, now = Date.now()): RateLimitDecision | null {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now || bucket.count < this.limit) return null;
    return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }

  /** Forget a key — called after a successful sign-in so a real user is not punished. */
  reset(key: string): void {
    this.buckets.delete(key);
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  private evictOldest(): void {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt < oldestAt) { oldestAt = bucket.resetAt; oldestKey = key; }
    }
    if (oldestKey !== null) this.buckets.delete(oldestKey);
  }
}

/**
 * The client address to rate-limit on.
 *
 * `X-Forwarded-For` is attacker-controlled unless a proxy we operate sets it,
 * so it is read only when TRUST_PROXY is on, and then only the left-most entry
 * — the rest is whatever the client sent. Without TRUST_PROXY every request
 * behind a reverse proxy would share one bucket, which is why the flag exists.
 */
export function clientKey(
  socketAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxy: boolean
): string {
  if (trustProxy && forwardedFor) {
    const raw = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
    const first = (raw ?? "").split(",")[0]?.trim();
    if (first) return first;
  }
  return socketAddress ?? "unknown";
}

/**
 * The sign-in limiter, shared by the request hook that enforces it and the
 * login handler that clears it after a correct password. It lives here rather
 * than in `api/server.ts` so the route does not have to import the server.
 *
 * Five attempts per minute per client address.
 */
export const loginLimiter = new FixedWindowLimiter(5, 60_000);

/**
 * X-05 (AUTHX-01): WRONG passwords per account (the identifier typed, lowercased),
 * whatever address they come from. The per-address limit above is only as good
 * as the address: behind a reverse proxy without TRUST_PROXY every client
 * shares the proxy's bucket, and with TRUST_PROXY behind a proxy that appends
 * to a client-sent X-Forwarded-For each forged value is a fresh bucket. This
 * one holds in both cases. Only failures count, and a correct password clears
 * it; while it is full even a correct password is refused (otherwise it would
 * be no limit).
 *
 * OWNER CHOICE (REVIEW-AUTHX-01 M1), engineering default: a hard per-account
 * limit set high, 30 per 15 minutes, so it bites only distributed guessing.
 * The trade: anyone who knows an account's sign-in name (the administrator's
 * included) can keep its PASSWORD sign-in refused by sending 30 wrong
 * passwords every 15 minutes (from 6+ addresses, or 1 behind an untrusted
 * proxy). Google/GitHub sign-in and AI connection tokens are not affected; a
 * backend restart clears it. Alternatives: per-(account, client) buckets (no
 * lockout, weaker against address rotation), or a delay instead of a refusal.
 * See docs/SECURITY-POSTURE.md check 4.
 */
export const accountLoginLimiter = new FixedWindowLimiter(30, 15 * 60_000);

/** The bucket key for an identifier typed into the sign-in form. */
export const accountLoginKey = (identifier: string): string => identifier.trim().toLowerCase();

/*
 * X-05: forwarded headers arriving while TRUST_PROXY is off. Behind a reverse
 * proxy that means every client shares one sign-in bucket (the proxy's
 * address). Logged once per process and reported by /readyz, so a deployment
 * that forgot the flag says so. (A client can send the header itself too, so
 * on a server with no proxy in front the warning can be ignored.)
 */
let forwardedWithoutTrust = false;

export function noteForwardedHeaders(
  headers: Record<string, unknown>, trustProxy: boolean, log: { warn: (o: object, msg: string) => void },
): void {
  if (trustProxy || forwardedWithoutTrust) return;
  if (headers["x-forwarded-for"] === undefined) return;
  forwardedWithoutTrust = true;
  log.warn({ setting: "TRUST_PROXY" },
    "X-Forwarded-For received but TRUST_PROXY is off: if this server is behind a reverse proxy, every client shares one "
    + "sign-in rate-limit bucket. Set TRUST_PROXY=true only if that proxy overwrites X-Forwarded-For.");
}

/** Whether the warning has fired in this process (tests and diagnostics). */
export function proxyWarnings(): string[] {
  return forwardedWithoutTrust ? ["forwarded_headers_without_trust_proxy"] : [];
}

export function resetProxyWarningForTests(): void { forwardedWithoutTrust = false; }

/**
 * Second-factor guesses per account, so changing address buys no more of them:
 * the second step of a sign-in, and setting up, turning on or off, and
 * regenerating recovery codes for two-factor.
 */
export const twoFactorLimiter = new FixedWindowLimiter(5, 5 * 60_000);

/**
 * Confirming a command (step-up, which is also what mints a step-up grant),
 * per account, in its OWN bucket (OD-2): five wrong codes typed into a Bot or
 * Operations dialog must not also lock the administrator out of the second
 * step of signing in, and the reverse.
 */
export const stepUpLimiter = new FixedWindowLimiter(5, 5 * 60_000);

/** Verification emails per account: each one costs money and lands in someone's inbox. */
export const verificationEmailLimiter = new FixedWindowLimiter(3, 10 * 60_000);

/**
 * Unrecognised AI connection tokens per client address (MCP review F2). Each
 * well-formed guess costs a database round trip, unlike a forged session
 * cookie, which fails its HMAC first. Guessing a 256-bit token is hopeless;
 * past the limit a failed lookup answers 429 so a guesser backs off. A
 * working key is never refused by it (R2). Its own bucket, so a forgotten
 * revoked token retrying from a laptop never locks that address out of
 * signing in.
 */
export const bearerFailureLimiter = new FixedWindowLimiter(20, 60_000);

/**
 * OWNER17:INVITE-01: invitation codes typed at the sign-in page — per client
 * address, and per code (keyed by its hash), whatever address it comes from.
 * Every attempt counts, right or wrong: a real invitee needs one or two.
 */
export const invitationLimiter = new FixedWindowLimiter(10, 15 * 60_000);
export const invitationCodeLimiter = new FixedWindowLimiter(5, 15 * 60_000);
