/**
 * Operator control surface: the kill switch, the risk limits, feed health and
 * the emitter lease.
 *
 * There was no way to halt trading short of pausing thirteen deployments one at
 * a time, and no way to see whether a feed was actually live (BE-11, BE-14,
 * X-06). Every route here is behind the same session gate as the rest of the
 * API — the guard hook in `api/server.ts` runs before all of them.
 *
 * Read routes are safe. The write routes change what the live runner will do,
 * so they require an explicit confirmation string (halt, resume), the same
 * convention the real-order test endpoint already uses, AND step-up (OD-2):
 * halt at the grant tier (the password is accepted when two-factor is off,
 * because halting is the safe direction), resume at the grant tier, the risk
 * limits fresh every time. Each writes `platform.<kind>.requested` to
 * `admin_audit` before it acts (and does not act if that row cannot be
 * written), then `.succeeded` or `.refused`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as liveSafety from "../../repositories/liveSafety";
import * as deploymentRepo from "../../repositories/deployments";
import {
  countOpenPositions, intendedExposure, realisedPnlInWindow,
} from "../../engine/riskControls";
import { newestClosedBarOpenTime, worstFeedState, type FeedState } from "../../data/feedHealth";
import { summariseDelivery } from "../../engine/deliveryHealth";
import { config } from "../../config";
import type { LiveRunner } from "../../engine/liveRunner";
import { readBotOperations } from "../../operations/botStatus";
import { INTERVAL_MS, isInterval } from "../../types/market";
import type { CandleIntegrityState, CandleIntegrityIssueCode } from "../../data/candleIntegrity";
import * as maAlertRepo from "../../repositories/maAlerts";
import { readReadiness } from "./health";
import type { MaAlertRow } from "../../types/maAlerts";
import { alertEvaluation, ALERT_EVALUATOR_DISABLED_REASON } from "../../alerts/evaluationGate";
import * as users from "../../repositories/users";
import { appendAdminAudit } from "../../repositories/adminAudit";
import { userIdOf } from "../../security/requestUser";
import { Refusal, resolveStepUp, type StepUpOptions } from "../../security/stepUp";

/** The word an operator must send to arm or disarm trading. */
const HALT_CONFIRMATION = "HALT_TRADING";
const RESUME_CONFIRMATION = "RESUME_TRADING";

type OperatorCommandKind = "halt" | "resume" | "risk_limits";

/**
 * Step-up, audit, act, audit (OD-2). `act` answers `{status, body}`; a status
 * of 400 or more is audited as refused. Never sends a credential anywhere and
 * never records one (`appendAdminAudit` also scrubs).
 */
async function operatorCommand(req: FastifyRequest, reply: FastifyReply, kind: OperatorCommandKind,
  options: StepUpOptions, params: Record<string, unknown>,
  act: () => Promise<{ status?: number; body: Record<string, unknown> }>): Promise<FastifyReply> {
  try {
    if (!config.authEnabled) {
      throw new Refusal(403, "auth_disabled",
        "Operations commands need sign-in to be on (AUTH_ENABLED). Reads still work.");
    }
    const actor = userIdOf(req);
    const account = await users.getUser(actor);
    if (!account) throw new Refusal(401, "not_authenticated", "not authenticated");
    // Installation-wide operator commands: a grant counts only while the account is still an operator.
    const proof = await resolveStepUp(req, reply, account, { ...options, requireAdmin: true });
    try {
      await appendAdminAudit(actor, `platform.${kind}.requested`, "platform", {
        stepUpMethod: proof.method, ...(proof.grantId ? { grantId: proof.grantId } : {}), params,
      });
    } catch (err) {
      req.log.error({ err: (err as Error).name, kind }, "operator command not applied: the audit row could not be written");
      throw new Refusal(503, "audit_unavailable", "Nothing was changed because it could not be recorded. Try again.");
    }
    const result = await act();
    const status = result.status ?? 200;
    try {
      await appendAdminAudit(actor, `platform.${kind}.${status < 400 ? "succeeded" : "refused"}`, "platform",
        { status, ...(typeof result.body.code === "string" ? { code: result.body.code } : {}) });
    } catch (err) {
      // It has happened; the operator must still be told.
      req.log.error({ err: (err as Error).name, kind }, "could not record an operator command outcome");
    }
    return reply.code(status).send(result.body);
  } catch (error) {
    if (error instanceof Refusal) {
      return reply.code(error.status).send({ code: error.code, error: error.message, ...error.extra });
    }
    throw error;
  }
}

