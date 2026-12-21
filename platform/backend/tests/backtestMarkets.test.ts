/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * RESBT-01: the native engine on crypto spot markets other than Binance.
 *
 * `executeBacktest` read only the Binance Spot store, so from a host where
 * Binance answers 451 no backtest or search produced a result. A canonical
 * crypto-spot id now reads through the canonical candle service
 * (`readCanonicalBars`, the function behind the chart's candles route).
 *
 * Nothing here reaches a network: Coinbase and Kraken are recorded fixtures
 * behind the real official-spot adapter, the real registry and the real candle
 * cache (the PINE-MKT approach). The database is replaced by a stand-in that
 * answers only the strategy lookup, so any read of the Binance candle store
 * fails the test.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { executeBacktest } from "../src/engine/backtester";
import {
  BacktestMarketError, VENUE_DEFAULT_TAKER_FEES, classifyBacktestMarket, feeBasis,
} from "../src/engine/marketSource";
import { DEFAULT_COMMISSION_PCT } from "../src/api/routes/backtests";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS,
  type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { ProviderUnavailableError } from "../src/market/retry";
import { pool } from "../src/db/pool";
import type { BacktestRow } from "../src/types/backtest";
import { INTERVAL_MS, type Candle, type Interval } from "../src/types/market";

const H = INTERVAL_MS["1h"];
const MIN = INTERVAL_MS["1m"];
const BASE = Date.UTC(2026, 5, 1);
const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;
const kraken = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "kraken-spot")!;
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const KRAKEN = "instrument:v1:KRAKEN:spot:BTC:USD:USD:spot";

type Fetch = { symbol: string; interval: Interval; startMs: number; endMs: number };

/** A deterministic oscillating series, so the strategy sees swings. */
function recorded(symbol: string, interval: Interval, openTime: number): Candle {
  const i = (openTime - BASE) / H;
  const close = 100 + 10 * Math.sin(i / 25) + i * 0.01;
  return { symbol, interval, openTime, closeTime: openTime + INTERVAL_MS[interval] - 1,
    open: close - 0.2, high: close + 0.6, low: close - 0.6, close, volume: 10 };
}

function fixtureDeps(fetches: Fetch[], options: {
  symbol?: string; missing?: readonly number[]; hangUntilAbort?: () => void; unavailable?: ProviderUnavailableError;
  /** The venue's first published bar for this market (nothing before it). */
  historyStart?: number;
  /** RESBT-02: refuse a request spanning more than this many bars, as `pageByTime` does (512 pages). */
  maxBarsPerRequest?: number;
} = {}): OfficialSpotDependencies {
  const symbol = options.symbol ?? "BTC-USD";
  const [base, quote] = symbol.split(/[-/]/);
  return {
    list: async () => {
      if (options.unavailable) throw options.unavailable;
      return [{ symbol, base: base!, quote: quote!, active: true, priceTick: 0.01, quantityLot: 0.00000001 }];
    },
    candles: async (providerSymbol, interval, startMs, endMs, signal) => {
      fetches.push({ symbol: providerSymbol, interval, startMs, endMs });
      if (options.hangUntilAbort) {
        options.hangUntilAbort();
        await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
      const step = INTERVAL_MS[interval];
      const needed = Math.ceil((endMs - startMs + step) / step);
      if (options.maxBarsPerRequest && needed > options.maxBarsPerRequest) {
        throw new Error(`requested candle range needs ${Math.ceil(needed / 300)} pages; maximum is 512`);
      }
      const rows: Candle[] = [];
      // Every bar that OPENS in the window, the forming one at endMs included, as a live venue answers.
      for (let t = Math.max(options.historyStart ?? BASE, Math.ceil(startMs / step) * step); t <= endMs; t += step) {
        if (!options.missing?.includes(t)) rows.push(recorded(providerSymbol, interval, t));
      }
      return rows;
    },
    tickers: async () => [],
  };
}

function registryWith(deps: OfficialSpotDependencies, definitions = [coinbase]): ProviderRegistry {
  const registry = new ProviderRegistry();
  for (const definition of definitions) registry.register(createOfficialSpotAdapter(definition, deps));
  return registry;
}

/** The strategy lookup only; a query for candles or symbols is the Binance store and fails the run. */
function strategyOnlyDatabase(t: TestContext, key = "msb_st"): string[] {
  const other: string[] = [];
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM strategies WHERE id/.test(sql)) {
      return { rows: [{ id: 7, key, name: key, description: null, pine_source: null }] };
    }
    other.push(sql);
    throw new Error(`the canonical path reached the database: ${sql.slice(0, 60)}`);
  });
  t.after(() => t.mock.restoreAll());
  return other;
}

