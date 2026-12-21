/**
 * Shariah review/publication and immutable-snapshot HTTP boundary.
 *
 * Every route here sits behind the server's global session gate
 * (`api/server.ts`): none of these paths is in `PUBLIC_PATHS`, so an
 * unauthenticated request is refused before it reaches this file. That is
 * deliberate for the read routes too — the snapshot contract is authenticated
 * exactly like the rest of the private Platform API.
 *
 * Two audiences, one boundary:
 *
 * - The private operator (the review UI at `/shariah`) reads the universe,
 *   records evidence, and PUBLISHES decisions.
 * - Future Research/Backtester integration reads snapshots. `GET
 *   /api/shariah/snapshots`, `/latest` and `/:snapshotId` are that stable
 *   contract: snapshot identity, policy version, content hash, and the frozen
 *   membership. Research stores the snapshot id + content hash in its run
 *   provenance and never opens a second connection to Platform's PostgreSQL.
 *   SH-2 does not modify Research; it only makes the contract available.
 *
 * No route here classifies anything. Publication carries the operator's own
 * decision, and the service refuses incomplete ones.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../../config";
import * as users from "../../repositories/users";
import { listExchangeSymbols } from "../../data/binanceRest";
import * as shariah from "../../repositories/shariah";
import * as symbolRepo from "../../repositories/symbols";
import { TS_SHARIAH_V1, PROHIBITED_CATEGORIES, type Classification } from "../../shariah/policy";
import {
  ShariahPublicationError, assertPublishableDecision, publishShariahDecision,
  type PublishShariahDecisionInput,
} from "../../shariah/publication";
import { createShariahUniverseSnapshot } from "../../shariah/snapshot";
import {
  getShariahCompliancePolicy, MAX_HARD_EXPIRY_DAYS, setShariahCompliancePolicy, strictTimeHold,
  type ShariahCompliancePolicy,
} from "../../shariah/strictCompliance";
import { issueReviewReceipt, matchesReviewReceipt, reviewReceiptIssuedAt } from "../../shariah/reviewReceipt";
import {
  DEFAULT_REVIEW_BATCH_SIZE, buildReviewPack, normalizeBatchSize, parseAssetIdSelection,
  selectReviewBatch, unknownAssetIds, type ReviewPackSource,
} from "../../shariah/reviewPack";
import {
  ShariahReviewImportError, importShariahReviewResults, parseAcknowledgedAssetIds,
  previewShariahReviewResults, requiresUncertaintyAcknowledgement,
  MAX_EVIDENCE_PER_ACCOUNT,
} from "../../shariah/reviewImport";
import {
  getShariahMode, INSTALLATION_FLOOR_OWNER_ID, isShariahMode, ownsInstallationFloor, setShariahMode, type ShariahMode,
} from "../../shariah/mode";
import { evaluateShariahGate, type ShariahGateDeps } from "../../shariah/gate";
import {
  decisionAgeDays, getShariahReviewPolicy, isDueForReReview, setShariahReviewPolicy,
} from "../../shariah/freshness";
import {
  qualifyingBaseAssets, syncShariahUniverse, type BinanceSpotSymbolMeta,
} from "../../shariah/sync";
import {
  pushShariahModeToBot, readBotShariahMode, ShariahBotSyncError, ShariahModeDriftError,
  type BotEnforcementDeps,
} from "../../shariah/botEnforcement";
import { isManualControlChannelConfigured } from "../../manualTrading/client";
import { refuseOlderThanRejections, researchSelectedSymbols } from "../../shariah/researchBatch";
import { INSTALLATION_CONTROL_ONLY, userIdOf } from "../../security/requestUser";
import { adoptLegacyDecisionsWithin } from "../../shariah/legacyAdoption";
import { adoptCrossVenueFindingsWithin, crossVenueOverview, parseCrossVenueItems } from "../../shariah/crossVenueAdoption";
import { isEquityMethodology } from "../../shariah/aaoifi";
import { EquityFactsError } from "../../shariah/equityFacts";
import {
  EquityMethodologyError, PROFILES as EQUITY_PROFILES, adoptEquityFacts, evaluateUnder, getEquityMethodology,
  importEquityFacts, listEquityFacts, listMethodologyChanges, setEquityMethodology,
} from "../../shariah/equityMethodology";
import {
  MAX_EXCHANGE_BYTES, ShariahExchangeError, adoptDecisionImport, buildDecisionExport,
  listExportableDecisions, parseAdoptRequest, previewDecisionImport,
} from "../../shariah/decisionExchange";
import { pool, query } from "../../db/pool";
import { locationUnavailable, shariahResearchRoutes } from "./shariahResearch";
import type { SpotResearchVenue } from "../../shariah/catalog";
import type { CanonicalInstrument } from "../../market/model";
import { providerRegistry } from "../../market/providers";
import type { PoolClient } from "pg";

/**
 * Who is acting. The published_by / created_by / changed_by fields are audit
 * facts, so they come from the session the global gate already resolved
 * (`req.user`, set in `api/server.ts`) — never from the request body.
 *
 * This used to re-verify the cookie itself as the pre-accounts
 * `<username>.<expiry>.<hmac>` admin token. Since accounts (de947c8) every
 * sign-in issues a `u3.<userId>.…` account token (`u2` before R25 session
 * ids) and the gate rewrites any legacy cookie into that shape on its first
 * request, so that re-check answered
 * "not authenticated" for every signed-in account and no decision could be
 * published at all with authentication on.
 */
type OperatorLookup = (id: string) => Promise<{ email: string | null } | null>;

type Operator = { identity: string } | { status: 401 | 403; error: string; code?: "installation_control" };

/**
 * OWNER17:ACCT-B: who is acting on THEIR OWN account — any signed-in account
 * (mission §8.1, one equal personal account type). Every Shariah write here
 * (evidence, publications, adoption, imports, research batches, snapshots,
 * Mode, review policy) is recorded under `userIdOf(req)` and reads/changes
 * only that account's rows; the per-account ownership is proven in
 * tests/shariahAccountWritesDb.test.ts.
 */
async function resolveAccountActor(req: FastifyRequest, lookup: OperatorLookup): Promise<Operator> {
  if (!config.authEnabled) return { identity: "local-operator" };
  const user = req.user;
  if (!user) return { status: 401, error: "not authenticated" };
  const account = await lookup(user.id);
  if (account?.email) return { identity: account.email };
  if (user.id === users.ADMIN_USER_ID) return { identity: config.adminUsername };
  return { identity: `account:${user.id}` };
}

/**
 * The installation operator, for the two INSTALLATION-WIDE Shariah actions
 * that are not any account's own (inventory §3: the shared registry sync and
 * the shared listings catalogue refresh). Behind the session gate (they are
 * not in `USER_ROUTES`); this role check is the second line, for a route
 * mounted without the gate.
 */
async function resolveInstallationOperator(req: FastifyRequest, lookup: OperatorLookup): Promise<Operator> {
  if (!config.authEnabled) return { identity: "local-operator" };
  const user = req.user;
  if (!user) return { status: 401, error: "not authenticated" };
  if (user.role !== "admin") {
    // LANE-D review L3: the same body as the session gate's refusal.
    return { status: 403, code: "installation_control", error: INSTALLATION_CONTROL_ONLY };
  }
  return resolveAccountActor(req, lookup);
}

/*
 * A legacy record (installation-wide, from before accounts owned their Shariah
 * work) is a shared reference every account reads, so it names no person —
 * for every account alike. An account's own records carry its own identity.
 */
export const LEGACY_ACTOR = "Before accounts (shared record)";

/** Review L4: a legacy snapshot, like a legacy publication, names no person to any account. */
function namedForEveryone<T extends { scope?: "account" | "legacy"; createdBy: string | null }>(snapshot: T): T {
  return snapshot.scope === "legacy" ? { ...snapshot, createdBy: LEGACY_ACTOR } : snapshot;
}

const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];

const isDigits = (v: string): boolean => /^[0-9]+$/.test(v);

/*
 * Review L3: every account may now write Shariah records, so each account's
 * own writes are bounded (the same plain-refusal pattern as AI connections and
 * Pine runs). Generous for real research; a loop cannot grow them without end.
 */
/** Evidence notes one account may hold in total (shared with decision-file adopt and review import). */
export { MAX_EVIDENCE_PER_ACCOUNT } from "../../shariah/reviewImport";
/** Snapshots one account may freeze in any 24 hours. */
export const MAX_SNAPSHOTS_PER_ACCOUNT_PER_DAY = 24;

