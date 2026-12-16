import type { FastifyInstance } from "fastify";
import * as watchlists from "../../repositories/watchlists";
import { canonicalizeLegacySpotSymbol } from "../../market/model";
import { userIdOf } from "../../security/requestUser";
import { NEEDS_BASE_REVISION, aiSymbolOk, authorizeMutation, baseRevisionOf } from "../../security/aiTokens";

export const cleanInstrument = (raw: unknown): string => {
  const value = String(raw).trim();
  return canonicalizeLegacySpotSymbol(value) ?? value.toUpperCase();
};

export const cleanSymbols = (v: unknown): string[] => Array.isArray(v)
  ? [...new Set(v.map(cleanInstrument).filter(Boolean))] : [];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = { error: "watchlist not found" };
/** What one list may hold when an AI connection writes it. */
const MAX_AI_SYMBOLS = 500;
const STALE = "This list changed elsewhere since it was read.";
/** Review F3: an AI connection writes only canonical ids and plain tickers. */
const badAiSymbols = (raw: unknown): boolean =>
  raw !== undefined && (!Array.isArray(raw) || raw.some((s) => !aiSymbolOk(s)));
const AI_SYMBOL_ERROR = "Each symbol must be a ticker (letters and digits, 2 to 30) or a canonical instrument id.";

/*
 * Browser requests keep their contract: POST creates or replaces by name,
 * PATCH changes by id. An AI connection (MCP-03) may only CREATE with POST (an
 * existing name is a 409, never overwritten), must name the revision it read
 * to PATCH, may not reorder lists, and every write is re-authorised at commit.
 *
 * Review F1: the browser PATCH may name the revision it holds too (our own
 * frontend always does); a stale one is a 409 carrying the current list, so a
 * stale tab cannot silently undo a change made elsewhere. Without one it
 * behaves as before.
 */
export async function watchlistRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/watchlists", async (req) => watchlists.listWatchlists(userIdOf(req)));

  app.post("/api/watchlists", async (req, reply) => {
    const b = req.body as { name?: string; symbols?: unknown; position?: number };
    if (!b?.name?.trim()) return reply.code(400).send({ error: "name is required" });
    if (!req.aiToken) {
      const row = await watchlists.upsertByName(userIdOf(req), b.name, cleanSymbols(b.symbols), b.position ?? 0);
      return reply.code(201).send(row);
    }
    if (badAiSymbols(b.symbols)) return reply.code(400).send({ error: AI_SYMBOL_ERROR });
    const name = String(b.name).trim();
    const symbols = cleanSymbols(b.symbols);
    if (name.length > 60 || symbols.length > MAX_AI_SYMBOLS) {
      return reply.code(400).send({ error: `a watchlist name has at most 60 characters and a list at most ${MAX_AI_SYMBOLS} symbols` });
    }
    const userId = userIdOf(req);
    const result = await authorizeMutation(req, reply, (sql) => watchlists.createWatchlist(userId, name, symbols, sql));
    if ("denied" in result) return result.denied;
    if (!result.value) return reply.code(409).send({ error: "You already have a watchlist with this name." });
    return reply.code(201).send(result.value);
  });

  app.patch("/api/watchlists/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send(NOT_FOUND);
    const b = (req.body ?? {}) as { name?: string; symbols?: unknown; position?: number; baseRevision?: unknown };
    const patch = {
      name: b.name,
      symbols: b.symbols === undefined ? undefined : cleanSymbols(b.symbols),
      position: b.position,
    };
    const baseRevision = baseRevisionOf(b.baseRevision);
    if (!req.aiToken) {
      if (b.baseRevision !== undefined && baseRevision === undefined) {
        return reply.code(400).send({ error: "baseRevision must be the revision the list was read at." });
      }
      const userId = userIdOf(req);
      const row = await watchlists.updateWatchlist(userId, id, patch, { baseRevision });
      if (row === "stale") {
        const current = (await watchlists.listWatchlists(userId)).find((l) => l.id === id);
        return reply.code(409).send({ code: "stale_revision", error: STALE, current: current ?? null });
      }
      if (!row) return reply.code(404).send(NOT_FOUND);
      return row;
    }
    if (baseRevision === undefined) return reply.code(400).send({ error: NEEDS_BASE_REVISION });
    if (badAiSymbols(b.symbols)) return reply.code(400).send({ error: AI_SYMBOL_ERROR });
    if (b.position !== undefined) return reply.code(400).send({ error: "An AI connection cannot reorder watchlists." });
    if ((patch.name !== undefined && (typeof patch.name !== "string" || !patch.name.trim() || patch.name.trim().length > 60))
      || (patch.symbols?.length ?? 0) > MAX_AI_SYMBOLS) {
      return reply.code(400).send({ error: `a watchlist name has 1 to 60 characters and a list at most ${MAX_AI_SYMBOLS} symbols` });
    }
    const userId = userIdOf(req);
    let result;
    try {
      result = await authorizeMutation(req, reply,
        (sql) => watchlists.updateWatchlist(userId, id, patch, { baseRevision, sql }));
    } catch (error) {
      // A rename onto another list's name.
      if ((error as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: "You already have a watchlist with this name." });
      }
      throw error;
    }
    if ("denied" in result) return result.denied;
    if (result.value === "stale") return reply.code(409).send({ error: "The watchlist changed since it was read." });
    if (!result.value) return reply.code(404).send(NOT_FOUND);
    return result.value;
  });

  app.delete("/api/watchlists/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = await watchlists.deleteWatchlist(userIdOf(req), id);
    if (!ok) return reply.code(404).send({ error: "watchlist not found" });
    return reply.code(204).send();
  });
}
