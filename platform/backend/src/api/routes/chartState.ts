/**
 * Chart state: a user's drawings, and the studies applied to each pane.
 *
 * ── The one rule, at the HTTP boundary ─────────────────────────────────────
 *
 * A write carries `baseVersion`: the version the client last read. If the
 * stored version has moved on, the write is refused with 409 and the response
 * body IS the current state — not an error the client has to go and fetch
 * around. That is deliberate: a conflict is not a failure, it is news, and a
 * client that must make a second request to learn what happened is a client
 * that will sometimes not make it.
 *
 * A 409 is therefore an ordinary outcome and the frontend treats it as one:
 * adopt what came back, then decide whether to write again.
 */
import type { FastifyInstance } from "fastify";
import * as chartState from "../../repositories/chartState";
import { userIdOf } from "../../security/requestUser";
import { authorizeMutation } from "../../security/aiTokens";

/** Reject a payload before it reaches the database, with the reason. */
const listOr400 = (v: unknown): unknown[] | null => (Array.isArray(v) ? v : null);

/** The reason a request was refused, without leaking anything else. */
const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : "invalid instrument";

const baseVersionOf = (v: unknown): number => {
  const n = Number(v);
  // Absent means "I believe nothing is stored", which is how a first write and
  // a one-time import both arrive.
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

export async function chartStateRoutes(app: FastifyInstance): Promise<void> {
  /*
   * `resolveInstrument` throws on a ticker it cannot parse or a venue this
   * installation does not implement. Both are the CALLER's mistake, so they
   * are 400s — unwrapped they reached Fastify's handler and came back as 500s,
   * which says the server is broken when the request was.
   */
  app.get("/api/chart-state/drawings/:symbol", async (req, reply) => {
    const { symbol } = req.params as { symbol: string };
    try {
      return await chartState.getDrawings(userIdOf(req), symbol);
    } catch (cause) {
      return reply.code(400).send({ error: messageOf(cause) });
    }
  });

  app.put("/api/chart-state/drawings/:symbol", async (req, reply) => {
    const { symbol } = req.params as { symbol: string };
    const b = req.body as { drawings?: unknown; baseVersion?: unknown };
    // An AI connection (MCP-03) states the version it read, as for panes.
    if (req.aiToken && (typeof b?.baseVersion !== "number" || !Number.isSafeInteger(b.baseVersion) || b.baseVersion < 0)) {
      return reply.code(400).send({ error: "A drawings write needs an explicit non-negative integer baseVersion." });
    }
    const drawings = listOr400(b?.drawings);
    if (!drawings) return reply.code(400).send({ error: "drawings must be a list" });
    if (drawings.length > chartState.MAX_ITEMS) {
      return reply.code(400).send({
        error: `a chart may hold at most ${chartState.MAX_ITEMS} drawings`,
      });
    }
    try {
      // Re-authorised at commit for an AI connection; a browser write is unchanged.
      const written = await authorizeMutation(req, reply, (sql) => chartState.putDrawings(
        userIdOf(req),
        symbol, drawings, baseVersionOf(b?.baseVersion), sql));
      if ("denied" in written) return written.denied;
      const result = written.value;
      if (chartState.isConflict(result)) return reply.code(409).send(result.current);
      return result;
    } catch (cause) {
      return reply.code(400).send({ error: messageOf(cause) });
    }
  });

  app.get("/api/chart-state/panes", async (req) => chartState.listPaneStudies(userIdOf(req)));

  app.get("/api/chart-state/panes/:scope", async (req, reply) => {
    const { scope } = req.params as { scope: string };
    try {
      return await chartState.getPaneStudies(userIdOf(req), scope);
    } catch {
      return reply.code(400).send({ error: "invalid pane scope" });
    }
  });

  /*
   * Either half may be omitted, and an omitted half is left alone.
   *
   * A pane's Pine studies and its built-in studies are owned by two different
   * hooks. A writer that has nothing to say about the other half must not be
   * able to erase it — which is exactly what sending `pine: []` from the
   * native hook did.
   */
  app.put("/api/chart-state/panes/:scope", async (req, reply) => {
    const { scope } = req.params as { scope: string };
    const b = req.body as { pine?: unknown; native?: unknown; baseVersion?: unknown };
    if (req.aiToken && (typeof b?.baseVersion !== "number" || !Number.isSafeInteger(b.baseVersion) || b.baseVersion < 0)) {
      return reply.code(400).send({ error: "A pane write needs an explicit non-negative integer baseVersion." });
    }
    if (b?.pine === undefined && b?.native === undefined) {
      return reply.code(400).send({ error: "a write must carry pine, native, or both" });
    }
    const pine = b?.pine === undefined ? undefined : listOr400(b.pine);
    const native = b?.native === undefined ? undefined : listOr400(b.native);
    if (pine === null || native === null) {
      return reply.code(400).send({ error: "pine and native must be lists when present" });
    }
    if ((pine?.length ?? 0) + (native?.length ?? 0) > chartState.MAX_ITEMS) {
      return reply.code(400).send({
        error: `a pane may hold at most ${chartState.MAX_ITEMS} studies`,
      });
    }
    if (!chartState.isPaneScope(scope)) {
      return reply.code(400).send({ error: "invalid pane scope" });
    }
    const result = await authorizeMutation(req, reply, (sql) => chartState.putPaneStudies(
      userIdOf(req), scope, pine, native, baseVersionOf(b?.baseVersion), sql));
    if ("denied" in result) return result.denied;
    if (chartState.isConflict(result.value)) return reply.code(409).send(result.value.current);
    return result.value;
  });

  /**
   * JOURNEYS-C: the symbol this account last opened on the chart, so a new
   * browser opens there too. `{ symbol: null }` when it never chose one.
   * Not offered to AI connections (absent from `security/aiTokens`' route list).
   */
  app.get("/api/chart-state/symbol", async (req) => ({ symbol: await chartState.getChartSymbol(userIdOf(req)) }));

  app.put("/api/chart-state/symbol", async (req, reply) => {
    const symbol = chartState.chartSymbolOrNull((req.body as { symbol?: unknown } | null)?.symbol);
    if (!symbol) return reply.code(400).send({ error: "symbol must be an instrument the chart can open" });
    if (!(await chartState.setChartSymbol(userIdOf(req), symbol))) return reply.code(404).send({ error: "account not found" });
    return { symbol };
  });

  /** Instruments with drawings stored — what the one-time import reads first. */
  app.get("/api/chart-state/instruments", async (req) => chartState.listDrawnInstruments(userIdOf(req)));
}
