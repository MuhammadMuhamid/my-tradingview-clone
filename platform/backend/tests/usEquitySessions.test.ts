/**
 * X-15: U.S. equity bars, from fixtures (no Alpaca keys are needed or used).
 *
 * Alpaca stamps a 1Day bar at 00:00 America/New_York of its trading date
 * (04:00Z in summer, 05:00Z in winter) and a 1Hour bar on the clock hour.
 * The fixtures straddle both 2026 DST changes (8 March, 1 November).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAlpacaUsEquityAdapter, type NormalizedAlpacaAsset } from "../src/market/alpacaEquitiesAdapter";
import { createAlpacaHttpDependencies } from "../src/market/alpacaEquitiesHttp";
import type { MarketCalendarDay } from "../src/market/provider";
import { expectedEquityBars, filterEquitySessionBars, regularSessionBucket } from "../src/market/usEquities";
import { INTERVAL_MS, type Candle, type Interval } from "../src/types/market";
import Fastify from "fastify";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import { ProviderRegistry } from "../src/market/registry";
import { createEquitySessionClock, equityDayBucketOpen } from "../src/market/alpacaStream";
import { LiveRelay } from "../src/market/liveRelay";
import { ChartModel, FakeClock, FakeUpstream, settle } from "./support/liveRelayFakes";

const CALENDAR: MarketCalendarDay[] = [
  { date: "2026-03-06", open: "2026-03-06T14:30:00.000Z", close: "2026-03-06T21:00:00.000Z" }, // EST, Friday
  { date: "2026-03-09", open: "2026-03-09T13:30:00.000Z", close: "2026-03-09T20:00:00.000Z" }, // EDT, Monday
  { date: "2026-10-30", open: "2026-10-30T13:30:00.000Z", close: "2026-10-30T20:00:00.000Z" }, // EDT, Friday
  { date: "2026-11-02", open: "2026-11-02T14:30:00.000Z", close: "2026-11-02T21:00:00.000Z" }, // EST, Monday
  { date: "2026-11-27", open: "2026-11-27T14:30:00.000Z", close: "2026-11-27T18:00:00.000Z" }, // early close 13:00 ET
];
const bar = (iso: string, interval: Interval, close = 100): Candle => {
  const openTime = Date.parse(iso);
  return { symbol: "AAPL", interval, openTime, closeTime: openTime + 1, open: close, high: close + 1, low: close - 1, close, volume: 10 };
};
const hours = (date: string, utcHours: number[]) => utcHours.map((h) =>
  bar(`${date}T${String(h).padStart(2, "0")}:00:00Z`, "1h"));
const times = (rows: Candle[]) => rows.map((row) => new Date(row.openTime).toISOString().slice(0, 16));

const ASSET: NormalizedAlpacaAsset = { symbol: "AAPL", name: "Apple", exchange: "NASDAQ", securityType: "stock",
  classificationSource: "fixture", status: "active", tradable: true, fractionable: false };

function adapter(bars: Candle[]) {
  return createAlpacaUsEquityAdapter({
    list: async () => [ASSET],
    bars: async (_symbol, _interval, startMs, endMs) => bars.filter((row) => row.openTime >= startMs && row.openTime <= endMs),
    tickers: async () => [], corporateActions: async () => [],
    calendar: async (startDate, endDate) => CALENDAR.filter((day) => day.date >= startDate && day.date <= endDate),
  }, { id: "alpaca-fixture", access: { mode: "public", proof: "official_contract" } });
}

test("daily bars stamped 00:00 New York are kept on both sides of a DST change", async () => {
  const daily = [bar("2026-03-06T05:00:00Z", "1d", 101), bar("2026-03-09T04:00:00Z", "1d", 102),
    bar("2026-10-30T04:00:00Z", "1d", 103), bar("2026-11-02T05:00:00Z", "1d", 104)];
  for (const session of ["regular", "extended", "all"] as const) {
    assert.deepEqual(filterEquitySessionBars(daily, session, CALENDAR, "1d").map((row) => row.close), [101, 102, 103, 104],
      `${session}: the intraday session filter does not apply to a daily bar`);
  }
  const source = adapter(daily);
  const item = (await source.catalog.list())[0]!;
  const set = await source.equities!.fetchCandles({ instrument: item, interval: "1d", adjustment: "raw", session: "regular",
    feed: "iex", startMs: Date.parse("2026-03-06T00:00:00Z"), endMs: Date.parse("2026-03-10T00:00:00Z") });
  assert.deepEqual(set.bars.map((row) => row.close), [101, 102], "the chart path no longer returns []");
  assert.deepEqual(set.completeness, { complete: true, expectedBars: 2, presentBars: 2, missingBars: 0, closedSessionGapsIgnored: true });
  assert.equal(set.sessionFilter, "not_applied_to_daily_bars");
  assert.deepEqual((await source.candles.fetch("AAPL", "1d", Date.parse("2026-10-29T00:00:00Z"),
    Date.parse("2026-11-03T00:00:00Z"))).map((row) => row.close), [103, 104]);
  // A daily bar for a date the calendar does not list (a holiday) is still dropped.
  assert.deepEqual(filterEquitySessionBars([bar("2026-11-26T05:00:00Z", "1d")], "regular", CALENDAR, "1d"), []);
});

test("the 09:00 ET hourly bar holds 09:30–10:00 trading and stays in the regular session, across DST", async () => {
  // Friday 6 March (EST): 08:00 ET = 13:00Z … 16:00 ET = 21:00Z.
  const winter = hours("2026-03-06", [13, 14, 15, 16, 17, 18, 19, 20, 21]);
  assert.deepEqual(times(filterEquitySessionBars(winter, "regular", CALENDAR, "1h")),
    ["2026-03-06T14:00", "2026-03-06T15:00", "2026-03-06T16:00", "2026-03-06T17:00", "2026-03-06T18:00",
      "2026-03-06T19:00", "2026-03-06T20:00"]);
  assert.deepEqual(times(filterEquitySessionBars(winter, "extended", CALENDAR, "1h")),
    ["2026-03-06T13:00", "2026-03-06T14:00", "2026-03-06T21:00"], "the 09:00 bar also carries pre-market prints");
  // Monday 9 March (EDT): the same New York hours are one UTC hour earlier.
  const summer = hours("2026-03-09", [12, 13, 14, 19, 20]);
  assert.deepEqual(times(filterEquitySessionBars(summer, "regular", CALENDAR, "1h")),
    ["2026-03-09T13:00", "2026-03-09T14:00", "2026-03-09T19:00"]);
  const dayMs = (date: string) => [Date.parse(`${date}T00:00:00Z`), Date.parse(`${date}T23:59:59Z`)] as const;
  for (const date of ["2026-03-06", "2026-03-09", "2026-10-30", "2026-11-02"]) {
    assert.equal(expectedEquityBars(CALENDAR, "1h", ...dayMs(date), "regular"), 7, `${date}: 09:00 … 15:00 ET`);
  }
  const source = adapter([...winter, ...summer]);
  const item = (await source.catalog.list())[0]!;
  const set = await source.equities!.fetchCandles({ instrument: item, interval: "1h", adjustment: "raw", session: "regular",
    feed: "iex", ...{ startMs: dayMs("2026-03-06")[0], endMs: dayMs("2026-03-06")[1] } });
  assert.deepEqual(set.completeness, { complete: true, expectedBars: 7, presentBars: 7, missingBars: 0, closedSessionGapsIgnored: true },
    "a full regular day of hourly bars is complete rather than permanently one short");
  assert.equal(set.sessionFilter, undefined);
});

test("an early close is read from the calendar for hourly and minute bars", () => {
  const day = hours("2026-11-27", [14, 15, 16, 17, 18]);
  assert.deepEqual(times(filterEquitySessionBars(day, "regular", CALENDAR, "1h")),
    ["2026-11-27T14:00", "2026-11-27T15:00", "2026-11-27T16:00", "2026-11-27T17:00"]);
  assert.equal(expectedEquityBars(CALENDAR, "1h", Date.parse("2026-11-27T00:00:00Z"), Date.parse("2026-11-27T23:59:59Z"), "regular"), 4);
  assert.equal(expectedEquityBars(CALENDAR, "1m", Date.parse("2026-11-27T00:00:00Z"), Date.parse("2026-11-27T23:59:59Z"), "regular"),
    210, "09:30–13:00 ET is 210 one-minute bars");
  const minutes = [bar("2026-11-27T14:29:00Z", "1m"), bar("2026-11-27T14:30:00Z", "1m"), bar("2026-11-27T17:59:00Z", "1m"),
    bar("2026-11-27T18:00:00Z", "1m")];
  assert.deepEqual(times(filterEquitySessionBars(minutes, "regular", CALENDAR, "1m")), ["2026-11-27T14:30", "2026-11-27T17:59"]);
});

test("corporate actions read every official split and merger group, and bars send the feed explicitly", async () => {
  const urls: URL[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input)); urls.push(url);
    const body = url.pathname === "/v1/corporate-actions" ? { next_page_token: null, corporate_actions: {
      forward_splits: [{ id: "fs", ex_date: "2026-03-02", old_rate: "1", new_rate: "4" }],
      reverse_splits: [{ id: "rs", ex_date: "2026-03-03", old_rate: "10", new_rate: "1" }],
      unit_splits: [{ id: "us", ex_date: "2026-03-04", old_rate: "1", new_rate: "2" }],
      cash_mergers: [{ id: "cm", ex_date: "2026-03-05" }],
      stock_mergers: [{ id: "sm", ex_date: "2026-03-06" }],
      stock_and_cash_mergers: [{ id: "scm", ex_date: "2026-03-09" }],
      cash_dividends: [{ id: "cd", ex_date: "2026-03-10", rate: "0.25" }],
    } } : { bars: [], next_page_token: null };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const deps = createAlpacaHttpDependencies({ apiKey: "fixture-key", apiSecret: "fixture-secret", fetchImpl,
    classifications: [{ symbol: "AAPL", securityType: "stock", source: "fixture" }] });
  const actions = await deps.corporateActions("AAPL", "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash", "2026-03-01", "2026-03-31");
  assert.deepEqual(actions.map((action) => [action.id, action.type, action.splitRatio ?? action.cashAmount ?? null]), [
    ["cd", "dividend", 0.25], ["fs", "split", 4], ["rs", "split", 0.1], ["us", "split", 2],
    ["cm", "merger", null], ["sm", "merger", null], ["scm", "merger", null],
  ]);
  await deps.bars("AAPL", "1d", Date.parse("2026-03-06T00:00:00Z"), Date.parse("2026-03-10T00:00:00Z"), "iex");
  const barsUrl = urls.find((url) => url.pathname.endsWith("/bars"))!;
  assert.equal(barsUrl.searchParams.get("feed"), "iex");
  assert.equal(barsUrl.searchParams.get("timeframe"), "1Day");
  assert.equal(barsUrl.searchParams.get("adjustment"), "raw");
});

test("an installation without Alpaca declares stocks as needing a connection instead of failing per request", async () => {
  const declared = createAlpacaUsEquityAdapter({ list: async () => { throw new Error("must not be called"); },
    bars: async () => [], tickers: async () => [], calendar: async () => [], corporateActions: async () => [] },
  { notConnectedReason: "Needs your connection — fixture" });
  assert.deepEqual(declared.catalog.availability, { support: "unsupported", reason: "Needs your connection — fixture" });
  assert.equal(declared.candles.availability.support, "unsupported");
  assert.equal(declared.ticker.availability.support, "unsupported");
});

test("an after-hours bar past midnight UTC is read against its own New York trading day", async () => {
  // Friday 6 March (EST): 19:00 ET is 00:00Z on Saturday 7 March. A UTC
  // calendar window would start on the 7th, find no trading day, and drop it.
  const evening = bar("2026-03-07T00:00:00Z", "1h", 99);
  const source = adapter([evening]);
  const item = (await source.catalog.list())[0]!;
  const set = await source.equities!.fetchCandles({ instrument: item, interval: "1h", adjustment: "raw", session: "extended",
    feed: "iex", startMs: Date.parse("2026-03-07T00:00:00Z"), endMs: Date.parse("2026-03-07T00:59:59Z") });
  assert.deepEqual(set.bars.map((row) => row.close), [99]);
  assert.deepEqual(set.completeness, { complete: true, expectedBars: 1, presentBars: 1, missingBars: 0, closedSessionGapsIgnored: true });
});

// ── F2: regular-session 1h+ buckets are anchored to the 09:30 open, on every path ──

/** One print per minute from 04:00 to 20:00 ET on Monday 2026-03-09 (EDT): pre-market prints are priced 1000+. */
const MON = "2026-03-09";
const OPEN = Date.parse("2026-03-09T13:30:00Z");
const CLOSE = Date.parse("2026-03-09T20:00:00Z");
function minuteTruth(): Candle[] {
  const out: Candle[] = [];
  for (let t = OPEN - 5.5 * 3_600_000; t < OPEN + 10.5 * 3_600_000; t += 60_000) {
    const pre = t < OPEN || t >= CLOSE;
    const px = pre ? 1000 + (t - OPEN) / 60_000 : 100 + (t - OPEN) / 60_000;
    out.push({ symbol: "AAPL", interval: "1m", openTime: t, closeTime: t + 59_999, open: px, high: px + 0.5,
      low: px - 0.5, close: px + 0.25, volume: pre ? 1000 : 10 });
  }
  return out;
}
/** Alpaca-style aggregation on the UTC clock grid, every session included (the provider's own bars). */
function providerBars(minutes: Candle[], interval: Interval, startMs: number, endMs: number): Candle[] {
  const step = INTERVAL_MS[interval];
  const byBucket = new Map<number, Candle>();
  for (const m of minutes) {
    const open = Math.floor(m.openTime / step) * step;
    if (open < startMs || open > endMs) continue;
    const b = byBucket.get(open);
    if (!b) byBucket.set(open, { ...m, interval, openTime: open, closeTime: open + step - 1 });
    else { b.high = Math.max(b.high, m.high); b.low = Math.min(b.low, m.low); b.close = m.close; b.volume += m.volume; }
  }
  return [...byBucket.values()].sort((a, b) => a.openTime - b.openTime);
}

