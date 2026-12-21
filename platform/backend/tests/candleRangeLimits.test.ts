/**
 * R26 polish: a candles request that asks for too much is the CALLER's error.
 * `limit=99999999` and a range that needs more than 512 provider pages used to
 * come back 502 ("needs 667 pages; maximum is 512") and count against the
 * provider's health; both are now HTTP 400 with a plain sentence.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS, pageByTime } from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { CandleRangeTooLargeError } from "../src/market/retry";

const T = Date.UTC(2026, 11, 17, 12, 0, 0);
const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const listing = { symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 };

async function appWithProvider(t: { after(fn: () => unknown): void }, tooLarge = false) {
  const registry = new ProviderRegistry();
  let fetched = 0;
  registry.register(createOfficialSpotAdapter(coinbase, {
    list: async () => [listing],
    candles: async () => {
      fetched += 1;
      // What pageByTime throws for a 200,000-bar 1m range at Coinbase's 300 per page.
      if (tooLarge) throw new CandleRangeTooLargeError(667, 512);
      return [];
    },
    tickers: async () => [],
  }));
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  await app.register(marketCatalogRoutesFor(registry, { now: () => T }));
  t.after(() => app.close());
  return { app, registry, fetched: () => fetched };
}
const url = (qs: string) => `/api/market/v1/candles/${encodeURIComponent(COINBASE)}?${qs}`;

test("limit above the account bound is a 400 with the bound named, not a clamp or a 502", async (t) => {
  const { app, fetched } = await appWithProvider(t);
  const res = await app.inject({ url: url(`interval=1m&to=${T}&limit=99999999`) });
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /limit must be 1\.\.200000/);
  assert.equal(fetched(), 0, "the provider is never asked");
});

test("a range that needs more provider pages than the bound is a 400, never a 502, and does not hurt provider health", async (t) => {
  const { app, registry } = await appWithProvider(t, true);
  // 200,000 one-minute bars at Coinbase's 300 per page = 667 pages > 512.
  const res = await app.inject({ url: url(`interval=1m&to=${T}&limit=200000`) });
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /needs 667 pages; maximum is 512\. Ask for a shorter range/);
  assert.equal(registry.health("coinbase-spot").consecutiveFailures, 0, "a client error is not a provider failure");
});

test("a request inside the bound still succeeds", async (t) => {
  const { app } = await appWithProvider(t);
  const res = await app.inject({ url: url(`interval=1m&to=${T}&limit=1000&format=compact`) });
  assert.equal(res.statusCode, 200, res.body);
});

test("pageByTime refuses an over-large range with the typed client error", async () => {
  await assert.rejects(pageByTime({ symbol: "BTC-USD", interval: "1m", startMs: 0, endMs: 600 * 60_000,
    pageSize: 1, fetchPage: async () => [] }),
  (error: unknown) => error instanceof CandleRangeTooLargeError && error.statusCode === 400 && error.requiredPages === 601);
});
