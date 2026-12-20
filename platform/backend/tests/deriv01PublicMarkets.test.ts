/**
 * DERIV-01: Coinbase Derivatives (keyless public market data) and Kraken
 * Futures traditional-market perpetuals, over payloads recorded from the
 * real public endpoints on 2026-12-15 (`fixtures/deriv01PublicMarkets.json`).
 * No network: the Coinbase client takes an injected fetch.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import type { CanonicalInstrument } from "../src/market/model";
import {
  COINBASE_DERIVATIVES_PAGE, OFFICIAL_DERIVATIVE_DEFINITIONS, coinbaseDerivativeDependencies,
  createOfficialDerivativeAdapter, krakenChartTime, krakenDependencies, normalizeCoinbaseDerivativeListing,
} from "../src/market/officialDerivativeAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { ProviderUnavailableError } from "../src/market/retry";

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "deriv01PublicMarkets.json"), "utf8")) as {
  coinbaseProducts: { products: Record<string, unknown>[] };
  coinbaseGolCandles1h: { candles: Array<Record<string, string>> };
  krakenInstruments: { instruments: Record<string, unknown>[] };
  krakenXauCandles1h: { candles: Array<Record<string, unknown>> };
};
const COINBASE = OFFICIAL_DERIVATIVE_DEFINITIONS.find((item) => item.id === "coinbase-derivatives")!;
const KRAKEN = OFFICIAL_DERIVATIVE_DEFINITIONS.find((item) => item.id === "kraken-derivatives")!;
const GOL = "instrument:v1:COINBASE:future:GOL:USD:USD:dated-20270127";
/** Fixture time: just after the newest recorded GOL bar (2026-12-15T22:00Z) closed. */
const NOW = 1_797_372_000_000 + 3_600_000 + 60_000;
const FORBIDDEN = /COMEX|NYMEX|S&P 500|spot gold|spot silver/i;

type Fetch = (url: string) => Promise<unknown>;
/** The recorded products and GOL candles; every URL asked for is kept. */
function recorded(calls: string[] = []): Fetch {
  return async (url) => {
    calls.push(url);
    if (url.includes("/products?product_type=FUTURE")) return FIXTURE.coinbaseProducts;
    if (url.includes("/products/GOL-27JAN27-CDE/candles")) return FIXTURE.coinbaseGolCandles1h;
    if (url.includes("/candles")) return { candles: [] };
    throw new Error(`unexpected url ${url}`);
  };
}
const coinbaseAdapter = (fetchJson: Fetch = recorded()) =>
  createOfficialDerivativeAdapter(COINBASE, coinbaseDerivativeDependencies(fetchJson));
const krakenAdapter = () => createOfficialDerivativeAdapter(KRAKEN, krakenDependencies(async (url) => {
  if (url.endsWith("/derivatives/api/v3/instruments")) return FIXTURE.krakenInstruments;
  if (url.includes("/api/charts/v1/trade/PF_XAUUSD/1h")) return FIXTURE.krakenXauCandles1h;
  if (url.includes("/api/charts/")) return { candles: [] };
  throw new Error(`unexpected url ${url}`);
}));
const bySymbol = (rows: readonly CanonicalInstrument[], symbol: string) =>
  rows.find((row) => row.listing.providerSymbol === symbol)!;

test("Coinbase Derivatives is a keyless public provider with a REST-polled feed and no trading", () => {
  assert.equal(COINBASE.access.mode, "public");
  assert.equal(COINBASE.unavailableReason, undefined);
  assert.ok(COINBASE.resolutions.includes("1h") && COINBASE.resolutions.includes("15m") && COINBASE.resolutions.includes("1d"));
  assert.ok(COINBASE_DERIVATIVES_PAGE < 350);
  assert.equal(COINBASE.pagination.maxPageSize, COINBASE_DERIVATIVES_PAGE);
  for (const stream of [COINBASE.candleStream, COINBASE.tickerStream, COINBASE.derivativeStream]) {
    assert.equal(stream.support, "unsupported");
    assert.match(stream.support === "unsupported" ? stream.reason ?? "" : "", /REST poll/);
  }
  const adapter = coinbaseAdapter();
  assert.deepEqual(adapter.execution.availability, { paper: false, testnet: false, live: false });
});

