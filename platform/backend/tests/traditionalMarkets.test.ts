import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createHash } from "node:crypto";
import { canonicalJson } from "../src/manualTrading/client";
import { config } from "../src/config";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import { traditionalExecutionRoutes } from "../src/api/routes/traditionalExecution";
import { canonicalInstrumentId, effectiveListingStatus, normalizeCanonicalInstrumentId } from "../src/market/model";
import fs from "node:fs";
import path from "node:path";
import {
  createIbkrFuturesPaperAdapter, ibkrFuturesPaperAdapter, oandaFxPracticeAdapter, oandaMetalInstrument, type FutureSpec,
} from "../src/market/officialTraditionalAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { assertTraditionalResearchSemantics, buildContinuousSeries, cmeGlobexSessionOpen,
  fxSideAwareFill, normalizeFxQuote, oandaFxSessionOpen } from "../src/market/traditionalMarkets";
import type { Candle } from "../src/types/market";

/** R25 shariah-fixes review F1: these tests are not about the halt; never read the shared risk_controls row. */
const noHalt = async () => ({ limits: { tradingHalted: false, haltedReason: null },
  account: { halted: false, haltedReason: null, entriesPaused: false, entriesPausedReason: null } });

/** Contracts a futures provider would supply; production ships none (X-08). */
const CONTRACTS = (JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "ibkrFuturesContracts.fixture.json"), "utf8")) as
  { contracts: FutureSpec[] }).contracts;
const IBKR_FIXTURE = createIbkrFuturesPaperAdapter(CONTRACTS);

const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const CLX = "instrument:v1:NYMEX:future:CL:USD:USD:dated-20261020";
const CLC = "instrument:v1:NYMEX:continuous_future:CL:USD:USD:continuous-cl-front-calendar-unadjusted";
const SPX = "instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash";

test("official OANDA/IBKR catalogs preserve FX, contract, continuous and reference identities", async () => {
  const fx = await oandaFxPracticeAdapter.catalog.list(); const rows = await IBKR_FIXTURE.catalog.list();
  assert.equal(fx[0]!.identity.canonicalId, EURUSD); assert.equal(fx[0]!.prices.last.support, "unsupported");
  assert.equal(fx[0]!.fx?.marketStructure, "otc_provider_quote"); assert.equal(fx[0]!.fx?.defaultPriceBasis, "mid");
  assert.equal(rows.some((row) => row.identity.canonicalId === CLX), true);
  assert.equal(rows.some((row) => row.identity.canonicalId === CLC && row.derivative.kind === "continuous_series"), true);
  assert.equal(rows.some((row) => row.identity.canonicalId === SPX && row.referenceIndex?.directlyTradable === false), true);
  const cl = rows.find((row) => row.identity.canonicalId === CLX)!;
  assert.deepEqual({ root: cl.futures?.root, code: cl.futures?.contractCode, expiry: cl.futures?.expiry,
    multiplier: cl.futures?.multiplier, tick: cl.futures?.tickSize, tickValue: cl.futures?.tickValue,
    firstNotice: cl.futures?.firstNoticeDate, delivery: cl.futures?.lastDeliveryDate, chain: cl.futures?.chainPosition },
  { root: "CL", code: "CLX26", expiry: "2026-10-20", multiplier: 1000, tick: 0.01, tickValue: 10,
    firstNotice: "2026-10-22", delivery: "2026-11-30", chain: "next" });
  assert.equal(oandaFxPracticeAdapter.access.mode, "authentication_required");
  assert.equal(ibkrFuturesPaperAdapter.access.mode, "authentication_required");
  assert.equal([...oandaFxPracticeAdapter.documentation, ...ibkrFuturesPaperAdapter.documentation]
    .every((source) => source.accessedOn === "2026-09-10" && source.url.startsWith("https://")), true);
});

test("canonical continuous identity is distinct and normalizes without becoming tradable", () => {
  const built = canonicalInstrumentId({ venueId: "NYMEX", instrumentType: "continuous_future", baseAsset: "CL",
    quoteAsset: "USD", settlementAsset: "USD", series: { kind: "continuous", methodologyId: "cl-front-calendar-unadjusted" } });
  assert.equal(built, CLC); assert.equal(normalizeCanonicalInstrumentId(built), built);
  assert.throws(() => canonicalInstrumentId({ venueId: "NYMEX", instrumentType: "future", baseAsset: "CL",
    quoteAsset: "USD", settlementAsset: "USD", series: { kind: "continuous", methodologyId: "bad" } }), /requires dated/);
});

