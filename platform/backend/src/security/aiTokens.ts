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
import { normalizeCanonicalInstrumentId } from "../market/model";
import { bearerFailureLimiter, clientKey } from "./rateLimit";

export const AI_SCOPES = [
  "market:read", "workspace:read", "workspace:write", "scripts:read", "scripts:write",
  // MCP-03 (migration 069). Never part of a preset: each is ticked by the
  // person when the connection is created, so no existing connection gains it.
  "drawings:write", "layouts:write", "watchlists:write", "alerts:write", "research:read", "research:run",
  // R23 S6 (migration 098): read-only Shariah status, ticked like the MCP-03 abilities.
  "shariah:read",
  // OWNER17:CMP-06 (migration 077): an enrolled computer's ONLY scope. Never in a
  // preset or an extra: it is given by `POST /api/compute/devices` alone, and a
  // token holding it is given nothing else.
  "compute:device",
] as const;
export type AiScope = typeof AI_SCOPES[number];

/** The two base choices the Profile page offers. Unchanged since MCP-01. */
export const AI_ACCESS_PRESETS: Record<"look" | "edit", readonly AiScope[]> = {
  look: ["market:read", "workspace:read", "scripts:read"],
  edit: ["market:read", "workspace:read", "scripts:read", "workspace:write", "scripts:write"],
};

/**
 * Abilities a person may add on top of a preset, each with the plain words
 * the Profile page shows beside its checkbox. An ability that needs another
 * one to be useful lists it in `needs`; it is added with it and the page says
 * so (seeing research results is needed to start research).
 */
export const AI_EXTRA_SCOPES: Readonly<Record<
  "drawings:write" | "layouts:write" | "watchlists:write" | "alerts:write" | "research:read" | "research:run" | "shariah:read",
  { label: string; help: string; needs: readonly AiScope[] }
>> = {
  "drawings:write": { label: "Draw on my charts",
    help: "Add, change and delete drawings (lines, levels, boxes, text) on your charts.", needs: [] },
  "layouts:write": { label: "Change my saved layouts",
    help: "Rename a saved layout and switch its symbol or timeframe.", needs: [] },
  "watchlists:write": { label: "Change my watchlists",
    help: "Create and rename watchlists, and add or remove symbols.", needs: [] },
  "alerts:write": { label: "Change my alerts",
    help: "Create, change, pause and delete your chart alerts. Alerts that fire send you notifications.", needs: [] },
  "research:read": { label: "See my research results",
    help: "Read your backtest, optimization and Stress results, the limits your research runs under, and the status of your connected computers.", needs: [] },
  "research:run": { label: "Run research",
    help: "Run your scripts on market data, and start or cancel backtests and optimizations. "
      + "This uses Trading Scene's computing time, with the same limits as the website.", needs: ["research:read"] },
  "shariah:read": { label: "See Shariah status",
    help: "Read the Shariah status your account applies to a market, with its source, as the chart and order ticket show it. "
      + "It cannot change your Shariah Mode or settings, or review or approve anything.", needs: [] },
};
export type AiExtraScope = keyof typeof AI_EXTRA_SCOPES;
export const isAiExtraScope = (s: unknown): s is AiExtraScope =>
  typeof s === "string" && Object.prototype.hasOwnProperty.call(AI_EXTRA_SCOPES, s);

/** The full scope list for a preset plus the abilities the person ticked (and what those need). */
export function scopesFor(access: "look" | "edit", extra: readonly AiExtraScope[]): AiScope[] {
  const out = new Set<AiScope>(AI_ACCESS_PRESETS[access]);
  for (const scope of extra) {
    out.add(scope);
    for (const need of AI_EXTRA_SCOPES[scope].needs) out.add(need);
  }
  return AI_SCOPES.filter((s) => out.has(s));
}

/** 90 days, then the person makes a new one. */
export const AI_TOKEN_TTL_MS = 90 * 86_400_000;
export const MAX_ACTIVE_AI_TOKENS = 10;
/**
 * OWNER17:CMP-08: enrolled computers have their own per-account cap, counted
 * apart from AI connections (CMP-06 shared one cap of 10 between them).
 * The same number for every account.
 */
export const MAX_COMPUTE_DEVICES = 10;

const TOKEN_PREFIX = "tsk_";
const TOKEN_SHAPE = /^tsk_[A-Za-z0-9_-]{43}$/;

