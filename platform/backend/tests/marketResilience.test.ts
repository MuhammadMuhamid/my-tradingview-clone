/**
 * MARKET-01: market data that is truthful and resilient.
 *
 * Every provider call here is a fixture or a mocked `fetch`; nothing reaches
 * the network. Binance TradFi rows are fixtures because Binance answers this
 * location with HTTP 451 and they could not be observed (DATA-01).
 */
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import {
  BINANCE_RESTRICTION_MEMORY_MS, DERIVATIVE_HTTP_RETRY, OFFICIAL_DERIVATIVE_DEFINITIONS,
  binanceDerivativeDependencies, createOfficialDerivativeAdapter, normalizeBinanceDerivativeListing,
  settledFamilies, type NormalizedDerivativeListing, type OfficialDerivativeDependencies,
} from "../src/market/officialDerivativeAdapters";
import {
  BINANCE_US_LABEL, OFFICIAL_SPOT_DEFINITIONS, binanceCompatibleSpotDependencies, createOfficialSpotAdapter,
} from "../src/market/officialSpotAdapters";
import { binanceSpotRefusal, createBinanceSpotAdapter, resetBinanceSpotRefusal } from "../src/market/binanceSpotAdapter";
import { dataRoutes } from "../src/api/routes/data";
import { config } from "../src/config";
import {
  IBKR_CONNECTION_REASON, OANDA_CONNECTION_REASON, ibkrFuturesPaperAdapter, oandaFxPracticeAdapter,
} from "../src/market/officialTraditionalAdapters";
import { canonicalInstrumentId, effectiveListingStatus, normalizeCanonicalInstrumentId } from "../src/market/model";
import { ProviderRegistry } from "../src/market/registry";
import { ProviderUnavailableError, locationRefusal } from "../src/market/retry";
import { spotStreamRequest } from "../src/market/spotStreams";
import { binanceStreamOriginsFor } from "../src/data/providerProfile";
import { venueRegistry } from "../src/market/venues";
import { fetchKlines } from "../src/data/binanceRest";

const BINANCE_451 = JSON.stringify({ code: 0, msg: "Service unavailable from a restricted location according to 'b. Eligibility' in https://www.binance.com/en/terms. Please contact customer service if you believe you received this message in error." });

/** Replace global fetch for one test; every URL asked for is recorded. */
async function withFetch<T>(handler: (url: URL) => Response | Promise<Response>,
  run: (calls: URL[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const calls: URL[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url);
    return handler(url);
  }) as typeof fetch;
  try { return await run(calls); } finally { globalThis.fetch = original; }
}
const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const status = (code: number, body = "{}"): Response => new Response(body, { status: code });

