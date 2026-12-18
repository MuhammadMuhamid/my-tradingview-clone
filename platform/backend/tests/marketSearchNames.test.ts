import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Fastify from "fastify";
import { marketCatalogRoutesFor, nameMatch, sharedCryptoNames } from "../src/api/routes/marketCatalog";
import { createAlpacaUsEquityAdapter, type NormalizedAlpacaAsset } from "../src/market/alpacaEquitiesAdapter";
import {
  createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS, officialSpotProductionDependencies,
  type NormalizedSpotListing, type OfficialSpotDependencies,
} from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";

/*
 * OWNER17 UX-01 / UX-02: a market's name finds it, and an empty query browses
 * the catalogue A–Z a page at a time. Names come only from catalogue responses
 * the adapters read: Alpaca `/v2/assets` (`alpacaUsEquities.json`), Gate.io
 * `/spot/currency_pairs` (`gateioCurrencyPairs.json`) and Coinbase Exchange
 * `/products` + `/currencies` (`coinbaseProducts.json`, `coinbaseCurrencies.json`),
 * all recorded public responses.
 */
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8"));
const alpaca = fixture("alpacaUsEquities.json") as { assets: NormalizedAlpacaAsset[] };
const gate = fixture("gateioCurrencyPairs.json") as { rows: unknown[] };
const coinbaseProducts = fixture("coinbaseProducts.json") as { rows: unknown[] };
const coinbaseCurrencies = fixture("coinbaseCurrencies.json") as { rows: unknown[] };
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
// A second listed company, shaped as the Alpaca fixture's AAPL row is.
const TSLA: NormalizedAlpacaAsset = { ...alpaca.assets[0]!, symbol: "TSLA", name: "Tesla, Inc. Common Stock" };

const def = (id: string) => OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === id)!;
const spot = (symbol: string, base: string, quote: string, name?: string): NormalizedSpotListing =>
  ({ symbol, base, quote, active: true, ...(name ? { name } : {}) });
function fixed(rows: NormalizedSpotListing[], calls = { list: 0 }): OfficialSpotDependencies {
  return { list: async () => { calls.list += 1; return rows; }, candles: async () => [], tickers: async () => [] };
}

/** The real Gate.io and Coinbase clients, answering from the recorded responses. */
function stubFetch(t: TestContext, options: { currenciesFail?: boolean } = {}): string[] {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    const body = url === "https://api.gateio.ws/api/v4/spot/currency_pairs" ? gate.rows
      : url === "https://api.exchange.coinbase.com/products" ? coinbaseProducts.rows
      : url === "https://api.exchange.coinbase.com/currencies" && !options.currenciesFail ? coinbaseCurrencies.rows
      : null;
    if (body === null) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  return asked;
}

const stocks = (calls = { list: 0 }) => createAlpacaUsEquityAdapter({
  list: async () => { calls.list += 1; return [...alpaca.assets, TSLA]; },
  bars: async () => [], tickers: async () => [], calendar: async () => [], corporateActions: async () => [],
}, { id: "alpaca-us-equities-fixture", access: { mode: "public", proof: "official_contract" } });

async function server(t: TestContext, options: {
  extra?: (registry: ProviderRegistry) => void; currenciesFail?: boolean; stockCalls?: { list: number };
} = {}) {
  stubFetch(t, options);
  const registry = new ProviderRegistry();
  registry.register(stocks(options.stockCalls));
  registry.register(createOfficialSpotAdapter(def("gateio-spot"), officialSpotProductionDependencies("gateio-spot")));
  registry.register(createOfficialSpotAdapter(def("coinbase-spot"), officialSpotProductionDependencies("coinbase-spot")));
  // Kraken's AssetPairs carries no names.
  registry.register(createOfficialSpotAdapter(def("kraken-spot"), fixed([
    spot("XBT/USD", "XBT", "USD"), spot("SOL/USD", "SOL", "USD"), spot("SPY/USD", "SPY", "USD"),
    spot("AI/USD", "AI", "USD"), spot("UP/USD", "UP", "USD"), spot("SI/USD", "SI", "USD")])));
  options.extra?.(registry);
  const app = Fastify();
  await app.register(marketCatalogRoutesFor(registry));
  await app.ready();
  t.after(() => app.close());
  return async (query: string) => (await app.inject({ url: `/api/market/v1/search?${query}` })).json() as {
    total: number; offset: number; nextOffset: number | null;
    results: Array<{ canonicalId: string; venueId: string; providerSymbol: string; baseAsset: string;
      quoteAsset: string; instrumentType: string; name?: string }>;
    errors: Array<{ providerId: string }>;
  };
}
const label = (row: { venueId: string; providerSymbol: string; name?: string }) =>
  `${row.venueId}:${row.providerSymbol}:${row.name ?? "-"}`;

