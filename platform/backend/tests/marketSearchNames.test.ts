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
 * the adapters already read: Alpaca `/v2/assets` (`alpacaUsEquities.json`)
 * and Gate.io `/spot/currency_pairs` (`gateioCurrencyPairs.json`, recorded).
 */
const alpaca = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "alpacaUsEquities.json"), "utf8")) as
  { assets: NormalizedAlpacaAsset[] };
const gate = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "gateioCurrencyPairs.json"), "utf8")) as
  { rows: Array<Record<string, unknown>> };
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

const def = (id: string) => OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === id)!;
const spot = (symbol: string, base: string, quote: string, name?: string): NormalizedSpotListing =>
  ({ symbol, base, quote, active: true, ...(name ? { name } : {}) });
function fixed(rows: NormalizedSpotListing[]): OfficialSpotDependencies {
  return { list: async () => rows, candles: async () => [], tickers: async () => [] };
}

/** Gate.io's real production client, answering from the recorded catalogue. */
function stubGateFetch(t: TestContext): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    assert.equal(url, "https://api.gateio.ws/api/v4/spot/currency_pairs", "no new provider request");
    return new Response(JSON.stringify(gate.rows), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
}

async function server(t: TestContext, extra: (registry: ProviderRegistry) => void = () => {}) {
  stubGateFetch(t);
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter({
    list: async () => alpaca.assets, bars: async () => [], tickers: async () => [], calendar: async () => [],
    corporateActions: async () => [],
  }, { id: "alpaca-us-equities-fixture", access: { mode: "public", proof: "official_contract" } }));
  registry.register(createOfficialSpotAdapter(def("gateio-spot"), officialSpotProductionDependencies("gateio-spot")));
  // Kraken and Coinbase catalogues carry no names (AssetPairs / products).
  registry.register(createOfficialSpotAdapter(def("kraken-spot"), fixed([
    spot("XBT/USD", "XBT", "USD"), spot("SOL/USD", "SOL", "USD"), spot("SPY/USD", "SPY", "USD")])));
  registry.register(createOfficialSpotAdapter(def("coinbase-spot"), fixed([
    spot("SOL-USD", "SOL", "USD"), spot("BTC-USD", "BTC", "USD")])));
  extra(registry);
  const app = Fastify();
  await app.register(marketCatalogRoutesFor(registry));
  await app.ready();
  t.after(() => app.close());
  return async (query: string) => (await app.inject({ url: `/api/market/v1/search?${query}` })).json() as {
    total: number; offset: number; nextOffset: number | null;
    results: Array<{ canonicalId: string; venueId: string; providerSymbol: string; baseAsset: string;
      quoteAsset: string; instrumentType: string; name?: string }>;
  };
}

test("adapters carry the name their existing catalogue response already holds", async (t) => {
  stubGateFetch(t);
  const gateRows = await createOfficialSpotAdapter(def("gateio-spot"), officialSpotProductionDependencies("gateio-spot")).catalog.list();
  const byId = new Map(gateRows.map((row) => [row.listing.providerSymbol, row]));
  assert.equal(byId.get("SOL_USDT")!.listing.name, "Solana");
  assert.equal(byId.get("AAPLX_USDT")!.listing.name, "Apple xStock");
  assert.equal(byId.get("XRP_USDT")!.listing.name, undefined, "a name that only repeats the code is no name");
  assert.equal(byId.get("SOL_USDT")!.identity.canonicalId, "instrument:v1:GATEIO:spot:SOL:USDT:USDT:spot",
    "the name never enters identity");

  const stocks = await createAlpacaUsEquityAdapter({
    list: async () => alpaca.assets, bars: async () => [], tickers: async () => [], calendar: async () => [],
    corporateActions: async () => [],
  }, { id: "alpaca-us-equities-fixture", access: { mode: "public", proof: "official_contract" } }).catalog.list();
  assert.equal(stocks.find((row) => row.identity.canonicalId === AAPL)!.listing.name, "Apple Inc. Common Stock");
});

