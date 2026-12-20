/**
 * Profile -> Connected applications: the signed-in person's AI connection
 * tokens (`security/aiTokens.ts`), and "who am I" for a connection.
 *
 * Management (list, create, rename, revoke) is for a browser session only: a
 * token request reaches none of it, because none of it is in `AI_ROUTES`. So a
 * connection can never mint, widen or keep alive another connection.
 *
 * Creating one asks for a fresh credential first (the app's step-up, tier
 * `fresh`): the authenticator code when two-factor is on, else the password.
 * An account that signs in only through Google or GitHub and has neither must
 * turn on two-factor first (`step_up_unavailable`): a session alone would let
 * a stolen cookie mint a 90-day key that outlives that session (MCP review
 * F4). With AUTH_ENABLED=false (local development) every request is already
 * the administrator with no credential at all, so there is nothing to ask for.
 *
 * The token is returned once, in the creation response, and never again.
 *
 * What a connection may do is fixed when it is created: a preset (`look`,
 * `edit`) plus the extra abilities the person ticked (`extra`, MCP-03), each
 * shown with plain words. Nothing here can widen an existing connection; to
 * allow more, the person creates a new one (again confirmed).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { config } from "../../config";
import * as aiTokens from "../../repositories/aiTokens";
import * as users from "../../repositories/users";
import { userIdOf } from "../../security/requestUser";
import { Refusal, resolveStepUp } from "../../security/stepUp";
import {
  AI_EXTRA_SCOPES, AI_TOKEN_TTL_MS, MAX_ACTIVE_AI_TOKENS, hashAiToken, isAiExtraScope, isComputeDevice, newAiToken, scopesFor,
} from "../../security/aiTokens";
import { releaseDeviceRuns } from "../../compute/deviceJobs";
import { releaseDeviceRecipes } from "../../compute/recipeJobs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What the Profile page needs to print exact connection commands: the local
 * API address and, when this backend runs from a source checkout (where
 * `npm run mcp` exists), its folder. The folder is a server filesystem path
 * (MCP review F5), so it is shown only in local development (no sign-in),
 * where the server's folder is the person's own checkout. With sign-in on,
 * every account alike gets null and the page says which folder to use
 * (OWNER17:ACCT-B: no per-role difference).
 */
function connectHints(): { url: string; backendDir: string | null } {
  const dir = process.cwd();
  const mayShow = !config.authEnabled;
  return { url: `http://127.0.0.1:${config.port}`,
    backendDir: mayShow && existsSync(join(dir, "src", "mcp", "main.ts")) ? dir : null };
}