/** OWNER17:CMP-06: the scope of an enrolled computer, and the list of scopes it is created with. */
export const COMPUTE_DEVICE_SCOPE = "compute:device" satisfies AiScope;
export const isComputeDevice = (scopes: readonly string[]): boolean => scopes.includes(COMPUTE_DEVICE_SCOPE);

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
  // R23 S6: open or closed now, from the instrument's own trading calendar (reads no prices).
  ["GET /api/market/v1/session/:canonicalId", "market:read"],
  // R24: the chart's instrument views (asset facts, SEC financials, perpetual context): the same public
  // reference reads every signed-in account's browser makes (`instrumentAnalysis.ts`, `marketCatalog.ts`).
  // GET only; nothing is stored, ordered or decided.
  ["GET /api/market/v1/analysis/crypto/:canonicalId", "market:read"],
  ["GET /api/market/v1/analysis/filings/:canonicalId", "market:read"],
  ["GET /api/market/v1/derivatives/:canonicalId", "market:read"],
  ["GET /api/market/v1/compare", "market:read"],
  // R25 §6 (P-55): the analysis views' histories (Network, Ownership, Derivatives history) — the same public
  // reference reads the browser makes for any signed-in account (`instrumentAnalysis.ts`). GET only, no new scope.
  ["GET /api/market/v1/analysis/network/:canonicalId", "market:read"],
  ["GET /api/market/v1/analysis/ownership/:canonicalId", "market:read"],
  ["GET /api/market/v1/analysis/derivatives/:canonicalId", "market:read"],
  // R25 OR-E: the chart's News view (GDELT headlines for a verified crypto asset, SEC filings for a U.S. stock):
  // the same public reference read the browser makes for any signed-in account. GET only, no new scope.
  ["GET /api/market/v1/analysis/news/:canonicalId", "market:read"],
  ["GET /api/layouts", "workspace:read"],
  ["GET /api/layouts/:id", "workspace:read"],
  ["GET /api/chart-state/panes", "workspace:read"],
  ["GET /api/chart-state/panes/:scope", "workspace:read"],
  ["GET /api/chart-state/drawings/:symbol", "workspace:read"],
  ["GET /api/watchlists", "workspace:read"],
  ["GET /api/ma-alerts", "workspace:read"],
  ["PUT /api/chart-state/panes/:scope", "workspace:write"],
  // MCP-03. Each write below is checked again at commit (authorizeMutation)
  // and needs the base revision the connection read.
  ["PUT /api/chart-state/drawings/:symbol", "drawings:write"],
  ["PATCH /api/layouts/:id", "layouts:write"],
  // Create only (an existing name is a 409); rename and symbols by id.
  ["POST /api/watchlists", "watchlists:write"],
  ["PATCH /api/watchlists/:id", "watchlists:write"],
  // Create only (an identical alert is a 409); edit and delete by id.
  ["POST /api/ma-alerts", "alerts:write"],
  ["PATCH /api/ma-alerts/:id", "alerts:write"],
  ["DELETE /api/ma-alerts/:id", "alerts:write"],
  // Research → Optimize, the routes an ordinary account's browser uses, with
  // the same per-account admission (one running search, budget and queue caps).
  ["GET /api/optimizer/runs", "research:read"],
  ["GET /api/optimizer/runs/:id", "research:read"],
  ["GET /api/optimizer/runs/strategies", "research:read"],
  ["GET /api/optimizer/runs/data-source", "research:read"],
  // Review: the markets the Backtest/Optimize forms offer (RESBT-01), so an AI can find a valid one.
  ["GET /api/optimizer/runs/markets", "research:read"],
  // R23 S6: the account's own limits, and its own Stress analyses (owner-scoped by the routes). Read only.
  ["GET /api/optimizer/runs/limits", "research:read"],
  ["GET /api/stress/runs", "research:read"],
  ["GET /api/stress/runs/:id", "research:read"],
  // R25 OR-E: this account's OWN connected computers (listComputers keys on the caller's account): status
  // only. Connecting (POST) and disconnecting (DELETE) a computer stay browser-only.
  ["GET /api/compute/devices", "research:read"],
  // R26-D6: this account's KEPT recipe results (stored summaries of its own finished runs). Read only; no
  // controller call. Starting/stopping recipes and the live run/results routes (which write) stay browser-only.
  ["GET /api/research/optimize/kept", "research:read"],
  ["GET /api/research/optimize/kept/:id", "research:read"],
  // R23 S6: the Shariah gate's own answer for the account (status, buy allowed, source). Never the Mode,
  // review, approval or publication routes.
  ["GET /api/shariah/status", "shariah:read"],
  ["POST /api/optimizer/runs/preview", "research:run"],
  ["POST /api/optimizer/runs", "research:run"],
  ["POST /api/optimizer/runs/:id/cancel", "research:run"],
  // Run a script on candles: compute, with the run pool's and history
  // admission's existing limits. Writes nothing.
  ["POST /api/pine/run", "research:run"],
  ["GET /api/pine", "scripts:read"],
  ["GET /api/pine/:id", "scripts:read"],
  ["POST /api/pine/compile", "scripts:read"],
  // Create, or replace the source of, the account's OWN script by name. PATCH
  // and DELETE stay out: for an administrator they reach the shared library.
  ["POST /api/pine", "scripts:write"],
  // OWNER17:CMP-06: an enrolled computer claims, beats for and reports its own account's research.
  ["POST /api/compute/claim", "compute:device"],
  ["POST /api/compute/jobs/:id/heartbeat", "compute:device"],
  ["POST /api/compute/jobs/:id/result", "compute:device"],
  // OWNER17:CMP-08: a computer that is being stopped hands back what it holds.
  ["POST /api/compute/jobs/:id/release", "compute:device"],
  // OWNER17:D1: the same computer follows a recipe run on its own Research service.
  ["POST /api/compute/recipes/:id/heartbeat", "compute:device"],
  ["POST /api/compute/recipes/:id/result", "compute:device"],
  ["POST /api/compute/recipes/:id/release", "compute:device"],
]);

