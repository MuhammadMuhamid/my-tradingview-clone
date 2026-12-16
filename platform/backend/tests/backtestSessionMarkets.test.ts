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
  BacktestMarketError, classifyBacktestMarket, forgetRememberedReads, openDuring, VENUE_DEFAULT_TAKER_FEES,
  weeklySessionOpen,
} from "../src/engine/marketSource";
import { checkBacktestMarket } from "../src/api/backtestMarket";
import { createAlpacaUsEquityAdapter, type AlpacaEquityDependencies, type NormalizedAlpacaAsset } from "../src/market/alpacaEquitiesAdapter";
import { configuredOandaPracticeAdapter, type OandaCandle, type OandaHttp } from "../src/market/oandaV20";
import { oandaFxPracticeAdapter } from "../src/market/officialTraditionalAdapters";
import { oandaFxSessionOpen } from "../src/market/traditionalMarkets";
import { newYorkInstant } from "../src/market/liveRelay";
import type { BidAskBar, MarketCalendarDay } from "../src/market/provider";
import { ProviderRegistry } from "../src/market/registry";
import { pool } from "../src/db/pool";
import type { BacktestRow } from "../src/types/backtest";
import { INTERVAL_MS, type Candle, type Interval } from "../src/types/market";

const MIN = 60_000;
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

const NOW = Date.parse("2026-02-15T00:00:00Z");

// ── Alpaca fixture ──────────────────────────────────────────────────────────

const HOLIDAYS = new Set(["2025-09-01", "2025-11-27", "2025-12-25", "2026-01-01", "2026-01-19"]);
const EARLY = new Set(["2025-11-28", "2025-12-24"]);

function tradingDays(): MarketCalendarDay[] {
  const out: MarketCalendarDay[] = [];
  for (let t = Date.UTC(2025, 7, 1); t <= Date.UTC(2026, 1, 13); t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    const weekday = new Date(t).getUTCDay();
    if (weekday === 0 || weekday === 6 || HOLIDAYS.has(date)) continue;
    out.push({ date, open: new Date(newYorkInstant(date, 9) + 30 * MIN).toISOString(),
      close: new Date(newYorkInstant(date, EARLY.has(date) ? 13 : 16)).toISOString() });
  }
  return out;
}

function price(t: number, base = 200): number {
  const i = t / (15 * MIN);
  return base + 8 * Math.sin(i / 40) + 3 * Math.sin(i / 7);
}

function equityDeps(options: { missing?: (t: number) => boolean; base?: number } = {}): AlpacaEquityDependencies {
  const days = tradingDays();
  const assets: NormalizedAlpacaAsset[] = [
    { symbol: "AAPL", name: "Apple", exchange: "NASDAQ", securityType: "stock", classificationSource: "fixture",
      status: "active", tradable: true, fractionable: true },
    { symbol: "WHL", name: "Whole Co", exchange: "NYSE", securityType: "stock", classificationSource: "fixture",
      status: "active", tradable: true, fractionable: false },
  ];
  return {
    list: async () => assets,
    calendar: async (startDate, endDate) => days.filter((d) => d.date >= startDate && d.date <= endDate),
    corporateActions: async () => [],
    tickers: async () => [],
    bars: async (symbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (const day of days) {
        if (interval === "1d") {
          const t = newYorkInstant(day.date, 0);
          if (t >= startMs && t <= endMs) {
            const c = price(t, options.base);
            rows.push({ symbol, interval, openTime: t, closeTime: t + step - 1, open: c, high: c + 2, low: c - 2, close: c, volume: 1 });
          }
          continue;
        }
        for (let t = Date.parse(day.open); t < Date.parse(day.close); t += step) {
          if (t < startMs || t > endMs || options.missing?.(t)) continue;
          const c = price(t, options.base);
          rows.push({ symbol, interval, openTime: t, closeTime: t + step - 1,
            open: c - 0.05, high: c + 0.4, low: c - 0.4, close: c, volume: 100 });
        }
      }
      return rows;
    },
  };
}

function equityRegistry(deps = equityDeps()): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter(deps));
  return registry;
}

// ── OANDA fixture ───────────────────────────────────────────────────────────

const STEP: Partial<Record<Interval, number>> = { "1m": MIN, "5m": 5 * MIN, "15m": 15 * MIN, "1h": H };

