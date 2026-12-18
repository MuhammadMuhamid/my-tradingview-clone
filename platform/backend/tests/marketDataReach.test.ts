/**
 * RES-01 — the Backtest and Optimize forms say up front when this server
 * cannot download Binance prices (HTTP 451 from a restricted location),
 * instead of failing after the run was queued. No network: the call is a stub.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { probeMarketData, REFUSED_HERE_SENTENCE, UNREACHABLE_SENTENCE } from "../src/data/marketDataReach";

const answer = (status: number) => async (url: string) => {
  assert.equal(url, "https://api.binance.com/api/v3/ping", "one cheap public call");
  return { status };
};

test("a 451 from the configured host is 'refused here', and no other host is suggested", async () => {
  const r = await probeMarketData("https://api.binance.com", answer(451), 0);
  assert.equal(r.state, "refused_here");
  assert.equal(r.sentence, REFUSED_HERE_SENTENCE);
  assert.doesNotMatch(r.sentence!, /451|https?:|api\./, "the reader's sentence carries no provider text");
  assert.match(r.detail!, /HTTP 451/);
  // Superseded (OWNER17 mission v2.0 §5): the detail used to advise setting the vision mirror; a location
  // refusal is no longer worked around, so it must not suggest it.
  assert.doesNotMatch(r.detail!, /binance\.vision|BINANCE_MARKET_DATA_BASE_URL/);
  assert.equal(r.host, "api.binance.com");
});

test("a host that answers is reachable — a rate limit included — and Binance is not hidden", async () => {
  for (const status of [200, 429, 418]) {
    const r = await probeMarketData("https://api.binance.com", answer(status), 0);
    assert.equal(r.state, "reachable", `HTTP ${status}`);
    assert.equal(r.sentence, null);
  }
});

test("no answer, or a server error, is 'unreachable' with its own sentence", async () => {
  const down = await probeMarketData("https://api.binance.com", async () => { throw new Error("fetch failed"); }, 0);
  assert.equal(down.state, "unreachable");
  assert.equal(down.sentence, UNREACHABLE_SENTENCE);
  const five = await probeMarketData("https://api.binance.com", answer(503), 0);
  assert.equal(five.state, "unreachable");
});

test("on the mirror already, the operator hint is not repeated", async () => {
  const r = await probeMarketData("https://data-api.binance.vision", async () => ({ status: 451 }), 0);
  assert.equal(r.state, "refused_here");
  assert.doesNotMatch(r.detail!, /BINANCE_MARKET_DATA_BASE_URL/);
});