/** A name the person typed: trimmed, one line, 1–60 characters; null if unusable. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return name.length >= 1 && name.length <= 60 ? name : null;
}

const NEEDS_TWO_FACTOR = "Connecting an app needs a fresh confirmation, and this account has no password or two-factor "
  + "to confirm with. Turn on two-factor sign-in above, then create the connection with your authenticator code.";

const tooMany = (reply: FastifyReply): FastifyReply => reply.code(409).send({ code: "too_many_connections",
  error: `You already have ${MAX_ACTIVE_AI_TOKENS} working connections. Revoke one first.` });

export async function aiConnectionRoutes(app: FastifyInstance): Promise<void> {
  /** Who this connection acts as and what it may do. Reachable by any valid token, and by a session. */
  app.get("/api/auth/ai-connections/current", async (req, reply) => {
    const account = await users.getUser(userIdOf(req));
    if (!account) return reply.code(401).send({ error: "not authenticated" });
    const token = req.aiToken;
    return {
      account: { id: account.id, displayName: account.displayName, role: token?.accountRole ?? account.role },
      checkedWrites: true,
      connection: token
        ? { id: token.tokenId, name: token.name, scopes: token.scopes, expiresAt: token.expiresAt }
        : null,
    };
  });

  /** The abilities a person may tick, in the words the Profile page shows. Static; no account data. */
  app.get("/api/auth/ai-connections/abilities", async () => ({
    extra: Object.entries(AI_EXTRA_SCOPES).map(([scope, a]) => ({ scope, label: a.label, help: a.help, needs: a.needs })),
  }));

  // OWNER17:CMP-06: enrolled computers are listed (and disconnected) under /api/compute/devices.
  app.get("/api/auth/ai-connections", async (req) => ({
    connections: (await aiTokens.listTokens(userIdOf(req))).filter((t) => !isComputeDevice(t.scopes)),
  }));

  app.post("/api/auth/ai-connections", async (req, reply) => {
    const id = userIdOf(req);
    const body = (typeof req.body === "object" && req.body !== null ? req.body : {}) as
      { name?: unknown; access?: unknown; extra?: unknown };
    const name = cleanName(body.name);
    if (!name) return reply.code(400).send({ code: "invalid_name", error: "Give the connection a name of up to 60 characters." });
    const access = body.access === undefined ? "look" : body.access;
    if (access !== "look" && access !== "edit") {
      return reply.code(400).send({ code: "invalid_access", error: "access must be look or edit." });
    }
    const extra = body.extra === undefined ? [] : body.extra;
    if (!Array.isArray(extra) || extra.length > Object.keys(AI_EXTRA_SCOPES).length || !extra.every(isAiExtraScope)) {
      return reply.code(400).send({ code: "invalid_access",
        error: `extra must list abilities from: ${Object.keys(AI_EXTRA_SCOPES).join(", ")}.` });
    }
    const account = await users.getUser(id);
    if (!account) return reply.code(401).send({ error: "not authenticated" });
    // Checked here too so nobody types a code for a request that cannot
    // succeed; `createToken` enforces it atomically.
    if (await aiTokens.countActiveTokens(id) >= MAX_ACTIVE_AI_TOKENS) return tooMany(reply);
    if (config.authEnabled) {
      try {
        await resolveStepUp(req, reply, account, { tier: "fresh", allowsPassword: true, requireAdmin: false });
      } catch (error) {
        if (error instanceof Refusal) {
          const message = error.code === "step_up_unavailable" ? NEEDS_TWO_FACTOR : error.message;
          return reply.code(error.status).send({ code: error.code, error: message, ...error.extra });
        }
        throw error;
      }
    }
    const token = newAiToken();
    const created = await aiTokens.createToken(id, {
      name, tokenHash: hashAiToken(token), scopes: scopesFor(access, extra), ttlMs: AI_TOKEN_TTL_MS,
      maxActive: MAX_ACTIVE_AI_TOKENS,
    });
    if (created === "full") return tooMany(reply);
    if (!created) return reply.code(401).send({ error: "not authenticated" });
    req.log.info({ userId: id, connectionId: created.id, scopes: created.scopes }, "AI connection created");
    return reply.code(201).send({ connection: created, token, connect: connectHints() });
  });

  app.patch("/api/auth/ai-connections/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const name = cleanName((req.body as { name?: unknown } | null)?.name);
    if (!name) return reply.code(400).send({ code: "invalid_name", error: "Give the connection a name of up to 60 characters." });
    if (!UUID.test(id) || !await aiTokens.renameToken(userIdOf(req), id, name)) {
      return reply.code(404).send({ error: "connection not found" });
    }
    return { ok: true };
  });

  app.delete("/api/auth/ai-connections/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID.test(id) || !await aiTokens.revokeToken(userIdOf(req), id)) {
      return reply.code(404).send({ error: "connection not found" });
    }
    // OWNER17:CMP-06: if it was a computer, what it was running goes back to the queue now.
    await releaseDeviceRuns(id);
    // OWNER17:D1 review MEDIUM-1: and the recipes it held wait for another of the account's computers.
    await releaseDeviceRecipes(id);
    req.log.info({ userId: userIdOf(req), connectionId: id }, "AI connection revoked");
    return { ok: true };
  });
}