/** OWNER17 SH-01C: the most listings one bulk status read answers (a Screener page). */
export const MAX_STATUS_SYMBOLS = 100;

export async function shariahRoutes(
  app: FastifyInstance,
  dependencies: {
    connect?: () => Promise<PoolClient>;
    shariah?: ShariahGateDeps;
    botEnforcement?: BotEnforcementDeps;
    /** The stored mode, injectable so the arm-then-store ORDER can be tested. */
    mode?: {
      get?: (userId: string) => Promise<ShariahMode>;
      set?: (mode: ShariahMode, userId: string) => Promise<ShariahMode>;
    };
    /**
     * The audit write, injectable for the same reason the mode is.
     *
     * The arm-then-store tests fake `mode.set` precisely so they can prove the
     * ORDER without a database, and an audit row that went straight to the pool
     * would put one back — which is exactly what happened: the write outlived
     * the test and surfaced as an uncaught "terminating connection".
     */
    recordModeChange?: typeof shariah.recordShariahModeChange;
    /** R25 audit M-2: how often a failed Bot floor arming is retried (tests shorten it). */
    floorRetryMs?: number;
    /** Tests only: observe the installation-wide floor lock (production: a pg advisory lock). */
    floorLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    /** The signed-in account's audit identity, injectable so it is provable without PostgreSQL. */
    operatorAccount?: OperatorLookup;
    /** Binance SPOT metadata, injectable so the sync is provable without a network call. */
    exchangeSymbols?: () => Promise<readonly BinanceSpotSymbolMeta[]>;
    /**
     * OWNER17 SH-01: one registry spot venue's catalogue (Coinbase, Kraken, …),
     * injectable so a venue refresh is provable without a network call.
     * Production reads the market-data registry's shared catalogue.
     */
    venueInstruments?: (venue: SpotResearchVenue) => Promise<readonly CanonicalInstrument[]>;
    /**
     * The registry reads the review-pack route makes, injectable so its
     * selection rules (explicit ids, unknown ids refused, deterministic
     * order) are provable without PostgreSQL. Production uses the repository.
     */
    reviewPackReads?: {
      listAllAssets?: typeof shariah.listAllAssets;
      loadReviewPackContext?: typeof shariah.loadReviewPackContext;
      getReviewPolicy?: typeof getShariahReviewPolicy;
    };
  } = {}
): Promise<void> {
  const connect = dependencies.connect ?? (() => pool.connect());
  const readExchangeSymbols = dependencies.exchangeSymbols ?? listExchangeSymbols;
  const gateDeps = dependencies.shariah ?? {};
  const botEnforcementDeps = dependencies.botEnforcement ?? {};
  const readMode = dependencies.mode?.get ?? getShariahMode;
  const writeMode = dependencies.mode?.set ?? ((mode: ShariahMode, userId: string) => setShariahMode(userId, mode));
  /*
   * Review #6: one installation-wide lock (a session advisory lock on its own
   * connection) around every Mode change, across processes. A harness that
   * fakes the stored Mode has no database and no concurrency to serialize.
   */
  const serializeFloorChange = dependencies.floorLock ?? (dependencies.mode
    ? <T>(fn: () => Promise<T>): Promise<T> => fn()
    : async <T>(fn: () => Promise<T>): Promise<T> => {
      const lock = await connect();
      try {
        await lock.query("SELECT pg_advisory_lock(hashtext('shariah_mode_floor'))");
        return await fn();
      } finally {
        /*
         * A session lock lives as long as its connection. If the unlock fails,
         * the connection is destroyed rather than returned to the pool still
         * holding it (which would block every later Mode change).
         */
        let unlocked = false;
        try {
          await lock.query("SELECT pg_advisory_unlock(hashtext('shariah_mode_floor'))");
          unlocked = true;
        } catch {
          // Destroying the connection below ends the lock with it.
        } finally {
          lock.release(!unlocked);
        }
      }
    });
  const recordModeChange = dependencies.recordModeChange ?? shariah.recordShariahModeChange;

  /*
   * R25 Shariah audit M-2 (lead decision): turning Shariah Mode ON is never
   * refused because the execution Bot cannot be reached.
   *
   * It used to be: the Bot was armed first and the Mode stored only if that
   * worked, so during a Bot outage an account could not turn ON the Platform
   * gate either. That gate guards every order this Platform originates,
   * including 3Commas and custom deliveries, which never touch the Bot. Now
   * the Mode is stored (the stricter state on every Platform path), the answer
   * says plainly that the Bot is not armed yet, and the arming is retried here
   * until the Bot confirms it.
   *
   * The retry only ever ARMS. It re-reads this account's Mode inside the same
   * serialized section as a Mode change, so an account that turned Mode OFF
   * meanwhile is dropped and nothing is pushed. A floor the Bot already
   * enforces is left alone, so a retry is not a fresh enforcement start.
   * Turning OFF is never retried automatically: the Bot keeps enforcing (the
   * stricter side) until the operator turns it off again with the Bot reachable.
   */
  const floorsOf = (userId: string): (string | undefined)[] =>
    ownsInstallationFloor(userId) ? [undefined, userId] : [userId];
  const pendingFloorArming = new Set<string>();
  const floorRetryMs = dependencies.floorRetryMs ?? 30_000;
  /** Review F5c: consecutive passes that armed nothing double the wait, up to 5 minutes (or 64× a test interval). */
  const floorRetryCapMs = Math.max(floorRetryMs, Math.min(5 * 60_000, floorRetryMs * 64));
  let floorRetryFailures = 0;
  /** Review F5c: a reachable Bot that refuses the arming is logged once per account, not every pass. */
  const refusalLogged = new Set<string>();
  let floorRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Arm whichever of this account's Bot floors is not armed yet. True when nothing is left to arm.
   *
   * R26 security review: the Bot READS (one HTTP GET per floor) run OUTSIDE the
   * installation-wide floor lock, so a slow or unreachable Bot never holds every
   * Mode change behind it; an unreachable Bot never takes the lock at all, and a
   * floor already armed needs no lock. The guarantee the lock gives is kept where
   * it matters: the ARMING push runs inside it, right after the account's Mode
   * is re-read, so the retry can never arm an account whose Mode was turned OFF
   * in between (a Mode change pushes inside the same lock).
   */
  const armMissingFloors = async (userId: string): Promise<boolean> => {
    if (!(botEnforcementDeps.controlChannelConfigured ?? isManualControlChannelConfigured())) return true;
    if (await readMode(userId) !== "enforce") return true;
    const missing: (string | undefined)[] = [];
    for (const account of floorsOf(userId)) {
      const bot = await readBotShariahMode(botEnforcementDeps, account);
      if (bot === null) return false;
      if (!(bot.mode === "enforce" && (account === undefined || bot.source === "account"))) missing.push(account);
    }
    if (missing.length === 0) { refusalLogged.delete(userId); return true; }
    return serializeFloorChange(async () => {
      // Re-read under the lock: a Mode turned OFF meanwhile is never re-armed.
      if (await readMode(userId) !== "enforce") return true;
      for (const account of missing) {
        try {
          await pushShariahModeToBot("enforce", botEnforcementDeps, account);
        } catch (error) {
          // The Bot answered the read but refused (or mis-answered) the arming: say so once.
          if (!refusalLogged.has(userId)) {
            refusalLogged.add(userId);
            app.log.warn({ userId, account: account ?? "installation", err: error },
              "the execution Bot is reachable but did not accept the Shariah floor arming; retrying with backoff");
          }
          return false;
        }
      }
      refusalLogged.delete(userId);
      return true;
    });
  };
  const scheduleFloorRetry = (): void => {
    if (floorRetryTimer !== null || pendingFloorArming.size === 0) return;
    const delay = Math.min(floorRetryCapMs, floorRetryMs * 2 ** floorRetryFailures);
    floorRetryTimer = setTimeout(() => {
      floorRetryTimer = null;
      void (async () => {
        let armed = false;
        for (const userId of [...pendingFloorArming]) {
          try {
            if (await armMissingFloors(userId)) { pendingFloorArming.delete(userId); armed = true; }
          } catch (error) {
            app.log.warn({ err: error }, "Shariah Bot floor arming retry failed; will retry");
          }
        }
        floorRetryFailures = armed || pendingFloorArming.size === 0 ? 0 : Math.min(floorRetryFailures + 1, 16);
        scheduleFloorRetry();
      })();
    }, delay);
    floorRetryTimer.unref?.();
  };
  app.addHook("onClose", async () => {
    if (floorRetryTimer !== null) clearTimeout(floorRetryTimer);
    floorRetryTimer = null;
    pendingFloorArming.clear();
  });
  /*
   * After a restart the in-memory retry list is empty, so the installation
   * floor (the one that guards direct webhooks for the owner's bots) is
   * re-checked once on its own: armed if the owner's Mode is ON and the Bot
   * says it is not. Production wiring only; a test that injects the Bot or
   * the Mode store proves the retry explicitly instead.
   */
  if (!dependencies.mode && !dependencies.botEnforcement && isManualControlChannelConfigured()) {
    /*
     * Review F3: every account whose stored Mode is ON, not only the owner's.
     * Safe to over-include: each is re-read under the lock and only a floor
     * the Bot does not already enforce is armed.
     */
    pendingFloorArming.add(INSTALLATION_FLOOR_OWNER_ID);
    void query<{ user_id: string }>("SELECT user_id::text AS user_id FROM shariah_account_modes WHERE mode = 'enforce'")
      .then(({ rows }) => { for (const r of rows) pendingFloorArming.add(r.user_id); })
      .catch((error: unknown) => app.log.warn({ err: error }, "could not list accounts to re-check their Bot floor"))
      .finally(() => scheduleFloorRetry());
  }
  const lookupOperator: OperatorLookup = dependencies.operatorAccount ?? users.getUser;
  const installationOperatorOf = (req: FastifyRequest) => resolveInstallationOperator(req, lookupOperator);
  const accountActorOf = (req: FastifyRequest) => resolveAccountActor(req, lookupOperator);
  const packReads = {
    listAllAssets: dependencies.reviewPackReads?.listAllAssets ?? shariah.listAllAssets,
    loadReviewPackContext:
      dependencies.reviewPackReads?.loadReviewPackContext ?? shariah.loadReviewPackContext,
    getReviewPolicy: dependencies.reviewPackReads?.getReviewPolicy ?? getShariahReviewPolicy,
  };

  /** The whole registry, including delisted assets (`binanceAvailable: false`). */
  app.get("/api/shariah/universe", async (req) => {
    // OWNER17 SH-01 B1: THIS account's statuses; `legacyReference` beside each.
    const [assets, reviewPolicy, compliancePolicy] = await Promise.all([
      shariah.listAllAssets(userIdOf(req)), packReads.getReviewPolicy(userIdOf(req)),
      getShariahCompliancePolicy(userIdOf(req)),
    ]);
    const now = Date.now();
    /*
     * Age is reported per asset and counted once, and it changes nothing.
     *
     * Until now the only invalidation here was event-driven — a delisted
     * ticker reappearing forces STALE — so a decision about an asset that
     * never delisted stayed authoritative for ever with nothing surfacing its
     * age. Demoting aged decisions would have been the obvious fix and the
     * wrong one: it withdraws verdicts in bulk and stops trading on an
     * installation whose operator did nothing, at a moment they did not
     * choose, through the gate, where the effect is invisible until an order
     * is refused. So this is a count and a flag. `shariah/gate.ts` does not
     * read it.
     */
    const decorated = assets.map((asset) => ({
      ...asset,
      decisionAgeDays: decisionAgeDays(asset, now),
      dueForReReview: isDueForReReview(asset, reviewPolicy, now),
    }));
    const active = decorated.filter((a) => a.binanceAvailable);
    return {
      policyVersion: TS_SHARIAH_V1,
      prohibitedCategories: PROHIBITED_CATEGORIES,
      reviewPolicy,
      // R26 M-4: the account's strict compliance; `strictHeld` counts what it holds right now.
      compliancePolicy,
      counts: {
        total: decorated.length,
        active: active.length,
        eligible: active.filter((a) => a.effectiveStatus === "ELIGIBLE").length,
        review: active.filter((a) => a.effectiveStatus === "REVIEW").length,
        excluded: active.filter((a) => a.effectiveStatus === "EXCLUDED").length,
        /** Settled, and older than the advisory policy. Never demoted by it. */
        dueForReReview: active.filter((a) => a.dueForReReview).length,
        /** R26 M-4: settled decisions strict compliance currently holds as REVIEW for new exposure. */
        strictHeld: active.filter((a) => a.strictHold).length,
        /** Legacy (installation-wide) decisions this account could still adopt deliberately. */
        legacyAdoptable: decorated.filter((a) => a.legacyReference?.adoptable && a.currentPublicationId === null).length,
      },
      assets: decorated,
    };
  });

  /**
   * R26 M-4 (owner decision 2026-12-21): THIS account's strict compliance —
   * a hard expiry on settled decisions, unknown age and conflicting sources
   * holding new exposure under Shariah Mode. Off by default. Turning it on (or
   * shortening the expiry) when it would hold ELIGIBLE decisions needs
   * `confirm: true`; the 409 says how many first, so nothing lapses unseen.
   */
  app.get("/api/shariah/compliance-policy", async (req) => ({
    ...(await getShariahCompliancePolicy(userIdOf(req))), maxHardExpiryDays: MAX_HARD_EXPIRY_DAYS }));
  app.put("/api/shariah/compliance-policy", async (req, reply) => {
    const actor = await accountActorOf(req);
    if (!("identity" in actor)) return reply.code(actor.status).send({ error: actor.error });
    const body = (req.body ?? {}) as { strict?: unknown; hardExpiryDays?: unknown; confirm?: unknown };
    if (typeof body.strict !== "boolean") return reply.code(400).send({ error: "strict must be true or false" });
    const days = body.hardExpiryDays === null || body.hardExpiryDays === undefined ? null : Number(body.hardExpiryDays);
    if (days !== null && (!Number.isInteger(days) || days <= 0 || days > MAX_HARD_EXPIRY_DAYS)) {
      return reply.code(400).send({ error: `hardExpiryDays must be a whole number of days from 1 to ${MAX_HARD_EXPIRY_DAYS}` });
    }
    if (body.strict && days === null) {
      return reply.code(400).send({ error: "strict compliance needs hardExpiryDays (the hard expiry, in days)" });
    }
    const next: ShariahCompliancePolicy = { strict: body.strict, hardExpiryDays: days };
    const userId = userIdOf(req);
    if (next.strict && body.confirm !== true) {
      const { rows } = await query<{ lifecycle: string; classification: string; reviewed_at: string | null; published_at: string | null }>(
        `SELECT lifecycle, classification, reviewed_at, published_at FROM shariah_account_records
          WHERE user_id = $1::uuid AND lifecycle = 'SCREENED' AND classification = 'ELIGIBLE'`, [userId]);
      const now = Date.now();
      const wouldLapse = rows.filter((r) => strictTimeHold({ lifecycle: r.lifecycle, effectiveStatus: "ELIGIBLE",
        reviewedAt: r.reviewed_at, publishedAt: r.published_at }, next, now) !== null).length;
      if (wouldLapse > 0) {
        return reply.code(409).send({ code: "confirm_lapse", wouldLapse,
          error: `${wouldLapse} of your ELIGIBLE decision${wouldLapse === 1 ? "" : "s"} would count as REVIEW for new ` +
            "exposure under this setting (expired or undated). Nothing is deleted or re-published. Send confirm: true to save." });
      }
    }
    return setShariahCompliancePolicy(userId, next);
  });

  /** Every Shariah Mode change, newest first. Append-only; nothing edits it. */
  app.get("/api/shariah/mode/history", async (req) => {
    const changes = await shariah.listShariahModeChanges(userIdOf(req));
    return { changes: changes.map((c) => (c.scope === "legacy" ? { ...c, changedBy: LEGACY_ACTOR } : c)) };
  });

  /**
   * The advisory re-review interval.
   *
   * A setting rather than a constant because how long a screening stays
   * current is a research-policy judgement, and one nobody can see is one
   * nobody can question. `null` turns time-based surfacing off entirely.
   */
  app.get("/api/shariah/review-policy", async (req) => packReads.getReviewPolicy(userIdOf(req)));
  /** OWNER17:ACCT-B: THIS account's interval only (owner decision 2026-12-18). */
  app.put("/api/shariah/review-policy", async (req, reply) => {
    const actor = await accountActorOf(req);
    if (!("identity" in actor)) return reply.code(actor.status).send({ error: actor.error });
    const raw = (req.body as { reviewMaxAgeDays?: unknown } | null)?.reviewMaxAgeDays;
    const days = raw === null ? null : Number(raw);
    if (days !== null && (!Number.isInteger(days) || days <= 0)) {
      return reply.code(400).send({
        error: "reviewMaxAgeDays must be a positive whole number of days, or null to turn "
          + "time-based re-review off",
      });
    }
    return setShariahReviewPolicy(userIdOf(req), days);
  });

  /**
   * POPULATE. The registry's only production entry point.
   *
   * Nothing else creates a shariah_assets row: review, publication and
   * snapshots all resolve against rows that must already exist. Without this
   * route a fresh install has an empty registry, so `effectiveShariahStatus`
   * answers REVIEW for every symbol and turning Shariah Mode on is a total BUY
   * stop with no action inside the product that can lift it.
   *
   * Discovery is not classification. `syncShariahUniverse` creates every newly
   * seen base asset UNSCREENED, which reads as REVIEW under policy.ts, and has
   * no path that writes ELIGIBLE or EXCLUDED. Publication remains the only act
   * that can allow a BUY, so running this can never widen what may be bought.
   *
   * Operator-triggered, not scheduled: there is no background job here. An
   * unattended sync is what would make the mass-demotion below dangerous.
   */
  app.post("/api/shariah/universe/sync", async (req, reply) => {
    // Installation-wide: the gate refuses it to personal accounts; this is the second line (review L2).
    const operator = await installationOperatorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    let exchangeSymbols: readonly BinanceSpotSymbolMeta[];
    try {
      exchangeSymbols = await readExchangeSymbols();
    } catch (error) {
      const body = { error: `symbol directory unavailable: ${(error as Error).message}` };
      // OWNER17 console: a location refusal is this installation's fact, not a gateway fault.
      const unavailable = locationUnavailable(error, "Binance");
      if (unavailable) return reply.code(422).send({ ...body, unavailable });
      return reply.code(502).send(body);
    }
    const outcome = await syncRegistry(exchangeSymbols);
    if (!outcome.ok) return reply.code(outcome.status).send(outcome.body);
    return outcome.result;
  });

  /*
   * The registry sync itself, shared by this route and by "Refresh available
   * assets" (which reads the same exchange answer once and passes it here).
   *
   * "Supported by Trading Scene" is the tracked `symbols` table PLUS every
   * pair selected for research. Selecting an asset is what brings it into the
   * registry (`shariah/researchBatch.ts`); if the sync then counted only the
   * chart's pairs it would mark that asset unavailable, and its re-appearance
   * would force a published decision to STALE — throwing away approved work.
   */
  async function syncRegistry(exchangeSymbols: readonly BinanceSpotSymbolMeta[]): Promise<
    { ok: true; result: Record<string, unknown> } | { ok: false; status: number; body: Record<string, unknown> }
  > {
    const supported = new Set([
      ...(await symbolRepo.listSymbols()).map((s) => s.symbol),
      ...(await researchSelectedSymbols({ query })),
    ]);
    const qualifying = qualifyingBaseAssets(exchangeSymbols, supported);

    /*
     * REFUSE AN EMPTY SET BEFORE ANY WRITE.
     *
     * syncShariahUniverse deactivates every mapping that is not in the
     * qualifying set, so an empty set — a degraded exchange directory, or an
     * emptied `symbols` table — deactivates the entire registry. That alone
     * is fail-safe. What is not recoverable is the NEXT healthy sync: every
     * asset reappears as previously-inactive, and upsertMapping then forces
     * each SCREENED record to STALE for ticker-reuse safety, so every
     * published operator decision is silently thrown back to REVIEW.
     *
     * A universe that legitimately qualifies nothing is indistinguishable
     * from that failure at this boundary, and refusing costs an operator one
     * message while the alternative costs them all of their review work. The
     * guard lives here, at the caller, so sync.ts keeps exactly the
     * "apply this set" contract its own tests pin.
     */
    if (qualifying.length === 0) {
      return { ok: false, status: 409, body: {
        error: "refusing to sync an empty qualifying set: this would deactivate the "
          + "whole registry and send every published decision back to REVIEW on the "
          + "next healthy sync. Check that Binance spot metadata is reachable and "
          + "that this installation tracks at least one active USDT spot pair.",
        qualifying: 0,
        exchangeSymbols: exchangeSymbols.length,
        supportedSymbols: supported.size,
      } };
    }

    const client = await connect();
    try {
      await client.query("BEGIN");
      // Sync touches the whole registry (including deactivation). Hold its
      // mapping identities in the same order as review imports, and keep a
      // reactivated ticker's mapping and STALE transition in one transaction.
      // Otherwise an import can see the mapping update before STALE and
      // overwrite the subsequent withdrawal using pre-reactivation research.
      await client.query(
        "SELECT m.asset_id FROM shariah_asset_binance_mappings m ORDER BY m.asset_id FOR UPDATE"
      );
      const result = await syncShariahUniverse(client, qualifying);
      await client.query("COMMIT");
      return { ok: true, result: {
        policyVersion: TS_SHARIAH_V1,
        qualifying: qualifying.length,
        created: result.created,
        reactivated: result.reactivated,
        deactivated: result.deactivated,
      } };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  await shariahResearchRoutes(app, {
    connect,
    readExchangeSymbols,
    accountActorOf,
    installationOperatorOf,
    syncRegistry,
    listAllAssets: (userId) => packReads.listAllAssets(userId),
    getReviewPolicy: packReads.getReviewPolicy,
    trackedSymbols: async () => (await symbolRepo.listSymbols()).map((s) => s.symbol),
    loadContext: packReads.loadReviewPackContext,
    readVenueInstruments: dependencies.venueInstruments
      ?? ((venue) => providerRegistry.catalog(venue.providerId)),
    listListingAssets: shariah.listListingAssets,
  });

  /** One asset with the facts a reviewer needs: evidence, and the full immutable decision history. */
  app.get("/api/shariah/assets/:assetId", async (req, reply) => {
    const { assetId } = req.params as { assetId: string };
    if (!isDigits(assetId)) return reply.code(400).send({ error: "assetId must be numeric" });
    const userId = userIdOf(req);
    const asset = await shariah.getAssetById(assetId, userId);
    if (!asset) return reply.code(404).send({ error: "asset not found" });
    const [evidence, publications, citedEvidence] = await Promise.all([
      shariah.listEvidence(assetId, userId),
      shariah.listPublications(assetId, userId),
      shariah.listCitedEvidenceFromOtherAssets(assetId, userId),
    ]);
    return {
      asset, evidence,
      // R21 item 4: the original research's evidence a reused (cross-venue) decision cites. Read-only;
      // never offered for a new publication of this listing (publication requires this asset's own evidence).
      citedEvidence,
      // OWNER17:ACCT-B: the account's own publications name it; a shared legacy row names no one.
      publications: publications.map((p) => (p.scope === "legacy" ? { ...p, publishedBy: LEGACY_ACTOR } : p)),
    };
  });

  /**
   * Records a factual evidence note against an asset. Source material only —
   * this is not a verdict, carries no score, and fetches nothing itself.
   */
  app.post("/api/shariah/assets/:assetId/evidence", async (req, reply) => {
    const { assetId } = req.params as { assetId: string };
    if (!isDigits(assetId)) return reply.code(400).send({ error: "assetId must be numeric" });
    const actor = await accountActorOf(req);
    if (!("identity" in actor)) return reply.code(actor.status).send({ error: actor.error });
    if (!(await shariah.getAssetById(assetId, userIdOf(req)))) {
      return reply.code(404).send({ error: "asset not found" });
    }
    if (await shariah.countEvidenceOf(userIdOf(req)) >= MAX_EVIDENCE_PER_ACCOUNT) {
      return reply.code(409).send({ code: "too_many_evidence_notes",
        error: `Your account already has ${MAX_EVIDENCE_PER_ACCOUNT} evidence notes, the most one account can keep.` });
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    const text = (v: unknown): string | null => {
      const s = typeof v === "string" ? v.trim() : "";
      return s.length > 0 ? s : null;
    };
    const record = await shariah.addEvidence({
      assetId,
      createdByUser: userIdOf(req),
      url: text(b.url),
      title: text(b.title),
      publisher: text(b.publisher),
      retrievedAt: text(b.retrievedAt),
      excerpt: text(b.excerpt),
    });
    return reply.code(201).send(record);
  });

  /**
   * PUBLISH. The single deliberate act that can move an asset to SCREENED and
   * give it a public classification.
   *
   * There is no companion "reconfirm" or "set status" route: an UNSCREENED or
   * STALE asset reaches ELIGIBLE only by submitting this complete package
   * again, exactly as a never-reviewed asset would.
   */
  app.post("/api/shariah/assets/:assetId/publications", async (req, reply) => {
    const { assetId } = req.params as { assetId: string };
    if (!isDigits(assetId)) return reply.code(400).send({ error: "assetId must be numeric" });
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const publishedBy = operator.identity;

    const b = (req.body ?? {}) as Record<string, unknown>;
    const input: PublishShariahDecisionInput = {
      assetId,
      policyVersion: TS_SHARIAH_V1,
      classification: String(b.classification ?? "") as Classification,
      reason: typeof b.reason === "string" ? b.reason : "",
      prohibitedCategories: asStringArray(b.prohibitedCategories),
      evidenceIds: asStringArray(b.evidenceIds),
      reviewedAt: typeof b.reviewedAt === "string" ? b.reviewedAt : "",
      publishedBy,
      // OWNER17 SH-01 B1: the publishing account's own decision — never another's.
      ownerUserId: userIdOf(req),
    };
    // Refuse an incomplete review before taking a pooled connection. The
    // service asserts the same gate again — this is the cheap first pass, not
    // the authority.
    try {
      assertPublishableDecision(input);
    } catch (error) {
      if (error instanceof ShariahPublicationError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }

    const client = await connect();
    try {
      return reply.code(201).send(await publishShariahDecision(client, input));
    } catch (error) {
      if (error instanceof ShariahPublicationError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  /**
   * OWNER17 SH-01 B1: deliberately adopt legacy (installation-wide, pre-B1)
   * decisions as THIS account's own — `{ assetIds: [...] }` or `{ all: true }`.
   * Each adoption is a new publication owned by this account that names the
   * legacy row it came from; the legacy row is untouched. An asset this
   * account already decided, a STALE legacy decision and an asset with none
   * are refused per asset, with the reason. Same write permission as
   * publishing.
   */
  app.post("/api/shariah/legacy/adopt", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const b = (req.body ?? {}) as { assetIds?: unknown; all?: unknown };
    const assetIds = b.all === true && b.assetIds === undefined ? "all" as const
      : Array.isArray(b.assetIds) && b.assetIds.length > 0 && b.assetIds.length <= 5000
        && b.assetIds.every((v) => /^[0-9]+$/.test(String(v))) ? b.assetIds.map(String) : null;
    if (assetIds === null) {
      return reply.code(400).send({ error: "Choose the assets to adopt (assetIds), or all: true for every adoptable legacy decision." });
    }
    const client = await connect();
    try {
      await client.query("BEGIN");
      const result = await adoptLegacyDecisionsWithin(client, { userId: userIdOf(req), adoptedBy: operator.identity, assetIds });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      if (error instanceof ShariahPublicationError) return reply.code(400).send({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  });

  /**
   * R21 item 4 (R20-Q4): research reuse across venues for underlying assets the
   * curated mapping (`shariah/underlyingIdentity.ts`) verifies. GET shows this
   * account's findings, every mapped spot listing with its status and reason,
   * and the mapping's evidence; POST adopts the listings the account names,
   * `{ items: [{ instrumentId, fromPublicationId }] }`, each re-checked under
   * the registry locks and refused per listing with the reason. Same write
   * permission as publishing; only this account's rows are read or written.
   */
  app.get("/api/shariah/cross-venue", async (req) => {
    const client = await connect();
    try {
      return await crossVenueOverview(client, userIdOf(req));
    } finally {
      client.release();
    }
  });

  app.post("/api/shariah/cross-venue/adopt", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    let items;
    try {
      items = parseCrossVenueItems(((req.body ?? {}) as { items?: unknown }).items);
    } catch (error) {
      if (error instanceof ShariahPublicationError) return reply.code(400).send({ error: error.message });
      throw error;
    }
    const client = await connect();
    try {
      await client.query("BEGIN");
      const result = await adoptCrossVenueFindingsWithin(client, { userId: userIdOf(req), adoptedBy: operator.identity, items });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      if (error instanceof ShariahPublicationError) return reply.code(400).send({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  });

  /*
   * R20-08 (owner decision item 6): the account's personal stock-screening
   * methodology and its own equity facts. Every read and write is THIS
   * account's (`userIdOf`); the same write permission as publishing. Selecting
   * needs `confirm: true` (the page shows the effect statement first) and
   * changes nothing else: no decision is re-approved, crypto Mode and
   * decisions are untouched, nothing is sold.
   */
  const equityFailure = (reply: FastifyReply, error: unknown) => {
    if (error instanceof EquityFactsError) return reply.code(400).send({ error: error.message, problems: error.problems });
    if (error instanceof EquityMethodologyError) return reply.code(error.status).send({ error: error.message });
    throw error;
  };

  app.get("/api/shariah/equity-methodology", async (req) => {
    const userId = userIdOf(req);
    return {
      selected: await getEquityMethodology(userId),
      profiles: Object.values(EQUITY_PROFILES),
      changes: await listMethodologyChanges(userId),
    };
  });

  app.put("/api/shariah/equity-methodology", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const body = (req.body ?? {}) as { methodology?: unknown; confirm?: unknown };
    if (body.methodology !== null && !isEquityMethodology(body.methodology)) {
      return reply.code(400).send({ error: "methodology must be AAOIFI_SS21_TS1 or null (none)" });
    }
    if (body.confirm !== true) {
      return reply.code(400).send({ error: "changing the stock screening methodology needs confirm: true after reading its effect" });
    }
    try {
      const change = await setEquityMethodology(userIdOf(req), body.methodology, operator.identity);
      return { selected: change.to, previous: change.from };
    } catch (error) {
      return equityFailure(reply, error);
    }
  });

  app.get("/api/shariah/equity-facts", async (req) => {
    const userId = userIdOf(req);
    const selected = await getEquityMethodology(userId);
    const now = new Date();
    const rows = await listEquityFacts(userId);
    return {
      selected,
      // Each document evaluated under AAOIFI as a PREVIEW (the gate uses only the adopted one, and only once selected).
      factSets: rows.map((row) => ({ ...row, preview: evaluateUnder("AAOIFI_SS21_TS1", row.facts, now) })),
    };
  });

  app.post("/api/shariah/equity-facts/import", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const body = (req.body ?? {}) as { facts?: unknown; sourceLabel?: unknown };
    try {
      const row = await importEquityFacts(userIdOf(req), body.facts, operator.identity,
        typeof body.sourceLabel === "string" ? body.sourceLabel : null);
      return { factSet: { ...row, preview: evaluateUnder("AAOIFI_SS21_TS1", row.facts) } };
    } catch (error) {
      return equityFailure(reply, error);
    }
  });

  app.post("/api/shariah/equity-facts/:factSetId/adopt", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    try {
      const row = await adoptEquityFacts(userIdOf(req), (req.params as { factSetId: string }).factSetId, operator.identity);
      return { factSet: { ...row, preview: evaluateUnder("AAOIFI_SS21_TS1", row.facts) } };
    } catch (error) {
      return equityFailure(reply, error);
    }
  });

  /*
   * OWNER17 SH-01 B2: share completed decisions between accounts.
   *
   * Export reads only this account's own completed decisions. Preview
   * validates and classifies a file and writes nothing. Adopt re-validates the
   * file and records the chosen items as this account's own decisions, each
   * naming its source; conflicts only when chosen one by one.
   *
   * OWNER17:ACCT-B: every signed-in account exports, previews and ADOPTS into
   * its OWN account (`resolveAccountActor`). Review F1 kept adopting closed
   * until accounts could also publish; they now can (the same rule as
   * publishing), so both are open together. An adopted file only ever writes
   * the adopting account's records.
   */
  app.get("/api/shariah/exchange/decisions", async (req) => {
    const client = await connect();
    try {
      return { decisions: await listExportableDecisions(client, userIdOf(req)) };
    } finally {
      client.release();
    }
  });

  app.get("/api/shariah/exchange/export", async (req, reply) => {
    const q = req.query as { all?: string; assetIds?: string | string[]; label?: string };
    let assetIds: string[] | "all";
    if (q.all === "true" && q.assetIds === undefined) assetIds = "all";
    else if (q.assetIds !== undefined && q.all === undefined) {
      assetIds = (Array.isArray(q.assetIds) ? q.assetIds : [q.assetIds]).flatMap((v) => String(v).split(",")).map((v) => v.trim());
    } else {
      return reply.code(400).send({ error: "Choose the decisions to export (assetIds), or all=true for every completed decision." });
    }
    const client = await connect();
    try {
      const doc = await buildDecisionExport(client, { userId: userIdOf(req), assetIds, label: q.label });
      if (doc.itemCount === 0) return reply.code(400).send({ error: "You have no completed decisions to export yet." });
      reply.header("content-disposition", `attachment; filename="shariah-decisions-${doc.exportedAt.replace(/[:.]/g, "-")}.json"`);
      return doc;
    } catch (error) {
      if (error instanceof ShariahExchangeError) return reply.code(error.status).send({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  });

  app.post("/api/shariah/exchange/preview", { bodyLimit: MAX_EXCHANGE_BYTES }, async (req, reply) => {
    const actor = await accountActorOf(req);
    if (!("identity" in actor)) return reply.code(actor.status).send({ error: actor.error });
    const client = await connect();
    try {
      return await previewDecisionImport(client, req.body, userIdOf(req));
    } catch (error) {
      if (error instanceof ShariahExchangeError) return reply.code(error.status).send({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  });

  app.post("/api/shariah/exchange/adopt", { bodyLimit: MAX_EXCHANGE_BYTES }, async (req, reply) => {
    const actor = await accountActorOf(req);
    if (!("identity" in actor)) return reply.code(actor.status).send({ error: actor.error });
    let parsed: ReturnType<typeof parseAdoptRequest>;
    try {
      parsed = parseAdoptRequest(req.body);
    } catch (error) {
      if (error instanceof ShariahExchangeError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
    const client = await connect();
    try {
      // Chunked: one transaction per ADOPT_CHUNK items (review F4); the function owns them.
      return await adoptDecisionImport(client, {
        document: parsed.document, userId: userIdOf(req), adoptedBy: actor.identity, request: parsed.request });
    } catch (error) {
      if (error instanceof ShariahExchangeError) {
        // Recheck R1: a part-way stop carries the underlying failure for the log, never for the page.
        if (error.cause) req.log.error({ err: error.cause }, "shariah adopt stopped part-way");
        return reply.code(error.status).send({ error: error.message });
      }
      if (error instanceof ShariahPublicationError) return reply.code(400).send({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  });

  /** Freezes THIS account's current decisions into a new immutable snapshot. */
  app.post("/api/shariah/snapshots", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const createdBy = operator.identity;
    const client = await connect();
    try {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM shariah_universe_snapshots
          WHERE owner_user_id = $1 AND created_at > now() - interval '24 hours'`, [userIdOf(req)]);
      if ((rows[0]?.n ?? 0) >= MAX_SNAPSHOTS_PER_ACCOUNT_PER_DAY) {
        return reply.header("retry-after", "3600").code(429).send({ code: "too_many_snapshots",
          error: `Your account already froze ${MAX_SNAPSHOTS_PER_ACCOUNT_PER_DAY} snapshots in the last 24 hours. Try again later.` });
      }
      const snapshot = await createShariahUniverseSnapshot(client, { createdBy, ownerUserId: userIdOf(req) });
      return reply.code(201).send(snapshot);
    } finally {
      client.release();
    }
  });

  // ── Batch review workflow: export a pack, import the researched results ───

  /**
   * Download the next batch to research. Defaults to 20 assets, ordered
   * STALE -> UNSCREENED -> REVIEW, and by construction carries only registry
   * facts and the TS_SHARIAH_V1 instructions — no session, credential, user
   * identity, position or unrelated database state. It is written to be handed
   * to a third party.
   */
  app.get("/api/shariah/review-pack", async (req, reply) => {
    const q = req.query as {
      size?: string; includeSettled?: string; includeUnavailable?: string;
      assetIds?: string | string[];
    };
    /*
     * `assetIds` is the operator choosing WHAT gets researched, rather than
     * taking the next twenty in queue order. Everything about it is refused
     * loudly before any registry read: a malformed or duplicate id, more than
     * one pack can carry, or a `size` beside it — a size smaller than the
     * selection would silently drop assets the operator picked by name.
     */
    let explicitIds: string[] | undefined;
    if (q.assetIds !== undefined) {
      const selection = parseAssetIdSelection(q.assetIds);
      if (!selection.ok) return reply.code(400).send({ error: selection.error });
      if (q.size !== undefined) {
        return reply.code(400).send({
          error: "assetIds and size cannot be combined: an explicit selection is the whole pack",
        });
      }
      explicitIds = selection.ids;
    }
    const viewerId = userIdOf(req);
    const [assets, reviewPolicy] = await Promise.all([
      packReads.listAllAssets(viewerId), packReads.getReviewPolicy(viewerId),
    ]);
    if (explicitIds) {
      const unknown = unknownAssetIds(assets, explicitIds);
      if (unknown.length > 0) {
        return reply.code(400).send({
          error: `unknown assetIds: ${unknown.join(", ")} — not in the Shariah registry`,
          unknownAssetIds: unknown,
        });
      }
    }
    const now = Date.now();
    /*
     * A settled decision nobody has revisited in a year is exactly what a
     * pack's twenty slots should be spending themselves on — after everything
     * that has never been settled at all. Surfacing it here is the whole of
     * the time-based re-review: the asset is not demoted, its verdict still
     * stands, and it simply reaches the front of the queue.
     */
    const dueForReReview = new Set(
      assets.filter((a) => isDueForReReview(a, reviewPolicy, now)).map((a) => a.assetId));
    const { batch, needsReviewTotal, batchSize } = selectReviewBatch(assets as ReviewPackSource[], {
      batchSize: q.size === undefined ? DEFAULT_REVIEW_BATCH_SIZE : normalizeBatchSize(Number(q.size)),
      includeSettled: q.includeSettled === "true",
      includeUnavailable: q.includeUnavailable === "true",
      dueForReReview,
      assetIds: explicitIds,
    });

    const { publications, evidence } = await packReads.loadReviewPackContext(batch.map((a) => a.assetId), viewerId);
    return buildReviewPack(
      batch.map((asset) => ({
        ...asset,
        priorPublication: publications.get(asset.assetId) ?? null,
        priorEvidence: evidence.get(asset.assetId) ?? [],
      })),
      { generatedAt: new Date().toISOString(), batchSize, needsReviewTotal }
    );
  });

  /**
   * Dry run. Validates the researched file against the live registry and
   * reports what WOULD be published, so the operator sees the counts and any
   * problems before approving. Writes nothing.
   *
   * It returns the WHOLE of each decision — reason, the six answers, every
   * evidence citation, the uncertainties — because this is the last look
   * before up to a hundred immutable publications. It used to return a name,
   * an evidence count and a status, so the "review" step was a rubber stamp:
   * the operator approved verdicts whose grounds they had no way to read.
   */
  app.post("/api/shariah/review-results/preview", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const client = await connect();
    try {
      const { parsed, counts } = await previewShariahReviewResults(client, req.body, userIdOf(req));
      // Older research cannot replace a newer batch rejection (checked again, under lock, on import).
      await refuseOlderThanRejections(client, parsed, userIdOf(req));
      return {
        reviewReceipt: issueReviewReceipt(req.user?.id ?? operator.identity, req.body),
        policyVersion: parsed.policyVersion,
        researchCompletedAt: parsed.researchCompletedAt,
        packGeneratedAt: parsed.packGeneratedAt,
        assetCount: parsed.results.length,
        counts,
        /** The assets the import request must acknowledge, in file order. */
        acknowledgementRequired: parsed.results
          .filter(requiresUncertaintyAcknowledgement).map((r) => r.assetId),
        results: parsed.results.map((r) => ({
          assetId: r.assetId, baseAsset: r.baseAsset, classification: r.classification,
          reason: r.reason, answers: r.answers,
          prohibitedCategories: r.prohibitedCategories, evidenceCount: r.evidence.length,
          evidence: r.evidence.map((e) => ({
            url: e.url, title: e.title, publisher: e.publisher, retrievedAt: e.retrievedAt, note: e.note,
          })),
          unresolvedUncertainties: r.unresolvedUncertainties,
          requiresAcknowledgement: requiresUncertaintyAcknowledgement(r),
        })),
      };
    } catch (error) {
      if (error instanceof ShariahReviewImportError) {
        return reply.code(400).send({ error: error.message, issues: error.issues });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  /**
   * IMPORT & PUBLISH. This single request is the explicit human approval for
   * the whole researched batch — the operator approves 20 assets once, not 20
   * times — and every decision in it goes through the same publication
   * authority a hand-entered one does.
   *
   * `?acknowledgedAssetIds=` is the operator's per-asset sign-off on ELIGIBLE
   * results that list unresolved uncertainties. It is a request parameter, not
   * a document field, because the document was written by a model and must
   * not be able to acknowledge itself. A missing or surplus acknowledgement
   * refuses the whole import with a 400 naming the asset and the field.
   */
  app.post("/api/shariah/review-results/import", async (req, reply) => {
    const operator = await accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const publishedBy = operator.identity;
    let acknowledgedAssetIds: string[];
    try {
      acknowledgedAssetIds = parseAcknowledgedAssetIds(
        (req.query as { acknowledgedAssetIds?: unknown }).acknowledgedAssetIds);
    } catch (error) {
      if (error instanceof ShariahReviewImportError) {
        return reply.code(400).send({ error: error.message, issues: error.issues });
      }
      throw error;
    }
    const receipt = req.headers["x-shariah-review-receipt"];
    if (!matchesReviewReceipt(receipt, req.user?.id ?? publishedBy, req.body)) {
      return reply.code(409).send({ error: "The checked results changed or the review expired. Check the file again before publishing." });
    }
    const checkedAt = reviewReceiptIssuedAt(receipt as string);
    const client = await connect();
    try {
      const summary = await importShariahReviewResults(client, {
        document: req.body, publishedBy, acknowledgedAssetIds, ownerUserId: userIdOf(req),
        // A receipt publishes once: anything published for these assets after
        // the check (this same import replayed, or a newer decision) refuses it.
        checkReviewedRegistry: async (registry, parsed) => {
          const newer = [...registry.values()].filter((a) => a.lastPublishedAt && Date.parse(a.lastPublishedAt) > checkedAt);
          if (newer.length > 0) {
            throw new ShariahPublicationError(
              `A decision for ${newer.map((a) => a.baseAsset).join(", ")} was published after this file was checked. ` +
              "Nothing was published. Check the file again to see the current decisions before publishing.");
          }
          // Under the mapping locks a batch rejection also takes, in the publishing transaction.
          await refuseOlderThanRejections(client, parsed, userIdOf(req));
        },
      });
      return reply.code(201).send(summary);
    } catch (error) {
      if (error instanceof ShariahReviewImportError) {
        return reply.code(400).send({ error: error.message, issues: error.issues });
      }
      if (error instanceof ShariahPublicationError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  // ── Shariah Mode ──────────────────────────────────────────────────────────

  /*
   * The stored mode, plus what the execution bot says its own floor is.
   *
   * The two are set together and should agree; they can come apart if a mode
   * change half-applied, and nothing re-converges them on its own. Reporting
   * the bot's answer here is what turns that from silent drift into something
   * an operator can see and fix — without any polling loop, because this is
   * read only when someone asks. `botMode: null` means unreachable, which is
   * "unknown", not "off".
   */
  app.get("/api/shariah/mode", async (req) => {
    const userId = userIdOf(req);
    /*
     * OWNER17:ACCT-B review H1: the Bot's installation floor (BUYs that carry
     * no account's decision: direct webhooks, unclaimed automations) follows
     * ONLY the installation owner's Mode, the account that owns all existing
     * Bot data. Another account's Mode governs only its own trades, and that
     * account is told so — without reading the Bot, so the owner's floor (and
     * therefore the owner's Mode) is never disclosed to it.
     */
    /*
     * OWNER17 ACCT-C: every account now has its OWN Bot floor (the Bot's
     * `account:<id>` scope), which governs only its own bots and orders, so
     * every account reads its own. The owner's is the installation floor (it
     * also governs legacy unassigned senders). A floor the Bot has not been
     * told yet is reported as unknown, never as the installation's value, so
     * the owner's Mode is never disclosed to another account.
     */
    const owner = ownsInstallationFloor(userId);
    const [mode, read] = await Promise.all([readMode(userId),
      readBotShariahMode(botEnforcementDeps, owner ? undefined : userId)]);
    const bot = read && (owner || read.source === "account") ? read : null;
    /*
     * Whether a Bot control channel is configured at all is stated on every
     * read. Without it the console could only tell "no channel" from "Bot
     * unreachable" right after a mode change (the PUT's `botFloorPushed`), so
     * a reload turned "Bot floor: not armed — no control channel is configured"
     * into "unknown — the Bot could not be reached": two accounts of one state.
     */
    return {
      mode,
      policyVersion: TS_SHARIAH_V1,
      botFloorApplies: true,
      botControlChannel: botEnforcementDeps.controlChannelConfigured ?? isManualControlChannelConfigured(),
      botMode: bot?.mode ?? null,
      botFloorExpected: mode,
      inSync: bot === null ? null : bot.mode === mode,
    };
  });

  /**
   * The mode lives server-side because the gate is server-side. The browser
   * toggle calls this and then renders whatever the server reports; it never
   * holds the authoritative value.
   */
  app.put("/api/shariah/mode", async (req, reply) => {
    const mode = (req.body as { mode?: unknown } | null)?.mode;
    if (!isShariahMode(mode)) {
      return reply.code(400).send({ error: 'mode must be "off" or "enforce"' });
    }
    const resolved = await accountActorOf(req);
    if (!("identity" in resolved)) return reply.code(resolved.status).send({ error: resolved.error });
    const operator = resolved.identity;
    // OWNER17 SH-01 B1: this account's Mode, and only this account's.
    const userId = userIdOf(req);
    /*
     * OWNER17:ACCT-B review H1, kept: an account that does not own the
     * installation floor never moves it (no effect on the owner's webhook bots
     * or unclaimed automations). OWNER17 ACCT-C: it moves its OWN Bot floor
     * instead (`account:<id>`), which governs only its own bots and orders —
     * with the same stricter-first ordering as the owner's. The owner's change
     * sets the installation floor AND its own account floor, so its own bots
     * (assigned to it by the Bot's ownership step) follow it too.
     */
    const floors: (string | undefined)[] = ownsInstallationFloor(userId) ? [undefined, userId] : [userId];
    const pushFloors = async (to: ShariahMode): Promise<{ pushed: boolean }> => {
      let pushed = false;
      for (const account of floors) pushed = (await pushShariahModeToBot(to, botEnforcementDeps, account)).pushed || pushed;
      return { pushed };
    };
    // Review #6: store, "does anyone else enforce" and the floor push run as one
    // critical section, so two accounts changing at once cannot leave the floor
    // off while one of them enforces.
    return serializeFloorChange(async () => {
      const previousMode = await readMode(userId);
      /*
       * The audit row is written after the change has actually landed, and never
       * blocks it: `app_settings` held this switch as one mutable key/value row
       * with a single `updated_at`, so "someone turned it off at some point" was
       * the only recoverable fact about the one control that governs religious
       * compliance for the whole installation. Every publication here is
       * append-only and attributed; the switch deciding whether publications are
       * enforced at all was not. A failure to record is logged and swallowed —
       * a mode change must never fail because its own audit row did.
       */
      const audit = async (pushed: boolean): Promise<void> => {
        if (previousMode === mode) return;
        try {
          await recordModeChange({
            userId, fromMode: previousMode, toMode: mode,
            changedBy: operator,
            botFloorPushed: pushed, policyVersion: TS_SHARIAH_V1,
          });
        } catch (error) {
          req.log.warn({ error }, "Shariah mode changed but the audit row could not be written");
        }
      };
      /*
       * The mode is not only Platform state. The execution Bot accepts signals
       * this Platform never sees — a direct TradingView webhook, authenticated by
       * a per-bot secret — and it can only refuse those if it has been TOLD this
       * installation enforces. Nothing else can tell it: the Bot remembers
       * enforcement per sender scope, and no Platform-originated request ever
       * lands on the webhook sender's scope.
       *
       * So the push is part of the change, not a side effect of it, and the order
       * is chosen so every intermediate state is the stricter one:
       *
       *   enforce — arm the Bot first, then persist. R25 audit M-2: if the
       *             Bot cannot be armed the Mode is STILL stored (every Platform
       *             path enforces at once), the answer says the Bot is not armed
       *             (`botSync: "pending"`), and the arming is retried.
       *   off     — persist first, disarm after; a Bot that cannot be told keeps
       *             the floor it had and is never loosened by a retry.
       */
      try {
        if (mode === "enforce") {
          /*
           * `pushed` is reported, never assumed. It is true only when the Bot
           * answered with the floor it was actually asked for; it is false only
           * when this installation has no Bot control channel configured at all,
           * which is a real deployment and not a success to be claimed. Anything
           * in between raises, below. R25 audit M-2: a raise no longer stops
           * the store; the 200 then carries `botSync: "pending"`, `inSync:
           * false` and a `warning`, so a 200 alone still never means armed.
           */
          let pushed = false;
          let botSyncFailure: string | null = null;
          try {
            ({ pushed } = await pushFloors("enforce"));
          } catch (error) {
            // R25 audit M-2: a Bot that cannot be armed no longer stops the Platform from enforcing.
            if (!(error instanceof ShariahBotSyncError)) throw error;
            botSyncFailure = error.message;
          }
          try {
            const stored = await writeMode(mode, userId);
            await audit(pushed);
            if (botSyncFailure === null) {
              pendingFloorArming.delete(userId);
              return { mode: stored, policyVersion: TS_SHARIAH_V1, botFloorApplies: true, botFloorPushed: pushed };
            }
            pendingFloorArming.add(userId);
            refusalLogged.delete(userId);
            scheduleFloorRetry();
            req.log.warn({ userId }, "Shariah Mode ON stored; Bot floor not armed yet, retrying");
            return { mode: stored, policyVersion: TS_SHARIAH_V1, botFloorApplies: true,
              botSync: "pending" as const, inSync: false,
              warning: "Your Shariah Mode is ON, and every order this Platform places for your account is " +
                "checked from now on. The execution Bot could not be armed yet, so a signal sent straight to " +
                "a Bot webhook is not yet refused by the Bot's own floor. This Platform keeps retrying until " +
                `the Bot confirms. ${botSyncFailure}` };
          } catch (storeError) {
            if (botSyncFailure !== null) {
              // Neither side moved (or the Bot only partly did, which is stricter): nothing is claimed.
              throw new ShariahBotSyncError(
                "Shariah Mode was not turned on: this Platform could not record it (" +
                (storeError instanceof Error ? storeError.message : String(storeError)) +
                "), and " + botSyncFailure + " Try again.");
            }
            /*
             * The bot is now armed and this Platform is not. That is the SAFE
             * direction — the webhook path the push exists to protect is closed,
             * and every Platform-originated path keeps the behaviour it had — but
             * the operator asked for a change that only half happened, and a
             * generic 500 would not tell them that. Naming both sides is what
             * makes it fixable.
             */
            throw new ShariahModeDriftError("enforce", await readMode(userId),
              storeError instanceof Error ? storeError.message : String(storeError));
          }
        }
        const stored = await writeMode(mode, userId);
        pendingFloorArming.delete(userId);
        // OWNER17:ACCT-B review H1: the installation floor is the owner's alone, so only the
        // owner's OFF lowers it; any other account's OFF lowers its own floor only.
        let pushed: boolean;
        try {
          ({ pushed } = await pushFloors("off"));
        } catch (error) {
          if (!(error instanceof ShariahBotSyncError)) throw error;
          /*
           * R25 audit M-2: the Mode IS off on this Platform (stored first); the
           * Bot keeps enforcing its floor, the stricter side, and is not
           * lowered behind the operator's back by a retry. The change is
           * audited (it happened) and the answer says what is true.
           */
          await audit(false);
          throw new ShariahBotSyncError(
            "Your Shariah Mode is now OFF on this Platform, but " + error.message +
            " The execution Bot keeps the floor it had (enforcing, if it was armed) until it confirms OFF: " +
            "use Re-send to Bot on the Shariah page once the Bot is reachable.");
        }
        await audit(pushed);
        return { mode: stored, policyVersion: TS_SHARIAH_V1, botFloorApplies: true, botFloorPushed: pushed };
      } catch (error) {
        if (error instanceof ShariahBotSyncError) {
          return reply.code(error.status).send({ error: error.message, mode: await readMode(userId) });
        }
        if (error instanceof ShariahModeDriftError) {
          return reply.code(error.status).send({
            error: error.message, mode: error.storedMode, botMode: error.botMode, inSync: false });
        }
        throw error;
      }
    });
  });

  /**
   * The one status answer the trading surfaces read.
   *
   * It returns the GATE's own decision for a hypothetical BUY, not raw registry
   * fields for a component to interpret: Screener, chart and the manual panel
   * all show what the backend would actually do, so a UI can never disagree
   * with enforcement. `sellAllowed` is a constant true and is stated explicitly
   * so no surface has to infer it.
   */
  app.get("/api/shariah/status", async (req, reply) => {
    const { symbol, symbols } = req.query as { symbol?: unknown; symbols?: unknown };
    const userId = userIdOf(req);
    const answer = (shown: string, decision: Awaited<ReturnType<typeof evaluateShariahGate>>) => ({
      symbol: shown,
      mode: decision.context.mode,
      shariah: decision.context,
      buyAllowed: decision.allowed,
      buyBlockedReason: decision.reason,
      sellAllowed: true,
      // R20-09: set when the instrument's type settled the status (no decision was read).
      instrumentRule: decision.instrumentRule,
      // R20-08: the account's stock methodology and its per-condition evaluation, when it answered.
      equity: decision.equity ?? null,
    });
    /*
     * OWNER17 SH-01C: many listings in one read (the Screener's rows), each
     * answered by the same gate as a single symbol — a compact Binance pair or
     * an exact canonical instrument id, never a ticker match across venues.
     * The account's Mode is read once so every answer in the list agrees.
     */
    if (typeof symbols === "string") {
      const list = [...new Set(symbols.split(",").map((s) => s.trim()).filter((s) => s.length > 0))];
      if (list.length === 0) return reply.code(400).send({ error: "symbols is required" });
      if (list.length > MAX_STATUS_SYMBOLS) {
        return reply.code(400).send({ error: `at most ${MAX_STATUS_SYMBOLS} symbols per request` });
      }
      const mode = await (gateDeps.readMode ?? getShariahMode)(userId);
      const deps: ShariahGateDeps = { ...gateDeps, readMode: async () => mode };
      const statuses = [];
      for (const requested of list) {
        // Echoed exactly as asked, so the caller can key each answer by its own identity.
        statuses.push(answer(requested, await evaluateShariahGate({ symbol: requested, side: "BUY", userId }, deps)));
      }
      return { mode, policyVersion: TS_SHARIAH_V1, statuses };
    }
    if (typeof symbol !== "string" || symbol.trim().length === 0) {
      return reply.code(400).send({ error: "symbol is required" });
    }
    return answer(symbol.trim().toUpperCase(), await evaluateShariahGate({ symbol, side: "BUY", userId }, gateDeps));
  });

  // ── Research-facing read contract ─────────────────────────────────────────

  app.get("/api/shariah/snapshots", async (req) => {
    const { limit } = req.query as { limit?: string };
    const snapshots = await shariah.listSnapshots(userIdOf(req), Number(limit) || 50);
    return { policyVersion: TS_SHARIAH_V1, snapshots: snapshots.map(namedForEveryone) };
  });

  app.get("/api/shariah/snapshots/latest", async (req, reply) => {
    const meta = await shariah.getLatestSnapshotMeta(userIdOf(req));
    if (!meta) return reply.code(404).send({ error: "no snapshot has been created yet" });
    const snapshot = await shariah.getSnapshot(meta.snapshotId, userIdOf(req));
    return snapshot ? namedForEveryone(snapshot) : snapshot;
  });

  app.get("/api/shariah/snapshots/:snapshotId", async (req, reply) => {
    const { snapshotId } = req.params as { snapshotId: string };
    if (!isDigits(snapshotId)) return reply.code(400).send({ error: "snapshotId must be numeric" });
    const snapshot = await shariah.getSnapshot(snapshotId, userIdOf(req));
    if (!snapshot) return reply.code(404).send({ error: "snapshot not found" });
    return namedForEveryone(snapshot);
  });
}
