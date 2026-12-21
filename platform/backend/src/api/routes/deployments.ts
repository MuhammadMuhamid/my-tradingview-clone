import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as deploymentRepo from "../../repositories/deployments";
import * as alertRepo from "../../repositories/alerts";
import * as strategyRepo from "../../repositories/strategies";
import * as symbolRepo from "../../repositories/symbols";
import { isInterval } from "../../types/market";
import { calendarRefusal } from "../../data/resolution";
import { deliversLiveOrders, type DeliveryMode, type DeploymentRow } from "../../types/deployments";
import type { StrategyParams } from "../../types/strategy";
import {
  AUTOMATION_STRATEGY_KEYS, StrategyNotAutomatableError, canAutomate, type LiveRunner,
} from "../../engine/liveRunner";
import { Refusal, resolveStepUp, type StepUpProof } from "../../security/stepUp";
import { userIdOf } from "../../security/requestUser";
import * as users from "../../repositories/users";
import { appendAdminAudit } from "../../repositories/adminAudit";
import { pool } from "../../db/pool";
import type { PoolClient } from "pg";
import {
  buildPayload, deliver, validateWebhookUrl, withShariahEvidence, type SignalContext,
} from "../../alerts/dispatcher";
import { validateDeploymentPatch, type DeploymentPatchInput } from "../deploymentPatch";
import { config as appConfig } from "../../config";
import * as liveSafety from "../../repositories/liveSafety";
import * as paperRepo from "../../repositories/paperFills";
import { PAPER_COMMISSION_PCT, summarisePaper } from "../../engine/paperBroker";
import {
  evaluateShariahGate, ShariahExposureBlockedError, signableContext, type ShariahGateDeps, type ShariahGateDecision,
} from "../../shariah/gate";
import {
  assertReceiverMayTakeExposure, ATTESTATION_STATEMENT, ATTESTATION_STATEMENT_VERSION, readAttestation,
  receiverKind, recordAttestation, revokeAttestation, UNREADABLE_GATE_CONTEXT, type AttestationReader,
} from "../../shariah/automationAttestation";

const DELIVERY_MODES: DeliveryMode[] = ["3commas", "custom", "off", "paper"];

/**
 * X-03: starting an automation that sends real orders is confirmed like a
 * manual BUY — grant tier (a recent authenticator code suffices), two-factor
 * only. Injected in tests; the real one refuses everything while
 * AUTH_ENABLED is false. Pausing and deleting never ask.
 */
export type ActivationStepUp = (req: FastifyRequest, reply: FastifyReply) => Promise<StepUpProof>;

const realStepUp: ActivationStepUp = async (req, reply) => {
  const account = await users.getUser(userIdOf(req));
  if (!account) throw new Refusal(401, "not_authenticated", "not authenticated");
  return resolveStepUp(req, reply, account, { tier: "grant" });
};

/**
 * OWNER17 SH-01 B1 (review #2): every deployment created before accounts owned
 * Shariah decisions belonged to the installation owner — the built-in
 * administrator that migration 050 assigned all prior rows to, or the
 * configured owner account. Only that account may claim or act for one.
 */
const isLegacyOwner = (userId: string): Promise<boolean> => users.isInstallationOwner(userId);

/**
 * Review #4: only the deployment's owner may change it or fire its test signal
 * (an ownerless one: only the legacy owner). Another administrator would
 * otherwise trade under that owner's Shariah decisions.
 */
async function mayActFor(req: FastifyRequest, dep: Pick<DeploymentRow, "ownerUserId" | "ownerDeletedAt">): Promise<boolean> {
  const me = userIdOf(req);
  return deploymentRepo.deploymentVisibleTo(dep, me, !dep.ownerUserId && await isLegacyOwner(me));
}

const NOT_YOURS = "This automation belongs to another account, so only that account can change it or send its test signal.";

/** X-01: the typed refusal for a strategy the live runner cannot run. */
const notAutomatable = (reply: FastifyReply, key: string | null) => {
  const error = new StrategyNotAutomatableError(key);
  return reply.code(error.status).send({ code: error.code, error: error.message });
};
const deploymentChanged = (reply: FastifyReply) => reply.code(409).send({
  code: "deployment_changed",
  error: "This automation changed. Review its current settings and acknowledge them before trying again.",
});
const publicDeployment = <T extends { secret: string | null; botUuid: string | null }>(d: T) => ({
  ...d,
  secret: d.secret ? "[CONFIGURED]" : null,
  botUuid: d.botUuid ? "[CONFIGURED]" : null,
});

