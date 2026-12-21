/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * PINE-MKT: a Pine INDICATOR runs on any chart the platform can draw.
 *
 * `POST /api/pine/run` read only the Binance Spot candle store, so a study on
 * a Coinbase, Kraken or OKX chart (and on keyed stocks and FX) said "Not
 * available for this instrument" — and from a host where Binance answers 451,
 * no chart could plot a study at all. A canonical id now reads its bars
 * through `readCanonicalBars`, the function behind
 * `GET /api/market/v1/candles/:canonicalId`.
 *
 * Nothing here reaches a network: the market is a recorded Coinbase fixture
 * behind the real adapter, registry and candle cache, and the route under test
 * is mounted beside the real candles route so the two can be compared.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { pineRoutesFor, STRATEGY_BINANCE_SPOT_ONLY, binanceSpotTicker, pineChartSymbol } from "../src/api/routes/pine";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import { MAX_HISTORY_BARS } from "../src/api/historyAdmission";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS,
  type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { ProviderUnavailableError } from "../src/market/retry";
import { pool } from "../src/db/pool";
import { config } from "../src/config";
import { ADMIN_USER_ID } from "../src/repositories/users";
import { INTERVAL_MS, type Candle, type Interval } from "../src/types/market";

const USER = "44444444-4444-4444-8444-444444444444";
const H = INTERVAL_MS["1h"];
const MIN = INTERVAL_MS["1m"];
/** The recorded window's first bar; every bar after it is `index` hours later. */
const BASE = Date.UTC(2026, 5, 1);
const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;
const kraken = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "kraken-spot")!;
const listing = { symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 };
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const KRAKEN = "instrument:v1:KRAKEN:spot:BTC:USD:USD:spot";

type Fetch = { interval: Interval; startMs: number; endMs: number };

/** A deterministic recorded series: close rises 0.5 per hour, so a later bar always closes higher. */
function recorded(interval: Interval, openTime: number): Candle {
  const close = 100 + ((openTime - BASE) / H) * 0.5;
  return { symbol: listing.symbol, interval, openTime, closeTime: openTime + INTERVAL_MS[interval] - 1,
    open: close - 0.25, high: close + 1, low: close - 1, close, volume: 10 };
}

function fixtureDeps(fetches: Fetch[], options: { unavailable?: ProviderUnavailableError } = {}): OfficialSpotDependencies {
  return {
    list: async () => {
      if (options.unavailable) throw options.unavailable;
      return [listing];
    },
    candles: async (_symbol, interval, startMs, endMs) => {
      fetches.push({ interval, startMs, endMs });
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      // The provider answers every bar that OPENS in the window — including the
      // one still forming at `endMs`, which is what a live venue does.
      for (let t = Math.max(BASE, Math.ceil(startMs / step) * step); t <= endMs; t += step) rows.push(recorded(interval, t));
      return rows;
    },
    tickers: async () => [],
  };
}

async function server(t: TestContext, deps: OfficialSpotDependencies, definitions = [coinbase]) {
  const registry = new ProviderRegistry();
  for (const definition of definitions) registry.register(createOfficialSpotAdapter(definition, deps));
  const previous = config.authEnabled;
  config.authEnabled = true;
  t.after(() => { config.authEnabled = previous; });
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    req.user = req.headers["x-as"] === "user"
      ? { id: USER, role: "user", sessionVersion: 1 }
      : { id: ADMIN_USER_ID, role: "admin", sessionVersion: 1 };
  });
  await app.register(marketCatalogRoutesFor(registry));
  await app.register(pineRoutesFor(registry));
  t.after(() => app.close());
  return app;
}

/** Nothing on the canonical path may touch the Binance store's database. */
function forbidDatabase(t: TestContext): string[] {
  const queries: string[] = [];
  t.mock.method(pool, "query", async (sql: string) => {
    queries.push(sql);
    throw new Error("the canonical Pine path reached the Binance candle store");
  });
  t.after(() => t.mock.restoreAll());
  return queries;
}

const INDICATOR = '//@version=5\nindicator("bars")\nplot(close, "c")\nplot(open, "o")';
const STRATEGY = '//@version=5\nstrategy("s")\nif close > open\n    strategy.entry("L", strategy.long)';

function run(payload: Record<string, unknown>, as: "admin" | "user" = "admin") {
  return { method: "POST" as const, url: "/api/pine/run", headers: { "x-as": as }, payload };
}