test("CDE contracts keep contract identity, exact expiry, market class and an honest label", async () => {
  const rows = await coinbaseAdapter().catalog.list();
  const gold = bySymbol(rows, "GOL-27JAN27-CDE");
  assert.equal(gold.identity.canonicalId, GOL);
  assert.equal(gold.identity.assetClass, "commodity");
  assert.equal(gold.identity.instrumentType, "future");
  assert.deepEqual(gold.derivative.kind === "contract" ? gold.derivative.maturity : null,
    { kind: "dated", expiry: "2027-01-27", expiresAt: "2027-01-27T18:30:00.000Z", delivery: "provider_defined" });
  assert.deepEqual(gold.underlyingReference, { kind: "tracks_underlying", underlyingSymbol: "XAU", underlyingClass: "commodity",
    directlyOwned: false, label: "Gold Futures (GOL) · Coinbase Derivatives · expires 2027-01-27" });
  assert.equal(gold.sessions.kind, "continuous", "CDE says GOL trades 24/7");
  assert.equal(gold.precision.priceTick.state === "known" ? gold.precision.priceTick.value : null, 0.1);
  assert.equal(gold.events.funding.support, "unsupported");
  // Two gold expiries are two instruments; nothing splices them.
  assert.equal(bySymbol(rows, "GOL-29MAR27-CDE").identity.canonicalId, "instrument:v1:COINBASE:future:GOL:USD:USD:dated-20270329");
  assert.ok(rows.every((row) => row.identity.instrumentType !== "continuous_future"));

  const silver = bySymbol(rows, "SLR-24FEB27-CDE");
  assert.equal(silver.underlyingReference?.underlyingSymbol, "XAG");
  assert.equal(silver.derivative.kind === "contract" ? silver.derivative.contractSize.value : null, 50);
  const oil = bySymbol(rows, "NOL-18DEC26-CDE");
  assert.equal(oil.identity.assetClass, "commodity");
  assert.equal(oil.underlyingReference?.label, "nano Crude Oil Futures (NOL) · Coinbase Derivatives · expires 2026-12-18");
  assert.equal(oil.sessions.kind, "calendar", "not 24/7: provider hours, no invented weekly windows");
  assert.equal(oil.sessions.supports24x7, false);
  assert.equal(bySymbol(rows, "NGS-28DEC26-CDE").underlyingReference?.underlyingSymbol, "NATGAS");
  assert.equal(bySymbol(rows, "CU-24FEB27-CDE").underlyingReference?.underlyingSymbol, "XCU");

  const us500 = bySymbol(rows, "US5-19DEC30-CDE");
  assert.equal(us500.identity.assetClass, "index");
  assert.equal(us500.identity.canonicalId, "instrument:v1:COINBASE:future:US5:USD:USD:dated-20301219");
  assert.equal(us500.underlyingReference?.label, "US500 Index Perp Futures (US5) · Coinbase Derivatives · expires 2030-12-19 · " +
    "perpetual-style contract with hourly funding and a dated final expiry · " +
    "its price scale is Coinbase's contract scale, not the index level");
  const apple = bySymbol(rows, "AAPL-31JAN89-CDE");
  assert.equal(apple.identity.assetClass, "equity");
  assert.equal(apple.underlyingReference?.underlyingSymbol, "AAPL");
  assert.match(apple.underlyingReference?.label ?? "", /not the stock itself/);
  const bitcoin = bySymbol(rows, "BIP-20DEC30-CDE");
  assert.equal(bitcoin.identity.assetClass, "crypto");
  assert.equal(bitcoin.underlyingReference, undefined);

  for (const row of rows) assert.doesNotMatch(row.underlyingReference?.label ?? "", FORBIDDEN, row.listing.providerSymbol);
  assert.equal(new Set(rows.map((row) => row.identity.canonicalId)).size, rows.length, "no two contracts share an id");
});

test("a product that is not a dated CDE contract is quarantined, never guessed", () => {
  const gold = FIXTURE.coinbaseProducts.products.find((row) => row.product_id === "GOL-27JAN27-CDE")!;
  const details = gold.future_product_details as Record<string, unknown>;
  assert.equal(normalizeCoinbaseDerivativeListing({ ...gold, future_product_details: { ...details, venue: "fcm" } }), null);
  assert.equal(normalizeCoinbaseDerivativeListing({ ...gold, future_product_details: { ...details, contract_expiry: "" } }), null);
  assert.equal(normalizeCoinbaseDerivativeListing({ ...gold, future_product_details: {
    ...details, futures_asset_types: ["FUTURES_ASSET_TYPE_RATES"] } }), null);
  assert.equal(normalizeCoinbaseDerivativeListing({ ...gold, product_type: "SPOT" }), null);
});

