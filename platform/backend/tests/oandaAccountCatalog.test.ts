/**
 * DATA-06: OANDA instruments the connected practice account can price appear
 * in search with their own identity — gold is XAU/USD (commodity, venue OANDA),
 * not the Barrick stock GOLD and not a perpetual — and chart without an FX
 * price-basis parameter they do not need.
 */
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import { bindingFor, type LiveProviderBinding } from "../src/api/routes/marketLive";
import { canonicalInstrumentId, type CanonicalInstrument } from "../src/market/model";
import { oandaFxPracticeAdapter } from "../src/market/officialTraditionalAdapters";
import {
  configuredOandaPracticeAdapter, oandaReadUrl, oandaSession, parseOandaAccountInstruments, type OandaHttp,
} from "../src/market/oandaV20";
import { newYorkInstant } from "../src/market/liveRelay";
import { ProviderRegistry } from "../src/market/registry";

const ACCOUNT_LIST = { instruments: [
  { name: "EUR_USD", type: "CURRENCY", pipLocation: -4, displayPrecision: 5 },
  { name: "EUR_GBP", type: "CURRENCY", pipLocation: -4, displayPrecision: 5 },
  { name: "XAU_USD", type: "METAL", pipLocation: -2, displayPrecision: 3 },
  { name: "XAG_USD", type: "METAL", pipLocation: -4, displayPrecision: 5 },
  { name: "SPX500_USD", type: "CFD", pipLocation: 0, displayPrecision: 1 },
  { name: "WTICO_USD", type: "CFD", pipLocation: -2, displayPrecision: 3 },
] };

function fakeHttp(calls: string[], fail = false): OandaHttp {
  return {
    candles: async (instrument, interval, startMs) => {
      calls.push(`candles ${instrument} ${interval}`);
      return [{ symbol: instrument, interval, openTime: Math.ceil(startMs / 3_600_000) * 3_600_000, closeTime: 0,
        open: 2650, high: 2655, low: 2648, close: 2652, volume: 10, complete: true }];
    },
    pricing: async () => [],
    instruments: async () => {
      calls.push("instruments");
      if (fail) throw new Error("HTTP 503");
      return parseOandaAccountInstruments(ACCOUNT_LIST);
    },
  };
}

test("the account's CURRENCY and METAL instruments join the catalog; CFDs do not; the list is read once", async () => {
  const calls: string[] = [];
  const adapter = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fakeHttp(calls));
  const rows = await adapter.catalog.list();
  await adapter.catalog.list(); await adapter.catalog.metadata(["XAU_USD"]);
  assert.equal(calls.filter((call) => call === "instruments").length, 1, "one account read, reused");
  const by = new Map(rows.map((row) => [row.listing.providerSymbol, row]));
  const gold = by.get("XAU_USD")!;
  assert.equal(gold.identity.canonicalId, "instrument:v1:OANDA:commodity:XAU:USD:USD:cash");
  assert.deepEqual([gold.identity.assetClass, gold.identity.instrumentType, gold.identity.venueId], ["commodity", "commodity", "OANDA"]);
  assert.equal(gold.fx, undefined, "a metal is not an FX pair");
  assert.equal(gold.execution.availability.paper, false, "read-only: no execution path is declared");
  assert.equal(gold.precision.priceTick.state === "known" && gold.precision.priceTick.value, 0.001);
  assert.equal(by.get("XAG_USD")!.identity.canonicalId, "instrument:v1:OANDA:commodity:XAG:USD:USD:cash");
  assert.equal(by.get("EUR_GBP")!.identity.instrumentType, "fx_pair");
  assert.equal(by.get("EUR_GBP")!.fx?.feed.status, "provider_indicative");
  // R24 C: an FX price's tick is OANDA's display precision (a fractional pip), not the pip itself.
  const eurGbp = by.get("EUR_GBP")!;
  assert.equal(eurGbp.precision.priceTick.state === "known" && eurGbp.precision.priceTick.value, 0.00001);
  assert.equal(eurGbp.fx?.pipSize, 0.0001, "the pip stays the pip");
  const eurUsd = by.get("EUR_USD")!;
  assert.equal(eurUsd.precision.priceTick.state === "known" && eurUsd.precision.priceTick.value, 0.00001,
    "the built-in pair agrees with the account list");
  assert.equal(rows.filter((row) => row.listing.providerSymbol === "EUR_USD").length, 1, "no duplicate built-in pair");
  assert.ok(!by.has("SPX500_USD") && !by.has("WTICO_USD"), "CFDs are not modeled and are not listed");
  assert.deepEqual((await adapter.catalog.metadata(["XAU_USD"])).map((row) => row.listing.providerSymbol), ["XAU_USD"]);
});