/** The scope a token needs for this request, `null` for any token, `undefined` if no token may make it. */
export function aiRouteScope(method: string, routeUrl: string | undefined): AiScope | null | undefined {
  if (routeUrl === undefined) return undefined;
  const key = `${method.toUpperCase()} ${routeUrl}`;
  return AI_ROUTES.has(key) ? AI_ROUTES.get(key)! : undefined;
}

// Writes depend on reading the current state, including the scripts used by
// study_apply. Enforce those dependencies at the API, not only in tools/list.
// Every route here is a mutation that runs inside `authorizeMutation`.
const workspaceWrite = (scope: AiScope): readonly AiScope[] => [scope, "workspace:read"];
const researchRun: readonly AiScope[] = ["research:run", "research:read"];
export const WRITE_SCOPES: ReadonlyMap<string, readonly AiScope[]> = new Map([
  ["PUT /api/chart-state/panes/:scope", ["workspace:write", "workspace:read", "scripts:read"]],
  ["POST /api/pine", ["scripts:write", "scripts:read"]],
  ["PUT /api/chart-state/drawings/:symbol", workspaceWrite("drawings:write")],
  ["PATCH /api/layouts/:id", workspaceWrite("layouts:write")],
  ["POST /api/watchlists", workspaceWrite("watchlists:write")],
  ["PATCH /api/watchlists/:id", workspaceWrite("watchlists:write")],
  ["POST /api/ma-alerts", workspaceWrite("alerts:write")],
  ["PATCH /api/ma-alerts/:id", workspaceWrite("alerts:write")],
  ["DELETE /api/ma-alerts/:id", workspaceWrite("alerts:write")],
  ["POST /api/optimizer/runs", researchRun],
  ["POST /api/optimizer/runs/:id/cancel", researchRun],
]);

/** Routes that write nothing but need more than one scope. */
const READ_SCOPES: ReadonlyMap<string, readonly AiScope[]> = new Map([
  ["POST /api/optimizer/runs/preview", researchRun],
  ["POST /api/pine/run", ["research:run", "scripts:read"]],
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
    error: `This connection was not allowed to do this (it needs "${reason}"). `
      + "Connections never gain abilities: create a new one in Profile → Connected applications and tick what it may do." });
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
  // OWNER17:CMP-06 review L3: a computer’s key reaches its research routes only (claim, heartbeat, result, release) — not the
  // "who am I" routes (`null` scope) that every AI connection may read.
  if (isComputeDevice(token.scopes) && scope !== COMPUTE_DEVICE_SCOPE) {
    return reply.code(403).send({ code: "not_available_to_computer",
      error: "A connected computer's key reaches only the routes a computer runs research through." });
  }
  const needed = writeScopes(req) ?? READ_SCOPES.get(`${req.method} ${req.routeOptions.url}`)
    ?? (scope === null ? [] : [scope]);
  const missing = needed.find((s) => !token.scopes.includes(s));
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
    // A row or queue lock held past lock_timeout is contention, not a fault:
    // nothing was written, and the caller should simply retry (review F2).
    if (isLockTimeout(error)) {
      return { denied: reply.code(429).send({ code: "busy", error: BUSY_MESSAGE }) };
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

/**
 * A revision a bearer write names as its precondition (MCP-03): the decimal
 * text of a positive bigint, as the repositories return it. Undefined when
 * the value is anything else, so the route answers 400 before any write.
 */
export function baseRevisionOf(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return undefined;
  if (value.length === 19 && value > "9223372036854775807") return undefined;
  return value;
}

/** The refusal a bearer write gets when it names no usable base revision. */
export const NEEDS_BASE_REVISION =
  "An AI connection must send baseRevision: the revision it read. Read the item again, then retry.";

/**
 * MCP-03 review F3: what an AI connection may put in a layout or watchlist as
 * a symbol — a canonical instrument id, or a plain ticker (letters and digits,
 * 2 to 30). Nothing with a path, markup or a stray separator, and nothing long.
 */
const AI_TICKER_RE = /^[A-Za-z0-9]{2,30}$/;
const AI_CANONICAL_MAX = 200;
export function aiSymbolOk(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (!value || value.length > AI_CANONICAL_MAX) return false;
  return AI_TICKER_RE.test(value) || normalizeCanonicalInstrumentId(value) !== null;
}

/** MCP-03 review F2: Postgres lock_timeout (55P03) means busy, not broken. */
export const isLockTimeout = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === "55P03";
export const BUSY_MESSAGE = "The server is busy right now. Wait a few seconds and try again.";