test("CDE candles page in windows below Coinbase's 350-candle limit and come back ascending", async () => {
  const calls: string[] = [];
  const adapter = coinbaseAdapter(recorded(calls));
  const end = 1_797_372_000_000, start = end - 699 * 3_600_000;
  const bars = await adapter.candles.fetch("GOL-27JAN27-CDE", "1h", start, end);
  const pages = calls.filter((url) => url.includes("/candles"));
  assert.equal(pages.length, 3);
  for (const url of pages) {
    const query = new URL(url).searchParams;
    assert.equal(query.get("granularity"), "ONE_HOUR");
    const count = (Number(query.get("end")) - Number(query.get("start"))) / 3600 + 1;
    assert.ok(count <= COINBASE_DERIVATIVES_PAGE && count < 350, `page asks for ${count} candles`);
  }
  assert.equal(bars.length, FIXTURE.coinbaseGolCandles1h.candles.length);
  assert.deepEqual(bars.map((bar) => bar.openTime), [...bars.map((bar) => bar.openTime)].sort((a, b) => a - b));
  const newest = bars.at(-1)!;
  assert.deepEqual([newest.openTime, newest.open, newest.high, newest.low, newest.close, newest.volume],
    [1_797_372_000_000, 3724.2, 3725, 3723.6, 3724.6, 31]);
  await assert.rejects(() => adapter.candles.fetch("GOL-27JAN27-CDE", "4h", start, end), /does not serve 4h/);
});

test("CDE snapshots carry last, open interest and volume in contracts, and no invented mark", async () => {
  const adapter = coinbaseAdapter();
  if (adapter.derivatives.support !== "supported") return assert.fail("derivatives unsupported");
  const [gold] = await adapter.derivatives.snapshot(["GOL-27JAN27-CDE"]);
  assert.equal(gold!.prices.last, 3724.6);
  assert.equal(gold!.prices.mark, undefined);
  assert.equal(gold!.openInterest?.unit, "contracts");
  assert.equal(gold!.funding, null);
  assert.equal(adapter.ticker.prices.mark.support, "unsupported");
});

test("a location refusal from Coinbase is typed and reaches the candles route as 422", async () => {
  const refused = new ProviderUnavailableError("Coinbase is not available from this location", "restricted_location");
  const adapter = coinbaseAdapter(async () => { throw refused; });
  await assert.rejects(() => adapter.catalog.list(), (error) => error === refused);
  const registry = new ProviderRegistry(); registry.register(adapter);
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  const response = await app.inject({ method: "GET", url: `/api/market/v1/candles/${encodeURIComponent(GOL)}?interval=1h` });
  assert.equal(response.statusCode, 422);
  assert.equal(response.json().unavailable.kind, "restricted_location");
  // R22: the instrument read answers the same refusal typed, not as a 502 fault.
  const instrument = await app.inject({ method: "GET", url: `/api/market/v1/instrument/${encodeURIComponent(GOL)}` });
  assert.equal(instrument.statusCode, 422);
  assert.equal(instrument.json().unavailable.kind, "restricted_location");
  // R23 G1: a display-only caller opts in to the same typed refusal as a 200 (no red network error).
  const asBody = await app.inject({ method: "GET", url: `/api/market/v1/instrument/${encodeURIComponent(GOL)}?refusal=body` });
  assert.equal(asBody.statusCode, 200);
  assert.deepEqual(asBody.json(), { unavailable: instrument.json().unavailable });
  await app.close();
});