test("a failed account read keeps the built-in pairs and is retried later, not on every search", async () => {
  const calls: string[] = [];
  let now = 1_000_000;
  const adapter = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fakeHttp(calls, true), () => now);
  const rows = await adapter.catalog.list();
  assert.deepEqual(rows.map((row) => row.listing.providerSymbol).sort(), ["EUR_USD", "GBP_USD", "USD_JPY"]);
  await adapter.catalog.list();
  assert.equal(calls.length, 1);
  now += 61_000;
  await adapter.catalog.list();
  assert.equal(calls.length, 2, "retried after a minute");
});

test("the account-instruments URL is a read-only account path on the practice host", () => {
  const url = oandaReadUrl({ kind: "account_instruments", accountId: "101-004-1234567-001" });
  assert.equal(url.href, "https://api-fxpractice.oanda.com/v3/accounts/101-004-1234567-001/instruments");
  assert.throws(() => oandaReadUrl({ kind: "account_instruments", accountId: "../orders" }));
});

async function listed(venue: string, type: CanonicalInstrument["identity"]["instrumentType"], assetClass: CanonicalInstrument["identity"]["assetClass"],
  base: string, quote: string, symbol: string, series: CanonicalInstrument["identity"]["series"]): Promise<CanonicalInstrument> {
  const template = (await oandaFxPracticeAdapter.catalog.list())[0]!;
  const identity = { canonicalId: "", venueId: venue, assetClass, instrumentType: type, baseAsset: base, quoteAsset: quote,
    settlementAsset: quote, series };
  identity.canonicalId = canonicalInstrumentId(identity);
  return { ...template, fx: undefined, identity, listing: { providerId: "other-fixture", providerSymbol: symbol, status: "active" } };
}