const symbol = (x: Record<string, unknown>) => ({ status: "TRADING", baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT",
  deliveryDate: 4133404800000, filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" },
    { filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001" }], ...x });
const DAPI_INFO = { symbols: [symbol({ symbol: "BTCUSD_PERP", contractType: "PERPETUAL", quoteAsset: "USD",
  marginAsset: "BTC", contractSize: 100 })] };

// ── 1. Resilience: one family failing, 451, timeouts, bounded retries ──────

test("one Binance futures family answering 451 does not hide the other family", async () => {
  await withFetch((url) => url.hostname === "fapi.binance.com" ? status(451, BINANCE_451)
    : url.pathname.endsWith("exchangeInfo") ? ok(DAPI_INFO) : ok([]), async (calls) => {
    const rows = await binanceDerivativeDependencies().list();
    assert.deepEqual(rows.map((row) => row.symbol), ["BTCUSD_PERP"], "COIN-M rows survive a USD-M refusal");
    assert.equal(calls.every((url) => url.hostname === "fapi.binance.com" || url.hostname === "dapi.binance.com"), true);
  });
});

test("451 from every family is a typed reason, is not retried, and contacts no other host", async () => {
  let clock = 1_000_000;
  await withFetch(() => status(451, BINANCE_451), async (calls) => {
    const deps = binanceDerivativeDependencies(() => clock);
    await assert.rejects(deps.list(), (error: unknown) => error instanceof ProviderUnavailableError &&
      error.kind === "restricted_location" && error.message === "Binance is not available from this location");
    // exchangeInfo + fundingInfo once per family; no retry of a 451.
    assert.equal(calls.length, 4);
    assert.equal(new Set(calls.map((url) => url.href)).size, 4, "no URL asked twice");
    assert.deepEqual([...new Set(calls.map((url) => url.hostname))].sort(), ["dapi.binance.com", "fapi.binance.com"],
      "no mirror (binance.vision), sibling venue (Binance.US) or spot host is tried in its place");
    // Remembered: a chart or search in the next minutes does not ask again.
    await assert.rejects(deps.list(), /not available from this location/);
    await assert.rejects(deps.candles("BTCUSDT", "1m", 0, 59_999), /not available from this location/);
    assert.equal(calls.length, 4);
    clock += BINANCE_RESTRICTION_MEMORY_MS + 1;
    await assert.rejects(deps.list(), /not available from this location/);
    assert.equal(calls.length, 8, "asked again only after the memory lapses");
  });
});

test("every derivative call carries a timeout signal and retries transient statuses a bounded number of times", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const original = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    signals.push(init?.signal); attempts += 1; return status(503);
  }) as typeof fetch;
  try {
    await assert.rejects(binanceDerivativeDependencies().candles("BTCUSDT", "1m", 0, 59_999), /HTTP 503/);
  } finally { globalThis.fetch = original; }
  assert.equal(attempts, DERIVATIVE_HTTP_RETRY.maxAttempts, "bounded: exactly maxAttempts, then the error");
  assert.equal(signals.every((signal) => signal instanceof AbortSignal), true,
    "a timeout signal is attached even when the caller passed none");
  assert.deepEqual([...DERIVATIVE_HTTP_RETRY.retryableStatuses].includes(451), false);
  assert.deepEqual([...DERIVATIVE_HTTP_RETRY.retryableStatuses].includes(418), false);
  for (const definition of OFFICIAL_DERIVATIVE_DEFINITIONS) {
    assert.deepEqual(definition.rateLimit.retry, DERIVATIVE_HTTP_RETRY, `${definition.id} declares what it runs`);
  }
});

test("settledFamilies keeps partial answers and fails only when every family fails", async () => {
  assert.deepEqual(await settledFamilies([Promise.resolve([1]), Promise.reject(new Error("down"))]), [1]);
  await assert.rejects(settledFamilies([Promise.reject(new Error("a")),
    Promise.reject(new ProviderUnavailableError("Binance is not available from this location", "restricted_location"))]),
  ProviderUnavailableError, "the typed reason wins over an anonymous failure");
});

test("search keeps other venues working and names the restricted venue's reason", async () => {
  const restricted: OfficialDerivativeDependencies = {
    list: async () => { throw new ProviderUnavailableError("Binance is not available from this location", "restricted_location"); },
    candles: async () => [], snapshots: async () => [], fundingHistory: async () => [],
  };
  const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;
  const registry = new ProviderRegistry();
  registry.register(createOfficialDerivativeAdapter(OFFICIAL_DERIVATIVE_DEFINITIONS[0]!, restricted));
  registry.register(createOfficialSpotAdapter(coinbase, { list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true }],
    candles: async () => [], tickers: async () => [] }));
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  try {
    const body = (await app.inject({ url: "/api/market/v1/search?q=BTC" })).json();
    assert.deepEqual(body.results.map((row: { canonicalId: string }) => row.canonicalId),
      ["instrument:v1:COINBASE:spot:BTC:USD:USD:spot"]);
    assert.deepEqual(body.errors, [{ providerId: "binance-derivatives", error: "Binance is not available from this location" }]);
  } finally { await app.close(); }
});