test("FX spread and side-aware fills never use midpoint as executable price", () => {
  const quote = normalizeFxQuote({ bid: 1.08491, ask: 1.08507, observedAt: 1 });
  assert.ok(Math.abs(quote.spread - 0.00016) < 1e-12); assert.equal(quote.mid, 1.08499);
  assert.equal(fxSideAwareFill(quote, "BUY").price, 1.08507); assert.equal(fxSideAwareFill(quote, "BUY").basis, "ask");
  assert.equal(fxSideAwareFill(quote, "SELL").price, 1.08491); assert.equal(fxSideAwareFill(quote, "SELL").basis, "bid");
  assert.throws(() => normalizeFxQuote({ bid: 1.1, ask: 1.1, observedAt: 1 }), /bid < ask/);
});

test("FX and CME week/session boundaries follow New York/Chicago DST", () => {
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-08T21:04:00Z")), false);
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-08T21:05:00Z")), true, "17:05 New York is 21:05Z after DST");
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-09T20:58:00Z")), true);
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-09T20:59:00Z")), false, "daily break starts at 16:59 New York");
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-09T21:04:00Z")), false);
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-09T21:05:00Z")), true, "daily session reopens at 17:05 New York");
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-13T20:58:00Z")), true);
  assert.equal(oandaFxSessionOpen(Date.parse("2026-03-13T20:59:00Z")), false, "Friday closes at 16:59 New York");
  assert.equal(oandaFxSessionOpen(Date.parse("2026-01-11T22:04:00Z")), false);
  assert.equal(oandaFxSessionOpen(Date.parse("2026-01-11T22:05:00Z")), true, "winter boundary is 22:05Z");
  assert.equal(cmeGlobexSessionOpen(Date.parse("2026-03-09T20:59:00Z")), true);
  assert.equal(cmeGlobexSessionOpen(Date.parse("2026-03-09T21:00:00Z")), false, "16:00 CT daily break");
  assert.equal(cmeGlobexSessionOpen(Date.parse("2026-03-09T22:00:00Z")), true, "17:00 CT reopen");
  assert.equal(cmeGlobexSessionOpen(Date.parse("2026-03-14T15:00:00Z")), false, "Saturday closed");
});

const bar = (symbol: string, time: number, close: number): Candle => ({ symbol, interval: "1m", openTime: time,
  closeTime: time + 59_999, open: close, high: close + 1, low: close - 1, close, volume: 10 });
test("continuous futures roll and adjustment are explicit and reproducible", () => {
  const t0 = 1_000; const rollAt = 61_000; const t2 = 121_000;
  const contracts = { CLV26: [bar("CLV26", t0, 99), bar("CLV26", rollAt, 100)],
    CLX26: [bar("CLX26", rollAt, 110), bar("CLX26", t2, 111)] };
  const rolls = [{ fromContract: "CLV26", toContract: "CLX26", rollAt }];
  assert.deepEqual(buildContinuousSeries({ contracts, rolls, adjustment: "none" }).map((row) => row.close), [99, 110, 111]);
  assert.deepEqual(buildContinuousSeries({ contracts, rolls, adjustment: "back_adjusted_difference" }).map((row) => row.close), [109, 110, 111]);
  assert.deepEqual(buildContinuousSeries({ contracts, rolls, adjustment: "back_adjusted_ratio" }).map((row) => row.close), [108.9, 110, 111]);
  assert.throws(() => buildContinuousSeries({ contracts: { CLV26: contracts.CLV26, CLX26: [bar("CLX26", t2, 111)] }, rolls,
    adjustment: "back_adjusted_difference" }), /lacks both closes/);
});

