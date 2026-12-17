/**
 * OWNER17 CH-02: calendar candles (`1W`, `1M`, `3M`, `12M`) on the server.
 *
 * Owner decision 2026-12-17: weekly/monthly/quarterly/yearly bars are built
 * from the provider's real `1d` bars by the market's own calendar
 * (`data/resolution.ts`), served by the existing candles route, and refused in
 * words where they cannot be built. The arithmetic itself is pinned in
 * `frontend/tests/calendarResolution.test.ts` (the module is byte-identical).
 *
 * Nothing here reaches a network: the provider is a fixture adapter.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {
  calendarConventionFor, marketCatalogRoutesFor, providerResolutionPlan,
} from "../src/api/routes/marketCatalog";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS,
  type OfficialSpotDefinition, type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { fromCompact, toCompact, type CompactCandles } from "../src/data/candleWire";
import { resolveWindow } from "../src/data/resolvedCandles";
import { calendarRefusal, parseResolution } from "../src/data/resolution";
import type { CanonicalInstrument } from "../src/market/model";
import { INTERVAL_MS, isInterval, type Candle, type Interval } from "../src/types/market";

const DAY = INTERVAL_MS["1d"];
const T = Date.UTC(2026, 11, 17, 12, 0, 0); // Thursday 17 December 2026
const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;
const listing = { symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 };
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const iso = (ms: number) => new Date(ms).toISOString();

type Fetch = { interval: Interval; startMs: number; endMs: number };

/** Every UTC day in the window, priced by its day number so folds are checkable. */
function dailyDeps(fetches: Fetch[]): OfficialSpotDependencies {
  return {
    list: async () => [listing],
    candles: async (_symbol, interval, startMs, endMs) => {
      fetches.push({ interval, startMs, endMs });
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let t = Math.ceil(startMs / step) * step; t <= endMs; t += step) {
        const n = t / DAY;
        rows.push({ symbol: listing.symbol, interval, openTime: t, closeTime: t + step - 1,
          open: n, high: n + 0.5, low: n - 0.5, close: n + 0.25, volume: 1 });
      }
      return rows;
    },
    tickers: async () => [],
  };
}

async function serve(t: TestContext, definition: OfficialSpotDefinition, deps: OfficialSpotDependencies) {
  const registry = new ProviderRegistry();
  registry.register(createOfficialSpotAdapter(definition, deps));
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  await app.register(marketCatalogRoutesFor(registry, { now: () => T }));
  t.after(() => app.close());
  return app;
}

test("a weekly chart is ISO weeks of the provider's own daily bars, read from the period's Monday", async (t) => {
  const fetches: Fetch[] = [];
  const app = await serve(t, coinbase, dailyDeps(fetches));
  const from = Date.UTC(2026, 10, 4, 12); // Wednesday 4 November
  const res = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}` +
    `?interval=1W&from=${from}&to=${T}&format=compact&limit=100` });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as CompactCandles & { completeness: { complete: boolean; missingBars: number } };
  assert.ok(fetches.every((f) => f.interval === "1d"), "built from daily bars, never a venue weekly kline");
  assert.ok(fetches.some((f) => f.startMs <= Date.UTC(2026, 10, 2)), "the read opens on Monday 2 November");
  const bars = fromCompact(body);
  assert.deepEqual(bars.map((b) => new Date(b.openTime).getUTCDay()), bars.map(() => 1), "every bar opens on a Monday");
  assert.equal(iso(bars[0]!.openTime), "2026-11-02T00:00:00.000Z");
  assert.equal(iso(bars[bars.length - 1]!.openTime), "2026-12-14T00:00:00.000Z", "the forming week is served");
  const first = bars[0]!;
  const monday = Date.UTC(2026, 10, 2) / DAY;
  assert.deepEqual([first.open, first.high, first.low, first.close, first.volume],
    [monday, monday + 6.5, monday - 0.5, monday + 6.25, 7]);
  assert.equal(iso(first.closeTime), "2026-11-08T23:59:59.999Z", "the close is carried, not derived from a step");
  assert.equal(body.completeness.missingBars, 0);
});

test("a monthly read across months of different length keeps the calendar's closes", async (t) => {
  const app = await serve(t, coinbase, dailyDeps([]));
  const res = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}` +
    `?interval=1M&from=${Date.UTC(2026, 0, 15)}&to=${T}&format=compact&limit=100` });
  assert.equal(res.statusCode, 200, res.body);
  const bars = fromCompact(res.json() as CompactCandles);
  assert.equal(iso(bars[0]!.openTime), "2026-01-01T00:00:00.000Z");
  assert.equal(iso(bars[1]!.closeTime), "2026-02-28T23:59:59.999Z", "February is 28 days, not 31");
  assert.equal(bars.length, 12);
});

