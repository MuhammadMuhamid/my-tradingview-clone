/**
 * OWNER17:CMP-06 — the account's own computers.
 *
 * Signed-in account (browser session):
 *   POST   /api/compute/devices      enrol a computer: a fresh confirmation (as for an AI
 *                                    connection), then a token shown ONCE; only its sha256
 *                                    is kept. Its only ability is `compute:device`.
 *   GET    /api/compute/devices      the account's computers: last seen, online, engine check,
 *                                    runner version, its latest CPU/RAM sample, what each runs
 *   DELETE /api/compute/devices/:id  disconnect: the token stops working on the next
 *                                    request, and what it was running goes back to the queue
 *
 * The computer (Authorization: Bearer <its token>; outbound only — it opens no port):
 *   POST /api/compute/claim                {engine}                    → {job} | {job: null}
 *   POST /api/compute/jobs/:id/heartbeat   {attemptId, stage?}         → {ok} | 409 {stop}
 *   POST /api/compute/jobs/:id/result      {attemptId, inputSha256, outcome} → accepted / duplicate / 409
 *   POST /api/compute/jobs/:id/release     {attemptId, reason?}        → {released} (CMP-08: stopping;
 *                                                                        CMP-11: reason "input_unreadable")
 *
 * OWNER17:D1 — a recipe run on the computer's own Research service (`compute/recipeJobs.ts`):
 *   POST /api/compute/claim                {engine, recipes: true, recipeCatalog?} → {recipe} | {recipe: null}
 *   POST /api/compute/recipes/:id/heartbeat {attemptId, progress?}     → {ok} | 409 {stop}
 *   POST /api/compute/recipes/:id/result   {attemptId, requestSha256, outcome, engine} → accepted / duplicate / 409
 *   POST /api/compute/recipes/:id/release  {attemptId}                 → {released} (its runner is stopping)
 *
 * OWNER17:CMP-11: a claim may name `inputCache: {held: [sha256…]}` (the market
 * data columns the computer already holds, `compute/inputCache.ts`); the job
 * then comes as `inputParts` with references for those columns of ITS OWN
 * input. A claim with `take: false` (the computer's memory pressure is
 * critical) records its report and is answered `{job: null}`.
 *
 * CMP-08: the claim and heartbeat bodies may carry `report: {sample, runner}`,
 * this computer's own small measured sample; it is stored bounded
 * (`compute/telemetry.ts`: one row per computer, at most every 15 s).
 *
 * The token gate (`security/aiTokens.ts`) admits a computer to exactly these
 * routes and nothing else — not even the "who am I" routes any other
 * connection may reach (review L3); these routes admit nothing but a computer.
 * The account a computer works for is its token's account: it is never read
 * from a body, and another account's job is "not found".
 *
 * One mechanism for every account: no administrator branch here.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../../config";
import * as aiTokens from "../../repositories/aiTokens";
import * as users from "../../repositories/users";
import { query } from "../../db/pool";
import { userIdOf } from "../../security/requestUser";
import { Refusal, resolveStepUp } from "../../security/stepUp";
import {
  AI_TOKEN_TTL_MS, COMPUTE_DEVICE_SCOPE, MAX_COMPUTE_DEVICES, hashAiToken, isComputeDevice, newAiToken,
} from "../../security/aiTokens";
import { listComputers, recordEngineCheck, recordReport } from "../../compute/telemetry";
import { cleanName } from "./aiConnections";
import { engineLabel } from "../../compute/wire";
import { pineEngineFingerprint } from "../../pine/pineIdentity";
import {
  CLAIMS_PER_ACCOUNT, ENGINE_MISMATCH, beatForDevice, claimAbility, claimForDevice, engineMatches, pineEngineMatches, releaseDeviceRuns, releaseForDevice,
  sentJob, serverEngine, submitForDevice,
  type Device, type DeviceReport,
} from "../../compute/deviceJobs";
import { computeExecution } from "../../compute/executionMode";
import {
  RECIPE_RESULT_BODY_LIMIT, beatRecipeForDevice, claimRecipeForDevice, recordRecipeCatalog, releaseDeviceRecipes,
  releaseRecipeForDevice, submitRecipeForDevice, type RecipeReport,
} from "../../compute/recipeJobs";

const RECIPE_RUN_ID = /^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
/** A result carries the trades and the (downsampled) equity curve; generous, but bounded. */
export const RESULT_BODY_LIMIT = 64 * 1024 * 1024;

