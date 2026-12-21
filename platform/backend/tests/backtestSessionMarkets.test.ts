/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * RESBT-02: the native engine on U.S. stocks/ETFs (Alpaca) and OANDA FX.
 *
 * Before this change `classifyBacktestMarket` refused every stock and FX id
 * ("Backtests run on crypto spot markets"). Now they read through the same
 * canonical path as Coinbase, with what makes them different handled:
 *
 *   - their markets close: a night, weekend or holiday is not a gap, a bar
 *     missing while the market was open is refused;
 *   - Alpaca charges no commission (stated, not assumed), OANDA's cost is the
 *     spread, charged on every fill from OANDA's bid/ask, never mid at zero;
 *   - sizing is fractional or whole shares/units, as the venue trades.
 *
 * Nothing reaches a network: the real Alpaca and OANDA adapters run over
 * deterministic in-memory dependencies, behind the real registry and cache.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { executeBacktest } from "../src/engine/backtester";
import { Broker } from "../src/engine/broker";
import { noCorrections } from "../src/engine/corrections";
import type { Bars } from "../src/engine/mtf";
import {
  BacktestMarketError, classifyBacktestMarket, forgetRememberedReads, VENUE_DEFAULT_TAKER_FEES,
  weeklySessionOpen,
} from "../src/engine/marketSource";
import { checkBacktestMarket } from "../src/api/backtestMarket";
import { researchMarkets } from "../src/api/researchMarkets";
import { ProviderRegistry } from "../src/market/registry";
import { createAlpacaUsEquityAdapter } from "../src/market/alpacaEquitiesAdapter";
import { configuredOandaPracticeAdapter } from "../src/market/oandaV20";
import { oandaFxPracticeAdapter } from "../src/market/officialTraditionalAdapters";
import { oandaFxSessionOpen } from "../src/market/traditionalMarkets";
import { equityDeps, equityRegistry, fxHalf, fxHttp, fxMid, fxRegistry, NOW } from "./support/sessionMarkets";
import { pool } from "../src/db/pool";
import type { BacktestRow } from "../src/types/backtest";
import { INTERVAL_MS } from "../src/types/market";

const H = INTERVAL_MS["1h"];
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const WHOLE = "instrument:v1:NYSE:stock:WHL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";

function strategyOnlyDatabase(t: TestContext, key = "msb_st"): string[] {
  const other: string[] = [];
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM strategies WHERE id/.test(sql)) {
      return { rows: [{ id: 7, key, name: key, description: null, pine_source: null }] };
    }
    other.push(sql);
    throw new Error(`the canonical path reached the database: ${sql.slice(0, 60)}`);
  });
  t.after(() => { t.mock.restoreAll(); forgetRememberedReads(); });
  return other;
}

function row(over: Partial<BacktestRow>): BacktestRow {
  return {
    id: "00000000-0000-4000-8000-000000000002", strategyId: 7, configId: null, symbol: AAPL, timeframe: "1h",
    startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z",
    params: { qty_cash: 100 }, initialCapital: 1000, commissionPct: 0, slippageTicks: 2, holdoutFraction: null,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null,
    ...over,
  } as BacktestRow;
}


// ── Classification ──────────────────────────────────────────────────────────

test("stocks, ETFs and FX are runnable ids; futures, perpetuals and indices are refused in one sentence", () => {
  for (const id of [AAPL, "instrument:v1:ARCA:etf:SPY:USD:USD:cash", EURUSD]) {
    assert.deepEqual(classifyBacktestMarket(id), { ok: true, market: { kind: "canonical", canonicalId: id, venueId: id.split(":")[2] } });
  }
  const refused: [string, RegExp][] = [
    ["instrument:v1:CME:future:ES:USD:USD:dated-20270319", /^Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a dated futures contract\.$/],
    ["instrument:v1:BYBIT:perpetual:BTC:USDT:USDT:perpetual", /is a perpetual futures contract\.$/],
    ["instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash", /is an index\.$/],
  ];
  for (const [id, sentence] of refused) {
    const out = classifyBacktestMarket(id);
    assert.equal(out.ok, false);
    assert.match((out as { error: string }).error, sentence);
  }
});