test("a provider with no daily bars refuses calendar bars in words", async (t) => {
  const noDaily = { ...coinbase, resolutions: ["1m", "5m"] as Interval[] };
  const app = await serve(t, noDaily, dailyDeps([]));
  const res = await app.inject({ url: `/api/market/v1/candles/${encodeURIComponent(COINBASE)}?interval=1W` });
  assert.equal(res.statusCode, 422);
  assert.match(res.json().error, /publishes no daily bars, so 1W bars cannot be built/);
});

test("which calendar a market's daily bars belong to: found, not invented", () => {
  const base = { identity: {}, listing: {} } as unknown as CanonicalInstrument;
  const continuous = { ...base, sessions: { kind: "continuous", timezone: "UTC", calendarId: "24x7", supports24x7: true } } as CanonicalInstrument;
  assert.deepEqual(calendarConventionFor(continuous), { timeZone: "UTC", dayStartMinutes: 0 });
  const week = (calendarId: string, timezone = "America/New_York") => ({ kind: "calendar", timezone, calendarId,
    supports24x7: false, weeklySessions: [] });
  const stock = { ...base, sessions: week("US_EQUITIES"), equity: {} } as unknown as CanonicalInstrument;
  assert.deepEqual(calendarConventionFor(stock), { timeZone: "America/New_York", dayStartMinutes: 0 });
  for (const id of ["OANDA_FX_WEEK", "OANDA_METALS_WEEK"]) {
    assert.deepEqual(calendarConventionFor({ ...base, sessions: week(id) } as unknown as CanonicalInstrument),
      { timeZone: "America/New_York", dayStartMinutes: -420 }, `${id}: OANDA's 17:00 New York day`);
  }
  assert.equal(calendarConventionFor({ ...base, sessions: week("CME_GLOBEX", "America/Chicago") } as unknown as CanonicalInstrument),
    null, "no daily-bar convention is declared for CME Globex, so none is guessed");
});

test("plans, wire and the Binance store: calendar is a chart family, never a stored Interval", () => {
  assert.equal(providerResolutionPlan("1W", ["1m", "1h", "1d"])?.source, "1d");
  assert.equal(providerResolutionPlan("3M", ["1m", "1h"]), null);
  for (const id of ["1W", "1M", "3M", "12M"]) assert.equal(isInterval(id), false, `${id} is not a stored interval`);
  // Backtests, Optimize, alerts and automations refuse it in words (their routes use this).
  assert.match(calendarRefusal("1W", "backtests")!, /^Backtests cannot run on 1W \(1 week\) bars: .*pick 1D or shorter$/);
  assert.equal(calendarRefusal("1d", "backtests"), null);

  const plan = parseResolution("1W")!;
  const days: Candle[] = [];
  for (let d = Date.UTC(2026, 11, 2); d <= Date.UTC(2026, 11, 16); d += DAY) {
    days.push({ symbol: "BTCUSDT", interval: "1d", openTime: d, closeTime: d + DAY - 1,
      open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 });
  }
  const weeks = resolveWindow(days, plan, undefined, T);
  assert.equal(iso(weeks[0]!.openTime), "2026-12-07T00:00:00.000Z",
    "the store read began on a Wednesday, so that partial week is dropped, not drawn");
  assert.deepEqual(weeks.map((w) => w.complete), [true, false]);
  const wire = toCompact(weeks, "BTCUSDT", "1W");
  assert.deepEqual(wire.closeTimes, weeks.map((w) => w.closeTime));
  assert.equal(toCompact(weeks, "BTCUSDT", "1d").closeTimes, undefined, "fixed intervals keep the derived close");
});
