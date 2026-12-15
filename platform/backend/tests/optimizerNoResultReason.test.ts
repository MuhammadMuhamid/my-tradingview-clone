/**
 * JOURNEYS-A: a search where nothing could be tested says why.
 *
 * Where Binance answers 451 every setting fails with the provider's legal
 * text; the run used to end with only "No combination finished", which sent
 * the reader looking at their settings instead of at the market data.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { noResultReason } from "../src/api/routes/optimizerRuns";

const BINANCE_451 = 'Binance 451: {\n  "code": 0,\n  "msg": "Service unavailable from a restricted location according to \'b. Eligibility\'"\n}';

test("every setting refused by Binance's location rule: the reason names it, without the provider's text", () => {
  const reason = noResultReason([
    { status: "error", end_reason: null, error: BINANCE_451 },
    { status: "error", end_reason: null, error: BINANCE_451 },
  ]);
  assert.match(reason, /^Nothing could be tested: Binance refuses market-data requests from this server's location/);
  assert.doesNotMatch(reason, /451|Eligibility|\{/);
});

test("a cancelled setting beside refused ones does not hide the reason", () => {
  const reason = noResultReason([
    { status: "error", end_reason: null, error: BINANCE_451 },
    { status: "error", end_reason: "cancelled", error: "Cancelled before it started. Nothing was run." },
  ]);
  assert.match(reason, /Binance refuses/);
});

test("mixed or other failures keep the general sentence", () => {
  assert.equal(noResultReason([
    { status: "error", end_reason: null, error: BINANCE_451 },
    { status: "error", end_reason: null, error: "strategy threw" },
  ]), "No combination finished, so there is nothing to rank.");
  assert.equal(noResultReason([{ status: "error", end_reason: null, error: null }]),
    "No combination finished, so there is nothing to rank.");
});
