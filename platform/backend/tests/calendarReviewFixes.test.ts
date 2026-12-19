/**
 * OWNER17 CH-02/CH-03, independent review (MERGE-AFTER-FIXES) on the server.
 *
 *   F1  a finished calendar period short of trading days is served flagged
 *       (never complete), not refused and not padded.
 *   F2  `GET /api/market/v1/session/:id` answers open/closed for any interval.
 *   F3  calendar reads start where the period's CONTENT starts (OANDA 17:00 NY).
 *   F5  Pine: `timeframe.multiplier` on 2W/3M, "1M" is a month (refused for
 *       another symbol, never one minute), a Binance strategy at 1W is refused.
 *   F6  pattern analysis on calendar bars is refused in a plain sentence.
 *
 * Fixtures only: no network, no database.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {
  calendarCompleteness, calendarReadStart, calendarTradingDays, marketCatalogRoutesFor,
} from "../src/api/routes/marketCatalog";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS,
  type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { fromCompact, toCompact, type CompactCandles } from "../src/data/candleWire";
import { resolveWindow } from "../src/data/resolvedCandles";
import { foldBars, parseResolution, type CalendarConvention } from "../src/data/resolution";
import type { CanonicalInstrument } from "../src/market/model";
import { INTERVAL_MS, type Candle } from "../src/types/market";
import { marketLiveRoutesFor, ALPACA_NEEDS_CONNECTION, type LiveProviderBinding } from "../src/api/routes/marketLive";
import { createAlpacaUsEquityAdapter, ALPACA_EQUITY_VENUES } from "../src/market/alpacaEquitiesAdapter";
import { createEquitySessionClock } from "../src/market/alpacaStream";
import { PineInterpreter } from "../src/pine/interpreter";
import type { Bars } from "../src/engine/mtf";
import { loadSecurityFeeds, SecuritySymbolError } from "../src/pine/securitySymbols";
import { pineRoutesFor } from "../src/api/routes/pine";
import { pool } from "../src/db/pool";
import { config } from "../src/config";
import { ADMIN_USER_ID } from "../src/repositories/users";
import { patternAnalysisRequest } from "../src/api/routes/scanner";

const DAY = INTERVAL_MS["1d"];
const T = Date.UTC(2026, 11, 17, 12, 0, 0); // Thursday 17 December 2026
const iso = (ms: number) => new Date(ms).toISOString();
const OANDA: CalendarConvention = { timeZone: "America/New_York", dayStartMinutes: -420 };
const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const listing = { symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 };

function dailyBar(symbol: string, openTime: number): Candle {
  return { symbol, interval: "1d", openTime, closeTime: openTime + DAY - 1, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 };
}

/** Every UTC day except the listed holes: the provider simply returned no bar for those. */
function dailyDepsWithHoles(holes: readonly number[]): OfficialSpotDependencies {
  return {
    list: async () => [listing],
    candles: async (_symbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let t = Math.ceil(startMs / step) * step; t <= endMs; t += step) {
        if (!holes.includes(t)) rows.push(dailyBar(listing.symbol, t));
      }
      return rows;
    },
    tickers: async () => [],
  };
}

