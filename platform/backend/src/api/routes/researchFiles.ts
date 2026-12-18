/**
 * OWNER17:SHARE-01 — research files: export this account's own scripts,
 * configs and results; preview and adopt a file another account shared.
 * Every route acts on the session's account only (`userIdOf`), never on an
 * id from a body or query; another account's record reads as "not yours".
 * Nothing here runs a backtest, a search, a script or an automation.
 * The file format and its rules: `research/researchFile.ts`.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import type { PoolClient } from "pg";
import { pool } from "../../db/pool";
import { userIdOf } from "../../security/requestUser";
import { compilePineInWorker, PineBusyError } from "../../pine/runInWorker";
import {
  MAX_FILE_BYTES, ResearchFileError, adoptResearchFile, buildResearchExport, deleteImportedResult, listExportable,
  linkReproduction, listImportedResults, parseAdoptRequest, previewResearchFile, type ExportSelection, type PineKindOf,
} from "../../research/researchFile";

/** The kind a save would record: compiled off-thread, never run. A script with errors is kept as an indicator draft, as the editor does. */
const pineKind: PineKindOf = async (source) => {
  const compiled = await compilePineInWorker(source);
  return compiled?.meta.kind === "strategy" ? "strategy" : "indicator";
};

function refuse(reply: FastifyReply, error: unknown): FastifyReply | never {
  if (error instanceof ResearchFileError) return reply.code(error.status).send({ error: error.message });
  if (error instanceof PineBusyError) return reply.header("retry-after", "2").code(503).send({ code: "pine_busy", error: error.message });
  throw error;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String) : undefined);

export async function researchFileRoutes(app: FastifyInstance, opts: {
  connect?: () => Promise<PoolClient>; pineKindOf?: PineKindOf;
} = {}): Promise<void> {
  const connect = opts.connect ?? (() => pool.connect());
  const kindOf = opts.pineKindOf ?? pineKind;

  /** What this account can put in a file. */
  app.get("/api/research-files/items", async (req) => listExportable(userIdOf(req)));

  app.post("/api/research-files/export", async (req, reply) => {
    const body = isRecord(req.body) ? req.body : {};
    let select: "all" | ExportSelection;
    if (body.select === "all") select = "all";
    else if (isRecord(body.select)) {
      const s = body.select;
      select = { pineScripts: list(s.pineScripts), configs: list(s.configs), backtests: list(s.backtests),
        searches: list(s.searches), imported: list(s.imported), stress: list(s.stress), recipes: list(s.recipes) };
    } else return reply.code(400).send({ error: "Choose what to export (select), or export everything (select: \"all\")." });
    try {
      const { document, notes } = await buildResearchExport({
        userId: userIdOf(req), select, includeOutput: body.includeOutput === true, label: body.label });
      reply.header("content-disposition", `attachment; filename="research-${document.exportedAt.replace(/[:.]/g, "-")}.json"`);
      if (notes.length > 0) reply.header("x-research-file-notes", encodeURIComponent(notes.join(" · ").slice(0, 1000)));
      return document;
    } catch (error) {
      return refuse(reply, error);
    }
  });

  app.post("/api/research-files/preview", { bodyLimit: MAX_FILE_BYTES }, async (req, reply) => {
    const client = await connect();
    try {
      return await previewResearchFile(client, req.body, userIdOf(req));
    } catch (error) {
      return refuse(reply, error);
    } finally {
      client.release();
    }
  });

  app.post("/api/research-files/adopt", { bodyLimit: MAX_FILE_BYTES + 64 * 1024 }, async (req, reply) => {
    let parsed: ReturnType<typeof parseAdoptRequest>;
    try {
      parsed = parseAdoptRequest(req.body);
    } catch (error) {
      return refuse(reply, error);
    }
    try {
      // The function takes its connection only after compiling the scripts it will adopt (review L2).
      return await adoptResearchFile({
        document: parsed.document, userId: userIdOf(req), request: parsed.request, pineKind: kindOf, connect });
    } catch (error) {
      return refuse(reply, error);
    }
  });

  /** Results this account adopted: the source's figures, never reproduced here. */
  app.get("/api/research-files/imported", async (req) => ({ results: await listImportedResults(userIdOf(req)) }));

  /**
   * SHARE-02 "Reproduce here": after the account itself started an ordinary
   * backtest from an imported result's settings (`POST /api/backtests`, the
   * explicit click), link that own run to it. Both must be the caller's own.
   */
  app.post("/api/research-files/imported/:id/reproduction", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = isRecord(req.body) ? req.body : {};
    if (typeof body.backtestId !== "string") return reply.code(400).send({ error: "Name your backtest that reproduces this result." });
    if (!(await linkReproduction(userIdOf(req), id, body.backtestId))) return reply.code(404).send({ error: "imported result or backtest not found" });
    return { linked: true };
  });

  app.delete("/api/research-files/imported/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await deleteImportedResult(userIdOf(req), id))) return reply.code(404).send({ error: "imported result not found" });
    return reply.code(204).send();
  });
}
