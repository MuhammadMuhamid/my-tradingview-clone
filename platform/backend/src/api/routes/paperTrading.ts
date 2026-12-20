/**
 * Manual PAPER trading from the chart's order ticket (owner decision
 * 2026-12-20 §3, R20-Q1). Every account trades only its own paper book.
 *
 * Separation from real money is structural, not a flag: this route imports no
 * Bot client, no execution route, no dispatcher and no credential
 * (tests/paperIsolation.test.ts). It reads the Platform's own market data for
 * a reference price, asks the one Shariah resolver exactly as a real order
 * would, simulates with the pure Platform paper engine and writes one row to
 * `manual_paper_orders`. Nothing leaves the Platform.
 *
 * Contract (POST /api/paper-trading/orders):
 *   { idempotencyKey, instrument (canonical id), side BUY|SELL,
 *     orderType MARKET|LIMIT, quantity (base units, decimal string),
 *     limitPrice (LIMIT only, decimal string) }
 * The account is the session's; a body can never name another. The same key
 * with the same terms returns the stored outcome; with other terms it is 409.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { userIdOf } from "../../security/requestUser";
import { providerRegistry } from "../../market/providers";
import type { ProviderRegistry } from "../../market/registry";
import {
  assertShariahExposureAllowed, ShariahExposureBlockedError, type ShariahGateDeps,
} from "../../shariah/gate";
import {
  MANUAL_PAPER_ASSUMPTIONS, simulateManualPaperOrder, type ManualPaperOrder,
} from "../../engine/manualPaper";
import { PAPER_COMMISSION_PCT } from "../../engine/paperBroker";
import {
  ManualPaperRefusal, manualPaperInstrumentType, readManualPaperReference,
} from "../../paper/manualPaperReference";
import * as paperRepo from "../../repositories/manualPaperOrders";

const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const DECIMAL = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,12})?$/;

function decimal(value: unknown, name: string): number {
  if (typeof value !== "string" || !DECIMAL.test(value) || !(Number(value) > 0)) {
    throw new ManualPaperRefusal(`${name} must be a positive decimal string`, 400, "invalid_request");
  }
  return Number(value);
}

interface ParsedOrder {
  idempotencyKey: string;
  instrument: string;
  order: ManualPaperOrder;
  termsHash: string;
}

function parse(body: unknown): ParsedOrder {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ManualPaperRefusal("invalid request body", 400, "invalid_request");
  }
  const b = body as Record<string, unknown>;
  if (typeof b.idempotencyKey !== "string" || !KEY.test(b.idempotencyKey)) {
    throw new ManualPaperRefusal("idempotencyKey must be 16-128 letters, digits, '-' or '_'", 400, "invalid_request");
  }
  if (typeof b.instrument !== "string") throw new ManualPaperRefusal("instrument is required", 400, "invalid_request");
  const { canonicalId } = manualPaperInstrumentType(b.instrument);
  if (b.side !== "BUY" && b.side !== "SELL") throw new ManualPaperRefusal("side must be BUY or SELL", 400, "invalid_request");
  if (b.orderType !== "MARKET" && b.orderType !== "LIMIT") {
    throw new ManualPaperRefusal("orderType must be MARKET or LIMIT", 400, "invalid_request");
  }
  const quantity = decimal(b.quantity, "quantity");
  if (b.orderType === "MARKET" && b.limitPrice !== undefined && b.limitPrice !== null) {
    throw new ManualPaperRefusal("a market order has no limit price", 400, "invalid_request");
  }
  const limitPrice = b.orderType === "LIMIT" ? decimal(b.limitPrice, "limitPrice") : null;
  const terms = JSON.stringify([canonicalId, b.side, b.orderType, b.quantity, b.orderType === "LIMIT" ? b.limitPrice : null]);
  return { idempotencyKey: b.idempotencyKey, instrument: canonicalId,
    order: { side: b.side, orderType: b.orderType, quantity, limitPrice },
    termsHash: createHash("sha256").update(terms).digest("hex") };
}

async function answer<T>(reply: FastifyReply, action: () => Promise<T>): Promise<T | void> {
  try { return await action(); } catch (error) {
    if (error instanceof ShariahExposureBlockedError) {
      return reply.code(error.status).send({ error: error.message, code: "shariah_blocked", shariah: error.context });
    }
    if (error instanceof ManualPaperRefusal) return reply.code(error.status).send({ error: error.message, code: error.code });
    throw error;
  }
}

function instrumentQuery(raw: unknown): string | null {
  if (raw === undefined || raw === "") return null;
  if (typeof raw !== "string") throw new ManualPaperRefusal("instrument must be a canonical instrument id", 400, "invalid_instrument");
  return manualPaperInstrumentType(raw).canonicalId;
}

export async function paperTradingRoutes(app: FastifyInstance, dependencies: {
  /** The Platform's market-data registry (tests register fixture providers). */
  registry?: ProviderRegistry;
  shariah?: ShariahGateDeps;
  now?: () => number;
} = {}): Promise<void> {
  const registry = dependencies.registry ?? providerRegistry;
  const shariahDeps = dependencies.shariah ?? {};
  const now = dependencies.now ?? Date.now;

  /** The account's paper book and the simulation's stated assumptions. */
  app.get("/api/paper-trading/state", async (req, reply) => answer(reply, async () => {
    const account = userIdOf(req);
    const instrument = instrumentQuery((req.query as { instrument?: unknown }).instrument);
    const [positions, orders] = await Promise.all([
      paperRepo.listPositions(account, instrument), paperRepo.listOrders(account, instrument, 20)]);
    return { environment: "PAPER", assumptions: MANUAL_PAPER_ASSUMPTIONS, positions, orders };
  }));

  /**
   * The reference a paper order would be simulated at now, or the refusal it
   * would get. Read-only: shown on the ticket before anything is submitted.
   */
  app.get("/api/paper-trading/quote", async (req, reply) => answer(reply, async () => {
    userIdOf(req);
    const q = req.query as { instrument?: unknown; side?: unknown };
    if (typeof q.instrument !== "string") throw new ManualPaperRefusal("instrument is required", 400, "invalid_instrument");
    const side = q.side === "SELL" ? "SELL" : "BUY";
    const pricing = await readManualPaperReference(registry, q.instrument, side, now());
    return { environment: "PAPER", instrument: pricing.canonicalId, side, reference: pricing.reference,
      assumptions: MANUAL_PAPER_ASSUMPTIONS };
  }));

  app.post("/api/paper-trading/orders", async (req, reply) => answer(reply, async () => {
    const account = userIdOf(req);
    const parsed = parse(req.body);
    // A retry of a submission already decided returns that decision; nothing is re-read or re-simulated.
    const prior = await paperRepo.findByIdempotencyKey(account, parsed.idempotencyKey);
    if (prior) {
      if (prior.termsHash !== parsed.termsHash) {
        throw new ManualPaperRefusal("This idempotency key was already used for a different paper order.", 409, "idempotency_conflict");
      }
      return { environment: "PAPER", replayed: true, order: paperRepo.withoutTermsHash(prior),
        assumptions: MANUAL_PAPER_ASSUMPTIONS };
    }
    const side = parsed.order.side;
    // The one Shariah resolver, as for a real order: a BUY is new exposure and
    // is gated; a SELL reduces a paper position and is never blocked (an
    // unavailable screening read cannot trap an exit either).
    try {
      await assertShariahExposureAllowed({ symbol: parsed.instrument, side, userId: account }, shariahDeps);
    } catch (error) {
      if (side === "BUY" || error instanceof ShariahExposureBlockedError) throw error;
      req.log.warn({ err: error }, "paper exit proceeds without unavailable Shariah provenance");
    }
    const pricing = await readManualPaperReference(registry, parsed.instrument, side, now());
    const recorded = await paperRepo.recordManualPaperOrder({
      userId: account, idempotencyKey: parsed.idempotencyKey, termsHash: parsed.termsHash,
      instrumentId: pricing.canonicalId, instrumentType: pricing.type, providerId: pricing.providerId,
      order: parsed.order, reference: pricing.reference, feeRatePct: PAPER_COMMISSION_PCT,
      simulate: (position) => simulateManualPaperOrder(position, parsed.order, pricing.reference),
    });
    if (recorded.kind === "conflict") {
      throw new ManualPaperRefusal("This idempotency key was already used for a different paper order.", 409, "idempotency_conflict");
    }
    if (recorded.kind === "refused") throw new ManualPaperRefusal(recorded.reason, 409, "position_refused");
    const [position] = await paperRepo.listPositions(account, pricing.canonicalId);
    return reply.code(recorded.replayed ? 200 : 201).send({ environment: "PAPER", replayed: recorded.replayed,
      order: recorded.order,
      position: position ?? null, assumptions: MANUAL_PAPER_ASSUMPTIONS });
  }));
}