test("451 on the official Binance Spot host is reported plainly and no vision host is contacted", async () => {
  await withFetch(() => status(451, BINANCE_451), async (calls) => {
    const adapter = createBinanceSpotAdapter({ listSymbols: async () => [], metadata: async () => [],
      candles: fetchKlines, tickers: async () => [] });
    await assert.rejects(adapter.candles.fetch("BTCUSDT", "1m", 1_788_940_800_000, 1_788_940_859_999),
      (error: unknown) => error instanceof ProviderUnavailableError && error.message === "Binance is not available from this location");
    assert.ok(calls.length >= 1);
    assert.equal(calls.every((url) => url.hostname === "api.binance.com"), true, calls.map((url) => url.hostname).join());
  });
  assert.deepEqual(binanceStreamOriginsFor("https://api.binance.com"), ["wss://stream.binance.com:9443"]);
  assert.deepEqual(spotStreamRequest("binance-spot", "ticker", "BTCUSDT").origins, ["wss://stream.binance.com:9443"],
    "the canonical stream does not start on the vision mirror by default");
  assert.deepEqual(binanceStreamOriginsFor("https://data-api.binance.vision"), ["wss://data-stream.binance.vision"],
    "an operator's explicit vision host is kept exactly, with no second host");
});

test("the registry never calls a provider for candles it declares it cannot serve", async () => {
  let called = 0;
  const registry = new ProviderRegistry();
  registry.register({ ...oandaFxPracticeAdapter, candles: { ...oandaFxPracticeAdapter.candles,
    fetch: async () => { called += 1; return []; } } });
  await assert.rejects(registry.candles(oandaFxPracticeAdapter.id, "OANDA", "EUR_USD", "1h", 0, 3_599_999),
    (error: unknown) => error instanceof ProviderUnavailableError && error.kind === "not_supported" &&
      error.message === `Needs your connection — ${OANDA_CONNECTION_REASON}`);
  assert.equal(called, 0);
});

// ── 2. X-08: rows that cannot load a candle say so; no stale contracts ─────

test("static FX and index rows are marked needs-connection and no futures contract is hard-coded", async () => {
  const fx = await oandaFxPracticeAdapter.catalog.list();
  const ibkr = await ibkrFuturesPaperAdapter.catalog.list();
  assert.ok(fx.length > 0 && ibkr.length > 0);
  for (const row of fx) assert.deepEqual(row.fx?.feed, { status: "needs_connection", label: OANDA_CONNECTION_REASON, delaySeconds: null });
  for (const row of ibkr) assert.deepEqual(row.referenceIndex?.feed, { status: "needs_connection", label: IBKR_CONNECTION_REASON, delaySeconds: null });
  assert.deepEqual(ibkr.filter((row) => row.identity.instrumentType === "future" ||
    row.identity.instrumentType === "continuous_future").map((row) => row.identity.canonicalId), [],
  "contracts come from a provider; none is built in");
  for (const code of ["CLV26", "CLX26", "CLZ26", "NGV26", "ESZ26", "NQZ26", "GCZ26"]) {
    assert.equal(ibkr.some((row) => row.futures?.contractCode === code), false, `${code} is not listed`);
  }
  // Whatever the date, nothing the production catalog lists is an expired contract shown as active.
  for (const at of [Date.parse("2026-12-14T12:00:00Z"), Date.parse("2030-01-01T00:00:00Z")]) {
    assert.equal(ibkr.every((row) => effectiveListingStatus(row, at) === "active" && row.derivative.kind === "none"), true);
  }
  await assert.rejects(oandaFxPracticeAdapter.ticker.fetch(["EUR_USD"]), /Needs your connection/);
});

// ── 4. Binance TradFi perpetuals (fixtures) ────────────────────────────────

const TRADFI_FIXTURE: Record<string, unknown>[] = [
  symbol({ symbol: "BTCUSDT", contractType: "PERPETUAL", underlyingType: "COIN" }),
  symbol({ symbol: "BTCDOMUSDT", baseAsset: "BTCDOM", contractType: "PERPETUAL", underlyingType: "INDEX" }),
  symbol({ symbol: "TSLAUSDT", baseAsset: "TSLA", contractType: "TRADIFI_PERPETUAL", underlyingType: "EQUITY" }),
  symbol({ symbol: "XAUUSDT", baseAsset: "XAU", contractType: "TRADIFI_PERPETUAL", underlyingType: "TRADFI", underlyingSubType: ["COMMODITY"] }),
  symbol({ symbol: "MSTRUSDT", baseAsset: "MSTR", contractType: "TRADIFI_PERPETUAL", underlyingType: "UNDOCUMENTED" }),
  symbol({ symbol: "BTCUSDT_261225", contractType: "CURRENT_QUARTER", deliveryDate: 1798185600000 }),
  symbol({ symbol: "ODDUSDT", baseAsset: "ODD", contractType: "FOO" }),
  symbol({ symbol: "GONEUSDT", baseAsset: "GONE", contractType: "", status: "SETTLING" }),
];