export function deploymentRoutes(
  getRunner: () => LiveRunner,
  deps: {
    shariah?: ShariahGateDeps;
    /** Injected so the halt refusal is provable without a database. */
    riskLimits?: () => Promise<{ tradingHalted: boolean; haltedReason: string | null;
      entriesPaused?: boolean; entriesPausedReason?: string | null }>;
    /**
     * Injected for the same reason: a test that proves a SELL gets PAST the
     * halt has to let the request continue, and continuing means a real query
     * whose connection another test file's teardown can close underneath it.
     */
    getDeployment?: (id: string) => Promise<DeploymentRow | null>;
    /** X-03: the step-up check for activating a live-delivery automation. */
    stepUp?: ActivationStepUp;
    /** R21 item 8: the automation's own account's switches (injected for the same reason). */
    accountControls?: (account: string) => Promise<{ halted: boolean; haltedReason: string | null;
      entriesPaused: boolean; entriesPausedReason: string | null }>;
    /** R26 M-1: the receiver attestation read (injected for the same reason). */
    attestation?: AttestationReader;
  } = {}
) {
  return async function (app: FastifyInstance): Promise<void> {
    const runner = { deactivate: (id: string) => getRunner().deactivate(id) };
    const readRiskLimits = deps.riskLimits ?? liveSafety.getRiskLimits;
    const readDeployment = deps.getDeployment ?? deploymentRepo.getDeployment;
    const stepUp = deps.stepUp ?? realStepUp;
    const readAccountControls = deps.accountControls ?? liveSafety.getAccountAutomationControls;

    /** X-01: the strategies an automation may use — the live runner's own list. */
    app.get("/api/deployments/automatable-strategies", async () => ({ keys: [...AUTOMATION_STRATEGY_KEYS] }));

    app.post("/api/deployments", async (req, reply) => {
      const body = req.body as {
        strategyKey?: string;
        configId?: string;
        symbol?: string;
        timeframe?: string;
        params?: StrategyParams;
        delivery?: string;
        webhookUrl?: string;
        secret?: string;
        botUuid?: string;
        buyQuoteQty?: number;
      };
      if (!body?.strategyKey) return reply.code(400).send({ error: "strategyKey is required" });
      const strategy = await strategyRepo.getStrategyByKey(body.strategyKey);
      if (!strategy) return reply.code(404).send({ error: "strategy not found" });
      // X-01: a research-only strategy can be backtested, never automated.
      if (!canAutomate(strategy.key)) return notAutomatable(reply, strategy.key);

      let baseParams: StrategyParams = {};
      let symbol = body.symbol?.toUpperCase();
      let timeframe = body.timeframe;
      if (body.configId) {
        const config = await strategyRepo.getConfig(body.configId, userIdOf(req));
        if (!config) return reply.code(404).send({ error: "config not found" });
        baseParams = config.params;
        symbol = symbol ?? config.symbol ?? undefined;
        timeframe = timeframe ?? config.timeframe;
      }
      if (!symbol) return reply.code(400).send({ error: "symbol is required" });
      if (!(await symbolRepo.getSymbol(symbol))) {
        return reply.code(404).send({ error: `unknown symbol: ${symbol}` });
      }
      if (!timeframe || !isInterval(timeframe)) {
        return reply.code(400).send({ error: calendarRefusal(timeframe, "automations") ?? `invalid timeframe: ${timeframe}` });
      }
      const delivery = (body.delivery ?? "custom") as DeliveryMode;
      if (!DELIVERY_MODES.includes(delivery)) {
        return reply.code(400).send({ error: `delivery must be one of ${DELIVERY_MODES.join(", ")}` });
      }
      if (delivery === "custom" && !body.webhookUrl) {
        return reply.code(400).send({ error: "custom delivery requires webhookUrl" });
      }
      if (body.webhookUrl) {
        try { body.webhookUrl = validateWebhookUrl(body.webhookUrl); }
        catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
      }
      // A secret is a credential for an outbound call. `off` and `paper` make
      // no outbound call, so requiring one would mean holding a credential for
      // a deployment that cannot use it.
      if (deliversLiveOrders(delivery) && (!body.secret || body.secret.length < 32)) {
        return reply.code(400).send({ error: "a webhook secret of at least 32 characters is required" });
      }
      // Paper needs an order size for the same reason a live deployment does:
      // a simulated fill of an unstated size is not a simulation of anything.
      if (delivery === "paper" && (!Number.isFinite(body.buyQuoteQty) || (body.buyQuoteQty ?? 0) <= 0)) {
        return reply.code(400).send({ error: "paper delivery requires buyQuoteQty, the size to simulate" });
      }
      if (delivery === "custom" && (!Number.isFinite(body.buyQuoteQty) || (body.buyQuoteQty ?? 0) <= 0 || (body.buyQuoteQty ?? 0) > 10_000)) {
        return reply.code(400).send({ error: "buyQuoteQty must be greater than 0 and at most 10000" });
      }
      if (delivery === "3commas" && !body.botUuid) {
        return reply.code(400).send({ error: "3commas delivery requires botUuid" });
      }

      const created = await deploymentRepo.createDeployment({
        strategyId: strategy.id,
        configId: body.configId,
        symbol,
        timeframe,
        params: { ...baseParams, ...(body.params ?? {}) },
        delivery,
        webhookUrl: body.webhookUrl,
        secret: body.secret,
        botUuid: body.botUuid,
        buyQuoteQty: body.buyQuoteQty,
        ownerUserId: userIdOf(req),
      });
      return reply.code(201).send(publicDeployment(created));
    });

    /*
     * OWNER17 SH-01 B1: a deployment created before accounts owned Shariah
     * decisions has no owner, so it trades under no account's decisions and
     * the strictest Mode on the installation (BUY refused whenever anyone
     * enforces). Claiming it is deliberate, only ever takes an ownerless
     * deployment, only by the installation owner it belonged to, and is audited.
     */
    /* The ownership change and its audit row commit together, or neither does. */
    const inTransaction = async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    const claimOne = async (req: FastifyRequest, id: string, client: PoolClient): Promise<boolean> => {
      const me = userIdOf(req);
      if (!(await deploymentRepo.claimDeployment(id, me, client))) return false;
      await appendAdminAudit(me, "deployment.claim", `deployment:${id}`, { previousOwner: null }, client);
      return true;
    };
    const ONLY_OWNER = "Only the installation owner can claim an automation created before accounts owned their Shariah decisions.";

    app.post("/api/deployments/:id/claim", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep) return reply.code(404).send({ error: "deployment not found" });
      if (dep.ownerUserId) {
        return reply.code(409).send({ error: dep.ownerUserId === userIdOf(req)
          ? "This automation is already yours." : "This automation already belongs to another account." });
      }
      if (!(await isLegacyOwner(userIdOf(req)))) return reply.code(403).send({ error: ONLY_OWNER });
      if (!(await inTransaction((client) => claimOne(req, id, client)))) {
        return reply.code(409).send({ error: "This automation was claimed a moment ago. Reload to see its owner." });
      }
      return publicDeployment((await deploymentRepo.getDeployment(id))!);
    });

    /** Claim every ownerless automation at once (the owner's upgrade step), each one audited. */
    app.post("/api/deployments/claim-legacy", async (req, reply) => {
      if (!(await isLegacyOwner(userIdOf(req)))) return reply.code(403).send({ error: ONLY_OWNER });
      const claimed = await inTransaction(async (client) => {
        const ids: string[] = [];
        for (const dep of await deploymentRepo.listDeployments()) {
          if (!dep.ownerUserId && await claimOne(req, dep.id, client)) ids.push(dep.id);
        }
        return ids;
      });
      return { claimed };
    });

    // OWNER17 ACCT-C: each account lists and opens only its own automations.
    app.get("/api/deployments", async (req) => {
      const me = userIdOf(req);
      const ownsLegacy = await isLegacyOwner(me);
      return (await deploymentRepo.listDeployments())
        .filter((dep) => deploymentRepo.deploymentVisibleTo(dep, me, ownsLegacy)).map(publicDeployment);
    });

    app.get("/api/deployments/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      return publicDeployment(dep);
    });

    /**
     * Edit an alert's delivery settings (TradingView "edit alert"): buy
     * amount, webhook URL, secret, bot UUID, delivery mode. Strategy identity
     * (symbol/timeframe/params) is not editable — recreate the alert instead.
     * Takes effect on the next confirmed bar; no pause needed.
     */
    app.patch("/api/deployments/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep) return reply.code(404).send({ error: "deployment not found" });
      if (!(await mayActFor(req, dep))) return reply.code(403).send({ error: NOT_YOURS });
      const input = (req.body ?? {}) as DeploymentPatchInput;
      // X-03: turning a RUNNING simulation into real orders would start live
      // trading without the activation's acknowledgement and step-up. Pause,
      // edit, then activate (which asks).
      if (dep.status === "active" && !deliversLiveOrders(dep.delivery)
        && DELIVERY_MODES.includes(input.delivery as DeliveryMode) && deliversLiveOrders(input.delivery as DeliveryMode)) {
        return reply.code(409).send({ code: "pause_before_live_delivery",
          error: "Pause this automation before switching it to real orders, then activate it again." });
      }
      const result = validateDeploymentPatch(dep, input);
      if (!result.ok) return reply.code(400).send({ error: result.error });
      // A deployment linked to a Bot carries that Bot's webhook secret (copied in
      // server-side). Pointing it somewhere else would send the secret there, so
      // the destination may change only together with that destination's own
      // secret, which also unlinks it (final review A3).
      const moves = (result.patch.delivery !== undefined && result.patch.delivery !== dep.delivery)
        || (result.patch.webhookUrl !== undefined && result.patch.webhookUrl !== dep.webhookUrl);
      if (dep.botId && moves && result.patch.secret === undefined) {
        return reply.code(409).send({ code: "deployment_linked_to_bot",
          error: "This deployment carries a Bot's webhook secret. Enter the new destination's own secret to change where it sends (that unlinks it from the Bot)." });
      }
      const updated = await deploymentRepo.updateDeployment(id, result.patch, dep.revision);
      return updated ? publicDeployment(updated) : reply.code(409).send({
        code: "deployment_changed", error: "This automation changed while you were editing it. Reopen it before saving again.",
      });
    });

    app.post("/api/deployments/:id/activate", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      // X-01: refused before any credential is asked, so a code is never spent
      // on a command that cannot run.
      const strategy = await strategyRepo.getStrategyById(dep.strategyId);
      if (!canAutomate(strategy?.key)) return notAutomatable(reply, strategy?.key ?? null);
      const { acknowledgedRevision } = (req.body ?? {}) as { acknowledgedRevision?: unknown };
      if (typeof acknowledgedRevision !== "string" || acknowledgedRevision.length === 0) {
        return reply.code(400).send({ code: "activation_acknowledgement_required",
          error: "Review and acknowledge the current automation settings before starting it." });
      }
      if (acknowledgedRevision !== dep.revision || dep.status === "active") return deploymentChanged(reply);
      try {
        // Step-up and runner loading are both tied to the acknowledged snapshot.
        if (deliversLiveOrders(dep.delivery)) await stepUp(req, reply);
        const updated = await getRunner().activate(dep);
        return updated ? publicDeployment(updated) : deploymentChanged(reply);
      } catch (error) {
        if (error instanceof Refusal) {
          return reply.code(error.status).send({ code: error.code, error: error.message, ...error.extra });
        }
        if (error instanceof StrategyNotAutomatableError) return notAutomatable(reply, error.strategyKey);
        throw error;
      }
    });

    app.post("/api/deployments/:id/pause", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      await runner.deactivate(id);
      const updated = await deploymentRepo.getDeployment(id);
      return updated ? publicDeployment(updated) : null;
    });

    app.delete("/api/deployments/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      await runner.deactivate(id);
      const deleted = await deploymentRepo.deleteDeployment(id);
      if (!deleted) return reply.code(404).send({ error: "deployment not found" });
      return reply.code(204).send();
    });

    /*
     * R26 M-1: the owning account's attestation that a third-party/custom
     * receiver trades Spot only, this pair only, no leverage, no short. Read,
     * make (step-up, like starting a live automation) and revoke. Scoped to
     * the deployment's current delivery, pair and receiver: editing any of
     * them makes it stale.
     */
    app.get("/api/deployments/:id/shariah-attestation", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      const read = await readAttestation(dep, users.ADMIN_USER_ID);
      return { receiver: receiverKind(dep), required: receiverKind(dep) === "third_party",
        statementVersion: ATTESTATION_STATEMENT_VERSION, statement: ATTESTATION_STATEMENT,
        current: read.current, staleBecause: read.current ? null : read.staleBecause, attestation: read.latest };
    });

    app.post("/api/deployments/:id/shariah-attestation", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      if (receiverKind(dep) !== "third_party") {
        return reply.code(409).send({ code: "attestation_not_applicable",
          error: "This automation's receiver is not a third party; no attestation is needed." });
      }
      const body = (req.body ?? {}) as { statementVersion?: unknown; confirm?: unknown };
      if (body.confirm !== true || body.statementVersion !== ATTESTATION_STATEMENT_VERSION) {
        return reply.code(400).send({ code: "attestation_confirmation_required",
          error: `Confirm the current statement (${ATTESTATION_STATEMENT_VERSION}) explicitly.` });
      }
      try {
        await stepUp(req, reply);
      } catch (error) {
        if (error instanceof Refusal) {
          return reply.code(error.status).send({ code: error.code, error: error.message, ...error.extra });
        }
        throw error;
      }
      const row = await recordAttestation(dep, users.ADMIN_USER_ID);
      return reply.code(201).send({ current: true, attestation: row });
    });

    app.delete("/api/deployments/:id/shariah-attestation", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      return { revoked: await revokeAttestation(dep.id) };
    });

    app.get("/api/deployments/:id/alerts", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      const q = req.query as { limit?: string };
      return alertRepo.listAlerts({
        deploymentId: id,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    /**
     * Guarded end-to-end webhook test for a PAUSED deployment. This exercises
     * the same payload builder, alert persistence, dedupe and HTTP dispatcher
     * as a real strategy signal without waiting for a market setup.
     *
     * Safety constraints: explicit confirmation phrase, paused deployment,
     * custom delivery only, and a hard $20 ceiling on test buys.
     */
    app.post("/api/deployments/:id/test-signal", async (req, reply) => {
      if (!appConfig.liveTestEnabled) return reply.code(404).send({ error: "not found" });
      const { id } = req.params as { id: string };
      const body = req.body as { action?: "buy" | "sell"; confirmation?: string };
      if (body.confirmation !== "LIVE_TEST") {
        return reply.code(400).send({ error: "confirmation must equal LIVE_TEST" });
      }
      if (body.action !== "buy" && body.action !== "sell") {
        return reply.code(400).send({ error: "action must be buy or sell" });
      }

      /*
       * ── The operator halt reaches this route too ─────────────────────────
       *
       * The comment below has always said this is "a real new-exposure path
       * and is gated like one", and it was gated like one in every way except
       * the halt: `deployments.ts` did not import `liveSafety` at all. So an
       * operator who pressed "Halt all trading" — under copy reading "Halting
       * refuses every emission, entries and exits alike" — could still place a
       * real order from here.
       *
       * That is the same defect `manualHalt.test.ts` documents: the halt
       * stopped the automated deployments and nothing else. The repair went to
       * the manual ticket and this second real-order path was missed.
       *
       * BUY only, for the reason `shariah/gate.ts` states for the whole
       * product — an operator must always be able to get OUT — and BEFORE the
       * deployment is fetched, because a platform that has said it is not
       * trading has no reason to go and read a row in order to say so.
       */
      if (body.action === "buy") {
        const limits = await readRiskLimits();
        if (limits.tradingHalted) {
          return reply.code(409).send({
            error: limits.haltedReason
              ? `trading is halted: ${limits.haltedReason}. Closing an open position is still allowed.`
              : "trading is halted. Closing an open position is still allowed.",
          });
        }
        // OD-3: paused new entries refuse a test BUY too; a test SELL still goes.
        if (limits.entriesPaused === true) {
          return reply.code(409).send({ code: "entries_paused",
            error: limits.entriesPausedReason
              ? `new entries are paused: ${limits.entriesPausedReason}. Selling is still allowed.`
              : "new entries are paused. Selling is still allowed." });
        }
      }
      const dep = await readDeployment(id);
      if (!dep) return reply.code(404).send({ error: "deployment not found" });
      if (!(await mayActFor(req, dep))) return reply.code(403).send({ error: NOT_YOURS });
      // R21 item 8: the automation's own account's halt / pause refuse a test BUY too (a test SELL still goes,
      // as under the Platform halt). An ownerless automation is the installation owner's.
      if (body.action === "buy") {
        const own = await readAccountControls(dep.ownerUserId ?? users.ADMIN_USER_ID);
        if (own.halted || own.entriesPaused) {
          return reply.code(409).send({ code: own.halted ? "account_halted" : "account_entries_paused",
            error: own.halted
              ? `this account's automations are halted${own.haltedReason ? `: ${own.haltedReason}` : ""}. Selling is still allowed.`
              : `this account's new entries are paused${own.entriesPausedReason ? `: ${own.entriesPausedReason}` : ""}. Selling is still allowed.` });
        }
      }
      if (dep.status !== "paused") {
        return reply.code(409).send({ error: "test-signal requires a paused deployment" });
      }
      if (dep.delivery !== "custom" || !dep.webhookUrl) {
        return reply.code(409).send({ error: "test-signal requires custom webhook delivery" });
      }
      if (body.action === "buy" && ((dep.buyQuoteQty ?? 0) <= 0 || (dep.buyQuoteQty ?? 0) > 20)) {
        return reply.code(409).send({ error: "test buy must be greater than 0 and at most 20 USDT" });
      }

      /*
       * This route places a REAL order through the same dispatcher the live
       * runner uses, so it is a real new-exposure path and is gated like one.
       * A $20 ceiling bounds the size of a mistake; it does not make buying a
       * non-ELIGIBLE asset acceptable while Shariah Mode is on.
       */
      let shariah: ShariahGateDecision | undefined;
      let gateUnreadable = false;
      try {
        shariah = await evaluateShariahGate(
          // OWNER17 SH-01 B1: the automation's OWNING account, never the clicker's or a global answer.
          { symbol: dep.symbol, side: body.action === "buy" ? "BUY" : "SELL", userId: dep.ownerUserId ?? null },
          deps.shariah ?? {}
        );
      } catch (error) {
        // The operator's exit does not require a screening decision. Preserve
        // healthy evidence, omit unreadable evidence, and keep BUY fail-closed.
        if (body.action !== "sell") throw error;
        gateUnreadable = true;
        req.log.warn({ err: error }, "test exit proceeds without unavailable Shariah provenance");
      }
      if (shariah && !shariah.allowed) {
        return reply.code(403).send({ error: shariah.reason, shariah: shariah.context });
      }
      // R26 M-1: a test BUY to an unverified receiver under Shariah Mode needs a current attestation,
      // and so does a test SELL while this automation tracks no long (it could open a short there).
      // R26 review R-2: an unreadable gate on a SELL fails closed (Mode taken as ON).
      if (shariah || gateUnreadable) {
        try {
          await assertReceiverMayTakeExposure({ dep, side: body.action === "buy" ? "BUY" : "SELL",
            gateContext: shariah?.context ?? UNREADABLE_GATE_CONTEXT, ownerFallback: users.ADMIN_USER_ID,
            trackedLong: (dep.runtimeState.position ?? "flat") === "long" }, deps.attestation);
        } catch (error) {
          if (error instanceof ShariahExposureBlockedError) {
            return reply.code(403).send({ code: gateUnreadable ? "shariah_unreadable" : "shariah_unattested_receiver",
              error: error.message, shariah: error.context });
          }
          throw error;
        }
      }

      const tickerRes = await fetch(
        // The CONFIGURED origin. `api.binance.com` answers 451 from some
        // regions, which is the entire reason
        // `BINANCE_MARKET_DATA_BASE_URL` exists; every other public
        // market-data read in this service already goes through it.
        `${appConfig.binanceMarketDataBaseUrl}/api/v3/ticker/price?symbol=${encodeURIComponent(dep.symbol)}`
      );
      if (!tickerRes.ok) {
        return reply.code(502).send({ error: `Binance ticker failed (${tickerRes.status})` });
      }
      const ticker = await tickerRes.json() as { price?: string };
      const price = Number(ticker.price);
      if (!Number.isFinite(price) || price <= 0) {
        return reply.code(502).send({ error: "invalid Binance ticker price" });
      }

      const barTime = Date.now();
      const barIndex = Math.floor(barTime / 60_000);
      const estimatedQty = (dep.buyQuoteQty ?? 0) / price;
      const ctx: SignalContext = {
        action: body.action,
        price,
        barTime,
        barIndex,
        marketPosition: body.action === "buy" ? "long" : "flat",
        positionSize: body.action === "buy" ? estimatedQty : 0,
        prevMarketPosition: body.action === "buy" ? "flat" : "long",
        prevPositionSize: body.action === "buy" ? 0 : estimatedQty,
        contracts: estimatedQty,
      };
      // Same reasoning as LiveRunner: the gate above decided, and the decision
      // has to travel with the order so the receiver can apply it too.
      const payload = buildPayload(dep, ctx);
      const signed = shariah ? signableContext(shariah) : null;
      const built = signed ? withShariahEvidence(payload,
        { symbol: dep.symbol, side: body.action, context: signed }) : payload;
      if (built.dedupeKey && await alertRepo.dedupeKeyExists(dep.id, built.dedupeKey)) {
        return reply.code(409).send({ error: "duplicate test signal" });
      }
      const alert = await alertRepo.createAlert({
        deploymentId: dep.id,
        barTime,
        action: body.action,
        marketPosition: ctx.marketPosition,
        positionSize: ctx.positionSize,
        triggerPrice: price,
        reason: "manual-live-test",
        payload: built.payload,
        dedupeKey: built.dedupeKey,
        deliveryStatus: "pending",
      });
      const result = await deliver(built.url, built.payload, { maxAttempts: 1, timeoutMs: 12_000 });
      await alertRepo.markDelivery(alert.id, result);
      return {
        alertId: alert.id,
        action: body.action,
        symbol: dep.symbol,
        quoteOrderQty: body.action === "buy" ? dep.buyQuoteQty : undefined,
        triggerPrice: price,
        dedupeKey: built.dedupeKey,
        delivery: result,
      };
    });

    app.get("/api/alerts", async (req) => {
      const q = req.query as { limit?: string };
      // OWNER17 ACCT-C: only the signals of this account's own automations.
      const me = userIdOf(req);
      const ownsLegacy = await isLegacyOwner(me);
      const mine = (await deploymentRepo.listDeployments())
        .filter((dep) => deploymentRepo.deploymentVisibleTo(dep, me, ownsLegacy)).map((dep) => dep.id);
      return alertRepo.listAlerts({ limit: q.limit !== undefined ? Number(q.limit) : undefined, deploymentIds: mine });
    });

    /**
     * A paper deployment's simulated fills and their running result.
     *
     * Separate from `/api/deployments/:id/alerts`, which is the signal log: an
     * alert is what the strategy decided, a paper fill is what the simulation did
     * with it, and conflating them is how a refused simulation would read as a
     * successful one.
     */
    app.get("/api/deployments/:id/paper", async (req, reply) => {
      const { id } = req.params as { id: string };
      const dep = await deploymentRepo.getDeployment(id);
      if (!dep || !(await mayActFor(req, dep))) return reply.code(404).send({ error: "deployment not found" });
      if (dep.delivery !== "paper") {
        return reply.code(409).send({
          error: `deployment ${id} has delivery "${dep.delivery}", not "paper" — it has no simulated fills`,
          delivery: dep.delivery,
        });
      }
      const fills = await paperRepo.listFills(id);
      // Newest-first from the database; the summary needs them in fill order.
      const ordered = [...fills].reverse();
      const summary = summarisePaper(
        ordered.map((f) => ({
          action: f.action, barTime: f.barTime, price: f.price, qty: f.qty,
          quote: f.quote, commission: f.commission, realisedPnl: f.realisedPnl,
          positionAfter: {
            qty: f.positionQty, costBasis: f.costBasis,
            entryPrice: f.entryPrice, entryBarTime: null,
          },
        })),
        { markPrice: null }
      );
      return {
        deploymentId: id,
        symbol: dep.symbol,
        timeframe: dep.timeframe,
        buyQuoteQty: dep.buyQuoteQty,
        commissionPctPerSide: PAPER_COMMISSION_PCT,
        /*
         * Said plainly, because a paper result reads like a backtest result and
         * is a weaker claim than one: it is forward-simulated on live bars at the
         * live cost model, and it assumes every market order fills at the signal
         * bar's close with no slippage and no partial fill.
         */
        caveat:
          "Simulated. Fills are assumed at the signal bar's close with no slippage and no "
          + "partial fill, at 0.1 % commission per side. A live order is a market order and "
          + "will differ.",
        summary,
        fills: fills.map((f) => ({
          ...f,
          barTime: new Date(f.barTime).toISOString(),
          filledAt: new Date(f.filledAt).toISOString(),
        })),
      };
    });

  };

}
