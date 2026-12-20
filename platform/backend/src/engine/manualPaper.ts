/**
 * Manual PAPER orders (owner decision 2026-12-20 §3, R20-Q1).
 *
 * A manual order from the chart ticket is simulated by the SAME pure paper
 * engine paper automations use (`paperBroker.ts`: 0.1 % per side, fill at the
 * given price, one long position, no averaging in). This module only adds what
 * a manual order needs on top: a base quantity instead of a quote budget, a
 * LIMIT that fills only when already crossed at submission, and the refusals a
 * spot paper account must make (no short selling, no selling more than held).
 *
 * Like `paperBroker.ts` it is pure: it imports nothing but that module, holds
 * no credential and can reach no network (tests/paperIsolation.test.ts).
 */
import { applyPaperSignal, PAPER_COMMISSION_PCT, type PaperPosition } from "./paperBroker";

/** The instrument types the Platform can price honestly for a paper fill. */
export const MANUAL_PAPER_TYPES = ["spot", "stock", "etf", "fx_pair", "commodity"] as const;
export type ManualPaperInstrumentType = (typeof MANUAL_PAPER_TYPES)[number];
export type ManualPaperSide = "BUY" | "SELL";
export type ManualPaperOrderType = "MARKET" | "LIMIT";

/** The reference bar must have closed at most this long before submission. */
export const MANUAL_PAPER_REFERENCE_MAX_AGE_MS = 3 * 60_000;
/** Reference bars are one minute long; the last FULLY CLOSED one is used. */
export const MANUAL_PAPER_REFERENCE_STEP_MS = 60_000;

export interface ManualPaperReference {
  price: number;
  /** Trade-price close, or (FX/metals) the ask close for a BUY / bid close for a SELL. */
  basis: "last_close" | "ask_close" | "bid_close";
  barOpenAt: number;
  barCloseAt: number;
  /** Milliseconds between the bar's close and the submission. */
  ageMs: number;
  /** The Platform market-data source, in words (provider label and feed). */
  source: string;
}

export interface ManualPaperOrder {
  side: ManualPaperSide;
  orderType: ManualPaperOrderType;
  /** Base units (coins, shares, FX base currency, metal units). */
  quantity: number;
  limitPrice: number | null;
}

export type ManualPaperOutcome =
  | { kind: "filled"; price: number; quantity: number; quote: number; fee: number;
      realisedPnl: number | null; positionAfter: PaperPosition }
  | { kind: "not_filled"; detail: string; positionAfter: PaperPosition }
  | { kind: "refused"; reason: string };

/** What the ticket and the Journal state about every manual paper order. */
export const MANUAL_PAPER_ASSUMPTIONS = Object.freeze({
  feeRatePct: PAPER_COMMISSION_PCT,
  referenceMaxAgeMs: MANUAL_PAPER_REFERENCE_MAX_AGE_MS,
  separation: "PAPER only: simulated by Trading Scene. Nothing is sent to an exchange, broker, testnet or the Execution Bot.",
  reference: "Fills at the close of the last fully closed 1-minute bar from this market's own Platform data source "
    + "(FX and metals: that bar's ask close for a buy, bid close for a sell). It is not a live quote.",
  freshness: "Refused, never filled, when that bar closed more than 3 minutes ago, the market is closed or the data "
    + "cannot be read.",
  fees: `${PAPER_COMMISSION_PCT}% of the order value per side, in the quote currency (the Platform paper engine's cost model).`,
  slippage: "No slippage, market impact, partial fills or queue position are modelled (and no spread except the FX/metals bid/ask).",
  limit: "A limit order fills at the reference price only if it is already crossed when you submit it; otherwise it is "
    + "recorded as not filled. It never rests and never fills later.",
  sizing: "Paper cash is not limited, and exchange size, tick and minimum-order rules are not checked.",
  position: "Long only, one open paper position per instrument: buy when flat, sell some or all of it. No adding to a "
    + "position and no short selling.",
});

export function limitCrossed(side: ManualPaperSide, limitPrice: number, referencePrice: number): boolean {
  return side === "BUY" ? limitPrice >= referencePrice : limitPrice <= referencePrice;
}

/** Relative tolerance under which a SELL of "the whole position" is the whole position. */
const WHOLE = 1e-9;

export function simulateManualPaperOrder(
  position: PaperPosition, order: ManualPaperOrder, reference: ManualPaperReference,
): ManualPaperOutcome {
  if (!(order.quantity > 0) || !Number.isFinite(order.quantity)) {
    return { kind: "refused", reason: "quantity must be a positive number" };
  }
  if (!(reference.price > 0) || !Number.isFinite(reference.price)) {
    return { kind: "refused", reason: "the reference price is not a usable price" };
  }
  // Position rules first: an order the paper account could never fill is refused
  // whatever the price, never recorded as an unfilled limit.
  if (order.side === "SELL") {
    if (position.qty <= 0) {
      return { kind: "refused", reason: "No paper position is held in this instrument, and paper trading does not simulate short selling." };
    }
    if (order.quantity > position.qty * (1 + WHOLE)) {
      return { kind: "refused", reason: `Sell quantity exceeds the paper position (${position.qty} held).` };
    }
  } else if (position.qty > 0) {
    return { kind: "refused", reason: "A paper position is already open in this instrument. Paper trading holds one position per instrument and does not add to it; sell it first." };
  }
  if (order.orderType === "LIMIT") {
    if (order.limitPrice === null || !(order.limitPrice > 0) || !Number.isFinite(order.limitPrice)) {
      return { kind: "refused", reason: "a limit order needs a positive limit price" };
    }
    if (!limitCrossed(order.side, order.limitPrice, reference.price)) {
      return { kind: "not_filled", positionAfter: position,
        detail: `Limit ${order.limitPrice} was not crossed by the reference price ${reference.price} at submission. `
          + "Paper limit orders never rest and never fill later." };
    }
  }
  const sellPercent = order.side === "SELL"
    ? (order.quantity >= position.qty * (1 - WHOLE) ? 100 : (order.quantity / position.qty) * 100)
    : null;
  const result = applyPaperSignal(position, {
    action: order.side === "BUY" ? "buy" : "sell", price: reference.price, barTime: reference.barOpenAt,
    buyQuoteQty: order.side === "BUY" ? order.quantity * reference.price : 0, sellPercent,
  });
  if (!result.filled) return { kind: "refused", reason: result.reason };
  const { fill } = result;
  return { kind: "filled", price: fill.price, quantity: fill.qty, quote: fill.quote, fee: fill.commission,
    realisedPnl: fill.realisedPnl, positionAfter: fill.positionAfter };
}