type RunBody = { ok: boolean; times: number[]; plots: { title: string; data: (number | null)[] }[];
  errors: { message: string }[] };

test("a Coinbase indicator plots exactly the completed bars the chart's candles route serves", async (t) => {
  const queries = forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches));
  const start = BASE + 1600 * H;
  // Mid-bar: the 1700th hour has opened but not closed, and must not be read.
  const end = BASE + 1700 * H + 30 * MIN;

  const res = await app.inject(run({ source: INDICATOR, symbol: COINBASE, timeframe: "1h",
    startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() }));
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as RunBody;
  assert.equal(body.ok, true, res.body);

  const chart = await app.inject({ method: "GET", headers: { "x-as": "admin" },
    url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}?interval=1h&from=${start - 1500 * H}&to=${end}` +
      "&limit=200000&format=compact&session=regular&adjustment=raw&purpose=chart" });
  assert.equal(chart.statusCode, 200, chart.body);
  const chartBars = (chart.json() as { bars: number[][] }).bars;
  assert.equal(chartBars.at(-1)![0], BASE + 1700 * H, "the chart itself shows the forming bar");

  const close = body.plots.find((plot) => plot.title === "c")!.data;
  const open = body.plots.find((plot) => plot.title === "o")!.data;
  const byOpen = new Map(chartBars.map((row) => [row[0]!, row]));
  assert.ok(body.times.length >= 100, `the run covered ${body.times.length} bars`);
  body.times.forEach((seconds, i) => {
    const bar = byOpen.get(seconds * 1000);
    assert.ok(bar, `the study plotted a bar the chart does not have: ${seconds}`);
    assert.equal(close[i], bar[4], "close is the chart bar's close");
    assert.equal(open[i], bar[1], "open is the chart bar's open");
  });
  // No lookahead: the last plotted bar is the last CLOSED one at endTime.
  assert.equal(body.times.at(-1)! * 1000, BASE + 1699 * H);
  assert.ok(!body.times.includes((BASE + 1700 * H) / 1000), "the forming bar was read");
  // Warm-up came from the same service: one read from 1,500 bars before the start.
  assert.deepEqual(fetches[0], { interval: "1h", startMs: start - 1500 * H, endMs: end });
  assert.deepEqual(queries, []);
});

test("a derived resolution folds the provider's bars the way the chart does", async (t) => {
  forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches));
  const start = BASE + 3000 * H;
  const end = BASE + 3100 * H;
  // Coinbase has no 2h bars: the chart folds 1h, and so must the study.
  const res = await app.inject(run({ source: INDICATOR, symbol: COINBASE, timeframe: "2h",
    startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() }));
  const body = res.json() as RunBody;
  assert.equal(body.ok, true, res.body);
  assert.equal(fetches[0]!.interval, "1h");
  const close = body.plots.find((plot) => plot.title === "c")!.data;
  body.times.forEach((seconds, i) => {
    assert.equal((seconds * 1000) % (2 * H), 0, "a 2h bucket opens on the 2h grid");
    // A 2h bar closes at its second hour's close.
    assert.equal(close[i], recorded("1h", seconds * 1000 + H).close);
  });
});

test("request.security on the chart's own instrument reads a higher timeframe from the same service, without lookahead", async (t) => {
  forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches));
  const start = BASE + 2000 * H;
  const end = BASE + 2100 * H;
  const source = '//@version=5\nindicator("htf")\nplot(close, "c")\n' +
    'plot(request.security(syminfo.tickerid, "240", close), "own")\n' +
    'plot(request.security("BTCUSD", "240", close), "bare")';
  const res = await app.inject(run({ source, symbol: COINBASE, timeframe: "1h",
    startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() }));
  const body = res.json() as RunBody;
  assert.equal(body.ok, true, res.body);
  // Coinbase has no 4h bars: the feed folds the same 1h series, which the candle cache already holds.
  assert.ok(fetches.every((fetch) => fetch.interval === "1h"));
  const close = body.plots.find((plot) => plot.title === "c")!.data;
  for (const title of ["own", "bare"]) {
    const htf = body.plots.find((plot) => plot.title === title)!.data;
    const finite = htf.filter((value) => typeof value === "number" && Number.isFinite(value));
    assert.ok(finite.length > 50, `${title}: the higher-timeframe series has values`);
    // The series only rises, so a value above the chart's own close would be a future bar's.
    htf.forEach((value, i) => {
      if (value !== null) assert.ok(value <= close[i]!, `${title}: bar ${i} read ahead (${value} > ${close[i]})`);
    });
    assert.ok(htf.some((value, i) => value !== null && value !== close[i]), `${title}: not the chart's own bars`);
  }
});