test("F1: a week the provider is missing a day of is served, flagged, and counted — not complete", async (t) => {
  const registry = new ProviderRegistry();
  const hole = Date.UTC(2026, 10, 18); // Wednesday 18 November
  registry.register(createOfficialSpotAdapter(coinbase, dailyDepsWithHoles([hole])));
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  await app.register(marketCatalogRoutesFor(registry, { now: () => T }));
  t.after(() => app.close());
  const res = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}` +
    `?interval=1W&from=${Date.UTC(2026, 10, 2)}&to=${T}&format=compact&limit=100` });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as CompactCandles & { completeness: { complete: boolean; missingBars: number;
    partialBars?: number; limitation?: string } };
  const week = Date.UTC(2026, 10, 16);
  assert.ok(fromCompact(body).some((bar) => bar.openTime === week), "the short week is still drawn");
  assert.deepEqual(body.partialDays, [[week, 6, 7], [Date.UTC(2026, 11, 14), 4, 7]],
    "6 of its 7 UTC days, said per bar (the forming week's count so far rides along; it is incomplete anyway)");
  assert.equal(body.completeness.complete, false);
  assert.equal(body.completeness.partialBars, 1);
  assert.equal(body.completeness.missingBars, 0, "no week is wholly absent");
  assert.match(body.completeness.limitation ?? "", /1 finished bar is built from fewer daily bars than the period has trading days/);
});

test("F1: the Binance store serves a short closed week flagged instead of refusing the chart", () => {
  const days: Candle[] = [];
  for (let d = Date.UTC(2026, 11, 7); d <= Date.UTC(2026, 11, 16); d += DAY) {
    if (d !== Date.UTC(2026, 11, 9)) days.push(dailyBar("BTCUSDT", d));
  }
  const weeks = resolveWindow(days, parseResolution("1W")!, undefined, T);
  assert.deepEqual(weeks.map((w) => [iso(w.openTime), w.complete, w.sourceBarCount, w.expectedSourceBarCount]), [
    ["2026-12-07T00:00:00.000Z", false, 6, 7],
    ["2026-12-14T00:00:00.000Z", false, 3, 7],
  ]);
  assert.deepEqual(toCompact(weeks, "BTCUSDT", "1W").partialDays,
    [[Date.UTC(2026, 11, 7), 6, 7], [Date.UTC(2026, 11, 14), 3, 7]]);
});

test("F1: expected trading days per market family; holidays and closures are not missing", () => {
  const base = { identity: {}, listing: {} } as unknown as CanonicalInstrument;
  const week = (calendarId: string) => ({ kind: "calendar", timezone: "America/New_York", calendarId,
    supports24x7: false, weeklySessions: [] });
  const crypto = calendarTradingDays({ ...base, sessions: { kind: "continuous", timezone: "UTC", calendarId: "24x7",
    supports24x7: true } } as CanonicalInstrument)!;
  const fx = calendarTradingDays({ ...base, sessions: week("OANDA_FX_WEEK") } as unknown as CanonicalInstrument)!;
  const stock = { ...base, sessions: week("US_EQUITIES"), equity: {} } as unknown as CanonicalInstrument;
  const dayNo = (isoDate: string) => Date.parse(`${isoDate}T00:00:00Z`) / DAY;
  assert.equal(crypto(dayNo("2026-12-26")), true, "a Saturday trades on a 24/7 market");
  assert.deepEqual(["2026-12-24", "2026-12-25", "2026-12-26", "2027-01-01", "2027-01-04"].map((d) => fx(dayNo(d))),
    [true, false, false, false, true], "OANDA: weekdays, less 25 December and 1 January");
  const sessions = calendarTradingDays(stock, [{ date: "2026-11-25" }, { date: "2026-11-27" }])!;
  assert.deepEqual(["2026-11-25", "2026-11-26", "2026-11-27"].map((d) => sessions(dayNo(d))), [true, false, true],
    "U.S. equities: the exchange's session dates (Thanksgiving closed)");
  assert.equal(calendarTradingDays(stock), undefined, "no calendar read: nothing is guessed, nothing flagged");
  assert.equal(calendarTradingDays({ ...base, sessions: week("CME_GLOBEX") } as unknown as CanonicalInstrument), undefined);

  // An equity week with the holiday absent is complete; the completeness count agrees.
  const ny: CalendarConvention = { timeZone: "America/New_York", dayStartMinutes: 0 };
  const holidayWeek = foldBars(["23", "24", "25", "27"].map((d) => dailyBar("AAPL", Date.parse(`2026-11-${d}T05:00:00Z`))),
    parseResolution("1W")!, { calendar: ny, asOfMs: T,
      tradingDays: calendarTradingDays(stock, ["23", "24", "25", "27"].map((d) => ({ date: `2026-11-${d}` }))) });
  assert.equal(holidayWeek[0]!.complete, true);
  const counted = calendarCompleteness(holidayWeek as Candle[], Date.parse("2026-11-23T05:00:00Z"), Date.parse("2026-11-30T05:00:00Z"),
    parseResolution("1W")!, ny, false, undefined, T);
  assert.deepEqual([counted.complete, counted.missingBars, counted.partialBars], [true, 0, undefined]);
});

test("F3: an OANDA calendar read starts at the period's 17:00 New York content start, labels stay on the date", () => {
  const plan = parseResolution("1M")!;
  // Any instant in March: the read opens 17:00 New York on 28 February (EST).
  assert.equal(iso(calendarReadStart(plan, Date.parse("2026-03-10T12:00:00Z"), OANDA)), "2026-02-28T22:00:00.000Z");
  const bars = foldBars([dailyBar("EUR_USD", Date.parse("2026-02-28T22:00:00Z")),
    dailyBar("EUR_USD", Date.parse("2026-03-01T22:00:00Z"))], plan, { calendar: OANDA, asOfMs: T });
  assert.deepEqual(bars.map((bar) => iso(bar.openTime)), ["2026-03-01T05:00:00.000Z"], "one bar, and it reads March");
});

// ── F2: the session route ───────────────────────────────────────────────────

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

function registryWithAapl(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter({
    list: async () => [{ symbol: "AAPL", name: "Apple", exchange: "NASDAQ", securityType: "stock",
      classificationSource: "fixture", status: "active", tradable: true, fractionable: true }],
    bars: async () => [], tickers: async () => [], calendar: async () => [], corporateActions: async () => [],
  }));
  return registry;
}

test("F2: open or closed now, for any interval, from the exchange calendar — no stream opened", async (t) => {
  let now = Date.parse("2026-12-19T15:00:00Z"); // Saturday
  const days = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22",
    "2026-12-23", "2026-12-24", "2026-12-28"]
    .map((date) => ({ date, open: `${date}T14:30:00Z`, close: `${date}T21:00:00Z` }));
  const clock = createEquitySessionClock(async () => days, { now: () => now });
  const withSession: LiveProviderBinding = { providerId: "alpaca-us-equities", venueIds: ALPACA_EQUITY_VENUES,
    instrumentTypes: ["stock", "etf"], feed: "IEX", relay: null, missingReason: ALPACA_NEEDS_CONNECTION,
    session: async (_symbol, at) => { await clock.prepare(); return clock.session(at); } };
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    if (req.headers["x-test-session"] === "member") {
      (req as unknown as { user: unknown }).user = { id: "member", role: "user", sessionVersion: 1 };
    }
  });
  let bindings = [withSession];
  await app.register(marketLiveRoutesFor({ registry: registryWithAapl(), bindings: () => bindings, authEnabled: true,
    now: () => now }));
  t.after(() => app.close());
  const ask = (id = AAPL, headers: Record<string, string> = { "x-test-session": "member" }) =>
    app.inject({ url: `/api/market/v1/session/${encodeURIComponent(id)}`, headers });

  assert.equal((await ask(AAPL, {})).statusCode, 401, "signed-in only");
  const saturday = await ask();
  assert.equal(saturday.statusCode, 200, saturday.body);
  assert.deepEqual([saturday.json().open, saturday.json().reason], [false, "Market closed"]);
  now = Date.parse("2026-12-17T16:00:00Z"); // Thursday 11:00 New York
  assert.equal((await ask()).json().open, true);
  now = Date.parse("2026-12-25T16:00:00Z"); // Christmas: no session that date
  assert.equal((await ask()).json().open, false, "a holiday is closed by the exchange calendar");
  assert.equal((await ask("instrument:v1:COINBASE:spot:BTC:USD:USD:spot")).statusCode, 404, "a 24/7 market has no session");
  bindings = [{ ...withSession, session: undefined }];
  const noCalendar = await ask();
  assert.equal(noCalendar.statusCode, 409);
  assert.equal(noCalendar.json().error, ALPACA_NEEDS_CONNECTION);
});

// ── F5: Pine on calendar bars ───────────────────────────────────────────────

function calendarBars(interval: string): Bars {
  const time = [Date.UTC(2026, 0, 1), Date.UTC(2026, 3, 1)];
  return { symbol: "BTCUSDT", interval: interval as Bars["interval"], time, open: [1, 2], high: [2, 3], low: [0.5, 1.5],
    close: [1.5, 2.5], volume: [1, 1], closeTime: [Date.UTC(2026, 3, 1) - 1, Date.UTC(2026, 6, 1) - 1], length: 2 };
}

test("F5: timeframe.multiplier is the count of weeks or months on a calendar chart", () => {
  const read = (interval: string) => {
    const out = new PineInterpreter('//@version=5\nindicator("x")\nplot(timeframe.multiplier, "m")\n'
      + 'plot(timeframe.isweekly ? 1 : 0, "w")\nplot(timeframe.ismonthly ? 1 : 0, "mo")')
      .run({ bars: calendarBars(interval), startIdx: 0, endIdx: 1 });
    return Object.fromEntries(out.plots.map((p) => [p.title, p.data[1]]));
  };
  assert.deepEqual(read("2W"), { m: 2, w: 1, mo: 0 });
  assert.deepEqual(read("3M"), { m: 3, w: 0, mo: 1 });
  assert.deepEqual(read("12M"), { m: 12, w: 0, mo: 1 });
  assert.deepEqual(read("1h"), { m: 60, w: 0, mo: 0 }, "minutes below a day, as before");
});

test("F5: request.security(other, \"1M\") is a month — refused in words, never read as one minute", async () => {
  const reads: string[] = [];
  const ctx = {
    chartSymbol: "BTCUSDT", chartVenue: "BINANCE", chartInterval: "1h", fromMs: T - 100 * 3_600_000, startMs: T - 50 * 3_600_000,
    endMs: T, mode: "indicator" as const,
    store: {
      has: async () => true,
      read: async (ticker: string, interval: string) => { reads.push(`${ticker} ${interval}`); return []; },
    },
  };
  const registry = new ProviderRegistry();
  for (const tf of ["1M", "M", "3M", "W", "2W"]) {
    await assert.rejects(loadSecurityFeeds(registry, [{ symbol: "ETHUSDT", timeframe: tf, line: 3 }], ctx),
      (err: unknown) => err instanceof SecuritySymbolError && err.line === 3
        && /asks for (monthly|weekly) bars of another symbol; .*not on weeks or months/.test(err.message), tf);
  }
  assert.deepEqual(reads, [], "no one-minute (or any) bars were read for a monthly request");
});

test("F5: a Pine strategy on a Binance pair at 1W is refused like every other market", async (t) => {
  const queries: string[] = [];
  t.mock.method(pool, "query", async (sql: string) => { queries.push(sql); throw new Error("no database in this test"); });
  t.after(() => t.mock.restoreAll());
  const previous = config.authEnabled;
  config.authEnabled = true;
  t.after(() => { config.authEnabled = previous; });
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => { req.user = { id: ADMIN_USER_ID, role: "admin", sessionVersion: 1 }; });
  await app.register(pineRoutesFor(new ProviderRegistry()));
  t.after(() => app.close());
  const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: {
    source: '//@version=5\nstrategy("s")\nif close > open\n    strategy.entry("L", strategy.long)',
    symbol: "BTCUSDT", timeframe: "1W",
    startTime: new Date(Date.UTC(2025, 0, 6)).toISOString(), endTime: new Date(Date.UTC(2026, 0, 5)).toISOString() } });
  assert.equal(res.statusCode, 422, res.body);
  assert.equal(res.json().code, "pine_strategy_timeframe");
  assert.match(res.json().error, /^Strategy tests cannot run on 1W \(1 week\) bars: .*pick 1D or shorter$/);
  assert.deepEqual(queries, [], "refused before any bar is read");
});

test("F6: pattern analysis on calendar bars is refused in a plain sentence", () => {
  const body = { venue: "BINANCE", market_type: "spot", symbol: "BTCUSDT", timeframe: "1W", as_of: T,
    candles: [{ open_time: 1, open: 1, high: 1, low: 1, close: 1, close_time: 2 }] };
  assert.throws(() => patternAnalysisRequest(body), (err: Error & { status?: number }) => err.status === 422
    && /^Candlestick pattern analysis cannot run on 1W \(1 week\) bars: .*pick 1D or shorter$/.test(err.message));
  assert.doesNotThrow(() => patternAnalysisRequest({ ...body, timeframe: "1d" }));
});

/*
 * R20-01 (owner, 2026-12-18 16:31 ET): Coinbase BTC/USDT D worked, W showed
 * "Price history could not be loaded". The chart asks for its pane's 10,000
 * bars at every interval: 10,000 weeks reached back before 1970 and Coinbase
 * answered HTTP 400; 10,000 months "needs 667 pages; maximum is 512".
 */
test("R20-01: a 10,000-bar W/M/12M chart read starts at the Unix epoch, never before; the weekly fold is exact", async (t) => {
  const registry = new ProviderRegistry();
  const listedFrom = Date.UTC(2021, 4, 1);
  const asked: Array<[number, number]> = [];
  registry.register(createOfficialSpotAdapter(coinbase, {
    list: async () => [listing],
    candles: async (_symbol, interval, startMs, endMs) => {
      asked.push([startMs, endMs]);
      // A real exchange refuses a pre-1970 start (the owner's HTTP 400).
      if (startMs < 0) throw new Error("official provider returned HTTP 400");
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let t = Math.max(listedFrom, Math.ceil(startMs / step) * step); t <= endMs; t += step) {
        const d = (t - listedFrom) / step;
        rows.push({ symbol: listing.symbol, interval, openTime: t, closeTime: t + step - 1,
          open: 100 + d, high: 110 + d + (d % 7), low: 90 + d - (d % 5), close: 101 + d, volume: 1 + (d % 3) });
      }
      return rows;
    },
    tickers: async () => [],
  }));
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  await app.register(marketCatalogRoutesFor(registry, { now: () => T }));
  t.after(() => app.close());
  for (const interval of ["1W", "1M", "12M"]) {
    asked.length = 0;
    const res = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}` +
      `?interval=${interval}&to=${T}&limit=10000&format=compact` });
    assert.equal(res.statusCode, 200, `${interval}: ${res.body}`);
    assert.ok(asked.length > 0 && asked.every(([from]) => from >= 0), `${interval}: no pre-1970 provider read`);
    assert.ok(fromCompact(res.json() as CompactCandles).length > 0, `${interval}: bars served`);
  }
  // The weekly bars are the exact fold of the daily bars: first open, max high, min low, last close, summed volume.
  const weekly = fromCompact((await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}` +
    `?interval=1W&to=${T}&limit=10000&format=compact` })).json() as CompactCandles);
  const daily = fromCompact((await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}` +
    `?interval=1d&to=${T}&limit=10000&format=compact` })).json() as CompactCandles);
  const sample = weekly.filter((w) => w.openTime >= Date.UTC(2026, 0, 1) && w.openTime + 7 * DAY <= T).slice(0, 5);
  assert.equal(sample.length, 5);
  for (const week of sample) {
    const days = daily.filter((d) => d.openTime >= week.openTime && d.openTime < week.openTime + 7 * DAY);
    assert.equal(days.length, 7);
    assert.equal(new Date(week.openTime).getUTCDay(), 1, "a week opens on Monday 00:00 UTC");
    assert.equal(week.open, days[0]!.open);
    assert.equal(week.high, Math.max(...days.map((d) => d.high)));
    assert.equal(week.low, Math.min(...days.map((d) => d.low)));
    assert.equal(week.close, days[6]!.close);
    assert.equal(week.volume, days.reduce((sum, d) => sum + d.volume, 0));
  }
});