interface FeedIntegrityStatusInput {
  symbol: string;
  interval: string;
  state: FeedState;
  lastBarTime: number | null;
  lastCheckedAt: number;
  integrityState: CandleIntegrityState | null;
  issueCodes: CandleIntegrityIssueCode[];
  issueCounts: Record<string, number>;
}

/** Cheap status projection over the already-incremental feed-health row. */
export function formatFeedIntegrityStatus(feed: FeedIntegrityStatusInput, now: number) {
  const interval = isInterval(feed.interval) ? feed.interval : null;
  const latestCompletedBarAgeMs = feed.lastBarTime === null || interval === null
    ? null
    : Math.max(0, now - (feed.lastBarTime + INTERVAL_MS[interval]));
  const fallback: CandleIntegrityState | null = feed.state === "live"
    ? "healthy"
    : feed.state === "unknown"
      ? null
      : feed.state === "error"
        ? "invalid"
        : "degraded";
  let state = feed.integrityState ?? fallback;
  const issueCodes = [...feed.issueCodes];
  const issueCounts = { ...feed.issueCounts };
  if (feed.lastBarTime !== null && interval !== null) {
    const expected = newestClosedBarOpenTime(interval, now);
    const barsBehind = Math.max(0, Math.round((expected - feed.lastBarTime) / INTERVAL_MS[interval]));
    if (barsBehind > 1) {
      if (!issueCodes.includes("stale_latest_completed_bar")) {
        issueCodes.push("stale_latest_completed_bar");
      }
      issueCounts.stale_latest_completed_bar = barsBehind;
      if (state !== "invalid") state = "degraded";
    }
  }
  return {
    state,
    market: "spot" as const,
    symbol: feed.symbol,
    interval: feed.interval,
    latestCompletedBarTime: feed.lastBarTime === null ? null : new Date(feed.lastBarTime).toISOString(),
    latestCompletedBarAgeMs,
    lastCheckedAt: new Date(feed.lastCheckedAt).toISOString(),
    issueCodes,
    issueCounts,
  };
}

/**
 * Read-only alert-runner evidence. Configuration or saved alerts alone never
 * become "healthy": an active alert must carry a recent evaluation watermark.
 */
export function formatAlertRunnerStatus(
  enabled: boolean,
  alerts: readonly Pick<MaAlertRow, "timeframe" | "lastBarTime">[],
  now: number
) {
  if (!enabled) {
    return {
      state: "disabled" as const, active: alerts.length, recent: 0, stale: 0,
      withoutEvidence: 0, lastEvaluatedAt: null,
      reason: ALERT_EVALUATOR_DISABLED_REASON,
    };
  }
  if (alerts.length === 0) {
    return {
      state: "not_configured" as const, active: 0, recent: 0, stale: 0,
      withoutEvidence: 0, lastEvaluatedAt: null,
      reason: "No active notification alerts are configured.",
    };
  }

  let recent = 0;
  let stale = 0;
  let withoutEvidence = 0;
  let lastEvaluatedAt: number | null = null;
  for (const alert of alerts) {
    const evaluatedAt = alert.lastBarTime === null ? NaN : Date.parse(alert.lastBarTime);
    if (!Number.isFinite(evaluatedAt) || !isInterval(alert.timeframe)) {
      withoutEvidence += 1;
      continue;
    }
    lastEvaluatedAt = lastEvaluatedAt === null
      ? evaluatedAt
      : Math.max(lastEvaluatedAt, evaluatedAt);
    const expected = newestClosedBarOpenTime(alert.timeframe, now);
    if (expected - evaluatedAt > INTERVAL_MS[alert.timeframe]) stale += 1;
    else recent += 1;
  }

  if (stale > 0) {
    return {
      state: "degraded" as const, active: alerts.length, recent, stale, withoutEvidence,
      lastEvaluatedAt: lastEvaluatedAt === null ? null : new Date(lastEvaluatedAt).toISOString(),
      reason: `${stale} active alert(s) have not evaluated within their expected cadence.`,
    };
  }
  if (withoutEvidence > 0) {
    return {
      state: "unknown" as const, active: alerts.length, recent, stale, withoutEvidence,
      lastEvaluatedAt: lastEvaluatedAt === null ? null : new Date(lastEvaluatedAt).toISOString(),
      reason: `${withoutEvidence} active alert(s) have no completed evaluation evidence yet.`,
    };
  }
  return {
    state: "healthy" as const, active: alerts.length, recent, stale, withoutEvidence,
    lastEvaluatedAt: lastEvaluatedAt === null ? null : new Date(lastEvaluatedAt).toISOString(),
    reason: `${recent} active alert(s) have recent evaluation evidence.`,
  };
}

