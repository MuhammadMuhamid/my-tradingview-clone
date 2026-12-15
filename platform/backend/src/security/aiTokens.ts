/**
 * AI connections: a personal token that lets an app on the account owner's own
 * computer (Claude Code, Codex, through `src/mcp`) use THEIR account.
 *
 * ── The credential ──────────────────────────────────────────────────────────
 *
 * `tsk_` + 32 random bytes (base64url). Created by the signed-in person in
 * Profile -> Connected applications, shown once, and stored only as its
 * SHA-256 (`repositories/aiTokens.ts`). It is accepted ONLY in the
 * `Authorization: Bearer` header: never from a cookie, a query string or a
 * body, and never logged (Fastify's request log carries no headers).
 *
 * ── What it may reach: deny by default ─────────────────────────────────────
 *
 * A token request may reach only the routes in `AI_ROUTES`, each mapped to the
 * scope it needs. Anything else — orders, the Bot, deployments, Shariah
 * approval or mode, packages money, members and roles, operations, account
 * security, and creating or revoking connections — is refused with 403, for
 * administrators too. The check runs on the route the router ACTUALLY matched
 * (`req.routeOptions.url`) and the method, so no path spelling can reach a
 * different handler than the one allowed.
 *
 * A token never carries administrator power: the request is treated as an
 * ordinary account (`role: "user"`), so every per-role limit applies and no
 * route's admin branch (editing the shared Pine library, unbounded history)
 * can be taken through it.
 *
 * Ownership is unchanged: the route reads the owner from `req.user`, which is
 * the token's account, exactly as for a browser session.
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config";
import { pool, query } from "../db/pool";
import * as aiTokens from "../repositories/aiTokens";
import { bearerFailureLimiter, clientKey } from "./rateLimit";

export const AI_SCOPES = ["market:read", "workspace:read", "workspace:write", "scripts:read", "scripts:write"] as const;
export type AiScope = typeof AI_SCOPES[number];

/** The two choices the Profile page offers. */
export const AI_ACCESS_PRESETS: Record<"look" | "edit", readonly AiScope[]> = {
  look: ["market:read", "workspace:read", "scripts:read"],
  edit: ["market:read", "workspace:read", "scripts:read", "workspace:write", "scripts:write"],
};

/** 90 days, then the person makes a new one. */
export const AI_TOKEN_TTL_MS = 90 * 86_400_000;
export const MAX_ACTIVE_AI_TOKENS = 10;

const TOKEN_PREFIX = "tsk_";
const TOKEN_SHAPE = /^tsk_[A-Za-z0-9_-]{43}$/;

export const newAiToken = (): string => TOKEN_PREFIX + randomBytes(32).toString("base64url");
export const hashAiToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * Every route a token may reach, by METHOD and the router's route pattern,
 * and the scope it needs. `null`: any valid token (who am I).
 */
export const AI_ROUTES: ReadonlyMap<string, AiScope | null> = new Map<string, AiScope | null>([
  ["GET /api/auth/ai-connections/current", null],
  ["GET /readyz", null],
  ["GET /api/market/v1/search", "market:read"],
  ["GET /api/market/v1/instrument/:canonicalId", "market:read"],
  ["GET /api/market/v1/candles/:canonicalId", "market:read"],
  ["GET /api/layouts", "workspace:read"],
  ["GET /api/layouts/:id", "workspace:read"],
  ["GET /api/chart-state/panes", "workspace:read"],
  ["GET /api/chart-state/panes/:scope", "workspace:read"],
  ["GET /api/chart-state/drawings/:symbol", "workspace:read"],
  ["GET /api/watchlists", "workspace:read"],
  ["GET /api/ma-alerts", "workspace:read"],
  ["PUT /api/chart-state/panes/:scope", "workspace:write"],
  ["GET /api/pine", "scripts:read"],
  ["GET /api/pine/:id", "scripts:read"],
  ["POST /api/pine/compile", "scripts:read"],
  // Create, or replace the source of, the account's OWN script by name. PATCH
  // and DELETE stay out: for an administrator they reach the shared library.
  ["POST /api/pine", "scripts:write"],
]);

/** The scope a token needs for this request, `null` for any token, `undefined` if no token may make it. */
export function aiRouteScope(method: string, routeUrl: string | undefined): AiScope | null | undefined {
  if (routeUrl === undefined) return undefined;
  const key = `${method.toUpperCase()} ${routeUrl}`;
  return AI_ROUTES.has(key) ? AI_ROUTES.get(key)! : undefined;
}

// Writes depend on reading the current state, including the scripts used by
// study_apply. Enforce those dependencies at the API, not only in tools/list.
const WRITE_SCOPES: ReadonlyMap<string, readonly AiScope[]> = new Map([
  ["PUT /api/chart-state/panes/:scope", ["workspace:write", "workspace:read", "scripts:read"]],
  ["POST /api/pine", ["scripts:write", "scripts:read"]],
]);

