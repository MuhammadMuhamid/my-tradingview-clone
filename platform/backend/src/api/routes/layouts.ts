import type { FastifyInstance } from "fastify";
import * as layouts from "../../repositories/layouts";
import * as deployments from "../../repositories/deployments";
import * as strategies from "../../repositories/strategies";
import { isInterval, type Interval } from "../../types/market";
import type { StrategyParams } from "../../types/strategy";
import type { LayoutMaLine, LayoutProperties } from "../../repositories/layouts";
import { canonicalizeLegacySpotSymbol } from "../../market/model";
import { isAdmin, userIdOf } from "../../security/requestUser";
import { NEEDS_BASE_REVISION, aiSymbolOk, authorizeMutation, baseRevisionOf } from "../../security/aiTokens";

/** What an AI connection may change on a saved layout (MCP-03): its name, symbol and timeframe. */
const AI_LAYOUT_FIELDS = new Set(["name", "symbol", "timeframe", "baseRevision"]);

interface LayoutBody {
  name?: string;
  symbol?: string;
  timeframe?: string;
  bars?: number;
  strategyKey?: string;
  params?: StrategyParams;
  properties?: LayoutProperties;
  movingAverages?: LayoutMaLine[];
  /**
   * TVP8: the rest of the workspace — studies, drawings, chart type, per-pane
   * settings, the price scale and the pane grid.
   *
   * Passed through opaquely. The frontend's `lib/workspace.ts` validates it on
   * the way in, and a damaged record degrades to "restore what you can", which
   * is exactly what the localStorage path it replaces already does. Validating
   * a frontend view model here would mean two definitions of it.
   */
  workspace?: unknown;
}