/**
 * What the strategy runner on THIS install is doing for active automations.
 *
 * C-04: Trading → Automations read "1 running · Active" for a Paper deployment
 * while `LIVE_RUNNER_ENABLED` was false — the runner was never started, so the
 * deployment was evaluated by nothing and emitted nothing, and Operations on
 * the same install said so. `active` is the deployment's own status (the user
 * asked for it to run); whether anything RUNS it is this answer, from the same
 * evidence `/api/ops/status` reports: the configuration flag, the emitter
 * lease and the halt latch.
 *
 * `reason` is for operators. The Automations page writes its own sentence.
 */
export type StrategyRunnerState = "off" | "halted" | "standby" | "live";

export interface StrategyRunnerStatus {
  state: StrategyRunnerState;
  /** Whether this process evaluates active automations on each bar close. */
  evaluating: boolean;
  reason: string;
}

export function strategyRunnerStatus(input: {
  liveRunnerEnabled: boolean;
  isEmitter: boolean;
  /** null when the halt latch could not be read. */
  tradingHalted: boolean | null;
}): StrategyRunnerStatus {
  if (!input.liveRunnerEnabled) {
    return {
      state: "off", evaluating: false,
      reason: "LIVE_RUNNER_ENABLED is not \"true\", so this process evaluates no automation and emits nothing.",
    };
  }
  if (input.tradingHalted === true) {
    return {
      state: "halted", evaluating: input.isEmitter,
      reason: "Trading is halted; every automated emission is refused until it is resumed.",
    };
  }
  if (input.isEmitter) {
    return {
      state: "live", evaluating: true,
      reason: "This process holds the emitter lease and evaluates active automations.",
    };
  }
  return {
    state: "standby", evaluating: false,
    reason: "The runner is enabled but this process does not hold the emitter lease.",
  };
}

/** What `/api/ops/runner` reads, injectable so the route is testable without a database. */
export interface RunnerStatusDeps {
  liveRunnerEnabled: () => boolean;
  readTradingHalted: () => Promise<boolean>;
}

const DEFAULT_RUNNER_STATUS_DEPS: RunnerStatusDeps = {
  liveRunnerEnabled: () => config.liveRunnerEnabled,
  readTradingHalted: async () => (await liveSafety.getRiskLimits()).tradingHalted,
};

/** The limits an operator may set, or the refusal that stops them. */
export type RiskLimitPatch =
  | {
      patch: {
        maxTotalExposureQuote?: number | null;
        maxConcurrentPositions?: number | null;
        maxDailyLossQuote?: number | null;
        dailyLossWindowHours?: number;
      };
    }
  | { status: number; error: string };

/**
 * Read a risk-limit patch, without touching the database.
 *
 * Extracted so the accept/reject matrix is testable: these are the platform's
 * only exposure and concurrency controls, and until this campaign nothing in
 * the product could set them and no test covered the route that did.
 *
 * ── null is OFF, and is not the same as zero ──────────────────────────────
 *
 * An omitted key leaves a limit alone; an explicit `null` turns it off. Zero
 * is a real limit meaning "nothing may open", which is the opposite
 * instruction, so the two can never be conflated here.
 *
 * ── Daily loss is refused rather than stored ──────────────────────────────
 *
 * The platform does not see realised fills — the execution bot does — so a
 * platform-side daily-loss cap would be a number that looks like a limit and
 * enforces nothing. Any non-null value is a 409 naming the control that does
 * exist. Clearing an old, misleading value is still allowed.
 */