test("TradFi and other perpetual-typed contracts are perpetuals; unknown contract types are quarantined", () => {
  const rows = TRADFI_FIXTURE.map((x) => normalizeBinanceDerivativeListing(x, "fapi"));
  assert.deepEqual(rows.map((row) => row?.kind ?? null),
    ["perpetual", "perpetual", "perpetual", "perpetual", "perpetual", "future", null, null]);
  assert.deepEqual(rows.map((row) => row?.tradfi?.underlyingClass ?? null),
    [null, null, "equity", "commodity", "unknown", null, null, null],
  "a crypto composite INDEX perpetual is not TradFi; an undocumented class is not guessed");
  assert.equal(rows[2]!.expiry, undefined, "a perpetual's far deliveryDate (2100-12-25) is not an expiry");
  assert.equal(normalizeBinanceDerivativeListing(symbol({ symbol: "X", contractType: "PERPETUAL_DELIVERING" }), "fapi")?.kind, "perpetual");
});

test("a TradFi perpetual is a Binance derivative that tracks, never is, the stock", async () => {
  const listings = TRADFI_FIXTURE.flatMap((x) => normalizeBinanceDerivativeListing(x, "fapi") ?? []) as NormalizedDerivativeListing[];
  const adapter = createOfficialDerivativeAdapter(OFFICIAL_DERIVATIVE_DEFINITIONS[0]!, {
    list: async () => listings, candles: async () => [], snapshots: async () => [], fundingHistory: async () => [] });
  const catalog = await adapter.catalog.list();
  const tsla = catalog.find((row) => row.listing.providerSymbol === "TSLAUSDT")!;
  assert.equal(tsla.identity.canonicalId, "instrument:v1:BINANCE:perpetual:TSLA:USDT:USDT:perpetual");
  assert.equal(tsla.identity.instrumentType, "perpetual");
  // The contract's own class: a crypto-venue perpetual. "equity" would give it
  // cash-stock sessions, borrow and split replay, and a commodity perp would be
  // filtered in with exchange commodity futures. The underlying is said apart.
  assert.equal(tsla.identity.assetClass, "crypto");
  assert.deepEqual(tsla.underlyingReference, { kind: "tracks_underlying", underlyingSymbol: "TSLA", underlyingClass: "equity",
    directlyOwned: false, label: "Perpetual contract tracking TSLA — not the stock itself" });
  assert.equal(tsla.events.funding.support, "supported", "a TradFi perpetual funds; it is not a dated future");
  assert.equal(tsla.equity, undefined, "no stock semantics are attached");
  const xau = catalog.find((row) => row.listing.providerSymbol === "XAUUSDT")!;
  assert.equal(xau.underlyingReference?.label, "Perpetual contract tracking XAU — not the commodity itself");
  assert.equal(xau.identity.assetClass, "crypto");
  assert.equal(xau.underlyingReference?.underlyingClass, "commodity");
  const mstr = catalog.find((row) => row.listing.providerSymbol === "MSTRUSDT")!;
  assert.equal(mstr.identity.assetClass, "crypto");
  assert.equal(mstr.underlyingReference?.label, "Perpetual contract tracking MSTR — not the underlying asset itself");
  assert.equal(catalog.find((row) => row.listing.providerSymbol === "BTCUSDT")!.underlyingReference, undefined);
  assert.equal(catalog.some((row) => row.listing.providerSymbol === "ODDUSDT"), false);
  const stock = canonicalInstrumentId({ venueId: "NASDAQ", instrumentType: "stock", baseAsset: "TSLA",
    quoteAsset: "USD", settlementAsset: "USD", series: { kind: "cash" } });
  assert.notEqual(tsla.identity.canonicalId, stock);
  assert.equal(normalizeCanonicalInstrumentId(tsla.identity.canonicalId), tsla.identity.canonicalId);
  assert.equal(normalizeCanonicalInstrumentId(stock), stock);

  // Search: the row carries what it tracks, stays under Crypto, and is never
  // offered as a commodity future or a stock.
  const registry = new ProviderRegistry(); registry.register(adapter);
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  try {
    const crypto = (await app.inject({ url: "/api/market/v1/search?q=TSLA&assetClass=crypto" })).json();
    const row = crypto.results.find((item: { providerSymbol: string }) => item.providerSymbol === "TSLAUSDT");
    assert.equal(row.underlyingReference.label, "Perpetual contract tracking TSLA — not the stock itself");
    assert.equal(row.screener.category, "crypto_derivatives");
    const commodity = (await app.inject({ url: "/api/market/v1/search?q=XAU&type=commodity" })).json();
    assert.deepEqual(commodity.results, [], "a gold perpetual is not an exchange commodity future");
    const stocks = (await app.inject({ url: "/api/market/v1/search?q=TSLA&type=stock" })).json();
    assert.deepEqual(stocks.results, []);
  } finally { await app.close(); }
});

