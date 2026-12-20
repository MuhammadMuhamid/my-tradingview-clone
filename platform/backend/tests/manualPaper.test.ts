/**
 * R20-Q1: the manual PAPER order rule, as a pure function over the existing
 * Platform paper engine (0.1 % per side, fill at the reference price, one
 * long position, no averaging in, no short selling).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { FLAT } from "../src/engine/paperBroker";
import {
  MANUAL_PAPER_ASSUMPTIONS, limitCrossed, simulateManualPaperOrder, type ManualPaperReference,
} from "../src/engine/manualPaper";

const ref = (price: number): ManualPaperReference => ({ price, basis: "last_close", barOpenAt: 1_800_000_000_000,
  barCloseAt: 1_800_000_060_000, ageMs: 5_000, source: "Fixture" });

test("a market BUY fills the base quantity at the reference price with a 0.1% fee", () => {
  const out = simulateManualPaperOrder(FLAT, { side: "BUY", orderType: "MARKET", quantity: 0.5, limitPrice: null }, ref(2000));
  assert.equal(out.kind, "filled");
  if (out.kind !== "filled") return;
  assert.equal(out.price, 2000);
  assert.equal(out.quantity, 0.5);
  assert.equal(out.quote, 1000);
  assert.equal(out.fee, 1);
  assert.equal(out.realisedPnl, null);
  assert.deepEqual(out.positionAfter, { qty: 0.5, costBasis: 1001, entryPrice: 2000, entryBarTime: 1_800_000_000_000 });
});

test("a SELL realizes net of both sides' fee; a partial sell keeps the rest", () => {
  const held = { qty: 0.5, costBasis: 1001, entryPrice: 2000, entryBarTime: 1 };
  const half = simulateManualPaperOrder(held, { side: "SELL", orderType: "MARKET", quantity: 0.25, limitPrice: null }, ref(2400));
  assert.equal(half.kind, "filled");
  if (half.kind !== "filled") return;
  assert.equal(half.quote, 600);
  assert.equal(half.fee, 600 * 0.001);
  assert.equal(half.realisedPnl, 600 - 600 * 0.001 - 500.5);
  assert.equal(half.positionAfter.qty, 0.25);
  const all = simulateManualPaperOrder(held, { side: "SELL", orderType: "MARKET", quantity: 0.5, limitPrice: null }, ref(2400));
  assert.ok(all.kind === "filled" && all.positionAfter.qty === 0 && all.realisedPnl === 1200 - 1.2 - 1001);
});

test("a LIMIT fills only when crossed at submission, otherwise is recorded as not filled", () => {
  assert.equal(limitCrossed("BUY", 2000, 2000), true);
  assert.equal(limitCrossed("BUY", 1999.99, 2000), false);
  assert.equal(limitCrossed("SELL", 2000, 2000), true);
  assert.equal(limitCrossed("SELL", 2000.01, 2000), false);
  const crossed = simulateManualPaperOrder(FLAT, { side: "BUY", orderType: "LIMIT", quantity: 1, limitPrice: 2100 }, ref(2000));
  assert.ok(crossed.kind === "filled" && crossed.price === 2000, "a crossed limit fills at the reference, not the limit");
  const resting = simulateManualPaperOrder(FLAT, { side: "BUY", orderType: "LIMIT", quantity: 1, limitPrice: 1900 }, ref(2000));
  assert.equal(resting.kind, "not_filled");
  assert.ok(resting.kind === "not_filled" && /never rest and never fill later/.test(resting.detail));
  assert.deepEqual(resting.kind === "not_filled" && resting.positionAfter, FLAT);
});

test("spot paper refuses short selling, overselling and adding to an open position", () => {
  const sellFlat = simulateManualPaperOrder(FLAT, { side: "SELL", orderType: "MARKET", quantity: 1, limitPrice: null }, ref(2000));
  assert.ok(sellFlat.kind === "refused" && /short selling/.test(sellFlat.reason));
  const held = { qty: 0.5, costBasis: 1001, entryPrice: 2000, entryBarTime: 1 };
  const over = simulateManualPaperOrder(held, { side: "SELL", orderType: "MARKET", quantity: 0.6, limitPrice: null }, ref(2000));
  assert.ok(over.kind === "refused" && /exceeds the paper position/.test(over.reason));
  // Position rules come before the limit rule: an impossible order is never "not filled".
  const overLimit = simulateManualPaperOrder(held, { side: "SELL", orderType: "LIMIT", quantity: 0.6, limitPrice: 99999 }, ref(2000));
  assert.equal(overLimit.kind, "refused");
  const add = simulateManualPaperOrder(held, { side: "BUY", orderType: "MARKET", quantity: 0.1, limitPrice: null }, ref(2000));
  assert.ok(add.kind === "refused" && /already open/.test(add.reason));
});

test("the stated assumptions are the engine's own figures", () => {
  assert.equal(MANUAL_PAPER_ASSUMPTIONS.feeRatePct, 0.1);
  assert.equal(MANUAL_PAPER_ASSUMPTIONS.referenceMaxAgeMs, 180_000);
  assert.match(MANUAL_PAPER_ASSUMPTIONS.slippage, /No slippage/);
  assert.match(MANUAL_PAPER_ASSUMPTIONS.limit, /never fills later/);
  assert.match(MANUAL_PAPER_ASSUMPTIONS.separation, /Nothing is sent to an exchange, broker, testnet or the Execution Bot/);
});