test("PINEXS-01: request.security for a symbol this server cannot find is refused in words, never substituted", async (t) => {
  forbidDatabase(t);
  const app = await server(t, fixtureDeps([]));
  for (const other of ["BINANCE:BTCUSD", "ETHUSD", "COINBASE:ETHUSD"]) {
    const res = await app.inject(run({
      source: `//@version=5\nindicator("x")\nplot(request.security("${other}", "240", close))`,
      symbol: COINBASE, timeframe: "1h",
      startTime: new Date(BASE + 2000 * H).toISOString(), endTime: new Date(BASE + 2100 * H).toISOString() }));
    const body = res.json() as RunBody;
    assert.equal(body.ok, false, `${other}: ${res.body}`);
    assert.match(body.errors[0]!.message, new RegExp(`request\\.security asks for ${other}, which is not a market this platform reads`), other);
    assert.match(body.errors[0]!.message, /does not substitute another venue's or another type's instrument/, other);
    assert.equal((body.errors[0] as { line?: number }).line, 3, other);
  }
});

/** Coinbase lists BTC-USD and ETH-USD; ETH closes at 1000 + hours since BASE, BTC at 100 + hours/2. */
function twoListingDeps(fetches: (Fetch & { symbol: string })[]): OfficialSpotDependencies {
  const eth = { ...listing, symbol: "ETH-USD", base: "ETH" };
  return {
    list: async () => [listing, eth],
    candles: async (symbol, interval, startMs, endMs) => {
      fetches.push({ symbol, interval, startMs, endMs });
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let t = Math.max(BASE, Math.ceil(startMs / step) * step); t <= endMs; t += step) {
        if (symbol !== "ETH-USD") { rows.push(recorded(interval, t)); continue; }
        // The bar's close is the close of its LAST hour, as a real fold would give.
        const close = 1000 + (t + step - H - BASE) / H;
        rows.push({ symbol, interval, openTime: t, closeTime: t + step - 1, open: close, high: close + 1, low: close - 1,
          close, volume: 5 });
      }
      return rows;
    },
    tickers: async () => [],
  };
}

test("PINEXS-01: an indicator on a Coinbase BTC chart reads Coinbase ETH-USD through the canonical reader, without lookahead", async (t) => {
  forbidDatabase(t);
  const fetches: (Fetch & { symbol: string })[] = [];
  const app = await server(t, twoListingDeps(fetches));
  const start = BASE + 2000 * H;
  const res = await app.inject(run({
    source: '//@version=5\nindicator("x")\nplot(request.security("ETHUSD", "", close), "same")\n'
      + 'plot(request.security("COINBASE:ETHUSD", "240", close), "h4")\nplot(close, "c")',
    symbol: COINBASE, timeframe: "1h", startTime: new Date(start).toISOString(), endTime: new Date(BASE + 2100 * H).toISOString() }));
  const body = res.json() as RunBody;
  assert.equal(body.ok, true, res.body);
  assert.ok(fetches.some((f) => f.symbol === "ETH-USD" && f.interval === "1h"), "ETH 1h read from Coinbase");
  const same = body.plots.find((p) => p.title === "same")!.data;
  const h4 = body.plots.find((p) => p.title === "h4")!.data;
  body.times.forEach((time, i) => {
    const hour = (time * 1000 - BASE) / H;
    // Same timeframe: the ETH bar with the same open time.
    assert.equal(same[i], 1000 + hour, `bar ${i}`);
    // 4h: the last 4h ETH bar CLOSED by this hour's close — the one ending at floor((hour+1)/4)*4.
    const closedBy = Math.floor((hour + 1) / 4) * 4;
    assert.equal(h4[i], 1000 + closedBy - 1, `bar ${i} (hour ${hour})`);
  });
});