test("chart/backtest semantics require FX basis and registered continuous roll method", async () => {
  const fx = (await oandaFxPracticeAdapter.catalog.list())[0]!;
  const continuous = (await IBKR_FIXTURE.catalog.list()).find((row) => row.identity.canonicalId === CLC)!;
  assert.throws(() => assertTraditionalResearchSemantics(fx, { purpose: "backtest" }), /must state bid, ask, or mid/);
  assert.doesNotThrow(() => assertTraditionalResearchSemantics(fx, { purpose: "backtest", priceBasis: "mid" }));
  assert.throws(() => assertTraditionalResearchSemantics(fx, { purpose: "execution", priceBasis: "mid" }), /cannot fill at mid/);
  assert.throws(() => assertTraditionalResearchSemantics(continuous, { purpose: "chart", continuousAdjustment: "none" }), /roll schedule/);
  assert.doesNotThrow(() => assertTraditionalResearchSemantics(continuous, { purpose: "backtest", continuousAdjustment: "none",
    rollSchedule: "cl-front-calendar-unadjusted" }));
  assert.throws(() => assertTraditionalResearchSemantics(continuous, { purpose: "execution" }), /not directly tradable/);
});

test("expired futures are economically delisted even when provider status is stale", async () => {
  const ng = (await IBKR_FIXTURE.catalog.list()).find((row) => row.futures?.contractCode === "NGV26")!;
  assert.equal(effectiveListingStatus(ng, Date.parse("2026-09-28T23:59:59Z")), "active");
  assert.equal(effectiveListingStatus(ng, Date.parse("2026-09-29T00:00:00Z")), "delisted");
});

test("unified search exposes clear feed/type metadata and isolates one provider failure", async () => {
  const registry = new ProviderRegistry(); registry.register(oandaFxPracticeAdapter); registry.register(IBKR_FIXTURE);
  registry.register({ ...oandaFxPracticeAdapter, id: "broken-fx", catalog: { ...oandaFxPracticeAdapter.catalog,
    list: async () => { throw new Error("fixture outage"); } } });
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  try {
    const fx = await app.inject({ url: "/api/market/v1/search?q=EUR&type=fx_pair" });
    assert.equal(fx.statusCode, 200); assert.equal(fx.json().results[0].fx.defaultPriceBasis, "mid");
    assert.deepEqual(fx.json().errors, [{ providerId: "broken-fx", error: "fixture outage" }]);
    const futures = await app.inject({ url: "/api/market/v1/search?q=CL&type=future&expiry=all" });
    assert.equal(futures.json().results[0].futures.tickValue, 10);
    const commodity = await app.inject({ url: "/api/market/v1/search?q=GC&type=commodity&expiry=all" });
    assert.equal(commodity.json().results[0].futures.exchange, "COMEX");
    const index = await app.inject({ url: "/api/market/v1/search?q=SPX&type=index" });
    assert.equal(index.json().results[0].referenceIndex.directlyTradable, false);
  } finally { await app.close(); }
});

test("search finds a pair typed as its ticker (EURUSD) or with any separator, ranked first", async () => {
  const registry = new ProviderRegistry(); registry.register(oandaFxPracticeAdapter);
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  try {
    for (const q of ["EURUSD", "eurusd", "EUR/USD", "EUR-USD", "EUR_USD"]) {
      const res = await app.inject({ url: `/api/market/v1/search?q=${encodeURIComponent(q)}` });
      assert.equal(res.statusCode, 200);
      const first = res.json().results[0];
      assert.equal(first?.canonicalId, EURUSD, `query ${q}`);
      assert.equal(first.fx.feed.status, "needs_connection");
    }
    // The compact form does not loosen unrelated matches.
    const none = await app.inject({ url: "/api/market/v1/search?q=EURJPY" });
    assert.equal(none.json().total, 0);
  } finally { await app.close(); }
});

test("search reaches a pair listed under Kraken's legacy XBT code when the reader types BTC", async () => {
  const [row] = await oandaFxPracticeAdapter.catalog.list();
  const xbt = { ...row!, identity: { ...row!.identity, venueId: "KRAKEN", baseAsset: "XBT", canonicalId: "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot" },
    listing: { ...row!.listing, providerId: "kraken-fixture", providerSymbol: "XBT/USD" } };
  const registry = new ProviderRegistry();
  registry.register({ ...oandaFxPracticeAdapter, id: "kraken-fixture", venueIds: ["KRAKEN"],
    catalog: { ...oandaFxPracticeAdapter.catalog, list: async () => [xbt] } });
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  try {
    for (const q of ["BTC", "BTCUSD", "XBT", "XBTUSD", "BTC/USD"]) {
      const res = await app.inject({ url: `/api/market/v1/search?q=${encodeURIComponent(q)}` });
      assert.equal(res.json().results[0]?.providerSymbol, "XBT/USD", `query ${q}`);
      // Matching only: the identity keeps the provider's own code.
      assert.equal(res.json().results[0]?.baseAsset, "XBT");
    }
  } finally { await app.close(); }
});