/** A malformed id is a missing layout (404), not an error inside Postgres (500). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = { error: "layout not found" };

export const storedLayoutSymbol = (value: string): string =>
  canonicalizeLegacySpotSymbol(value) ?? value.toUpperCase();

export async function layoutRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/layouts", async (req) => layouts.listLayouts(userIdOf(req)));

  app.get("/api/layouts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send(NOT_FOUND);
    const layout = await layouts.getLayout(userIdOf(req), id);
    if (!layout) return reply.code(404).send({ error: "layout not found" });
    return layout;
  });

  // Create or update by case-insensitive name (frontend upsert semantics).
  app.post("/api/layouts", async (req, reply) => {
    const body = req.body as LayoutBody;
    if (!body?.name?.trim()) return reply.code(400).send({ error: "name is required" });
    if (!body.symbol) return reply.code(400).send({ error: "symbol is required" });
    if (!body.timeframe || !isInterval(body.timeframe)) {
      return reply.code(400).send({ error: `invalid timeframe: ${body.timeframe}` });
    }
    if (!body.strategyKey) return reply.code(400).send({ error: "strategyKey is required" });
    const saved = await layouts.upsertLayoutByName(userIdOf(req), body.name, {
      symbol: storedLayoutSymbol(body.symbol),
      timeframe: body.timeframe,
      bars: body.bars ?? 10000,
      strategyKey: body.strategyKey,
      params: body.params ?? {},
      properties: body.properties ?? layouts.defaultSyncedProperties(null),
      movingAverages: body.movingAverages,
      workspace: body.workspace,
    });
    return reply.code(201).send(saved);
  });

  app.patch("/api/layouts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send(NOT_FOUND);
    const body = (req.body ?? {}) as LayoutBody & { baseRevision?: unknown };
    if (body.timeframe !== undefined && !isInterval(body.timeframe)) {
      return reply.code(400).send({ error: `invalid timeframe: ${body.timeframe}` });
    }
    if (req.aiToken) {
      // An AI connection changes only the name, symbol and timeframe, and only
      // at the revision it read; the write is re-authorised at commit.
      const baseRevision = baseRevisionOf(body.baseRevision);
      if (baseRevision === undefined) return reply.code(400).send({ error: NEEDS_BASE_REVISION });
      const other = Object.keys(body).find((k) => !AI_LAYOUT_FIELDS.has(k));
      if (other) return reply.code(400).send({ error: `An AI connection can change a layout's name, symbol and timeframe only (not ${other}).` });
      if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 100)) {
        return reply.code(400).send({ error: "name must have 1 to 100 characters" });
      }
      // Review F3: a ticker (letters and digits) or a canonical instrument id only.
      if (body.symbol !== undefined && !aiSymbolOk(body.symbol)) {
        return reply.code(400).send({ error: "symbol must be a ticker (letters and digits, 2 to 30) or a canonical instrument id" });
      }
      const userId = userIdOf(req);
      let result;
      try {
        result = await authorizeMutation(req, reply, (sql) => layouts.updateLayout(userId, id, {
          name: body.name,
          symbol: body.symbol === undefined ? undefined : storedLayoutSymbol(body.symbol),
          timeframe: body.timeframe as Interval | undefined,
        }, { baseRevision, sql }));
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return reply.code(409).send({ error: "You already have a layout with this name." });
        }
        throw error;
      }
      if ("denied" in result) return result.denied;
      if (result.value === "stale") return reply.code(409).send({ error: "The layout changed since it was read." });
      if (!result.value) return reply.code(404).send(NOT_FOUND);
      return result.value;
    }
    /*
     * Review F1: our own frontend names the revision it holds, so a stale tab
     * gets a 409 with the current layout instead of silently undoing a change
     * made elsewhere (an AI connection, another tab). Without one: as before.
     */
    const baseRevision = baseRevisionOf(body.baseRevision);
    if (body.baseRevision !== undefined && baseRevision === undefined) {
      return reply.code(400).send({ error: "baseRevision must be the revision the layout was read at." });
    }
    const userId = userIdOf(req);
    const updated = await layouts.updateLayout(userId, id, {
      name: body.name,
      symbol: body.symbol === undefined ? undefined : storedLayoutSymbol(body.symbol),
      timeframe: body.timeframe,
      bars: body.bars,
      strategyKey: body.strategyKey,
      params: body.params,
      properties: body.properties,
      movingAverages: body.movingAverages,
      workspace: body.workspace,
    }, { baseRevision });
    if (updated === "stale") {
      return reply.code(409).send({ code: "stale_revision", error: "This layout changed elsewhere since it was read.",
        current: await layouts.getLayout(userId, id) });
    }
    if (!updated) return reply.code(404).send({ error: "layout not found" });
    return updated;
  });

  app.delete("/api/layouts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send(NOT_FOUND);
    const deleted = await layouts.deleteLayout(userIdOf(req), id);
    if (!deleted) return reply.code(404).send({ error: "layout not found" });
    return reply.code(204).send();
  });

  /**
   * Ensure every coin with a saved alert (deployment) has a layout named
   * after the coin, carrying the deployment's exact strategy settings.
   * Existing layout properties/history depth are preserved.
   */
  // Deployments are the admin's, so the layouts this writes are the admin's.
  app.post("/api/layouts/sync-deployments", async (req, reply) => {
    // The session gate already refuses this to ordinary accounts. This is the
    // second lock: copying every deployment's strategy settings must not rest
    // on one path check (an encoded path once slipped past it).
    if (!isAdmin(req)) {
      return reply.code(403).send({ error: "This part of the platform is available to the administrator only." });
    }
    const owner = userIdOf(req);
    const [allDeployments, allStrategies] = await Promise.all([
      deployments.listDeployments(),
      strategies.listStrategies(),
    ]);
    const keyById = new Map(allStrategies.map((s) => [s.id, s.key]));
    const chosen = layouts.pickSyncDeployment(
      allDeployments.filter((d) => d.status !== "stopped")
    );
    const synced: string[] = [];
    for (const [symbol, dep] of chosen) {
      const strategyKey = keyById.get(dep.strategyId);
      if (!strategyKey) continue;
      const existing = await layouts.getLayoutByName(owner, symbol);
      const state = layouts.layoutStateFromDeployment(dep, strategyKey, existing);
      await layouts.upsertLayoutByName(owner, symbol, { ...state, symbol: storedLayoutSymbol(state.symbol) });
      synced.push(symbol);
    }
    return { synced, count: synced.length };
  });
}