test("adapters carry the name their own catalogue response holds", async (t) => {
  const asked = stubFetch(t);
  const gateRows = await createOfficialSpotAdapter(def("gateio-spot"), officialSpotProductionDependencies("gateio-spot")).catalog.list();
  const byId = new Map(gateRows.map((row) => [row.listing.providerSymbol, row]));
  assert.equal(byId.get("SOL_USDT")!.listing.name, "Solana");
  assert.equal(byId.get("AAPLG_USDT")!.listing.name, "Apple");
  assert.equal(byId.get("XRP_USDT")!.listing.name, undefined, "a name that only repeats the code is no name");
  assert.equal(byId.get("SOL_USDT")!.identity.canonicalId, "instrument:v1:GATEIO:spot:SOL:USDT:USDT:spot",
    "the name never enters identity");

  const coinbase = createOfficialSpotAdapter(def("coinbase-spot"), officialSpotProductionDependencies("coinbase-spot"));
  assert.equal(coinbase.catalog.namesAssets, true);
  const cbRows = new Map((await coinbase.catalog.list()).map((row) => [row.listing.providerSymbol, row.listing.name]));
  assert.equal(cbRows.get("SOL-USD"), "Solana");
  assert.equal(cbRows.get("AI-USD"), "Gensyn");
  await coinbase.catalog.list();
  assert.deepEqual(asked.filter((url) => url.includes("coinbase")).sort(), [
    "https://api.exchange.coinbase.com/currencies", "https://api.exchange.coinbase.com/products"],
  "one names request with the catalogue, cached with it — never per search");
  assert.ok(def("coinbase-spot").documentation.some((item) =>
    item.url === "https://docs.cdp.coinbase.com/exchange/reference/exchangerestapi_getcurrencies"));

  const stockRows = await stocks().catalog.list();
  assert.equal(stockRows.find((row) => row.identity.canonicalId === AAPL)!.listing.name, "Apple Inc. Common Stock");
});

test("Coinbase names that fail to load leave the catalogue intact and unnamed", async (t) => {
  const search = await server(t, { currenciesFail: true });
  const sol = await search("q=SOL&venue=COINBASE");
  assert.deepEqual(sol.results.map(label), ["COINBASE:SOL-USD:-"]);
  assert.deepEqual(sol.errors, []);
  // Gate.io alone now names SOL, and one catalogue never lends.
  const kraken = await search("q=SOL&venue=KRAKEN");
  assert.deepEqual(kraken.results.map(label), ["KRAKEN:SOL/USD:-"]);
});

test("a company name leads with the company, ahead of tokens named after it (review F1)", async (t) => {
  const search = await server(t);
  for (const q of ["Apple", "apple", "APPLE"]) {
    const body = await search(`q=${q}`);
    assert.deepEqual(body.results.slice(0, 3).map(label), [
      "NASDAQ:AAPL:Apple Inc. Common Stock", "GATEIO:AAPLG_USDT:Apple", "GATEIO:AAPLX_USDT:Apple xStock"], q);
    assert.equal(body.results[0]!.canonicalId, AAPL);
  }
  assert.deepEqual((await search("q=Tesla")).results.map(label),
    ["NASDAQ:TSLA:Tesla, Inc. Common Stock", "GATEIO:TSLAG_USDT:Tesla"]);
  const inc = await search(`q=${encodeURIComponent("Apple Inc")}`);
  assert.deepEqual(inc.results.map((row) => row.canonicalId), [AAPL]);
  assert.equal(nameMatch("Apple Inc. Common Stock", "apple", true), 0);
  assert.equal(nameMatch("Apple Inc. Common Stock", "apple", false), 1);
});