test("F2: regularSessionBucket anchors hours to 09:30 and ends the last bucket at the close", () => {
  const h = 3_600_000;
  assert.deepEqual(regularSessionBucket(OPEN, h, CALENDAR), { open: OPEN, end: OPEN + h });
  assert.deepEqual(regularSessionBucket(CLOSE - 1, h, CALENDAR), { open: OPEN + 6 * h, end: CLOSE }, "15:30–16:00");
  assert.deepEqual(regularSessionBucket(CLOSE - 1, 4 * h, CALENDAR), { open: OPEN + 4 * h, end: CLOSE }, "13:30–16:00");
  assert.equal(regularSessionBucket(OPEN - 1, h, CALENDAR), null, "09:29:59 is pre-market");
  const early = Date.parse("2026-11-27T14:30:00Z");
  assert.deepEqual(regularSessionBucket(Date.parse("2026-11-27T17:59:00Z"), h, CALENDAR),
    { open: early + 3 * h, end: Date.parse("2026-11-27T18:00:00Z") }, "early close: 12:30–13:00 ET");
});

test("F2: history and the live relay build the same regular-session 1h/2h/4h bars, with no pre-market prints", async () => {
  const minutes = minuteTruth();
  const asked: Interval[] = [];
  const source = createAlpacaUsEquityAdapter({
    list: async () => [ASSET],
    bars: async (_symbol, interval, startMs, endMs) => { asked.push(interval); return providerBars(minutes, interval, startMs, endMs); },
    tickers: async () => [], corporateActions: async () => [],
    calendar: async (startDate, endDate) => CALENDAR.filter((day) => day.date >= startDate && day.date <= endDate),
  }, { id: "alpaca-fixture", access: { mode: "public", proof: "official_contract" } });
  const registry = new ProviderRegistry();
  registry.register(source);
  const app = Fastify(); await app.register(marketCatalogRoutesFor(registry)); await app.ready();
  const AAPL = (await source.catalog.list())[0]!.identity.canonicalId;
  const sessionClock = createEquitySessionClock(async () => CALENDAR);
  sessionClock.setDays(CALENDAR);
  try {
    for (const interval of ["1h", "2h", "4h"] as const) {
      const res = await app.inject({ method: "GET", url: `/api/market/v1/candles/${encodeURIComponent(AAPL)}` +
        `?interval=${interval}&from=${Date.parse(`${MON}T00:00:00Z`)}&to=${Date.parse(`${MON}T23:59:00Z`)}&session=regular&adjustment=raw` });
      assert.equal(res.statusCode, 200, res.body);
      const history = (res.json().bars as Candle[]).map((b) => [b.openTime, b.open, b.high, b.low, b.close, b.volume]);
      assert.equal(asked.at(-1), "15m", `${interval} is folded from 15m bars, never Alpaca's clock-hour bars`);
      const step = INTERVAL_MS[interval];
      assert.equal(history[0]![0], OPEN, `${interval}: the first bar opens at 09:30 ET`);
      assert.ok(history.every((b) => (b[0]! - OPEN) % step === 0), `${interval}: every bar is anchored to the open`);
      assert.ok(history.every((b) => (b[2] as number) < 1000), `${interval}: no pre/after-hours print is in any bar`);
      assert.equal(history.reduce((sum, b) => sum + (b[5] as number), 0), 390 * 10, `${interval}: exactly the 390 regular minutes`);

      // The relay, fed the same minutes over REST (regular only, as fetchMinutes is), at 16:30 ET.
      const clock = new FakeClock(CLOSE + 30 * 60_000);
      const upstream = new FakeUpstream();
      const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30, upstream, clock, flushDelayMs: 0,
        fetchMinutes: async (_s, startMs, endMs) => minutes.filter((m) => m.openTime >= startMs && m.openTime <= endMs &&
          sessionClock.isRegular(m.openTime)),
        session: (_s, now) => sessionClock.session(now), acceptMinute: (_s, t) => sessionClock.isRegular(t),
        dayBucketOpen: equityDayBucketOpen, intradayBucket: (t, stepMs) => sessionClock.bucket(t, stepMs), staleAfterMs: 1e9 });
      const chart = new ChartModel();
      relay.subscribe("AAPL", interval, chart.apply, { since: OPEN });
      await settle();
      const live = chart.sorted().map((b) => [b.time, b.open, b.high, b.low, b.close, b.volume]);
      assert.deepEqual(live, history, `${interval}: relay bars equal history bars`);
      relay.close();
    }
  } finally { await app.close(); }
});