test("Alpaca's and OANDA's commission is zero and says why; every venue names its source", () => {
  for (const venue of ["NASDAQ", "NYSE", "ARCA", "AMEX", "BATS"]) {
    const fee = VENUE_DEFAULT_TAKER_FEES[venue]!;
    assert.equal(fee.takerPct, 0);
    assert.match(fee.basis, /Alpaca: commission-free/);
    assert.match(fee.basis, /regulatory pass-through fees are not modelled/);
  }
  assert.equal(VENUE_DEFAULT_TAKER_FEES.OANDA!.takerPct, 0);
  assert.match(VENUE_DEFAULT_TAKER_FEES.OANDA!.basis, /spread is charged on every fill/);
});

// ── U.S. stocks ─────────────────────────────────────────────────────────────

test("a stock backtest runs on regular-session bars: nights, weekends, a holiday and an early close are not gaps", async (t) => {
  const queries = strategyOnlyDatabase(t);
  const out = await executeBacktest(row({}), () => {}, { registry: equityRegistry(), nowMs: NOW });
  assert.deepEqual(queries, [], "no Binance store read");
  const p = out.provenance as Record<string, any>;
  assert.equal(p.canonicalInstrument, AAPL);
  assert.equal(p.assetClass, "equity");
  assert.equal(p.accountCurrency, "USD");
  assert.equal(p.sessionMode, "us_equity_regular");
  assert.equal(p.adjustmentMode, "split");
  assert.equal(p.sizing.unit, "shares");
  assert.equal(p.sizing.entryQtyStep, 0, "AAPL is fractionable on Alpaca");
  assert.equal(p.costs.fee.basis, "venue_default_taker");
  assert.equal(p.costs.fee.appliedPct, 0);
  assert.equal(p.costs.tickSize, 0.01);
  assert.match(p.costs.tickRule, /\$0\.0001 below/);
  assert.equal(p.dataSource.providerId, "alpaca-us-equities");
  // 1h and 4h are built from 15m bars anchored to the 09:30 open.
  assert.deepEqual(p.dataSource.feeds.map((f: any) => [f.interval, f.native, f.folded, f.session, f.adjustment]),
    [["1h", "15m", true, "regular", "split"], ["4h", "15m", true, "regular", "split"]]);
  const chart = p.dataset.feeds[`${AAPL} 1h`];
  // 2026-01-29 15:30 ET is the last bar that closed before the end (16:00 ET = 21:00Z).
  assert.equal(chart.lastOpenMs, Date.parse("2026-01-29T20:30:00Z"));
  assert.ok(out.executionTruth.barsProcessed > 100);
  // Holiday: no 1h bar on 2026-01-19, and the run did not refuse it.
  assert.ok(out.executionTruth.covered!.startMs >= Date.parse("2026-01-05T14:30:00Z"));
  // Holdout: the three half-open windows split the simulated range in order, none overlapping the next.
  assert.equal(out.segments.available, true);
  const split = (out.segments as { split: { inSample: { startMs: number; endMs: number }; outOfSample: { startMs: number; endMs: number };
    holdout: { startMs: number; endMs: number } } }).split;
  assert.ok(split.inSample.endMs <= split.outOfSample.startMs && split.outOfSample.endMs <= split.holdout.startMs, JSON.stringify(split));
});

test("one 15m bar missing inside a stock's session is a bar with no trade (review M2); a whole missing hour is refused", async (t) => {
  strategyOnlyDatabase(t);
  const inBucket = Date.parse("2026-01-14T16:00:00Z"); // 11:00 ET
  const out = await executeBacktest(row({}), () => {},
    { registry: equityRegistry(equityDeps({ missing: (x) => x === inBucket })), nowMs: NOW });
  const feeds = (out.provenance as any).dataSource.feeds;
  // The 1h and the 4h feed are both built from the same 15m bars, each missing the one.
  assert.deepEqual(feeds.map((f: any) => f.noTradeBars?.count), [1, 1]);
  forgetRememberedReads();
  // 10:30–11:30 ET gone entirely: no short bucket, a hole while the market was open.
  const from = Date.parse("2026-01-14T15:30:00Z"); const to = Date.parse("2026-01-14T16:30:00Z");
  await assert.rejects(
    executeBacktest(row({}), () => {}, { registry: equityRegistry(equityDeps({ missing: (x) => x >= from && x < to })), nowMs: NOW }),
    (error: Error) => error instanceof BacktestMarketError
      && /no bar from 2026-01-14T15:30 UTC to 2026-01-14T16:30 UTC, and the market was open then/.test(error.message));
});