test("the production Binance futures transport quarantines unknown rows from a real-shaped exchangeInfo", async () => {
  await withFetch((url) => url.pathname.endsWith("exchangeInfo")
    ? ok(url.hostname === "fapi.binance.com" ? { symbols: TRADFI_FIXTURE } : { symbols: [] }) : ok([]), async () => {
    const rows = await binanceDerivativeDependencies().list();
    assert.deepEqual(rows.map((row) => row.symbol),
      ["BTCUSDT", "BTCDOMUSDT", "TSLAUSDT", "XAUUSDT", "MSTRUSDT", "BTCUSDT_261225"]);
  });
});

// ── 5. Binance.US: its own venue, distinct ids ─────────────────────────────

test("Binance.US is a distinct venue whose BTCUSDT never merges with Binance's", async () => {
  const definition = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "binanceus-spot")!;
  assert.equal(definition.venueId, "BINANCE_US");
  assert.equal(definition.label, BINANCE_US_LABEL);
  assert.equal(venueRegistry.get("BINANCE_US")?.label, "Binance.US (not available in all US states)");
  assert.equal(definition.candleStream.support, "unsupported", "chart-only: REST, no stream claimed");
  await withFetch((url) => {
    if (url.pathname === "/api/v3/exchangeInfo") return ok({ symbols: [{ symbol: "BTCUSDT", status: "TRADING", baseAsset: "BTC",
      quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }, { filterType: "LOT_SIZE", stepSize: "0.00001", minQty: "0.00001" },
        { filterType: "NOTIONAL", minNotional: "10" }] }] });
    if (url.pathname === "/api/v3/klines") return ok([[1_788_940_800_000, "1", "2", "0.5", "1.5", "3"]]);
    return ok({ symbol: "BTCUSDT", lastPrice: "1.5", bidPrice: "1.4", askPrice: "1.6", closeTime: 1_788_940_860_000 });
  }, async (calls) => {
    const adapter = createOfficialSpotAdapter(definition, binanceCompatibleSpotDependencies("https://api.binance.us"));
    const [row] = await adapter.catalog.list();
    assert.equal(row!.identity.canonicalId, "instrument:v1:BINANCE_US:spot:BTC:USDT:USDT:spot");
    assert.notEqual(row!.identity.canonicalId, "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot");
    assert.equal(row!.listing.providerId, "binanceus-spot");
    assert.equal((await adapter.candles.fetch("BTCUSDT", "1m", 1_788_940_800_000, 1_788_940_859_999))[0]!.close, 1.5);
    assert.equal((await adapter.ticker.fetch(["BTCUSDT"]))[0]!.values.mid, 1.5);
    assert.equal(calls.every((url) => url.origin === "https://api.binance.us"), true, "only Binance.US is contacted");
  });
  for (const code of [451, 403]) {
    await withFetch(() => status(code), async (calls) => {
      await assert.rejects(binanceCompatibleSpotDependencies("https://api.binance.us").list(),
        (error: unknown) => error instanceof ProviderUnavailableError && error.message === "Binance.US is not available from this location");
      assert.equal(calls.length, 1, `${code} is not retried and no other host is tried`);
    });
  }
});

// ── 6. The refusal reaches every reader as the same typed sentence ─────────