function fxMid(t: number): number {
  const i = t / H;
  return 1.08 + 0.01 * Math.sin(i / 30) + 0.003 * Math.sin(i / 5);
}

/** Half-spread: 0.6 pip normally, 3 pips in the hour after the 17:00 New York roll. */
function fxHalf(t: number): number {
  const ny = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" })
    .format(new Date(t));
  return Number(ny) === 17 ? 0.0003 : 0.00006;
}

function fxOpenSlots(interval: Interval, startMs: number, endMs: number, missing?: (t: number) => boolean): number[] {
  const step = STEP[interval]!;
  const out: number[] = [];
  for (let t = Math.ceil(startMs / step) * step; t <= endMs; t += step) {
    if (!openDuring(t, t + step, oandaFxSessionOpen) || missing?.(t)) continue;
    out.push(t);
  }
  return out;
}

function fxHttp(options: { missing?: (t: number) => boolean; noBidAsk?: boolean; reads?: string[] } = {}): OandaHttp {
  const http: OandaHttp = {
    candles: async (instrument, interval, startMs, endMs) => {
      options.reads?.push(`mid ${interval}`);
      return fxOpenSlots(interval, startMs, Math.min(endMs, NOW), options.missing).map((t): OandaCandle => {
        const c = fxMid(t);
        return { symbol: instrument, interval, openTime: t, closeTime: t + STEP[interval]! - 1,
          open: c - 0.0002, high: c + 0.0008, low: c - 0.0008, close: c, volume: 50, complete: true };
      });
    },
    pricing: async () => [],
  };
  if (!options.noBidAsk) {
    http.bidAsk = async (_instrument, interval, startMs, endMs): Promise<BidAskBar[]> => {
      options.reads?.push(`bidask ${interval}`);
      return fxOpenSlots(interval, startMs, Math.min(endMs, NOW), options.missing).map((t) => {
        const mid = fxMid(t) - 0.0002; const half = fxHalf(t);
        return { openTime: t, bidOpen: mid - half, askOpen: mid + half, bidClose: fxMid(t) - half, askClose: fxMid(t) + half };
      });
    };
  }
  return http;
}

function fxRegistry(http: OandaHttp | null = fxHttp()): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(http ? configuredOandaPracticeAdapter(oandaFxPracticeAdapter, http) : oandaFxPracticeAdapter);
  return registry;
}

// ── Classification ──────────────────────────────────────────────────────────

test("stocks, ETFs and FX are runnable ids; futures, perpetuals and indices are refused in one sentence", () => {
  for (const id of [AAPL, "instrument:v1:ARCA:etf:SPY:USD:USD:cash", EURUSD]) {
    assert.deepEqual(classifyBacktestMarket(id), { ok: true, market: { kind: "canonical", canonicalId: id, venueId: id.split(":")[2] } });
  }
  const refused: [string, RegExp][] = [
    ["instrument:v1:CME:future:ES:USD:USD:dated-20270319", /^Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX; .* is a dated futures contract\.$/],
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
});

test("a 15m bar missing inside a stock's session is refused; so is a whole missing hour", async (t) => {
  strategyOnlyDatabase(t);
  const inBucket = Date.parse("2026-01-14T16:00:00Z"); // 11:00 ET
  await assert.rejects(
    executeBacktest(row({}), () => {}, { registry: equityRegistry(equityDeps({ missing: (x) => x === inBucket })), nowMs: NOW }),
    (error: Error) => error instanceof BacktestMarketError && /fewer 15m bars than it spans/.test(error.message)
      && /does not fill missing bars/.test(error.message));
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

test("an FX bar missing while OANDA was open is refused; a whole holiday is recorded, not refused", async (t) => {
  strategyOnlyDatabase(t);
  const wed = Date.parse("2026-01-14T15:00:00Z");
  await assert.rejects(
    executeBacktest(row({ symbol: EURUSD }), () => {}, { registry: fxRegistry(fxHttp({ missing: (x) => x === wed })), nowMs: NOW }),
    (error: Error) => error instanceof BacktestMarketError
      && /no bar from 2026-01-14T15:00 UTC to 2026-01-14T16:00 UTC, and the market was open then \(OANDA FX trades/.test(error.message));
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