/** OWNER17:CMP-08: computers have their own per-account cap, apart from AI connections. */
const TOO_MANY_COMPUTERS = `You already have ${MAX_COMPUTE_DEVICES} working computers connected. Disconnect one first.`;

/** A computer's report must never cost it its claim or its lease: a failure to store one is logged only. */
async function storeReport(deviceId: string, raw: unknown, log: FastifyRequest["log"]): Promise<void> {
  if (raw === undefined) return;
  try { await recordReport(deviceId, raw); } catch (e) { log.warn({ deviceId, err: (e as Error).message }, "computer report not stored"); }
}

const NEEDS_CONFIRMATION = "Connecting a computer needs a fresh confirmation, and this account has no password or "
  + "two-factor to confirm with. Turn on two-factor sign-in in Profile, then connect the computer with your authenticator code.";

/** The computer making this request, or a refusal sent. */
function deviceOf(req: FastifyRequest, reply: FastifyReply): Device | null {
  const token = req.aiToken;
  if (!token || !isComputeDevice(token.scopes) || !req.user) {
    reply.code(403).send({ code: "not_a_computer", error: "Only a connected computer may use this." });
    return null;
  }
  return { id: token.tokenId, userId: req.user.id, name: token.name, sessionVersion: req.user.sessionVersion };
}