test("a stock Alpaca does not trade in fractions is bought in whole shares", async (t) => {
  strategyOnlyDatabase(t);
  const out = await executeBacktest(row({ symbol: WHOLE, params: { qty_cash: 450 } }), () => {},
    { registry: equityRegistry(equityDeps({ base: 100 })), nowMs: NOW });
  const p = out.provenance as Record<string, any>;
  assert.equal(p.sizing.entryQtyStep, 1);
  assert.match(p.sizing.note, /Whole shares only/);
  for (const trade of out.trades) assert.equal(trade.qty, Math.floor(trade.qty), `whole shares: ${trade.qty}`);
});

test("the route check accepts a stock with Alpaca's zero commission and no Binance lookup", async (t) => {
  const queries = strategyOnlyDatabase(t);
  const out = await checkBacktestMarket(equityRegistry(), {
    symbol: AAPL, timeframe: "1h", startMs: Date.parse("2026-01-05T00:00:00Z"), commissionPct: undefined, binanceDefault: 0.1,
    feeds: [{ symbol: null, interval: "1h" }, { symbol: null, interval: "4h" }],
  });
  assert.equal(out.ok, true);
  assert.equal((out as { commissionPct: number }).commissionPct, 0);
  assert.deepEqual(queries, []);
});

test("the forms are offered a stock, an ETF and FX pairs when connected, never as the default market", async () => {
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter(equityDeps()));
  registry.register(configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fxHttp()));
  const markets = await researchMarkets(registry, async () => ({ provider: "binance-spot" as const, label: "Binance Spot",
    host: "api.binance.com", state: "refused_here" as const, sentence: "refused", detail: null, checkedAt: new Date().toISOString() }));
  assert.deepEqual(markets.suggestions.map((m) => [m.symbol, m.label]), [
    [AAPL, "AAPL (Nasdaq)"], ["instrument:v1:ARCA:etf:SPY:USD:USD:cash", "SPY (NYSE Arca)"],
    [EURUSD, "OANDA EUR/USD"], ["instrument:v1:OANDA:fx_pair:USD:JPY:JPY:cash", "OANDA USD/JPY"]]);
  assert.equal(markets.defaultMarket, null, "no crypto venue here, so no default is invented");
  assert.equal(markets.fees.NASDAQ!.takerPct, 0);
  // Not connected: nothing offered.
  const bare = new ProviderRegistry();
  bare.register(oandaFxPracticeAdapter);
  assert.deepEqual((await researchMarkets(bare, async () => ({ provider: "binance-spot" as const, label: "Binance Spot",
    host: "api.binance.com", state: "reachable" as const, sentence: null, detail: null, checkedAt: "" }))).suggestions, []);
});

// ── OANDA FX ────────────────────────────────────────────────────────────────

/** The OANDA catalog's EUR_USD row carries the weekly session. */
let EUR_ROW: { sessions: Parameters<typeof weeklySessionOpen>[0] } | undefined;
test.before(async () => {
  const rows = await oandaFxPracticeAdapter.catalog.list();
  EUR_ROW = rows.find((r) => r.listing.providerSymbol === "EUR_USD")!;
});

