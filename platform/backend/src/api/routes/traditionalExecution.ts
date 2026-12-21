import { createHash } from "node:crypto";
import { userIdOf } from "../../security/requestUser";
import type { FastifyInstance, FastifyReply } from "fastify";
import { config } from "../../config";
import { canonicalJson, ManualBotError, traditionalBotRequest, type ManualBotRequestInput } from "../../manualTrading/client";
import { effectiveListingStatus, normalizeCanonicalInstrumentId, type CanonicalInstrument } from "../../market/model";
import { providerRegistry } from "../../market/providers";
import type { ProviderRegistry } from "../../market/registry";
import { cmeGlobexSessionOpen, oandaFxSessionOpen } from "../../market/traditionalMarkets";
import * as liveSafety from "../../repositories/liveSafety";
import { assertOpeningNotHalted, type ExecutionControls } from "../../operations/newExposureHalt";
import {
  assertShariahScopeAllowed, ShariahExposureBlockedError, type ShariahGateDeps,
} from "../../shariah/gate";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const ALLOWED = new Set(["deploymentId", "dedupeKey", "barTime", "canonicalInstrumentId", "side", "positionEffect",
  "quantity", "orderType", "limitPrice"]);
/*
 * X5 order contract v2 (R21-X5, owner decision 5): the caller names the
 * position effect, with the X4 equities vocabulary. The side must agree with
 * it; the Shariah gate decides on it (an opening is new exposure, CLOSE_LONG
 * and COVER_SHORT are exits); and the Bot verifies it against the provider's
 * position and sends exits reduce-only. A v1 side-only order is refused.
 */
const POSITION_EFFECTS = ["OPEN_LONG", "CLOSE_LONG", "OPEN_SHORT", "COVER_SHORT"] as const;
type PositionEffect = typeof POSITION_EFFECTS[number];
const SIDE_BY_EFFECT = { OPEN_LONG: "BUY", CLOSE_LONG: "SELL", OPEN_SHORT: "SELL", COVER_SHORT: "BUY" } as const;

const bodyRecord = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ManualBotError("invalid request body", 400);
  const body = value as Record<string, unknown>;
  const forbidden = Object.keys(body).find((key) => !ALLOWED.has(key));
  if (forbidden) throw new ManualBotError(`unsupported or provider-derived field: ${forbidden}`, 400);
  return body;
};
const text = (body: Record<string, unknown>, key: string) => {
  if (typeof body[key] !== "string" || !body[key]) throw new ManualBotError(`${key} is required`, 400);
  return body[key] as string;
};
const decimal = (body: Record<string, unknown>, key: string, optional = false) => {
  const value = body[key]; if (optional && value === undefined) return undefined;
  if (typeof value !== "string" || !DECIMAL.test(value) || Number(value) <= 0) throw new ManualBotError(`${key} must be a positive decimal string`, 400);
  return value;
};
const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
async function send<T>(reply: FastifyReply, action: () => Promise<T>): Promise<T | void> {
  try { return await action(); }
  catch (error) {
    // A Shariah refusal is an answer carrying the mode and policy that produced it.
    if (error instanceof ShariahExposureBlockedError) {
      return reply.code(error.status).send({ error: error.message, shariah: error.context });
    }
    if (error instanceof ManualBotError) return reply.code(error.status).send({ error: error.message });
    throw error;
  }
}
async function resolve(registry: ProviderRegistry, id: string): Promise<CanonicalInstrument | null> {
  const venue = id.split(":")[2]; if (!venue) return null;
  for (const provider of registry.forVenue(venue)) {
    if (provider.catalog.availability.support !== "supported") continue;
    const found = (await registry.catalog(provider.id))
      .find((row) => row.identity.canonicalId === id);
    if (found) return found;
  }
  return null;
}