test("provider status names a declared unavailability at once and forgets it after a success", async () => {
  let refuse = true;
  const deps: OfficialDerivativeDependencies = {
    list: async () => {
      if (refuse) throw new ProviderUnavailableError("Binance is not available from this location", "restricted_location");
      return [];
    },
    candles: async () => [], snapshots: async () => [], fundingHistory: async () => [],
  };
  const registry = new ProviderRegistry();
  const adapter = createOfficialDerivativeAdapter(OFFICIAL_DERIVATIVE_DEFINITIONS[0]!, deps);
  registry.register(adapter);
  await assert.rejects(registry.catalog(adapter.id, 1_000), ProviderUnavailableError);
  const health = registry.health(adapter.id, 1_000);
  assert.equal(health.state, "unavailable", "one 451 is the state, not one failure of three");
  assert.deepEqual(health.unavailable, { kind: "restricted_location", reason: "Binance is not available from this location" });
  refuse = false;
  // OWNER17 UX-01 review F3: a failed catalogue read is remembered for
  // CATALOG_FAILURE_TTL_MS, so the next real read is the first one after it.
  const later = 1_000 + ProviderRegistry.CATALOG_FAILURE_TTL_MS + 1;
  await assert.rejects(registry.catalog(adapter.id, 2_000), ProviderUnavailableError);
  await registry.catalog(adapter.id, later);
  assert.equal(registry.health(adapter.id, later).state, "healthy");
  assert.equal(registry.health(adapter.id, later).unavailable, undefined);
});

test("a chart of a refused or unconnected source is a typed 422 with the reason, not a 502", async () => {
  const restricted: OfficialDerivativeDependencies = {
    list: async () => { throw new ProviderUnavailableError("Binance is not available from this location", "restricted_location"); },
    candles: async () => [], snapshots: async () => [], fundingHistory: async () => [],
  };
  const registry = new ProviderRegistry();
  registry.register(createOfficialDerivativeAdapter(OFFICIAL_DERIVATIVE_DEFINITIONS[0]!, restricted));
  registry.register(oandaFxPracticeAdapter);
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  try {
    const perp = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(
      "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual")}?interval=1h&limit=5` });
    assert.equal(perp.statusCode, 422);
    assert.deepEqual(perp.json(), { error: "Binance is not available from this location",
      unavailable: { kind: "restricted_location", reason: "Binance is not available from this location" } });
    const fx = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(
      "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash")}?interval=1h&limit=5&priceBasis=mid` });
    assert.equal(fx.statusCode, 422);
    assert.equal(fx.json().unavailable.kind, "not_supported");
    assert.equal(fx.json().error, `Needs your connection — ${OANDA_CONNECTION_REASON}`);
  } finally { await app.close(); }
});

test("a 451 on the legacy backfill path is a 422 that names Binance, asks only the configured host, and is remembered", async () => {
  resetBinanceSpotRefusal();
  await withFetch(() => status(451, BINANCE_451), async (calls) => {
    const app = Fastify({ logger: false });
    await app.register(dataRoutes, { registerInstrument: async () => {}, upsertCandles: async (rows: readonly unknown[]) => rows.length });
    await app.ready();
    try {
      const start = Date.UTC(2026, 0, 1);
      const res = await app.inject({ method: "POST", url: "/api/data/backfill",
        payload: { symbol: "BTCUSDT", interval: "1h", start, end: start + 2 * 3_600_000 } });
      assert.equal(res.statusCode, 422);
      assert.match(res.body, /Binance is not available from this location/);
      assert.ok(calls.length >= 1);
      assert.equal(calls.every((url) => url.hostname === new URL(config.binanceMarketDataBaseUrl).hostname), true,
        "only the configured host is asked; nothing switches to another host");
      assert.equal(binanceSpotRefusal(), "Binance is not available from this location");
    } finally { await app.close(); resetBinanceSpotRefusal(); }
  });
  // An operator's explicit vision host refusing is still Binance refusing.
  assert.equal(locationRefusal("https://data-api.binance.vision/api/v3/klines", 451)?.reason,
    "Binance is not available from this location");
  assert.equal(locationRefusal("https://api.exchange.coinbase.com/products", 403), null,
    "a 403 elsewhere is an ordinary error, not a location refusal");
});