test("a company or asset name finds its rows, case-insensitively, with identity intact", async (t) => {
  const search = await server(t);
  for (const q of ["Apple", "apple", "APPLE"]) {
    const body = await search(`q=${q}`);
    assert.equal(body.results[0]!.canonicalId, AAPL, `${q}: the stock leads`);
    assert.equal(body.results[0]!.name, "Apple Inc. Common Stock");
    assert.equal(body.results[0]!.venueId, "NASDAQ");
    assert.ok(body.results.some((row) => row.providerSymbol === "AAPLX_USDT" && row.instrumentType === "spot"
      && row.venueId === "GATEIO"), "Gate's token keeps its own venue and type");
  }
  const inc = await search(`q=${encodeURIComponent("Apple Inc")}`);
  assert.deepEqual(inc.results.map((row) => row.canonicalId), [AAPL]);

  const solana = await search("q=Solana");
  assert.deepEqual(solana.results.map((row) => `${row.venueId}:${row.providerSymbol}`).sort(),
    ["COINBASE:SOL-USD", "GATEIO:SOL_USDC", "GATEIO:SOL_USDT", "KRAKEN:SOL/USD"]);
  assert.ok(solana.results.every((row) => row.name === "Solana"));
  // Kraken's legacy XBT borrows the BTC name too.
  const bitcoin = await search("q=bitcoin");
  assert.ok(bitcoin.results.some((row) => row.providerSymbol === "XBT/USD" && row.name === "Bitcoin"));
});

test("a name is borrowed only for the same crypto code, never from a stock, and not when sources disagree", async (t) => {
  const search = await server(t, (registry) => registry.register(createOfficialSpotAdapter(
    { ...def("okx-spot"), id: "named-elsewhere", venueId: "OKX" }, fixed([spot("SOL-USDT", "SOL", "USDT", "Solana Wrapped")]))));
  const solana = await search("q=solana");
  const venues = solana.results.map((row) => `${row.venueId}:${row.providerSymbol}:${row.name ?? "-"}`).sort();
  assert.deepEqual(venues, ["GATEIO:SOL_USDC:Solana", "GATEIO:SOL_USDT:Solana", "OKX:SOL-USDT:Solana Wrapped"],
    "two sources disagree on SOL: Kraken and Coinbase borrow neither name");
  const unnamed = await search("q=SOL&venue=KRAKEN");
  assert.equal(unnamed.results.find((row) => row.providerSymbol === "SOL/USD")!.name, undefined);

  // Kraken's SPY/USD is a crypto token; the ETF's name is never lent to it.
  const spdr = await search("q=SPDR");
  assert.deepEqual(spdr.results.map((row) => `${row.venueId}:${row.instrumentType}:${row.baseAsset}`), ["ARCA:etf:SPY"]);
  const spy = await search("q=SPY&venue=KRAKEN");
  assert.equal(spy.results[0]!.name, undefined);
});

test("a venue filter still borrows the shared crypto name", async (t) => {
  const search = await server(t);
  const body = await search("q=solana&venue=KRAKEN");
  assert.deepEqual(body.results.map((row) => [row.providerSymbol, row.name]), [["SOL/USD", "Solana"]]);
});

test("ranking: exact ticker, then base, then ticker prefix, then the name", async (t) => {
  const search = await server(t, (registry) => registry.register(createOfficialSpotAdapter(
    { ...def("okx-spot"), id: "ranking", venueId: "OKX" }, fixed([
      spot("SOLARX-USDT", "SOLARX", "USDT"), spot("SOL", "SOL", "USDT"), spot("SOLV-USDT", "SOLV", "USDT")]))));
  const order = (await search("q=sol&limit=200")).results.map((row) => `${row.venueId}:${row.providerSymbol}`);
  assert.equal(order[0], "OKX:SOL", "the exact listing code first");
  const base = ["COINBASE:SOL-USD", "KRAKEN:SOL/USD", "GATEIO:SOL_USDC", "GATEIO:SOL_USDT"];
  assert.deepEqual(order.slice(1, 5), base, "then every SOL row, ticker A–Z then venue");
  assert.deepEqual(order.slice(5), ["OKX:SOLARX-USDT", "OKX:SOLV-USDT"]);

  assert.equal(nameMatch("Bitcoin", "bitcoin"), 0);
  assert.equal(nameMatch("Bitcoin Cash", "bitcoin"), 1);
  assert.equal(nameMatch("Applied Materials", "appl"), 2);
  assert.equal(nameMatch("Wrapped Bitcoin", "bitcoin"), 3);
  assert.equal(nameMatch("Bitcoin", "b"), null, "one letter is not a name search");
  const bitcoin = (await search("q=bitcoin")).results.map((row) => row.baseAsset);
  assert.deepEqual(bitcoin, ["BTC", "BTC", "XBT"]);
  assert.equal(sharedCryptoNames([]).size, 0);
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
  assert.deepEqual(crypto.results.map((row) => row.providerSymbol), ["SOL/USD", "SPY/USD", "XBT/USD"],
    "the existing filters still apply to the browse");
  const past = await search("q=&offset=999");
  assert.deepEqual(past.results, []);
  assert.equal(past.nextOffset, null);
});