test("Kraken Futures traditional-market perpetuals are classified, and PF_SPXUSD is not the S&P 500", async () => {
  const rows = await krakenAdapter().catalog.list();
  const gold = bySymbol(rows, "PF_XAUUSD");
  assert.equal(gold.identity.canonicalId, "instrument:v1:KRAKEN:perpetual:XAU:USD:USD:perpetual");
  assert.equal(gold.identity.assetClass, "commodity");
  assert.equal(gold.underlyingReference?.label,
    "Gold perpetual (PF_XAUUSD) · Kraken Futures · tracks Kraken's \"Gold 24/7 Pyth Index\" · a contract, not the commodity itself");
  assert.equal(gold.sessions.kind, "continuous");
  assert.equal(bySymbol(rows, "PF_XAGUSD").underlyingReference?.underlyingSymbol, "XAG");
  assert.equal(bySymbol(rows, "PF_WTIOILUSD").underlyingReference?.underlyingSymbol, "WTI");
  const nasdaqProxy = bySymbol(rows, "PF_US100USD");
  assert.equal(nasdaqProxy.identity.assetClass, "index");
  assert.match(nasdaqProxy.underlyingReference?.label ?? "", /^US Tech 100 perpetual \(PF_US100USD\) · Kraken Futures · .*not the cash index$/);
  const euro = bySymbol(rows, "PF_EURUSD");
  assert.ok(euro, "Kraken's tradfi:true FX perpetuals are listed");
  assert.equal(euro.identity.assetClass, "fx");
  assert.equal(euro.underlyingReference?.label,
    "EUR/USD perpetual (PF_EURUSD) · Kraken Futures · tracks the EUR/USD rate · a contract, not the currency pair itself");
  const spy = bySymbol(rows, "PF_SPYXUSD");
  assert.equal(spy.identity.assetClass, "crypto", "equity-tracking perpetuals keep the MARKET-01 crypto class");
  assert.equal(spy.underlyingReference?.underlyingClass, "equity");
  assert.equal(bySymbol(rows, "PF_SAMSUNGUSD").identity.assetClass, "crypto");
  assert.equal(bySymbol(rows, "PF_OPENAIXUSD").underlyingReference?.underlyingClass, "unknown");
  const spx = bySymbol(rows, "PF_SPXUSD");
  assert.equal(spx.identity.assetClass, "crypto");
  assert.equal(spx.underlyingReference, undefined, "Kraken files PF_SPXUSD under Meme (the SPX6900 token)");
  assert.equal(bySymbol(rows, "PF_XBTUSD").underlyingReference, undefined);
  for (const row of rows) assert.doesNotMatch(row.underlyingReference?.label ?? "", FORBIDDEN, row.listing.providerSymbol);
});

test("search finds both venues under commodities, indices and forex, and the chart reads CDE bars canonically", async () => {
  const registry = new ProviderRegistry();
  registry.register(coinbaseAdapter()); registry.register(krakenAdapter());
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry, { now: () => NOW })); await app.ready();
  const symbols = async (query: string) => (await app.inject({ method: "GET", url: `/api/market/v1/search?${query}&limit=200` }))
    .json().results.map((row: { symbol: string }) => row.symbol).sort();
  const commodities = await symbols("type=commodity");
  for (const symbol of ["GOL-27JAN27-CDE", "SLR-24FEB27-CDE", "NOL-18DEC26-CDE", "NGS-28DEC26-CDE", "CU-24FEB27-CDE",
    "PF_XAUUSD", "PF_XAGUSD", "PF_WTIOILUSD"]) assert.ok(commodities.includes(symbol), symbol);
  assert.ok(!commodities.includes("BIP-20DEC30-CDE") && !commodities.includes("PF_SPXUSD"));
  assert.deepEqual(await symbols("assetClass=index"), ["PF_US100USD", "US5-19DEC30-CDE"]);
  assert.deepEqual(await symbols("assetClass=fx"), ["PF_EURUSD"]);
  assert.ok(!(await symbols("assetClass=crypto")).includes("PF_XAUUSD"));
  assert.ok((await symbols("q=XAU")).includes("PF_XAUUSD"));
  const row = (await app.inject({ method: "GET", url: "/api/market/v1/search?q=GOL-27JAN27" })).json().results[0];
  assert.equal(row.canonicalId, GOL);
  assert.equal(row.underlyingReference.underlyingSymbol, "XAU");
  assert.equal(row.series.expiry, "2027-01-27");

  const end = 1_797_372_000_000;
  const response = await app.inject({ method: "GET",
    url: `/api/market/v1/candles/${encodeURIComponent(GOL)}?interval=1h&from=${end - 5 * 3_600_000}&to=${end}` });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.symbol, GOL);
  assert.ok(body.bars.length >= 5);
  assert.ok(body.bars.every((bar: { symbol: string }) => bar.symbol === GOL), "named by the canonical id");
  assert.equal(body.bars.at(-1).close, 3724.6);
  await app.close();
});