test("PINEXS-01: a strategy on a Coinbase BTC chart trades on Coinbase ETH-USD's close", async (t) => {
  forbidDatabase(t);
  const app = await server(t, twoListingDeps([]));
  const start = BASE + 2000 * H;
  // Enter when ETH's hour index (close − 1000) is a multiple of 10, exit 3 bars later.
  const source = '//@version=5\nstrategy("x", process_orders_on_close=true)\n'
    + 'e = request.security("COINBASE:ETHUSD", timeframe.period, close)\n'
    + 'if (e - 1000) % 10 == 0\n    strategy.entry("L", strategy.long)\n'
    + 'if (e - 1000) % 10 == 3\n    strategy.close("L")';
  const res = await app.inject(run({ source, symbol: COINBASE, timeframe: "1h", commissionPct: 0, slippageTicks: 0,
    startTime: new Date(start).toISOString(), endTime: new Date(BASE + 2040 * H).toISOString() }));
  const body = res.json() as RunBody & { trades: { entryTime: number; exitTime: number; entryPrice: number; exitPrice: number }[] };
  assert.equal(body.ok, true, res.body);
  assert.ok(body.trades.length >= 3, res.body.slice(0, 400));
  for (const trade of body.trades) {
    const hour = (trade.entryTime - BASE) / H;
    assert.equal(hour % 10, 0, `entry on an ETH multiple of 10 (hour ${hour})`);
    assert.equal((trade.exitTime - BASE) / H, hour + 3);
    // Fills are the CHART's (BTC) closes: 100 + hour/2.
    assert.equal(trade.entryPrice, 100 + hour * 0.5);
    assert.equal(trade.exitPrice, 100 + (hour + 3) * 0.5);
  }
});

// RESBT-02: a strategy on a non-Binance chart runs now, on that venue's own costs.
test("a strategy on a Coinbase chart runs on Coinbase bars at Coinbase's fee, and says so", async (t) => {
  const queries = forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches));
  const cycle = '//@version=5\nstrategy("s")\nif bar_index % 10 == 3\n    strategy.entry("L", strategy.long)\nif bar_index % 10 == 8\n    strategy.close("L")';
  const res = await app.inject(run({ source: cycle, symbol: COINBASE, timeframe: "1h",
    startTime: new Date(BASE + 2000 * H).toISOString(), endTime: new Date(BASE + 2100 * H).toISOString() }));
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as RunBody & { trades?: unknown[]; market: Record<string, any> };
  assert.equal(body.ok, true, res.body);
  assert.ok((body.trades ?? []).length > 0, "the strategy traded");
  assert.equal(body.market.canonicalId, COINBASE);
  assert.equal(body.market.fee.basis, "venue_default_taker");
  assert.equal(body.market.fee.appliedPct, 0.6);
  assert.equal(body.market.tickSize, 0.01);
  assert.match(body.market.margin, /no leverage/);
  assert.ok(fetches.every((f) => f.interval === "1h"));
  assert.deepEqual(queries, []);
  // The old refusal's sentence stays exported for older clients.
  assert.equal(STRATEGY_BINANCE_SPOT_ONLY, "Strategy tests run on Binance Spot pairs; indicators work on this chart.");
});

test("an ordinary account is held to the same source-bar ceiling and run size as on Binance", async (t) => {
  forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches));
  // 100,000 bars of 3h fold from 1h: 301,500 source bars with warm-up.
  const end = BASE + 400_000 * H;
  const wide = await app.inject(run({ source: INDICATOR, symbol: COINBASE, timeframe: "3h",
    startTime: new Date(end - 100_000 * 3 * H).toISOString(), endTime: new Date(end).toISOString() }, "user"));
  assert.equal(wide.statusCode, 400, wide.body);
  assert.match(wide.json().error, new RegExp(`at most ${MAX_HISTORY_BARS.toLocaleString("en-US")} 1h bars`));
  assert.deepEqual(fetches, [], "a refused run reads nothing");

  const tooMany = await app.inject(run({ source: INDICATOR, symbol: COINBASE, timeframe: "1h",
    startTime: new Date(end - 130_000 * H).toISOString(), endTime: new Date(end).toISOString() }));
  assert.equal(tooMany.statusCode, 400, tooMany.body);
  assert.match(tooMany.json().error, /exceeds the 120,000 limit for one run/);
  assert.deepEqual(fetches, []);
});

test("a provider that keeps only its newest bars is read as the chart reads it", async (t) => {
  forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches), [kraken]);
  const end = BASE + 3000 * H;
  const res = await app.inject(run({ source: INDICATOR, symbol: KRAKEN, timeframe: "1h",
    startTime: new Date(end - 200 * H).toISOString(), endTime: new Date(end).toISOString() }));
  assert.equal((res.json() as RunBody).ok, true, res.body);
  // Kraken serves at most 720 bars: the read starts there, not 1,500 bars before the start.
  assert.deepEqual(fetches[0], { interval: "1h", startMs: end - 719 * H, endMs: end });
});