export async function traditionalExecutionRoutes(app: FastifyInstance, dependencies: {
  registry?: ProviderRegistry; now?: () => number; botRequest?: (input: ManualBotRequestInput) => Promise<unknown>;
  claimIntent?: typeof liveSafety.claimIntent; resolveIntent?: typeof liveSafety.resolveIntent;
  /** Mode reader, so the scope refusal is provable without a database. */
  shariah?: ShariahGateDeps;
  /** R25 audit L-1: the halt/pause read (installation + this account), injectable for tests. */
  executionControls?: (account: string) => Promise<ExecutionControls>;
} = {}): Promise<void> {
  const registry = dependencies.registry ?? providerRegistry; const now = dependencies.now ?? Date.now;
  const botRequest = dependencies.botRequest ?? traditionalBotRequest;
  const claimIntent = dependencies.claimIntent ?? liveSafety.claimIntent;
  const resolveIntent = dependencies.resolveIntent ?? liveSafety.resolveIntent;
  const shariahDeps: ShariahGateDeps = dependencies.shariah ?? {};
  app.get("/api/traditional-execution/v1/state", async (_req, reply) => send(reply, async () =>
    config.traditionalPaperExecutionEnabled ? botRequest({ method: "GET", path: "/api/traditional-execution/v1/state" })
      : { enabled: false, environments: ["OANDA_PRACTICE", "IBKR_PAPER"], externalHandshake: "UNVERIFIED_DISABLED",
        productionActivationAvailable: false }));
  app.post("/api/traditional-execution/v1/orders", async (req, reply) => send(reply, async () => {
    if (!config.traditionalPaperExecutionEnabled) throw new ManualBotError("traditional paper/practice execution is disabled", 404);
    const body = bodyRecord(req.body); const deploymentId = text(body, "deploymentId");
    const dedupeKey = text(body, "dedupeKey"); const barTime = Number(body.barTime);
    if (!UUID.test(deploymentId) || !/^[A-Za-z0-9:_-]{15,160}$/.test(dedupeKey) || !Number.isSafeInteger(barTime) || barTime <= 0) {
      throw new ManualBotError("durable deployment/dedupe/bar identity is invalid", 400);
    }
    const requested = text(body, "canonicalInstrumentId"); const canonicalId = normalizeCanonicalInstrumentId(requested);
    if (!canonicalId || canonicalId !== requested) throw new ManualBotError("canonicalInstrumentId is invalid", 422);
    const side = text(body, "side"); if (side !== "BUY" && side !== "SELL") throw new ManualBotError("side must be BUY or SELL", 422);
    if (body.positionEffect === undefined) {
      throw new ManualBotError("positionEffect is required (OPEN_LONG, CLOSE_LONG, OPEN_SHORT or COVER_SHORT); "
        + "a side-only X5 order cannot tell opening from closing and is refused", 422);
    }
    const positionEffect = text(body, "positionEffect") as PositionEffect;
    if (!POSITION_EFFECTS.includes(positionEffect)) throw new ManualBotError("positionEffect must be OPEN_LONG, CLOSE_LONG, OPEN_SHORT or COVER_SHORT", 422);
    if (SIDE_BY_EFFECT[positionEffect] !== side) throw new ManualBotError("side does not match positionEffect", 422);
    const quantity = decimal(body, "quantity")!; const orderType = text(body, "orderType");
    if (orderType !== "MARKET" && orderType !== "LIMIT") throw new ManualBotError("orderType must be MARKET or LIMIT", 422);
    const limitPrice = decimal(body, "limitPrice", true);
    if ((orderType === "LIMIT") !== Boolean(limitPrice)) throw new ManualBotError("LIMIT requires limitPrice and MARKET forbids it", 422);
    const instrument = await resolve(registry, canonicalId);
    if (!instrument) throw new ManualBotError("canonical instrument is unavailable", 404);
    if (instrument.referenceIndex) throw new ManualBotError("cash/reference indices are read-only and cannot route to orders", 422);
    if (instrument.derivative.kind === "continuous_series") throw new ManualBotError("continuous futures series are research-only and cannot route to orders", 422);
    if (!instrument.fx && !instrument.futures) throw new ManualBotError("instrument is not an X5 FX/futures instrument", 422);
    if (!instrument.execution.availability.paper) throw new ManualBotError("instrument has no paper/practice capability", 422);
    const observedAt = now();
    if (effectiveListingStatus(instrument, observedAt) !== "active") throw new ManualBotError("contract/listing is stale or expired", 422);
    const open = instrument.fx ? oandaFxSessionOpen(observedAt) : cmeGlobexSessionOpen(observedAt);
    if (!open) throw new ManualBotError("provider/exchange session is closed; order was not sent to Bot", 422);
    if (instrument.futures && !Number.isInteger(Number(quantity))) throw new ManualBotError("futures quantity must be whole contracts", 422);
    if (limitPrice && instrument.precision.priceTick.state === "known") {
      const ticks = Number(limitPrice) / instrument.precision.priceTick.value;
      if (Math.abs(ticks - Math.round(ticks)) > 1e-8) throw new ManualBotError("limitPrice is off the contract/pair tick", 422);
    }
    const environment = instrument.fx ? "OANDA_PRACTICE" : "IBKR_PAPER";
    const command = { environment, canonicalInstrumentId: canonicalId, providerId: instrument.listing.providerId,
      providerSymbol: instrument.listing.providerSymbol, instrumentType: instrument.fx ? "FX_PAIR" : "FUTURE",
      side, positionEffect, positionDirection: positionEffect.endsWith("LONG") ? "LONG" : "SHORT", quantity, orderType,
      ...(limitPrice ? { limitPrice } : {}), priceBasis: instrument.fx ? (side === "BUY" ? "ASK" : "BID") : "EXCHANGE_ORDER",
      session: { open: true, observedAt: new Date(observedAt).toISOString(), calendarId: instrument.sessions.calendarId },
      contract: instrument.futures ? { root: instrument.futures.root, contractCode: instrument.futures.contractCode,
        expiry: instrument.futures.expiry, multiplier: instrument.futures.multiplier, tickSize: instrument.futures.tickSize,
        tickValue: instrument.futures.tickValue } : undefined };
    /*
     * Shariah, decided on the position effect (R21-X5; closes REVIEW-R20-09
     * MEDIUM-1). TS_SHARIAH_V1 makes no finding about FX and excludes futures
     * by type, so while enforcing any OPENING (long or short) is refused, and
     * the two exits — CLOSE_LONG (SELL) and COVER_SHORT (BUY to cover) — are
     * never refused and never even read the mode. Before v2 this route had only
     * a side: a SELL that opened a short passed, and a BUY that covered a short
     * was refused. The exit is safe to clear because the Bot checks the effect
     * against the provider position and sends it REDUCE_ONLY (OANDA), so a
     * declared exit cannot fill as new exposure. Gated before the intent is
     * claimed, so a refused order consumes no dedupe identity. No block travels
     * (see `shariahScopeContract.test.ts`).
     */
    const opening = positionEffect === "OPEN_LONG" || positionEffect === "OPEN_SHORT";
    // R25 audit L-1: a halt or pause refuses an opening (long or short); a close or cover still goes.
    await assertOpeningNotHalted({ opening, account: userIdOf(req), read: dependencies.executionControls });
    // R20-09: a futures contract is a conventional derivative (excluded by type);
    // an FX pair or metal is a contract whose policy is unresolved.
    await assertShariahScopeAllowed({ scope: instrument.futures ? "derivative" : "traditional",
      side: opening ? "BUY" : "SELL", userId: userIdOf(req) }, shariahDeps);
    const claim = await claimIntent({ deploymentId, dedupeKey, action: side === "BUY" ? "buy" : "sell", barTime });
    if (!claim.claimed) return reply.code(409).send({ error: "this Platform X5 intent was already attempted; no retry was sent" });
    const platformIntent = { id: `x5_platform_intent_${claim.intent.id}`, dedupeKey,
      createdAt: new Date(claim.intent.createdAt).toISOString(), payloadHash: hash(command) };
    const result = await botRequest({ method: "POST", path: "/api/traditional-execution/v1/orders",
      requestId: platformIntent.id, body: { platformIntent, ...command } });
    await resolveIntent(claim.intent.id, "delivered", "Bot accepted durable X5 paper/practice intent; no automatic retry is permitted");
    return { ...(result as object), platformIntentId: platformIntent.id, dedupeKey };
  }));
}