export function readRiskLimitPatch(b: Record<string, unknown>): RiskLimitPatch {
  const optionalNonNegative = (key: string): number | null | "bad" | undefined => {
    if (!(key in b)) return undefined;
    const v = b[key];
    if (v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return "bad";
    return v;
  };

  const exposure = optionalNonNegative("maxTotalExposureQuote");
  if (exposure === "bad") {
    return {
      status: 400,
      error: "maxTotalExposureQuote must be a non-negative number, or null to disable it",
    };
  }
  const positions = optionalNonNegative("maxConcurrentPositions");
  if (positions === "bad") {
    return {
      status: 400,
      error: "maxConcurrentPositions must be a non-negative number, or null to disable it",
    };
  }
  if (positions !== undefined && positions !== null && !Number.isInteger(positions)) {
    return { status: 400, error: "maxConcurrentPositions must be a whole number" };
  }

  const patch: Extract<RiskLimitPatch, { patch: unknown }>["patch"] = {};
  if (exposure !== undefined) patch.maxTotalExposureQuote = exposure;
  if (positions !== undefined) patch.maxConcurrentPositions = positions;

  if ("maxDailyLossQuote" in b) {
    if (b.maxDailyLossQuote !== null) {
      return {
        status: 409,
        error: "platform daily-loss control is disabled because the bot owns realised fills; "
          + "configure the bot-side daily-loss protection instead",
      };
    }
    patch.maxDailyLossQuote = null;
  }

  if ("dailyLossWindowHours" in b) {
    const v = b.dailyLossWindowHours;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 720) {
      return { status: 400, error: "dailyLossWindowHours must be an integer 1..720" };
    }
    patch.dailyLossWindowHours = v;
  }

  return { patch };
}