function writeScopes(req: FastifyRequest): readonly AiScope[] | undefined {
  return WRITE_SCOPES.get(`${req.method} ${req.routeOptions.url}`);
}

type AiDenial = "connection_invalid" | "not_available_to_ai" | AiScope;

function deny(reply: FastifyReply, reason: AiDenial): FastifyReply {
  if (reason === "connection_invalid") {
    reply.header("www-authenticate", 'Bearer error="invalid_token"');
    return reply.code(401).send({ code: reason,
      error: "This connection was revoked, has expired, or ended when the account signed out everywhere. Create a new one in Profile → Connected applications." });
  }
  if (reason === "not_available_to_ai") {
    return reply.code(403).send({ code: reason, error: "AI connections cannot use this part of Trading Scene." });
  }
  return reply.code(403).send({ code: "scope_missing", scope: reason,
    error: `This connection was not allowed to do this (it needs "${reason}"). Create a connection with "Look and edit my charts" to allow changes.` });
}

export interface AiPrincipal {
  tokenId: string;
  name: string;
  scopes: string[];
  expiresAt: string;
  /** The account's real role, for "who am I". The request itself runs as an ordinary account. */
  accountRole: "admin" | "user";
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set when the request was authenticated by an AI connection token. */
    aiToken?: AiPrincipal;
  }
}

/** Whether this request presents a bearer credential at all. */
export function hasBearer(req: FastifyRequest): boolean {
  const header = req.headers.authorization;
  return typeof header === "string" && /^bearer\s/i.test(header);
}

/**
 * The session gate's branch for a bearer request (`hasBearer`). Resolves the
 * token on every request and applies the allowlist. Returns the reply when it
 * refused (the gate returns it), undefined when the request may proceed.
 * A cookie on the same request is ignored: the token alone decides.
 */
export async function aiTokenGate(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  const raw = String(req.headers.authorization).replace(/^bearer\s+/i, "").trim();
  if (!TOKEN_SHAPE.test(raw)) return deny(reply, "connection_invalid");
  const token = await aiTokens.findActiveToken(hashAiToken(raw));
  if (!token) {
    // An address that keeps presenting unknown keys is told to slow down
    // (MCP review F2). Only FAILED lookups are counted or refused, so a flood
    // of junk keys behind a shared address never locks out a working key (R2).
    const ip = clientKey(req.ip, req.headers["x-forwarded-for"], config.trustProxy);
    const decision = bearerFailureLimiter.hit(ip);
    if (!decision.allowed) {
      reply.header("retry-after", String(decision.retryAfterSec));
      return reply.code(429).send({ code: "too_many_failures",
        error: "Too many requests with a connection key that does not work. Try again shortly." });
    }
    return deny(reply, "connection_invalid");
  }
  req.user = { id: token.userId, role: "user", sessionVersion: token.sessionVersion };
  req.aiToken = { tokenId: token.id, name: token.name, scopes: token.scopes, expiresAt: token.expiresAt,
    accountRole: token.role };
  const scope = aiRouteScope(req.method, req.routeOptions.url);
  if (scope === undefined) return deny(reply, "not_available_to_ai");
  const missing = (writeScopes(req) ?? (scope === null ? [] : [scope])).find((s) => !token.scopes.includes(s));
  return missing ? deny(reply, missing) : undefined;
}

/**
 * Browser writes keep their existing session behaviour. A bearer mutation
 * must use the supplied query runner for every DB operation; neither the
 * route nor the repository may open a separate transaction for its write.
 */
export async function authorizeMutation<T>(
  req: FastifyRequest, reply: FastifyReply, mutate: (sql: typeof query) => Promise<T>,
): Promise<{ value: T } | { denied: FastifyReply }> {
  const principal = req.aiToken;
  if (!principal) return { value: await mutate(query) };
  const required = writeScopes(req);
  if (!required) return { denied: deny(reply, "not_available_to_ai") };
  const identity = req.user;
  if (!identity) return { denied: deny(reply, "connection_invalid") };

  const client = await pool.connect();
  const sql: typeof query = (text, params) => client.query(text, params);
  const check = (scopes: string[] | null): AiDenial | undefined =>
    scopes === null ? "connection_invalid" : required.find((s) => !scopes.includes(s));
  let discard = false;
  try {
    await client.query("BEGIN");
    // Do not hold a connection or keep revocation waiting indefinitely if a
    // browser transaction is stuck holding the target row.
    await client.query("SET LOCAL lock_timeout = '5s'");
    const args = [sql, identity.id, principal.tokenId, identity.sessionVersion] as const;
    const before = check(await aiTokens.lockWritePrincipal(...args));
    if (before) {
      await client.query("ROLLBACK");
      return { denied: deny(reply, before) };
    }
    const value = await mutate(sql);
    // A write can wait on a workspace row; a connection that expired in
    // that interval must not leave a committed mutation.
    const after = check(await aiTokens.liveWriteScopes(...args));
    if (after) {
      await client.query("ROLLBACK");
      return { denied: deny(reply, after) };
    }
    await client.query("COMMIT");
    return { value };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