function row(over: Partial<BacktestRow> = {}): BacktestRow {
  return {
    id: "00000000-0000-4000-8000-000000000001", strategyId: 7, configId: null, symbol: COINBASE, timeframe: "1h",
    startTime: new Date(BASE + 3000 * H).toISOString(),
    // Mid-bar: the 3200th hour has opened and not closed.
    endTime: new Date(BASE + 3200 * H + 30 * MIN).toISOString(),
    params: { qty_cash: 100 }, initialCapital: 1000, commissionPct: 0.6, slippageTicks: 2, holdoutFraction: null,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null,
    ...over,
  } as BacktestRow;
}

test("a Coinbase backtest reads only Coinbase bars, through the canonical service, and records where they came from", async (t) => {
  const queries = strategyOnlyDatabase(t);
  const fetches: Fetch[] = [];
  const registry = registryWith(fixtureDeps(fetches));
  const out = await executeBacktest(row(), () => {}, { registry });

  assert.deepEqual(queries, [], "no Binance store read");
  assert.ok(fetches.length > 0);
  // Coinbase has no 4h bars: msb_st's 4h Supertrend is folded from the same 1h series.
  assert.ok(fetches.every((f) => f.symbol === "BTC-USD" && f.interval === "1h"), JSON.stringify(fetches));

  const p = out.provenance as Record<string, any>;
  assert.equal(p.canonicalInstrument, COINBASE);
  assert.equal(p.providerId, "coinbase-spot");
  assert.equal(p.dataSource.venueId, "COINBASE");
  assert.equal(p.dataSource.venueLabel, "Coinbase");
  assert.equal(p.dataSource.providerSymbol, "BTC-USD");
  assert.match(p.dataSource.feed, /Coinbase Exchange Spot public candles/);
  assert.deepEqual(p.dataSource.feeds.map((f: { interval: string; native: string; folded: boolean }) =>
    [f.interval, f.native, f.folded]), [["1h", "1h", false], ["4h", "1h", true]]);
  // Costs: Coinbase's own tick and fee basis, never Binance's.
  assert.equal(p.costs.tickSize, 0.01);
  assert.equal(p.costs.fee.basis, "venue_default_taker");
  assert.equal(p.costs.fee.venueDefault.takerPct, 0.6);
  assert.match(p.costs.fee.venueDefault.source, /coinbase\.com/);

  // No lookahead: the last bar simulated is the last one CLOSED at endTime.
  const chart = p.dataset.feeds[`${COINBASE} 1h`];
  assert.equal(chart.lastOpenMs, BASE + 3199 * H, "the forming bar was read");
  assert.ok(out.executionTruth.covered!.endMs <= BASE + 3200 * H + 30 * MIN);
  const fourHour = p.dataset.feeds[`${COINBASE} 4h`];
  assert.equal(fourHour.lastOpenMs, BASE + 3196 * H, "only completed 4h buckets");
  assert.ok(out.executionTruth.barsProcessed > 150);
});