test("the FX session predicate follows OANDA's week, DST included", () => {
  const open = weeklySessionOpen(EUR_ROW!.sessions);
  const cases: [string, boolean][] = [
    ["2026-01-09T21:58:00Z", true],   // Fri 16:58 EST
    ["2026-01-09T22:00:00Z", false],  // Fri 17:00 EST: closed for the weekend
    ["2026-01-10T15:00:00Z", false],  // Saturday
    ["2026-01-11T22:04:00Z", false],  // Sun 17:04 EST
    ["2026-01-11T22:05:00Z", true],   // Sun 17:05 EST
    ["2026-01-13T22:00:00Z", false],  // Tue 17:00 EST: the daily break
    ["2025-10-31T20:58:00Z", true],   // Fri 16:58 EDT
    ["2025-10-31T21:00:00Z", false],  // Fri 17:00 EDT
  ];
  for (const [iso, expected] of cases) {
    assert.equal(open(Date.parse(iso)), expected, iso);
    assert.equal(oandaFxSessionOpen(Date.parse(iso)), expected, `${iso} (independent rule)`);
  }
});



test("an FX backtest runs across weekends, folds Sunday's short 4h bucket, and charges OANDA's spread on every fill", async (t) => {
  const queries = strategyOnlyDatabase(t);
  const reads: string[] = [];
  const out = await executeBacktest(row({ symbol: EURUSD, slippageTicks: 0 }), () => {},
    { registry: fxRegistry(fxHttp({ reads })), nowMs: NOW });
  assert.deepEqual(queries, []);
  const p = out.provenance as Record<string, any>;
  assert.equal(p.canonicalInstrument, EURUSD);
  assert.equal(p.assetClass, "fx");
  assert.equal(p.accountCurrency, "USD");
  assert.equal(p.sessionMode, "oanda_fx_week");
  assert.equal(p.priceBasis.execution, "mid ± half the bid/ask spread");
  assert.equal(p.sizing.unit, "units");
  assert.equal(p.sizing.entryQtyStep, 1);
  assert.equal(p.costs.fee.basis, "venue_default_taker");
  assert.equal(p.costs.fee.appliedPct, 0);
  assert.equal(p.costs.spread.basis, "oanda_bid_ask_at_bar_open");
  assert.equal(p.costs.spread.interval, "1h");
  assert.ok(p.costs.spread.maxHalfSpread > p.costs.spread.meanHalfSpread, "the 17:00 roll is wider");
  assert.ok(reads.includes("bidask 1h"), "the spread came from OANDA's bid and ask");
  assert.deepEqual(p.dataSource.feeds.map((f: any) => [f.interval, f.native, f.folded, f.session]),
    [["1h", "1h", false, "oanda_fx_week"], ["4h", "1h", true, "oanda_fx_week"]]);
  // The Sunday-open 4h bucket (20:00Z, open from 22:05Z in winter) is a real, shorter bar.
  assert.ok(out.executionTruth.barsProcessed > 300);
  // Every fill pays half the spread at its bar: an entry at the mid open + half, whole units.
  assert.ok(out.trades.length > 0, "the fixture trades");
  let spread = 0;
  for (const trade of out.trades) {
    const t0 = trade.entryTime;
    assert.ok(Math.abs(trade.entryPrice - (fxMid(t0) - 0.0002 + fxHalf(t0))) < 1e-12,
      `entry at the ask: ${trade.entryPrice} at ${new Date(t0).toISOString()}`);
    assert.equal(trade.qty, Math.floor(trade.qty), "whole units");
    spread += fxHalf(t0) * trade.qty;
  }
  assert.ok(p.costs.spread.paid >= spread - 1e-9, "spread paid covers at least every entry's half-spread");
});

