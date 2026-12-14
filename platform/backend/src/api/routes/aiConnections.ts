/**
 * Profile -> Connected applications: the signed-in person's AI connection
 * tokens (`security/aiTokens.ts`), and "who am I" for a connection.
 *
 * Management (list, create, rename, revoke) is for a browser session only: a
 * token request reaches none of it, because none of it is in `AI_ROUTES`. So a
 * connection can never mint, widen or keep alive another connection.
 *
 * Creating one asks for a fresh credential first, as deleting the account does
 * (OD-6): the authenticator code when two-factor is on, else the password when
 * the account has one. An account that signs in only through Google or GitHub
 * and has neither is confirmed by its session alone, as for deletion. With
 * AUTH_ENABLED=false (local development) every request is already the
 * administrator with no credential at all, so there is nothing to ask for.
 *
 * The token is returned once, in the creation response, and never again.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { config } from "../../config";
import * as aiTokens from "../../repositories/aiTokens";
import * as users from "../../repositories/users";
import { userIdOf } from "../../security/requestUser";
import { Refusal, hasPassword, resolveStepUp } from "../../security/stepUp";
import {
  AI_ACCESS_PRESETS, AI_TOKEN_TTL_MS, MAX_ACTIVE_AI_TOKENS, hashAiToken, newAiToken,
} from "../../security/aiTokens";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A name the person typed: trimmed, one line, 1–60 characters; null if unusable. */
/**
 * What the Profile page needs to print exact connection commands: the local
 * API address and, when this backend runs from a source checkout (where
 * `npm run mcp` exists), its folder. Null in a built image.
 */
function connectHints(): { url: string; backendDir: string | null } {
  const dir = process.cwd();
  return { url: `http://127.0.0.1:${config.port}`, backendDir: existsSync(join(dir, "src", "mcp", "main.ts")) ? dir : null };
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return name.length >= 1 && name.length <= 60 ? name : null;
}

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

  app.get("/api/auth/ai-connections", async (req) => ({
    connections: await aiTokens.listTokens(userIdOf(req)),
  }));

  app.post("/api/auth/ai-connections", async (req, reply) => {
    const id = userIdOf(req);
    const body = (typeof req.body === "object" && req.body !== null ? req.body : {}) as
      { name?: unknown; access?: unknown };
    const name = cleanName(body.name);
    if (!name) return reply.code(400).send({ code: "invalid_name", error: "Give the connection a name of up to 60 characters." });
    const access = body.access === undefined ? "look" : body.access;
    if (access !== "look" && access !== "edit") {
      return reply.code(400).send({ code: "invalid_access", error: "access must be look or edit." });
    }
    const account = await users.getUser(id);
    if (!account) return reply.code(401).send({ error: "not authenticated" });
    if (await aiTokens.countActiveTokens(id) >= MAX_ACTIVE_AI_TOKENS) {
      return reply.code(409).send({ code: "too_many_connections",
        error: `You already have ${MAX_ACTIVE_AI_TOKENS} working connections. Revoke one first.` });
    }
    if (config.authEnabled && (account.twoFactorEnabled || await hasPassword(account))) {
      try {
        await resolveStepUp(req, reply, account, { tier: "fresh", allowsPassword: true, requireAdmin: false });
      } catch (error) {
        if (error instanceof Refusal) {
          return reply.code(error.status).send({ code: error.code, error: error.message, ...error.extra });
        }
        throw error;
      }
    }
    const token = newAiToken();
    const created = await aiTokens.createToken(id, {
      name, tokenHash: hashAiToken(token), scopes: AI_ACCESS_PRESETS[access], ttlMs: AI_TOKEN_TTL_MS,
    });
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
    req.log.info({ userId: userIdOf(req), connectionId: id }, "AI connection revoked");
    return { ok: true };
  });
}
