/**
 * R23 A3: Coinbase's `/products/{id}/ticker` carries the CURRENT best bid and
 * ask, but its `time` is the LAST TRADE's. On a thin pair (SOL-USDT) that trade
 * can be minutes old, so the book quote was labelled stale (and the chart's
 * Buy/Sell showed no prices) although the book was current. The quote's own
 * observation time is the response's receipt; `observedAt` stays the trade's.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS, officialSpotProductionDependencies,
  type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";

test("Coinbase ticker: bid/ask observed at receipt, last at its trade time", async () => {
  const tradeAt = Date.now() - 170_000;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    ask: "59.99", bid: "59.98", price: "59.99", size: "1", volume: "10", trade_id: 1,
    time: new Date(tradeAt).toISOString(),
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    const before = Date.now();
    const [row] = await officialSpotProductionDependencies("coinbase-spot").tickers(["SOL-USDT"]);
    assert.equal(row!.observedAt, tradeAt, "the last price keeps its own (trade) time");
    assert.ok(row!.quoteObservedAt! >= before && row!.quoteObservedAt! <= Date.now(), "the book is as of receipt");
    assert.equal(row!.bid, 59.98);
    assert.equal(row!.ask, 59.99);
  } finally { globalThis.fetch = original; }
});

test("the adapter passes a quote time through only with both sides of the book", async () => {
  const definition = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;
  const rows = [
    { symbol: "SOL-USDT", observedAt: 1, last: 59.99, bid: 59.98, ask: 59.99, quoteObservedAt: 5 },
    { symbol: "BTC-USD", observedAt: 1, last: 100, bid: 99, quoteObservedAt: 5 },
  ];
  const deps: OfficialSpotDependencies = {
    list: async () => [
      { symbol: "SOL-USDT", base: "SOL", quote: "USDT", active: true, priceTick: 0.01 },
      { symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01 },
    ],
    candles: async () => [],
    tickers: async () => rows,
  };
  const adapter = createOfficialSpotAdapter(definition, deps);
  const observations = await adapter.ticker.fetch(["SOL-USDT", "BTC-USD"]);
  const sol = observations.find((row) => row.providerSymbol === "SOL-USDT")!;
  const btc = observations.find((row) => row.providerSymbol === "BTC-USD")!;
  assert.equal(sol.quoteObservedAt, 5);
  assert.equal(btc.quoteObservedAt, undefined, "one-sided: no quote, so no quote time");
});