test("JOURNEYS-C: a market's name finds its codes (gold → XAU/GC), never a crypto token that shares a code", async () => {
  const [row] = await oandaFxPracticeAdapter.catalog.list();
  const crypto = (venue: string, base: string, type: "spot" | "perpetual", symbol: string) => ({ ...row!,
    identity: { ...row!.identity, venueId: venue, assetClass: "crypto" as const, instrumentType: type, baseAsset: base,
      quoteAsset: "USDT", canonicalId: `instrument:v1:${venue}:${type}:${base}:USDT:USDT:${type}` },
    listing: { ...row!.listing, providerId: "crypto-fixture", providerSymbol: symbol } });
  const rows = [
    crypto("OKX", "XAU", "perpetual", "XAU-USDT-SWAP"),
    crypto("OKX", "XAG", "perpetual", "XAG-USDT-SWAP"),
    crypto("GATEIO", "SI", "spot", "SI_USDT"),        // a token, not silver
    crypto("KRAKEN", "SPX", "spot", "SPX/USD"),       // a meme token, not the S&P 500
    crypto("GATEIO", "XAU", "spot", "XAU_USDT"),      // a spot token named XAU is not gold
  ];
  const registry = new ProviderRegistry();
  registry.register({ ...oandaFxPracticeAdapter, id: "crypto-fixture", venueIds: ["OKX", "GATEIO", "KRAKEN"],
    catalog: { ...oandaFxPracticeAdapter.catalog, list: async () => rows } });
  registry.register(IBKR_FIXTURE);
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  const found = async (q: string) => (await app.inject({ url: `/api/market/v1/search?q=${encodeURIComponent(q)}&expiry=all` }))
    .json().results.map((r: { providerSymbol: string; instrumentType: string; baseAsset: string }) =>
      `${r.providerSymbol}|${r.instrumentType}`);
  try {
    const gold = await found("gold");
    assert.ok(gold.includes("XAU-USDT-SWAP|perpetual"), gold.join(", "));
    assert.ok(gold.some((r: string) => /^GC\|FUT/.test(r)), `COMEX gold futures missing: ${gold.join(", ")}`);
    assert.equal(gold.includes("XAU_USDT|spot"), false, "a crypto spot token was offered as gold");
    // The row keeps its own code and type: a perpetual on gold is a perpetual.
    const xau = (await app.inject({ url: "/api/market/v1/search?q=Gold" })).json().results
      .find((r: { providerSymbol: string }) => r.providerSymbol === "XAU-USDT-SWAP");
    assert.deepEqual([xau.baseAsset, xau.instrumentType], ["XAU", "perpetual"]);

    const silver = await found("silver");
    assert.ok(silver.includes("XAG-USDT-SWAP|perpetual"), silver.join(", "));
    assert.equal(silver.includes("SI_USDT|spot"), false, "Gate.io's SI token was offered as silver");

    for (const q of ["S&P 500", "sp500"]) {
      const spx = await found(q);
      assert.ok(spx.includes("SPX|IND|CBOE_INDEX|USD|index"), `${q}: ${spx.join(", ")}`);
      assert.equal(spx.includes("SPX/USD|spot"), false, `${q} offered the SPX meme token`);
    }
    assert.ok((await found("nasdaq")).includes("NDX|IND|NASDAQ_INDEX|USD|index"));
    // A word that is not a market name still matches only as text.
    assert.deepEqual(await found("golden"), []);
  } finally { await app.close(); }
});

const pending = { id: 95, deploymentId: "00000000-0000-4000-8000-000000000050", alertId: null,
  dedupeKey: "traditional:fixture:CLX26:1788966000000", action: "buy" as const, barTime: 1_788_966_000_000,
  exitLeg: null, state: "pending" as const, resolvedAt: null, detail: null, emitterId: null,
  createdAt: Date.parse("2026-09-09T15:00:00Z") };