test("each row is named by its own venue; another venue lends only when two catalogues agree (review F2)", async (t) => {
  const search = await server(t);
  // Coinbase's SOL-USD is found by Coinbase's own name.
  assert.deepEqual((await search("q=solana")).results.map(label).sort(), [
    "COINBASE:SOL-USD:Solana", "GATEIO:SOL_USDC:Solana", "GATEIO:SOL_USDT:Solana", "KRAKEN:SOL/USD:Solana"],
  "Coinbase and Gate.io both say Solana, so Kraken's SOL borrows it");
  assert.ok((await search("q=bitcoin")).results.some((row) => label(row) === "KRAKEN:XBT/USD:Bitcoin"));

  // AI: Coinbase says Gensyn, Gate.io says Sleepless AI — two tokens, no loan.
  assert.deepEqual((await search("q=Gensyn")).results.map(label), ["COINBASE:AI-USD:Gensyn"]);
  assert.deepEqual((await search("q=Sleepless")).results.map(label), ["GATEIO:AI_USDT:Sleepless AI"]);
  assert.deepEqual((await search("q=Superform")).results.map(label), ["COINBASE:UP-USD:Superform"]);
  assert.deepEqual((await search("q=Unitas")).results.map(label), ["GATEIO:UP_USDT:Unitas"]);
  const kraken = new Map((await search("q=&venue=KRAKEN&limit=200")).results.map((row) => [row.providerSymbol, row.name]));
  assert.equal(kraken.get("AI/USD"), undefined, "disagreeing catalogues lend nothing");
  assert.equal(kraken.get("UP/USD"), undefined);
  assert.equal(kraken.get("SI/USD"), undefined, "Gate.io alone (Super Inu) never lends");
  assert.equal(kraken.get("SPY/USD"), undefined, "a stock's name is never lent to a crypto token");
  assert.deepEqual((await search("q=SPDR")).results.map((row) => `${row.venueId}:${row.instrumentType}`), ["ARCA:etf"]);

  assert.equal(sharedCryptoNames([]).size, 0);
});

test("a venue-filtered search reads that venue and the naming catalogues only (review F3)", async (t) => {
  const stockCalls = { list: 0 };
  const failing = { list: 0 };
  const search = await server(t, { stockCalls, extra: (registry) => registry.register(createOfficialSpotAdapter(
    { ...def("okx-spot"), id: "unrelated-failing", venueId: "OKX" },
    { ...fixed([], failing), list: async () => { failing.list += 1; throw new Error("outage"); } })) });
  const body = await search("q=solana&venue=KRAKEN");
  assert.deepEqual(body.results.map(label), ["KRAKEN:SOL/USD:Solana"]);
  assert.equal(stockCalls.list, 0, "Alpaca is not read for a Kraken search");
  assert.equal(failing.list, 0, "an unrelated failing provider is not waited on");
  assert.deepEqual(body.errors, []);

  // A failure is remembered briefly: a burst of searches asks once.
  await search("q=x");
  await search("q=y");
  assert.equal(failing.list, 1);
});

test("a failed catalogue read is cached for a few seconds, then retried", async () => {
  const registry = new ProviderRegistry();
  const calls = { list: 0 };
  let fail = true;
  registry.register(createOfficialSpotAdapter(def("kraken-spot"), { ...fixed([], calls),
    list: async () => { calls.list += 1; if (fail) throw new Error("outage"); return [spot("SOL/USD", "SOL", "USD")]; } }));
  const t0 = 1_000_000;
  await assert.rejects(registry.catalog("kraken-spot", t0));
  await assert.rejects(registry.catalog("kraken-spot", t0 + 1_000));
  assert.equal(calls.list, 1);
  fail = false;
  assert.equal((await registry.catalog("kraken-spot", t0 + ProviderRegistry.CATALOG_FAILURE_TTL_MS + 1)).length, 1);
});

