/**
 * MARKET-01 F2: the legacy chart read says WHY it is empty.
 *
 * `/api/symbols/:symbol/candles` reads only the local store. On a machine
 * Binance refuses (HTTP 451) the store holds nothing and the route answered
 * HTTP 200 `[]`. It now answers a typed 422 with the plain reason — but only
 * when the store is empty AND a refusal was observed; stored bars are served
 * exactly as before. No request leaves the process here.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ProviderUnavailableError } from "../src/market/retry";
import {
  binanceSpotRefusal, resetBinanceSpotRefusal, typedBinanceRefusal,
} from "../src/market/binanceSpotAdapter";

after(async () => {
  const { closePool } = await import("../src/db/pool");
  await closePool();
});

test("an empty store plus an observed Binance refusal is a typed reason, not 200 []", async (t) => {
  const { migrate } = await import("../src/db/migrate");
  await migrate();
  const { symbolRoutes } = await import("../src/api/routes/symbols");
  let refusal: string | null = "Binance is not available from this location";
  const app = Fastify({ logger: false });
  await app.register(symbolRoutes({ binanceRefusal: () => refusal,
    tickers: async () => { throw new ProviderUnavailableError("Binance is not available from this location", "restricted_location"); } }));
  t.after(() => app.close());

  const empty = await app.inject({ url: "/api/symbols/ZZQMARKETTESTUSDT/candles?interval=1m&limit=5" });
  assert.equal(empty.statusCode, 422);
  assert.deepEqual(empty.json(), { error: "Binance is not available from this location",
    unavailable: { kind: "restricted_location", reason: "Binance is not available from this location" } });

  refusal = null;
  const unknown = await app.inject({ url: "/api/symbols/ZZQMARKETTESTUSDT/candles?interval=1m&limit=5" });
  assert.equal(unknown.statusCode, 200, "with no refusal observed the answer is unchanged");
  assert.deepEqual(unknown.json(), []);

  const tickers = await app.inject({ url: "/api/symbols/tickers?symbols=BTCUSDT" });
  assert.equal(tickers.statusCode, 422);
  assert.equal(tickers.json().error, "Binance is not available from this location");
});

test("the refusal memory is set by a 451 and cleared by the next success", async () => {
  resetBinanceSpotRefusal();
  assert.equal(binanceSpotRefusal(), null);
  await assert.rejects(typedBinanceRefusal(Promise.reject(new Error('Binance 451: {"code":0}'))), ProviderUnavailableError);
  assert.equal(binanceSpotRefusal(), "Binance is not available from this location");
  assert.equal(binanceSpotRefusal(Date.now() + 11 * 60_000), null, "forgotten after the memory window");
  await typedBinanceRefusal(Promise.resolve(1));
  assert.equal(binanceSpotRefusal(), null, "a later success clears it");
  await assert.rejects(typedBinanceRefusal(Promise.reject(new Error("Binance 500: x"))), /Binance 500/);
  assert.equal(binanceSpotRefusal(), null, "other failures are not location refusals");
});