const baseOrder = { deploymentId: pending.deploymentId, dedupeKey: pending.dedupeKey, barTime: pending.barTime,
  canonicalInstrumentId: CLX, side: "BUY", positionEffect: "OPEN_LONG", quantity: "1", orderType: "LIMIT", limitPrice: "70.25" };

test("Platform-to-Bot paper boundary derives futures truth and rejects invalid instruments/sessions pre-Bot", async () => {
  const old = config.traditionalPaperExecutionEnabled; config.traditionalPaperExecutionEnabled = true;
  const registry = new ProviderRegistry(); registry.register(IBKR_FIXTURE); let calls = 0; const sent: Record<string, unknown>[] = [];
  const make = async (clock: string) => { const app = Fastify(); await app.register(async (child) => traditionalExecutionRoutes(child, { executionControls: noHalt,
    registry, now: () => Date.parse(clock), shariah: { readMode: async () => "off" },
    claimIntent: async () => ({ claimed: true, intent: pending }),
    resolveIntent: async () => {}, botRequest: async (input) => { calls += 1; sent.push(input.body as Record<string, unknown>); return { status: "accepted" }; },
  })); await app.ready(); return app; };
  try {
    const app = await make("2026-09-09T15:00:00Z");
    const accepted = await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: baseOrder });
    assert.equal(accepted.statusCode, 200, accepted.body); assert.equal(calls, 1); assert.equal(sent.length, 1);
    assert.equal(sent[0]!.environment, "IBKR_PAPER"); assert.equal(sent[0]!.priceBasis, "EXCHANGE_ORDER");
    assert.deepEqual(sent[0]!.contract, { root: "CL", contractCode: "CLX26", expiry: "2026-10-20", multiplier: 1000, tickSize: 0.01, tickValue: 10 });
    // R21-X5: the effect travels in the signed body and fixes the direction the order acts on.
    assert.deepEqual([sent[0]!.side, sent[0]!.positionEffect, sent[0]!.positionDirection], ["BUY", "OPEN_LONG", "LONG"]);
    const index = await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: { ...baseOrder,
      canonicalInstrumentId: SPX, dedupeKey: "traditional:fixture:SPX:1788966000000" } });
    assert.equal(index.statusCode, 422); assert.match(index.body, /read-only/);
    const continuous = await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: { ...baseOrder,
      canonicalInstrumentId: CLC, dedupeKey: "traditional:fixture:CLC:1788966000000" } });
    assert.equal(continuous.statusCode, 422); assert.match(continuous.body, /research-only/);
    const offTick = await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: { ...baseOrder,
      limitPrice: "70.251", dedupeKey: "traditional:fixture:tick:1788966000000" } });
    assert.equal(offTick.statusCode, 422); assert.match(offTick.body, /off the contract/); assert.equal(calls, 1);
    await app.close();
    const closedApp = await make("2026-09-12T15:00:00Z");
    const closed = await closedApp.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: baseOrder });
    assert.equal(closed.statusCode, 422); assert.match(closed.body, /session is closed/); assert.equal(calls, 1); await closedApp.close();
  } finally { config.traditionalPaperExecutionEnabled = old; }
});

test("Platform boundary derives FX side basis and rejects caller/provider assertions", async () => {
  const old = config.traditionalPaperExecutionEnabled; config.traditionalPaperExecutionEnabled = true;
  const registry = new ProviderRegistry(); registry.register(oandaFxPracticeAdapter); let calls = 0;
  const app = Fastify(); await app.register(async (child) => traditionalExecutionRoutes(child, { executionControls: noHalt, registry,
    now: () => Date.parse("2026-09-09T15:00:00Z"), shariah: { readMode: async () => "off" },
    claimIntent: async () => ({ claimed: true, intent: pending }),
    resolveIntent: async () => {}, botRequest: async (input) => { calls += 1; assert.equal((input.body as Record<string, unknown>).priceBasis, "ASK"); return {}; },
  }));
  try {
    const order = { ...baseOrder, canonicalInstrumentId: EURUSD, dedupeKey: "traditional:fixture:EURUSD:1788966000000",
      quantity: "1000", orderType: "MARKET" as const, limitPrice: undefined };
    assert.equal((await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: order })).statusCode, 200);
    const asserted = await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders",
      payload: { ...order, priceBasis: "MID" } });
    assert.equal(asserted.statusCode, 400); assert.match(asserted.body, /provider-derived/); assert.equal(calls, 1);
  } finally { config.traditionalPaperExecutionEnabled = old; await app.close(); }
});