test("two FX bars missing while OANDA was open are refused (one is a no-trade bar, review M2); a whole holiday is recorded, not refused", async (t) => {
  strategyOnlyDatabase(t);
  const wed = Date.parse("2026-01-14T15:00:00Z");
  await assert.rejects(
    executeBacktest(row({ symbol: EURUSD }), () => {}, { registry: fxRegistry(fxHttp({ missing: (x) => x === wed || x === wed + H })), nowMs: NOW }),
    (error: Error) => error instanceof BacktestMarketError
      && /no bar from 2026-01-14T15:00 UTC to 2026-01-14T17:00 UTC, and the market was open then \(OANDA FX trades/.test(error.message));
  forgetRememberedReads();
  // New Year's Day: nothing from 31 Dec 17:05 to 1 Jan 17:00 New York.
  const from = Date.parse("2025-12-31T22:00:00Z"); const to = Date.parse("2026-01-01T22:00:00Z");
  const out = await executeBacktest(row({ symbol: EURUSD }), () => {},
    { registry: fxRegistry(fxHttp({ missing: (x) => x >= from && x < to })), nowMs: NOW });
  const chart = (out.provenance as any).dataSource.feeds.find((f: any) => f.interval === "1h");
  assert.equal(chart.closedDays.length, 1);
  assert.match(chart.closedDays[0].reason, /taken as a day OANDA did not trade/);
});

test("FX is refused, in words, when OANDA is not connected or cannot give bid and ask", async (t) => {
  strategyOnlyDatabase(t);
  await assert.rejects(executeBacktest(row({ symbol: EURUSD }), () => {}, { registry: fxRegistry(null), nowMs: NOW }),
    (error: Error) => error instanceof BacktestMarketError && /cannot be read from this server: Needs your connection/.test(error.message));
  await assert.rejects(executeBacktest(row({ symbol: EURUSD }), () => {}, { registry: fxRegistry(fxHttp({ noBidAsk: true })), nowMs: NOW }),
    (error: Error) => error instanceof BacktestMarketError && /A backtest on mid prices with no spread is not offered/.test(error.message));
});

// ── Broker ─────────────────────────────────────────────────────────────────

function bars(rows: [number, number, number, number][]): Bars {
  return { symbol: "X", interval: "1h", time: rows.map((_, i) => i * H), open: rows.map((r) => r[0]),
    high: rows.map((r) => r[1]), low: rows.map((r) => r[2]), close: rows.map((r) => r[3]), volume: rows.map(() => 1),
    closeTime: rows.map((_, i) => (i + 1) * H - 1), length: rows.length };
}

test("broker: whole-unit entries floor the quantity and skip an order below one unit", () => {
  const b = new Broker({ initialCapital: 1000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 250,
    entryQtyStep: 1, corrections: noCorrections() });
  b.queueEntry("e");
  b.processOpen(bars([[100, 100, 100, 100], [60, 60, 60, 60]]), 1);
  assert.equal(b.positionQty, 4, "250 / 60 = 4.17 → 4 shares");
  const small = new Broker({ initialCapital: 1000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 50,
    entryQtyStep: 1, corrections: noCorrections() });
  small.queueEntry("e");
  small.processOpen(bars([[100, 100, 100, 100], [60, 60, 60, 60]]), 1);
  assert.equal(small.positionQty, 0);
  assert.equal(small.rejectedEntries.length, 1);
});

test("broker: a spread table fills buys at mid + half and sells at mid − half, and counts it", () => {
  const b = new Broker({ initialCapital: 10_000, commissionPct: 0, slippageTicks: 0, tickSize: 0.0001, qtyCash: 1000,
    halfSpread: { times: [0, H, 2 * H], values: [0.0001, 0.0002, 0.0005] }, corrections: noCorrections() });
  const series = bars([[1.1, 1.1, 1.1, 1.1], [1.1, 1.1, 1.1, 1.1], [1.2, 1.2, 1.2, 1.2]]);
  b.queueEntry("e");
  b.processOpen(series, 1);
  assert.ok(Math.abs(b.avgPrice - 1.1002) < 1e-12);
  const qty = b.positionQty;
  b.queueClose("x");
  b.processOpen(series, 2);
  assert.ok(Math.abs(b.closed[0]!.exitPrice! - (1.2 - 0.0005)) < 1e-12);
  assert.ok(Math.abs(b.spreadPaid - (0.0002 + 0.0005) * qty) < 1e-12);
  assert.throws(() => new Broker({ initialCapital: 1, commissionPct: 0, slippageTicks: 0, tickSize: 1, qtyCash: 1,
    halfSpread: { times: [2, 1], values: [0, 0] } }), /ascending times/);
});