test("Kraken Futures chart times are milliseconds: PF_XAUUSD bars land in the window (they were all dropped)", async () => {
  assert.equal(krakenChartTime(1_797_375_600_000), 1_797_375_600_000);
  assert.equal(krakenChartTime(1_797_375_600), 1_797_375_600_000, "a seconds value is still read as seconds");
  const recorded = FIXTURE.krakenXauCandles1h.candles;
  const first = Number(recorded[0]!.time), last = Number(recorded.at(-1)!.time);
  const bars = await krakenAdapter().candles.fetch("PF_XAUUSD", "1h", first, last);
  assert.equal(bars.length, recorded.length);
  assert.deepEqual([bars.at(-1)!.openTime, bars.at(-1)!.close], [last, Number(recorded.at(-1)!.close)]);

  const registry = new ProviderRegistry(); registry.register(krakenAdapter());
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  const id = "instrument:v1:KRAKEN:perpetual:XAU:USD:USD:perpetual";
  const response = await app.inject({ method: "GET",
    url: `/api/market/v1/candles/${encodeURIComponent(id)}?interval=1h&from=${first}&to=${last}` });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().bars.length, recorded.length);
  await app.close();
});

test("names reach venue contracts through underlyingSymbol: gold, silver, S&P 500 — never a crypto spot token or SPX6900", async () => {
  const registry = new ProviderRegistry();
  registry.register(coinbaseAdapter()); registry.register(krakenAdapter());
  // Two crypto spot tokens that share a code: a spot "XAU" token and Kraken's SPX (SPX6900).
  const [template] = await coinbaseAdapter().catalog.list();
  const spot = (base: string, symbol: string) => ({ ...template!, underlyingReference: undefined,
    identity: { ...template!.identity, venueId: "KRAKEN", assetClass: "crypto" as const, instrumentType: "spot" as const,
      baseAsset: base, canonicalId: `instrument:v1:KRAKEN:spot:${base}:USD:USD:spot`, series: { kind: "spot" as const } },
    listing: { ...template!.listing, providerId: "spot-fixture", providerSymbol: symbol } });
  const krakenSpot = krakenAdapter();
  registry.register({ ...krakenSpot, id: "spot-fixture", catalog: { ...krakenSpot.catalog,
    list: async () => [spot("XAU", "XAU/USD"), spot("SPX", "SPX/USD")] } });
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry, { now: () => NOW })); await app.ready();
  const search = async (q: string) => (await app.inject({ method: "GET",
    url: `/api/market/v1/search?q=${encodeURIComponent(q)}&limit=200` })).json().results as Array<{
      providerSymbol: string; instrumentType: string; underlyingReference?: { label: string } }>;
  const labelOf = (rows: Awaited<ReturnType<typeof search>>, symbol: string) =>
    rows.find((row) => row.providerSymbol === symbol)?.underlyingReference?.label;
  try {
    const gold = await search("gold");
    assert.equal(labelOf(gold, "GOL-27JAN27-CDE"), "Gold Futures (GOL) · Coinbase Derivatives · expires 2027-01-27");
    assert.match(labelOf(gold, "PF_XAUUSD") ?? "", /^Gold perpetual \(PF_XAUUSD\) · Kraken Futures/);
    assert.equal(gold.some((row) => row.instrumentType === "spot"), false, "a crypto spot token was offered as gold");

    const silver = await search("silver");
    assert.equal(labelOf(silver, "SLR-24FEB27-CDE"), "Silver Futures (SLR) · Coinbase Derivatives · expires 2027-02-24");
    assert.ok(silver.some((row) => row.providerSymbol === "PF_XAGUSD"));

    for (const q of ["S&P 500", "sp500"]) {
      const rows = await search(q);
      assert.match(labelOf(rows, "US5-19DEC30-CDE") ?? "", /not the index level/, q);
      assert.equal(rows.some((row) => row.providerSymbol === "PF_SPXUSD" || row.providerSymbol === "SPX/USD"), false,
        `${q} offered SPX6900`);
    }
    const oil = (await search("oil")).map((row) => row.providerSymbol);
    for (const symbol of ["NOL-18DEC26-CDE", "PF_WTIOILUSD"]) assert.ok(oil.includes(symbol), oil.join(", "));
  } finally { await app.close(); }
});