export function operationsRoutes(
  getRunner: () => LiveRunner,
  runnerDeps: RunnerStatusDeps = DEFAULT_RUNNER_STATUS_DEPS,
) {
  return async function register(app: FastifyInstance): Promise<void> {
    /**
     * The one fact the Automations surfaces need, without the whole operator
     * status: is anything on this install evaluating active automations?
     *
     * Cheap on purpose — it is polled beside the deployment list — and it
     * never 500s: an unreadable halt latch is `null`, not an error, because
     * the configuration flag alone already answers the question that matters
     * most (C-04: a runner that was never started).
     */
    app.get("/api/ops/runner", async () => {
      let tradingHalted: boolean | null = null;
      try {
        tradingHalted = await runnerDeps.readTradingHalted();
      } catch {
        tradingHalted = null;
      }
      let isEmitter = false;
      try {
        isEmitter = getRunner().isEmitter;
      } catch {
        // Constructed after the server; before that it is not the emitter.
      }
      return strategyRunnerStatus({
        liveRunnerEnabled: runnerDeps.liveRunnerEnabled(), isEmitter, tradingHalted,
      });
    });

    /**
     * The single screen an operator needs: is trading on, is this process the
     * emitter, are the feeds live, and where do the risk numbers stand.
     */
    app.get("/api/ops/status", async () => {
      const limits = await liveSafety.getRiskLimits();
      const deployments = await deploymentRepo.listDeployments();
      const active = deployments.filter((d) => d.status === "active");
      const positions = active.map((d) => ({
        position: (d.runtimeState.position ?? "flat") as "flat" | "long",
        buyQuoteQty: d.buyQuoteQty,
      }));
      const snapshot = {
        currentExposureQuote: intendedExposure(positions),
        openPositions: countOpenPositions(positions),
        // The execution bot owns fills. This platform ledger has no production
        // writer, so zero is not presented as an observation or enforced.
        realisedPnlInWindow: null,
      };
      const platformRiskSummary = limits.tradingHalted
        ? `HALTED${limits.haltedBy ? ` (${limits.haltedBy})` : ""}${
            limits.haltedReason ? `: ${limits.haltedReason}` : ""
          }`
        : `ACTIVE — configured exposure ${snapshot.currentExposureQuote.toFixed(2)}${
            limits.maxTotalExposureQuote !== null ? `/${limits.maxTotalExposureQuote.toFixed(2)}` : ""
          }, positions ${snapshot.openPositions}${
            limits.maxConcurrentPositions !== null ? `/${limits.maxConcurrentPositions}` : ""
          }, platform daily-loss control disabled`;

      const feeds = await liveSafety.listFeedHealth();
      const lease = await liveSafety.getEmitterLease();
      const deliveryWindowHours = 24;
      const delivery = summariseDelivery(
        await liveSafety.listDeliveryOutcomes(deliveryWindowHours),
        { now: Date.now(), windowHours: deliveryWindowHours,
          activeDelivering: active.filter((d) => d.delivery === "custom" || d.delivery === "3commas").length,
          runnerEnabled: config.liveRunnerEnabled }
      );
      /*
       * U1: `bot` keeps its single-connection shape, now fed by the signed
       * control channel whenever one is configured; `botControl` carries the
       * facts that one word used to fold together, each under its own name.
       */
      const { connection: bot, panel: botControl } = await readBotOperations(
        [...active, ...deployments.filter((d) => d.status !== "active")]);
      const database = await readReadiness();
      const alertRunner = formatAlertRunnerStatus(
        alertEvaluation().enabled,
        await maAlertRepo.listAlerts({ userId: null, activeOnly: true }),
        Date.now()
      );

      let runnerIsEmitter = false;
      try {
        runnerIsEmitter = getRunner().isEmitter;
      } catch {
        // The runner is constructed after the server; before that it is simply
        // not the emitter. Never let this route 500 because of ordering.
      }

      const statusNow = Date.now();
      return {
        /*
         * Three states, and `unknown` is a real answer rather than a guess. A
         * process that is not the emitter cannot report on emission, and a feed
         * that has not been assessed must never be rendered as live.
         */
        mode: limits.tradingHalted
          ? "HALTED"
          : !config.liveRunnerEnabled
            ? "DISABLED"
            : runnerIsEmitter
              ? "LIVE"
              : "STANDBY",
        emitter: {
          thisProcess: config.emitterId,
          liveRunnerEnabled: config.liveRunnerEnabled,
          holdsLease: runnerIsEmitter,
          lease: lease
            ? {
                holder: lease.holder,
                hostname: lease.hostname,
                pid: lease.pid,
                acquiredAt: new Date(lease.acquiredAt).toISOString(),
                expiresAt: new Date(lease.expiresAt).toISOString(),
                isThisProcess: lease.holder === config.emitterId,
              }
            : null,
        },
        risk: {
          ...limits,
          snapshot,
          summary: platformRiskSummary,
          dailyLossControl: {
            state: "DISABLED_UNFED",
            authority: "BOT",
            note: "Platform daily-loss enforcement is disabled because this process does not own "
              + "exchange fills. Bot status below reports authoritative realised P/L and bot-side protection.",
          },
        },
        bot,
        botControl,
        database,
        alertRunner,
        deployments: {
          total: deployments.length,
          active: active.length,
          long: snapshot.openPositions,
          paused: deployments.filter((d) => d.status === "paused").length,
          paper: deployments.filter((d) => d.delivery === "paper").length,
          automated: deployments.filter((d) => d.delivery === "custom" || d.delivery === "3commas").length,
          signalOnly: deployments.filter((d) => d.delivery === "off").length,
        },
        /**
         * Are the signals this system produced actually reaching the bot? Before
         * this the only way to ask was to read the alerts table by hand, so a
         * webhook that had been failing for a day looked like a quiet market.
         */
        delivery: {
          ...delivery,
          lastSentAt: delivery.lastSentAt === null ? null : new Date(delivery.lastSentAt).toISOString(),
          lastFailureAt: delivery.lastFailureAt === null ? null : new Date(delivery.lastFailureAt).toISOString(),
        },
        /**
         * Binance testnet is a bot-side setting; the platform records what it
         * believes so the two cannot silently disagree. No credentialed call is
         * made from here — see docs/OPERATIONS.md.
         */
        exchange: {
          testnetConfigured: process.env.BINANCE_TESTNET === "true",
          note: "Reported from this process's configuration. The execution bot holds the "
            + "credentials and is the authority; nothing here contacts Binance.",
        },
        feeds: {
          worst: worstFeedState(feeds.map((f) => f.state as FeedState)),
          rows: feeds.map((f) => ({
            ...f,
            lastBarTime: f.lastBarTime === null ? null : new Date(f.lastBarTime).toISOString(),
            lastCheckedAt: new Date(f.lastCheckedAt).toISOString(),
            integrity: formatFeedIntegrityStatus(f, statusNow),
          })),
        },
        time: new Date(statusNow).toISOString(),
      };
    });

    /**
     * HALT. Refuses every emission — entries and exits alike — until resumed.
     *
     * Halting is the safe direction, so it needs a confirmation only to prevent
     * an accident, not to discourage it. A reason is mandatory: an operator
     * arriving at a halted system must be able to see why.
     */
    app.post("/api/ops/halt", async (req, reply) => {
      const body = (req.body ?? {}) as { confirmation?: string; reason?: string };
      if (body.confirmation !== HALT_CONFIRMATION) {
        return reply.code(400).send({
          error: `confirmation must be exactly "${HALT_CONFIRMATION}"`,
        });
      }
      const reason = (typeof body.reason === "string" ? body.reason : "").trim();
      if (reason.length < 3) {
        return reply.code(400).send({ error: "a reason is required, so the halt is explicable later" });
      }
      return operatorCommand(req, reply, "halt", { tier: "grant", allowsPassword: true }, { reason }, async () => {
        await liveSafety.setTradingHalted(true, { reason, by: "operator" });
        req.log.error({ reason, by: "operator" }, "TRADING HALTED by operator");
        return { body: { halted: true, reason } };
      });
    });

    /**
     * RESUME. Deliberately harder than halting: this re-arms real order flow,
     * and the reason a halt was latched may not have gone away.
     */
    app.post("/api/ops/resume", async (req, reply) => {
      const body = (req.body ?? {}) as { confirmation?: string };
      if (body.confirmation !== RESUME_CONFIRMATION) {
        return reply.code(400).send({
          error: `confirmation must be exactly "${RESUME_CONFIRMATION}"`,
        });
      }
      return operatorCommand(req, reply, "resume", { tier: "grant" }, {}, async () => {
        const before = await liveSafety.getRiskLimits();
        if (!before.tradingHalted) return { body: { halted: false, note: "trading was not halted" } };

        // A halt is re-checked against live numbers whenever a loss limit is set:
        // resuming straight back into a breached limit would trip again on the next
        // signal. R26 review L-2: whatever the source — an operator halt overwrites
        // (and so may stand over) a daily-loss latch, and a loss latch now lets
        // exits run (F-BOT-8), so its re-check must survive the escalation.
        if (before.maxDailyLossQuote !== null) {
          const rows = await liveSafety.listRealisedPnl(before.dailyLossWindowHours);
          const loss = -Math.min(0, realisedPnlInWindow(rows, before.dailyLossWindowHours));
          if (loss >= before.maxDailyLossQuote) {
            return { status: 409, body: {
              code: "still_breached",
              error:
                `refusing to resume: the rolling ${before.dailyLossWindowHours}h loss ` +
                `${loss.toFixed(2)} still meets the limit ${before.maxDailyLossQuote.toFixed(2)}. ` +
                "Raise the limit deliberately, or wait for the window to roll.",
            } };
          }
        }

        await liveSafety.setTradingHalted(false);
        req.log.warn({ previousReason: before.haltedReason }, "trading RESUMED by operator");
        return { body: { halted: false, previousReason: before.haltedReason } };
      });
    });

    /** Adjust the numeric limits. `null` turns a limit off. */
    app.patch("/api/ops/risk-limits", async (req, reply) => {
      const { credential: _credential, ...fields } = (req.body ?? {}) as Record<string, unknown>;
      const read = readRiskLimitPatch(fields);
      if ("status" in read) return reply.code(read.status).send({ error: read.error });
      return operatorCommand(req, reply, "risk_limits", { tier: "fresh" }, { ...read.patch }, async () => {
        await liveSafety.updateRiskLimits(read.patch);
        return { body: { ...await liveSafety.getRiskLimits() } };
      });
    });

    /**
     * Order intents whose outcome is unknown, and the deployments they belong
     * to. This is the list an operator has to work through after a crash.
     */
    app.get("/api/ops/unresolved-intents", async () => {
      const rows = await liveSafety.listUnresolvedIntents();
      return {
        count: rows.length,
        intents: rows.map((r) => ({
          ...r,
          barTime: new Date(r.barTime).toISOString(),
          createdAt: new Date(r.createdAt).toISOString(),
          resolvedAt: r.resolvedAt === null ? null : new Date(r.resolvedAt).toISOString(),
        })),
      };
    });
  };
}