test("a fee the request stated is recorded as stated, beside the venue's default", () => {
  assert.equal(feeBasis("COINBASE", 0.1).basis, "stated_by_request");
  assert.equal((feeBasis("COINBASE", 0.1).venueDefault as { takerPct: number }).takerPct, 0.6);
  assert.equal(feeBasis("OKX", 0.1).basis, "stated_by_request");
  assert.equal(feeBasis("BINANCE", DEFAULT_COMMISSION_PCT).basis, "venue_default_taker");
  // The Binance row states the platform default; the two cannot drift.
  assert.equal(VENUE_DEFAULT_TAKER_FEES.BINANCE!.takerPct, DEFAULT_COMMISSION_PCT);
  for (const fee of Object.values(VENUE_DEFAULT_TAKER_FEES)) {
    assert.match(fee.source, /^https:\/\//, `${fee.venueId} names its source`);
    // RESBT-02: zero only where the venue states it (Alpaca stocks, OANDA's spread-only pricing).
    if (fee.takerPct === 0) assert.match(fee.basis, /Alpaca: commission-free|OANDA standard account: no commission/);
    else assert.ok(fee.takerPct > 0 && fee.takerPct < 2);
  }
});

test("a missing venue bar is refused, never filled: inside a folded bucket and between native bars", async (t) => {
  strategyOnlyDatabase(t);
  // Inside the 4h feed's warm-up only: the 1h chart feed does not reach it.
  const inBucket = BASE + 1501 * H;
  await assert.rejects(
    executeBacktest(row(), () => {}, { registry: registryWith(fixtureDeps([], { missing: [inBucket] })) }),
    (error: Error) => error instanceof BacktestMarketError && /fewer 1h bars than it spans/.test(error.message)
      && /does not fill missing bars/.test(error.message));
  // Inside the chart feed: the engine's own gap check, as on Binance.
  await assert.rejects(
    executeBacktest(row(), () => {}, { registry: registryWith(fixtureDeps([], { missing: [BASE + 3100 * H] })) }),
    /internal candle gap in .*Refusing to compress time/);
});

test("Kraken: a start older than its 720-bar window is refused; a short warm-up is recorded", async (t) => {
  strategyOnlyDatabase(t);
  const fetches: Fetch[] = [];
  const registry = registryWith(fixtureDeps(fetches, { symbol: "BTC/USD" }), [kraken]);
  // "Now" is just after the window: 720 1h bars reach back ~30 days.
  const nowMs = BASE + 3300 * H;
  await assert.rejects(
    executeBacktest(row({ symbol: KRAKEN, startTime: new Date(BASE + 2000 * H).toISOString() }), () => {},
      { registry, nowMs }),
    /Kraken Spot serves only its most recent 720 1h bars/);
  assert.deepEqual(fetches, [], "refused before any candle read");

  const out = await executeBacktest(row({ symbol: KRAKEN, commissionPct: 0.8 }), () => {}, { registry, nowMs });
  const p = out.provenance as Record<string, any>;
  assert.equal(p.canonicalInstrument, KRAKEN);
  assert.equal(p.dataSource.venueId, "KRAKEN");
  assert.equal(p.costs.fee.venueDefault.takerPct, 0.8);
  const chart = p.dataSource.feeds.find((f: { interval: string }) => f.interval === "1h");
  assert.ok(chart.warmupShortened, "the shortened warm-up is on the result");
  assert.ok((fetches as Fetch[]).every((f) => f.startMs >= nowMs - 720 * INTERVAL_MS[f.interval]),
    `nothing older than Kraken serves was asked for: ${JSON.stringify(fetches)}`);
  // Kraken publishes 4h bars itself, so nothing is folded there.
  assert.deepEqual(p.dataSource.feeds.map((f: { interval: string; native: string }) => [f.interval, f.native]),
    [["1h", "1h"], ["4h", "4h"]]);
});

test("a setting that reads a second market is refused on Coinbase, not substituted", async (t) => {
  strategyOnlyDatabase(t, "ma_rr_v9");
  const fetches: Fetch[] = [];
  await assert.rejects(
    executeBacktest(row({ params: { btcEnable: true, qty_cash: 100 } }), () => {}, { registry: registryWith(fixtureDeps(fetches)) }),
    /also read BTCUSDT on Binance \(the BTC filter\)/);
  assert.deepEqual(fetches, []);
});

// RESBT-02: stocks and FX now run (tests/backtestSessionMarkets.test.ts); futures and perpetuals still do not.
test("futures and perpetuals are refused from the id, before any read", async (t) => {
  const queries = strategyOnlyDatabase(t);
  const cases: [string, RegExp][] = [
    ["instrument:v1:CME:future:ES:USD:USD:dated-20270319", /Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a dated futures contract\./],
    ["instrument:v1:BYBIT:perpetual:BTC:USDT:USDT:perpetual", /Bybit BTC\/USDT is a perpetual futures contract\./],
  ];
  const fetches: Fetch[] = [];
  const registry = registryWith(fixtureDeps(fetches));
  for (const [id, sentence] of cases) {
    const classified = classifyBacktestMarket(id);
    assert.equal(classified.ok, false);
    assert.match((classified as { error: string }).error, sentence);
    await assert.rejects(executeBacktest(row({ symbol: id }), () => {}, { registry }), sentence);
  }
  assert.deepEqual(fetches, []);
  assert.deepEqual(queries, []);
});

test("a Binance ticker or Binance spot id keeps the Binance store path", () => {
  assert.deepEqual(classifyBacktestMarket("btcusdt"), { ok: true, market: { kind: "binance", ticker: "BTCUSDT" } });
  assert.deepEqual(classifyBacktestMarket("instrument:v1:BINANCE:spot:ETH:USDT:USDT:spot"),
    { ok: true, market: { kind: "binance", ticker: "ETHUSDT" } });
  assert.deepEqual(classifyBacktestMarket(COINBASE),
    { ok: true, market: { kind: "canonical", canonicalId: COINBASE, venueId: "COINBASE" } });
});

test("a venue unavailable here is said in the registry's words; an unknown market is a 404", async (t) => {
  strategyOnlyDatabase(t);
  const unavailable = new ProviderUnavailableError("Coinbase is not available from this location.", "restricted_location");
  await assert.rejects(
    executeBacktest(row(), () => {}, { registry: registryWith(fixtureDeps([], { unavailable })) }),
    (error: Error) => error instanceof BacktestMarketError && /cannot be read from this server: Coinbase is not available/.test(error.message));
  await assert.rejects(
    executeBacktest(row({ symbol: "instrument:v1:COINBASE:spot:DOGE:USD:USD:spot" }), () => {},
      { registry: registryWith(fixtureDeps([])) }),
    (error: Error) => error instanceof BacktestMarketError && error.statusCode === 404);
});

test("an aborted run stops its provider download", async (t) => {
  strategyOnlyDatabase(t);
  const controller = new AbortController();
  const fetches: Fetch[] = [];
  const registry = registryWith(fixtureDeps(fetches, { hangUntilAbort: () => setImmediate(() => controller.abort()) }));
  await assert.rejects(executeBacktest(row(), () => {}, { registry, signal: controller.signal }));
  assert.equal(fetches.length, 1, "one read started and was abandoned");
});

/*
 * Review F3: every short 4h bucket at the front of the loaded window was
 * dropped, silently — including one the venue left short by publishing no bar
 * mid-bucket, which is a gap, not the start of its history.
 */
test("a short first bucket is a gap unless the venue's history begins inside it, and a drop is recorded", async (t) => {
  strategyOnlyDatabase(t);
  // The 4h feed's warm-up begins at BASE+1000h (500 4h bars before BASE+3000h); the 1h chart feed starts later.
  const firstBucket = BASE + 1000 * H;
  await assert.rejects(
    executeBacktest(row(), () => {}, { registry: registryWith(fixtureDeps([], { missing: [firstBucket + H] })) }),
    (error: Error) => error instanceof BacktestMarketError && /fewer 1h bars than it spans/.test(error.message),
    "an hour missing inside the first bucket is a gap");

  // History that begins two hours into the first bucket: that one bucket is dropped, and the result says so.
  const out = await executeBacktest(row(), () => {},
    { registry: registryWith(fixtureDeps([], { historyStart: firstBucket + 2 * H })) });
  const feeds = (out.provenance as Record<string, any>).dataSource.feeds as Record<string, any>[];
  const fourHour = feeds.find((f) => f.interval === "4h")!;
  assert.equal(fourHour.droppedLeadingBucket?.openTime, firstBucket, JSON.stringify(fourHour));
  assert.match(fourHour.droppedLeadingBucket.reason, /history .* begins inside/);
  assert.equal((out.provenance as Record<string, any>).dataset.feeds[`${COINBASE} 4h`].firstOpenMs, firstBucket + 4 * H);

  // Two short buckets at the front: only the first can be the start of history.
  await assert.rejects(
    executeBacktest(row(), () => {}, { registry: registryWith(fixtureDeps([],
      { historyStart: firstBucket + 2 * H, missing: [firstBucket + 5 * H] })) }),
    /fewer 1h bars than it spans/);
});

/*
 * Review F1: a single run on a venue that keeps only recent history says
 * that a later re-run will load a different warm-up.
 */
test("a shortened warm-up says a later re-run may not reproduce the result", async (t) => {
  strategyOnlyDatabase(t);
  const registry = registryWith(fixtureDeps([], { symbol: "BTC/USD" }), [kraken]);
  const out = await executeBacktest(row({ symbol: KRAKEN, commissionPct: 0.8 }), () => {}, { registry, nowMs: BASE + 3300 * H });
  const chart = (out.provenance as Record<string, any>).dataSource.feeds.find((f: { interval: string }) => f.interval === "1h");
  assert.match(chart.warmupShortened.reason, /re-run later .* may not reproduce/);
});

test("a search combination whose fixed warm-up the venue no longer serves is refused, not run shorter", async (t) => {
  strategyOnlyDatabase(t);
  const registry = registryWith(fixtureDeps([], { symbol: "BTC/USD" }), [kraken]);
  const created = BASE + 3300 * H;
  const { searchWarmupFloors } = await import("../src/engine/marketSource");
  const market = { providerId: "kraken-spot", providerLabel: "Kraken Spot" };
  const floors = searchWarmupFloors(registry, market, ["1h", "4h"], created);
  // Inside the window by a tenth of it: 72 1h bars after the oldest Kraken serves.
  assert.equal(floors["1h"], created - 719 * H + 72 * H);
  const ok = await executeBacktest(row({ symbol: KRAKEN, optimizationRunId: "r" }), () => {},
    { registry, nowMs: created + 50 * H, warmupFloorMs: floors });
  const feeds = (ok.provenance as Record<string, any>).dataset.feeds;
  assert.equal(feeds[`${KRAKEN} 1h`].firstOpenMs, floors["1h"]);
  await assert.rejects(
    executeBacktest(row({ symbol: KRAKEN, optimizationRunId: "r" }), () => {}, { registry, nowMs: created + 100 * H, warmupFloorMs: floors }),
    /fixed its warm-up .* no longer serves 1h bars that old/);
});

/*
 * Lead, 2026-12-16: a 120-day Coinbase run of the default strategy failed
 * every time — its 1m feed needs 579 pages of 300 bars, past the provider's
 * 512-page per-request protection. Long ranges are now read in chunks.
 */
test("a 120-day Coinbase run whose strategy reads 1m bars is read in chunks under the 512-page limit", async (t) => {
  strategyOnlyDatabase(t, "ma_rr_v9");
  const fetches: Fetch[] = [];
  const registry = registryWith(fixtureDeps(fetches, { maxBarsPerRequest: 300 * 512 }));
  const startMs = BASE + 3000 * H;
  const out = await executeBacktest(row({ params: { qty_cash: 100, btcEnable: false },
    startTime: new Date(startMs).toISOString(), endTime: new Date(startMs + 120 * 24 * H).toISOString() }), () => {},
    { registry, nowMs: startMs + 130 * 24 * H });
  const oneMinute = fetches.filter((f) => f.interval === "1m");
  assert.ok(oneMinute.length >= 2, `the 1m feed was read in more than one request: ${oneMinute.length}`);
  for (const f of oneMinute) assert.ok((f.endMs - f.startMs) / MIN + 1 <= 300 * 512);
  const feed = (out.provenance as any).dataset.feeds[`${COINBASE} 1m`];
  assert.equal(feed.lastOpenMs, startMs + 120 * 24 * H - MIN, "every 1m bar to the end, none duplicated at a chunk edge");
  assert.equal(feed.bars, (feed.lastOpenMs - feed.firstOpenMs) / MIN + 1);
});