test("R21-X5: an exit is signed with its effect (CLOSE_LONG keeps direction LONG) and the hash covers it", async () => {
  const old = config.traditionalPaperExecutionEnabled; config.traditionalPaperExecutionEnabled = true;
  const registry = new ProviderRegistry(); registry.register(oandaFxPracticeAdapter); const sent: Record<string, unknown>[] = [];
  const app = Fastify(); await app.register(async (child) => traditionalExecutionRoutes(child, { executionControls: noHalt, registry,
    now: () => Date.parse("2026-09-09T15:00:00Z"), shariah: { readMode: async () => "enforce" },
    claimIntent: async () => ({ claimed: true, intent: pending }), resolveIntent: async () => {},
    botRequest: async (input) => { sent.push(input.body as Record<string, unknown>); return {}; } }));
  try {
    const order = { ...baseOrder, canonicalInstrumentId: EURUSD, dedupeKey: "traditional:fixture:EURUSD:1788966000001",
      side: "SELL", positionEffect: "CLOSE_LONG", quantity: "1000", orderType: "MARKET" as const, limitPrice: undefined };
    const res = await app.inject({ method: "POST", url: "/api/traditional-execution/v1/orders", payload: order });
    assert.equal(res.statusCode, 200, res.body); assert.equal(sent.length, 1);
    const { platformIntent, ...command } = sent[0] as { platformIntent: { payloadHash: string } } & Record<string, unknown>;
    assert.deepEqual([command.side, command.positionEffect, command.positionDirection, command.priceBasis], ["SELL", "CLOSE_LONG", "LONG", "BID"]);
    assert.equal(platformIntent.payloadHash, createHash("sha256").update(canonicalJson(command)).digest("hex"));
    assert.equal("shariah" in command, false, "no Shariah block travels on X5");
  } finally { config.traditionalPaperExecutionEnabled = old; await app.close(); }
});

test("R20-10: type=commodity reaches OANDA's spot metals beside the exchange commodity futures", async () => {
  /*
   * A journey found no OANDA XAU/USD under type=commodity while a name search
   * found it. The filter is by asset class, and OANDA's metals ARE commodity
   * (`oandaMetalInstrument`): they are in the set, by code, by name and on
   * the unfiltered browse — where the browse is ordered A–Z by base, so a page
   * of exchange futures (CL, GC, HG, …) comes before XAU and a first page may
   * not reach it. Paging (`nextOffset`) does.
   */
  const metals = [oandaMetalInstrument("XAU_USD", "XAU", "USD", 0.001), oandaMetalInstrument("XAG_USD", "XAG", "USD", 0.00001)];
  const registry = new ProviderRegistry();
  registry.register({ ...oandaFxPracticeAdapter, catalog: { ...oandaFxPracticeAdapter.catalog,
    list: async () => [...await oandaFxPracticeAdapter.catalog.list(), ...metals] } });
  registry.register(IBKR_FIXTURE);
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  const symbols = async (query: string): Promise<string[]> =>
    (await app.inject({ url: `/api/market/v1/search?${query}` })).json().results
      .map((r: { providerSymbol: string }) => r.providerSymbol);
  try {
    for (const q of ["XAU", "gold", "XAUUSD"]) {
      const found = await symbols(`q=${q}&type=commodity`);
      assert.equal(found[0], "XAU_USD", `type=commodity q=${q}: ${found.join(", ")}`);
    }
    // The whole browse, paged, holds both metals; an FX pair never appears.
    const all: string[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const page: { results: { providerSymbol: string }[]; nextOffset: number | null } = (await app.inject({ url: `/api/market/v1/search?type=commodity&expiry=all&limit=200&offset=${offset}` })).json();
      all.push(...page.results.map((r) => r.providerSymbol));
      offset = page.nextOffset;
    }
    assert.ok(all.includes("XAU_USD") && all.includes("XAG_USD"), all.join(", "));
    assert.equal(all.includes("EUR_USD"), false, "an FX pair is not a commodity");
    // And the asset-class filter the workstation's chips use agrees.
    assert.ok((await symbols("assetClass=commodity&q=XAU")).includes("XAU_USD"));
  } finally { await app.close(); }
});