test("search: 'gold', 'XAU' and 'XAUUSD' lead with OANDA XAU/USD; GOLD (Barrick) and the perpetual stay distinct", async () => {
  const others = await Promise.all([
    listed("NYSE", "stock", "equity", "GOLD", "USD", "GOLD", { kind: "cash" }),
    listed("KRAKEN", "perpetual", "crypto", "XAU", "USD", "PF_XAUUSD", { kind: "perpetual" }),
    listed("OKX", "perpetual", "crypto", "XAG", "USDT", "XAG-USDT-SWAP", { kind: "perpetual" }),
  ]);
  const registry = new ProviderRegistry();
  registry.register(configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fakeHttp([])));
  registry.register({ ...oandaFxPracticeAdapter, id: "other-fixture", venueIds: ["NYSE", "KRAKEN", "OKX"],
    catalog: { ...oandaFxPracticeAdapter.catalog, list: async () => others } });
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  const search = async (q: string) => (await app.inject({ url: `/api/market/v1/search?q=${encodeURIComponent(q)}` })).json()
    .results.map((row: { providerSymbol: string; instrumentType: string; venueId: string }) =>
      `${row.providerSymbol}|${row.instrumentType}|${row.venueId}`) as string[];
  try {
    for (const q of ["gold", "Gold", "XAU", "XAUUSD", "XAU/USD"]) {
      const rows = await search(q);
      assert.equal(rows[0], "XAU_USD|commodity|OANDA", `${q}: ${rows.join(", ")}`);
    }
    const gold = await search("gold");
    assert.ok(gold.includes("GOLD|stock|NYSE"), "Barrick is still found, as a stock");
    assert.ok(gold.includes("PF_XAUUSD|perpetual|KRAKEN"), "the perpetual is still found, as a perpetual");
    const silver = await search("silver");
    assert.equal(silver[0], "XAG_USD|commodity|OANDA", silver.join(", "));
    assert.ok(silver.includes("XAG-USDT-SWAP|perpetual|OKX"));
    // A gold chart reads OANDA mid candles with no FX price-basis parameter.
    const from = Date.parse("2026-12-15T14:00:00Z");
    const candles = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent("instrument:v1:OANDA:commodity:XAU:USD:USD:cash")}?interval=1h&from=${from}&to=${from + 3 * 3_600_000}` });
    assert.equal(candles.statusCode, 200, candles.body);
    assert.equal(candles.json().bars[0].close, 2652);
  } finally { await app.close(); }
});

test("gold streams through the OANDA relay binding, on metals hours", () => {
  const oanda: LiveProviderBinding = { providerId: "oanda-v20-fx-practice", venueIds: ["OANDA"], instrumentTypes: ["fx_pair", "commodity"],
    feed: "", relay: null, missingReason: "" };
  assert.equal(bindingFor([oanda], "instrument:v1:OANDA:commodity:XAU:USD:USD:cash"), oanda);
  assert.equal(bindingFor([oanda], "instrument:v1:KRAKEN:perpetual:XAU:USD:USD:perpetual"), null);
  const sunday1730 = newYorkInstant("2026-12-13", 17) + 30 * 60_000;
  assert.equal(oandaSession("EUR_USD", sunday1730, true).open, true);
  assert.equal(oandaSession("XAU_USD", sunday1730, true).open, false, "gold opens at 18:00 New York");
  assert.equal(oandaSession("XAU_USD", sunday1730 + 3_600_000, true).open, true);
});

test("a hung account read is aborted: the catalog answers with the built-in pairs within the timeout", async () => {
  let signalSeen: AbortSignal | undefined;
  const http: OandaHttp = { candles: async () => [], pricing: async () => [],
    // Never answers and ignores its signal: the bound must hold anyway.
    instruments: (signal) => { signalSeen = signal; return new Promise(() => {}); } };
  const adapter = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, http, Date.now, 200);
  const started = Date.now();
  const rows = await adapter.catalog.list();
  assert.ok(Date.now() - started < 2_000, "search is not held by the account call");
  assert.ok(signalSeen instanceof AbortSignal, "the account call gets a signal");
  assert.equal(signalSeen!.aborted, true, "and it is aborted at the timeout");
  assert.deepEqual(rows.map((row) => row.listing.providerSymbol).sort(), ["EUR_USD", "GBP_USD", "USD_JPY"]);
});

test("once rows are held, a refresh runs behind them: search never waits on it", async () => {
  let now = 1_000_000;
  let hang = false;
  let reads = 0;
  const http: OandaHttp = { candles: async () => [], pricing: async () => [],
    instruments: () => { reads += 1; return hang ? new Promise(() => {}) : Promise.resolve(parseOandaAccountInstruments(ACCOUNT_LIST)); } };
  const adapter = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, http, () => now, 10_000);
  assert.ok((await adapter.catalog.list()).some((row) => row.listing.providerSymbol === "XAU_USD"));
  hang = true;
  now += 6 * 3_600_000 + 1;
  const started = Date.now();
  const rows = await adapter.catalog.list();
  assert.ok(Date.now() - started < 1_000, "the 6 h refresh does not block search");
  assert.equal(reads, 2, "the refresh was started");
  assert.ok(rows.some((row) => row.listing.providerSymbol === "XAU_USD"), "the held account rows are served meanwhile");
});

test("GOLD-01: a U.S. practice account lists only CURRENCY; metals it can PRICE still join (read-only), unpriced ones do not", async () => {
  const pricingAsked: string[][] = [];
  const http = (pricingFails: boolean): OandaHttp => ({
    candles: async () => [],
    instruments: async () => parseOandaAccountInstruments({ instruments: [
      { name: "EUR_USD", type: "CURRENCY", pipLocation: -4, displayPrecision: 5 }] }),
    pricing: async (instruments) => {
      pricingAsked.push([...instruments]);
      if (pricingFails) throw new Error("HTTP 503");
      // OANDA answers gold and silver; platinum/palladium are not priced for this account.
      return ["XAU_USD", "XAG_USD"].filter((name) => instruments.includes(name)).map((instrument) => ({
        kind: "price" as const, instrument, time: 1_797_000_000_000, bid: 2650.1, ask: 2650.5, tradeable: true }));
    },
  });
  const rows = await configuredOandaPracticeAdapter(oandaFxPracticeAdapter, http(false)).catalog.list();
  const by = new Map(rows.map((row) => [row.listing.providerSymbol, row]));
  assert.deepEqual(pricingAsked[0], ["XAU_USD", "XAG_USD", "XPT_USD", "XPD_USD"], "only USD precious metals are probed");
  assert.equal(by.get("XAU_USD")?.identity.canonicalId, "instrument:v1:OANDA:commodity:XAU:USD:USD:cash");
  const tick = by.get("XAU_USD")!.precision.priceTick;
  assert.equal(tick.state === "known" && tick.value, 0.001);
  assert.equal(by.get("XAG_USD")?.identity.canonicalId, "instrument:v1:OANDA:commodity:XAG:USD:USD:cash");
  assert.equal(by.has("XPT_USD"), false, "a metal the account does not price is never assumed");
  assert.equal(by.has("XPD_USD"), false);
  const none = await configuredOandaPracticeAdapter(oandaFxPracticeAdapter, http(true)).catalog.list();
  assert.equal(none.some((row) => row.identity.assetClass === "commodity"), false, "a failed pricing probe adds no metal");
  assert.ok(none.some((row) => row.listing.providerSymbol === "EUR_USD"), "and FX still lists");
});