test("ranking: exact ticker, then base (mainstream quotes first), then ticker prefix, then the name (review F5)", async (t) => {
  const search = await server(t, { extra: (registry) => registry.register(createOfficialSpotAdapter(
    { ...def("okx-spot"), id: "ranking", venueId: "OKX" }, fixed([
      spot("SOLARX-USDT", "SOLARX", "USDT"), spot("SOL", "SOL", "USDT"), spot("SOLV-USDT", "SOLV", "USDT"),
      spot("SOL-AUD", "SOL", "AUD"), spot("SOL-CAD", "SOL", "CAD")]))) });
  const order = (await search("q=sol&limit=200")).results.map((row) => `${row.venueId}:${row.providerSymbol}`);
  assert.deepEqual(order, ["OKX:SOL", "GATEIO:SOL_USDT", "GATEIO:SOL_USDC", "COINBASE:SOL-USD", "KRAKEN:SOL/USD",
    "OKX:SOL-AUD", "OKX:SOL-CAD", "OKX:SOLARX-USDT", "OKX:SOLV-USDT"]);
  const page = (await search("q=sol&limit=5")).results.map((row) => row.quoteAsset);
  assert.ok(!page.includes("AUD") && !page.includes("CAD"), "a broad code's first page keeps the mainstream quotes");

  assert.equal(nameMatch("Bitcoin", "bitcoin"), 0);
  assert.equal(nameMatch("Bitcoin Cash", "bitcoin"), 1);
  assert.equal(nameMatch("Applied Materials", "appl"), 2);
  assert.equal(nameMatch("Wrapped Bitcoin", "bitcoin"), 3);
  assert.equal(nameMatch("Bitcoin", "b"), null, "one letter is not a name search");
});

test("an empty query browses the whole catalogue A–Z by ticker then venue, a page at a time", async (t) => {
  const search = await server(t);
  const all = await search("q=&limit=200");
  const key = (row: { baseAsset: string; quoteAsset: string; venueId: string }) => [row.baseAsset, row.quoteAsset, row.venueId];
  const expected = [...all.results].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    return x[0]!.localeCompare(y[0]!) || x[1]!.localeCompare(y[1]!) || x[2]!.localeCompare(y[2]!);
  });
  assert.deepEqual(all.results.map((row) => row.canonicalId), expected.map((row) => row.canonicalId));
  assert.equal(all.total, all.results.length);
  assert.equal(all.results[0]!.baseAsset, "AAPL");

  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await search(`q=&limit=3&offset=${offset}`);
    assert.equal(page.offset, offset);
    assert.equal(page.total, all.total);
    pages.push(...page.results.map((row) => row.canonicalId));
    offset = page.nextOffset;
  }
  assert.deepEqual(pages, all.results.map((row) => row.canonicalId), "pages join without gaps or repeats");

  const crypto = await search("q=&assetClass=crypto&venue=KRAKEN&limit=200");
  assert.deepEqual(crypto.results.map((row) => row.providerSymbol), ["AI/USD", "SI/USD", "SOL/USD", "SPY/USD", "UP/USD", "XBT/USD"],
    "the existing filters still apply to the browse");
  const past = await search("q=&offset=999");
  assert.deepEqual(past.results, []);
  assert.equal(past.nextOffset, null);
});

test("POLISH-01: an exact name the catalogues agree on leads — Solana is SOL, ahead of a company named after it", async (t) => {
  // Nasdaq HSDT, shaped as the fixture's AAPL row is, named as Alpaca names it.
  const hsdt: NormalizedAlpacaAsset = { ...alpaca.assets[0]!, symbol: "HSDT", name: "Solana Company Class A Common Stock" };
  const search = await server(t, { extra: (registry) => registry.register(createAlpacaUsEquityAdapter({
    list: async () => [hsdt], bars: async () => [], tickers: async () => [], calendar: async () => [],
    corporateActions: async () => [],
  }, { id: "alpaca-hsdt-fixture", access: { mode: "public", proof: "official_contract" } })) });
  for (const q of ["Solana", "solana"]) {
    const rows = (await search(`q=${q}`)).results;
    assert.ok(rows.some((row) => row.providerSymbol === "HSDT"), "the company is still found by its name");
    const firstHsdt = rows.findIndex((row) => row.providerSymbol === "HSDT");
    assert.ok(rows.slice(0, firstHsdt).length >= 4 && rows.slice(0, firstHsdt).every((row) => row.baseAsset === "SOL"),
      `${q}: ${rows.map(label).join(" | ")}`);
  }
  // Apple is unchanged: no crypto code has an agreed name "Apple", so the company leads (review F1).
  assert.equal((await search("q=Apple")).results[0]!.canonicalId, AAPL);
});