export async function computeRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/compute/devices", async (req, reply) => {
    if (req.aiToken) return reply.code(403).send({ error: "A connection cannot connect a computer." });
    const id = userIdOf(req);
    const name = cleanName((req.body as { name?: unknown } | null)?.name);
    if (!name) return reply.code(400).send({ code: "invalid_name", error: "Give the computer a name of up to 60 characters." });
    const account = await users.getUser(id);
    if (!account) return reply.code(401).send({ error: "not authenticated" });
    if (await aiTokens.countActiveTokens(id, true) >= MAX_COMPUTE_DEVICES) {
      return reply.code(409).send({ code: "too_many_computers", error: TOO_MANY_COMPUTERS });
    }
    if (config.authEnabled) {
      try {
        await resolveStepUp(req, reply, account, { tier: "fresh", allowsPassword: true, requireAdmin: false });
      } catch (error) {
        if (error instanceof Refusal) {
          const message = error.code === "step_up_unavailable" ? NEEDS_CONFIRMATION : error.message;
          return reply.code(error.status).send({ code: error.code, error: message, ...error.extra });
        }
        throw error;
      }
    }
    const token = newAiToken();
    const created = await aiTokens.createToken(id, {
      name, tokenHash: hashAiToken(token), scopes: [COMPUTE_DEVICE_SCOPE], ttlMs: AI_TOKEN_TTL_MS, maxActive: MAX_COMPUTE_DEVICES,
    });
    if (created === "full") return reply.code(409).send({ code: "too_many_computers", error: TOO_MANY_COMPUTERS });
    if (!created) return reply.code(401).send({ error: "not authenticated" });
    req.log.info({ userId: id, deviceId: created.id }, "computer connected");
    return reply.code(201).send({
      device: { id: created.id, name: created.name, createdAt: created.createdAt, expiresAt: created.expiresAt },
      token,
      run: "Save the key in a file only you can read (chmod 600), then on that computer, from platform/backend: "
        + "TRADING_SCENE_URL=<this site> TRADING_SCENE_DEVICE_TOKEN_FILE=<the file> npm run compute-device",
    });
  });

  app.get("/api/compute/devices", async (req) => {
    const id = userIdOf(req);
    const devices = await listComputers(id);
    // What each is doing: runs it holds now, and results it computed that were stored.
    const { rows } = await query<{ device: string; running: number; finished: number; last_finished: Date | null }>(
      `SELECT compute_device_id AS device,
              count(*) FILTER (WHERE status = 'running' AND compute_attempt_id IS NOT NULL)::int AS running,
              count(*) FILTER (WHERE status = 'done')::int AS finished,
              max(finished_at) FILTER (WHERE status = 'done') AS last_finished
         FROM backtests WHERE compute_device_id = ANY($1::uuid[])
        GROUP BY compute_device_id`, [devices.map((d) => d.id)]);
    const work = new Map(rows.map((r) => [r.device, r]));
    return {
      mode: computeExecution(),
      limit: MAX_COMPUTE_DEVICES,
      // R25: the engine a computer must run, as its own log prints it at start (`engineLabel`).
      engine: engineLabel({ code: serverEngine().identity.code, pine: pineEngineFingerprint() }),
      devices: devices.map((d) => ({ ...d, running: work.get(d.id)?.running ?? 0, finished: work.get(d.id)?.finished ?? 0,
        lastFinishedAt: work.get(d.id)?.last_finished?.toISOString() ?? null })),
    };
  });

  app.delete("/api/compute/devices/:id", async (req, reply) => {
    if (req.aiToken) return reply.code(403).send({ error: "A connection cannot disconnect a computer." });
    const { id } = req.params as { id: string };
    const owner = userIdOf(req);
    const mine = UUID.test(id) && (await aiTokens.listTokens(owner)).some((t) => t.id === id && isComputeDevice(t.scopes));
    if (!mine || !await aiTokens.revokeToken(owner, id)) return reply.code(404).send({ error: "computer not found" });
    const released = await releaseDeviceRuns(id);
    // OWNER17:D1: the recipes it held wait for another of the account's computers.
    const recipes = await releaseDeviceRecipes(id);
    req.log.info({ userId: owner, deviceId: id, released: released.length, recipes: recipes.length }, "computer disconnected");
    return { ok: true, released: released.length + recipes.length };
  });

  app.post("/api/compute/claim", async (req, reply) => {
    const device = deviceOf(req, reply);
    if (!device) return reply;
    const body = (req.body ?? {}) as {
      engine?: unknown; report?: unknown; inputCache?: unknown; take?: unknown; recipes?: unknown; recipeCatalog?: unknown;
    };
    await storeReport(device.id, body.report, req.log);
    const match = engineMatches(body.engine);
    // CMP-08: the account's Computers list says when a computer is refused for its engine.
    // R25: and whether it may take Pine search settings (the list says "native runs only" when not).
    try { await recordEngineCheck(device.id, match, pineEngineMatches(body.engine)); } catch (e) { req.log.warn({ err: (e as Error).message }, "engine check not stored"); }
    if (!match) return reply.code(409).send({ code: "engine_mismatch", error: ENGINE_MISMATCH });
    /*
     * OWNER17:D1: a computer whose own Research service answers asks for recipe
     * runs on their own lane (`recipes: true`), naming what that service offers
     * (`recipeCatalog`, sent when it changed). Only recipes; never a backtest here.
     */
    if (body.recipes === true) {
      if (body.recipeCatalog !== undefined) {
        try { await recordRecipeCatalog(device.id, body.recipeCatalog); } catch (e) { req.log.warn({ err: (e as Error).message }, "recipe catalog not stored"); }
      }
      if (body.take === false) return { recipe: null };
      return { recipe: await claimRecipeForDevice(device, req.log) };
    }
    // CMP-11: the computer is only reporting in (its memory pressure is critical): nothing is handed over.
    if (body.take === false) return { job: null };
    // CMP-10: Pine search settings only to a computer on this server's Pine engine; sizes within its own report.
    const ability = claimAbility(body);
    const job = await claimForDevice(device, req.log, ability);
    // Review M3: this account already has the most claims being prepared at once; the computer asks again.
    if (job === "busy") {
      return reply.code(429).header("retry-after", "2").send({ code: "claims_busy",
        error: `This account already has ${CLAIMS_PER_ACCOUNT} runs being prepared for its computers; ask again shortly.` });
    }
    // CMP-10 review F2: this server is reading as much history for computers as it holds at once.
    if (job === "server_busy") {
      return reply.code(429).header("retry-after", "5").send({ code: "server_busy",
        error: "This site is already preparing as much price history for computers as it can hold at once; ask again shortly." });
    }
    // CMP-11: a job with parts goes as its parts (the columns the computer holds are left out).
    // R25: say when this computer's Pine engine differs, so it can tell its owner it takes native runs only.
    // R26-D5: and which Node major the site runs — not part of the engine fingerprint, so the computer can warn its owner.
    return { job: job ? sentJob(job) : null, pineEngine: ability.pine, siteNode: process.versions.node.split(".")[0] };
  });

  app.post("/api/compute/jobs/:id/heartbeat", async (req, reply) => {
    const device = deviceOf(req, reply);
    if (!device) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { attemptId?: unknown; stage?: unknown; report?: unknown };
    if (!UUID.test(id) || typeof body.attemptId !== "string" || !UUID.test(body.attemptId)) {
      return reply.code(400).send({ error: "job id and attemptId are required" });
    }
    await storeReport(device.id, body.report, req.log);
    const stage = typeof body.stage === "string" ? body.stage.replace(/[^\w .:/()-]/g, " ").slice(0, 80) : null;
    const beat = await beatForDevice(device, id, body.attemptId, stage);
    if (beat === "not_found") return reply.code(404).send({ error: "job not found" });
    if (!beat.ok) return reply.code(409).send({ stop: beat.stop });
    return { ok: true };
  });

  app.post("/api/compute/jobs/:id/result", { bodyLimit: RESULT_BODY_LIMIT }, async (req, reply) => {
    const device = deviceOf(req, reply);
    if (!device) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { attemptId?: unknown; inputSha256?: unknown; outcome?: unknown; engine?: unknown; node?: unknown };
    const outcome = body.outcome as Partial<DeviceReport> | undefined;
    // Review L2: a result names the engine that computed it (the computer's own statement).
    const report: DeviceReport | null = outcome?.kind === "ok" && typeof outcome.result === "string"
      && body.engine && typeof body.engine === "object"
      ? { kind: "ok", result: outcome.result, engine: body.engine, node: typeof body.node === "string" ? body.node.slice(0, 3) : null }
      : outcome?.kind === "error"
        ? { kind: "error", message: String((outcome as { message?: unknown }).message ?? ""),
          engineChanged: (outcome as { engineChanged?: unknown }).engineChanged === true }
        : null;
    if (!UUID.test(id) || typeof body.attemptId !== "string" || !UUID.test(body.attemptId)
      || typeof body.inputSha256 !== "string" || !SHA256.test(body.inputSha256) || !report) {
      return reply.code(400).send({ error: "job id, attemptId, inputSha256, outcome and (for a result) engine are required" });
    }
    const result = await submitForDevice(device, id, body.attemptId, body.inputSha256, report, req.log);
    if (result.outcome === "not_found") return reply.code(404).send({ error: "job not found" });
    if (result.outcome === "revoked") {
      return reply.code(401).header("www-authenticate", 'Bearer error="invalid_token"').send({ code: "connection_invalid",
        error: "This computer was disconnected from the account (or its key expired) before its result was stored. Nothing was saved." });
    }
    if (result.outcome === "refused") return reply.code(409).send(result);
    return result;
  });

  app.post("/api/compute/jobs/:id/release", async (req, reply) => {
    const device = deviceOf(req, reply);
    if (!device) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { attemptId?: unknown; reason?: unknown };
    if (!UUID.test(id) || typeof body.attemptId !== "string" || !UUID.test(body.attemptId)) {
      return reply.code(400).send({ error: "job id and attemptId are required" });
    }
    const why = body.reason === "input_unreadable" ? "input_unreadable" : "stopping";
    const released = await releaseForDevice(device, id, body.attemptId, why);
    if (released === "not_found") return reply.code(404).send({ error: "job not found" });
    if (released.released) {
      req.log.info({ backtestId: id, deviceId: device.id, why },
        why === "stopping" ? "computer stopping: run handed back" : "run handed back: its input could not be rebuilt on the computer");
    }
    return released;
  });
  // ── OWNER17:D1: a recipe run on the computer's own Research service ─────────
  app.post("/api/compute/recipes/:id/heartbeat", async (req, reply) => {
    const device = deviceOf(req, reply);
    if (!device) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { attemptId?: unknown; progress?: unknown; report?: unknown };
    if (!RECIPE_RUN_ID.test(id) || typeof body.attemptId !== "string" || !UUID.test(body.attemptId)) {
      return reply.code(400).send({ error: "run id and attemptId are required" });
    }
    await storeReport(device.id, body.report, req.log);
    const beat = await beatRecipeForDevice(device, id, body.attemptId, body.progress);
    if (beat === "not_found") return reply.code(404).send({ error: "run not found" });
    if (!beat.ok) return reply.code(409).send({ stop: beat.stop });
    return { ok: true };
  });

  app.post("/api/compute/recipes/:id/result", { bodyLimit: RECIPE_RESULT_BODY_LIMIT }, async (req, reply) => {
    const device = deviceOf(req, reply);
    if (!device) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { attemptId?: unknown; requestSha256?: unknown; outcome?: unknown; engine?: unknown; node?: unknown };
    const o = body.outcome as Record<string, unknown> | undefined;
    const report: RecipeReport | null = o?.kind === "ok" && typeof o.state === "string" && body.engine && typeof body.engine === "object"
      ? { kind: "ok", state: o.state, files: o.files, totalFiles: o.totalFiles, previews: o.previews, research: o.research, engine: body.engine,
        node: typeof body.node === "string" ? body.node.slice(0, 3) : null }
      : o?.kind === "error"
        ? { kind: "error", message: String(o.message ?? ""), engineChanged: o.engineChanged === true }
        : null;
    if (!RECIPE_RUN_ID.test(id) || typeof body.attemptId !== "string" || !UUID.test(body.attemptId)
      || typeof body.requestSha256 !== "string" || !SHA256.test(body.requestSha256) || !report) {
      return reply.code(400).send({ error: "run id, attemptId, requestSha256, outcome and (for results) engine are required" });
    }
    const result = await submitRecipeForDevice(device, id, body.attemptId, body.requestSha256, report, req.log);
    if (result.outcome === "not_found") return reply.code(404).send({ error: "run not found" });
    if (result.outcome === "revoked") {
      return reply.code(401).header("www-authenticate", 'Bearer error="invalid_token"').send({ code: "connection_invalid",
        error: "This computer was disconnected from the account (or its key expired) before its results were stored. Nothing was kept." });
    }
    if (result.outcome === "refused") return reply.code(409).send(result);
    return result;
  });

  app.post("/api/compute/recipes/:id/release", async (req, reply) => {
    const device = deviceOf(req, reply);
    if (!device) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { attemptId?: unknown };
    if (!RECIPE_RUN_ID.test(id) || typeof body.attemptId !== "string" || !UUID.test(body.attemptId)) {
      return reply.code(400).send({ error: "run id and attemptId are required" });
    }
    const released = await releaseRecipeForDevice(device, id, body.attemptId);
    if (released === "not_found") return reply.code(404).send({ error: "run not found" });
    return released;
  });
}