test("a market that cannot be read here says so, typed, not as a server fault", async (t) => {
  forbidDatabase(t);
  const app = await server(t, fixtureDeps([], {
    unavailable: new ProviderUnavailableError("Coinbase is not available from this location", "restricted_location"),
  }));
  const res = await app.inject(run({ source: INDICATOR, symbol: COINBASE, timeframe: "1h" }));
  assert.equal(res.statusCode, 422, res.body);
  assert.deepEqual(res.json(), { code: "market_unavailable", error: "Coinbase is not available from this location",
    unavailable: { kind: "restricted_location", reason: "Coinbase is not available from this location" } });

});

test("an instrument no provider lists is not found, and reads nothing", async (t) => {
  forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches));
  const res = await app.inject(run({ source: INDICATOR, symbol: "instrument:v1:COINBASE:spot:ZZZ:USD:USD:spot", timeframe: "1h" }));
  assert.equal(res.statusCode, 404, res.body);
  assert.deepEqual(fetches, []);
});

test("a Binance Spot pair still runs on the Binance store, by ticker or by canonical id", async (t) => {
  const queries = forbidDatabase(t);
  const fetches: Fetch[] = [];
  const app = await server(t, fixtureDeps(fetches));
  assert.equal(binanceSpotTicker("instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot"), "SOLUSDT");
  assert.equal(binanceSpotTicker(COINBASE), null);
  for (const symbol of ["SOLUSDT", "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot"]) {
    // 30s folds one-second klines — a Binance-store resolution no canonical provider has —
    // and the store's own ceiling names them.
    const end = Date.UTC(2026, 0, 1) + 100_000 * 30_000;
    const res = await app.inject(run({ source: INDICATOR, symbol, timeframe: "30s",
      startTime: new Date(Date.UTC(2026, 0, 1)).toISOString(), endTime: new Date(end).toISOString() }, "user"));
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.json().error, /1s bars/, symbol);
  }
  const strategy = await app.inject(run({ source: STRATEGY, symbol: "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot",
    timeframe: "1h", startTime: "2025-01-01", endTime: "2025-01-02" }));
  assert.notEqual(strategy.json().code, "pine_strategy_binance_spot_only", "a Binance Spot strategy is not refused");
  assert.deepEqual(fetches, [], "the Binance path never reads the canonical registry");
  assert.ok(queries.length > 0, "the Binance path read its own store");
});

test("syminfo on a canonical chart is the venue-qualified ticker", () => {
  const identity = (instrumentType: string, venueId: string, baseAsset: string, quoteAsset: string) =>
    ({ identity: { instrumentType, venueId, baseAsset, quoteAsset } }) as unknown as Parameters<typeof pineChartSymbol>[0];
  assert.equal(pineChartSymbol(identity("spot", "COINBASE", "BTC", "USD")), "COINBASE:BTCUSD");
  assert.equal(pineChartSymbol(identity("stock", "NASDAQ", "AAPL", "USD")), "NASDAQ:AAPL");
  assert.equal(pineChartSymbol(identity("fx_pair", "OANDA", "EUR", "USD")), "OANDA:EURUSD");
});

test("PINE-03: an indicator on a canonical chart gets the instrument's tick for format.mintick and syminfo.mintick", async (t) => {
  forbidDatabase(t);
  const app = await server(t, fixtureDeps([]));
  const start = BASE + 1600 * H;
  const end = BASE + 1700 * H;
  const res = await app.inject(run({
    source: '//@version=5\nindicator("tick")\nplot(syminfo.mintick, "tick")\n' +
      'plot(str.length(str.tostring(close + 0.123456, format.mintick)) - str.length(str.tostring(math.floor(close + 0.123456))), "frac")\n' +
      'plot(syminfo.timezone == "Etc/UTC" ? 1 : 0, "utc")',
    symbol: COINBASE, timeframe: "1h", startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString(),
  }));
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as RunBody;
  assert.equal(body.ok, true, res.body);
  const series = (title: string) => body.plots.find((p) => p.title === title)!.data;
  assert.ok(series("tick").every((v) => v === 0.01), "syminfo.mintick is the listing's 0.01 tick");
  assert.ok(series("frac").every((v) => v === 3), "format.mintick prints two decimals ('.12')");
  assert.ok(series("utc").every((v) => v === 1), "a 24x7 crypto venue's exchange timezone is UTC");
});
