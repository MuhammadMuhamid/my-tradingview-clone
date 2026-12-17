/**
 * OWNER17 CH-01: which stock series the chart, its Pine indicators and a
 * result page read — raw or split-adjusted — and that the choice reaches the
 * provider adapter end to end.
 *
 * FIXTURE EVIDENCE ONLY. The bars and the corporate action below are
 * synthetic: a ~4× step in raw daily closes at 2020-08-31 with a 4:1 split
 * dated that day. That shape is CONSISTENT WITH Apple's August 2020 4-for-1
 * split, but nothing here reads the real provider, so these tests prove the
 * mechanism (a split the provider reports is replayed onto raw bars; one it
 * does not report is not invented), not what Alpaca serves for AAPL.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createAlpacaUsEquityAdapter, type AlpacaEquityDependencies, type NormalizedAlpacaAsset } from "../src/market/alpacaEquitiesAdapter";
import { ProviderRegistry } from "../src/market/registry";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import { pineRoutesFor } from "../src/api/routes/pine";
import { chartAdjustmentAnchor } from "../src/market/usEquities";
import { newYorkInstant } from "../src/market/liveRelay";
import { pool } from "../src/db/pool";
import { config } from "../src/config";
import { ADMIN_USER_ID } from "../src/repositories/users";
import type { EquityCorporateAction, MarketCalendarDay } from "../src/market/provider";
import { INTERVAL_MS, type Candle } from "../src/types/market";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const SPLIT_DATE = "2020-08-31";
const DAY = INTERVAL_MS["1d"];

/** Weekdays 2020-07-01 → 2020-10-30, Independence Day (observed 3 Jul) and Labor Day closed. */
function calendar(): MarketCalendarDay[] {
  const out: MarketCalendarDay[] = [];
  for (let t = Date.UTC(2020, 6, 1); t <= Date.UTC(2020, 9, 30); t += DAY) {
    const date = new Date(t).toISOString().slice(0, 10);
    const weekday = new Date(t).getUTCDay();
    if (weekday === 0 || weekday === 6 || date === "2020-07-03" || date === "2020-09-07") continue;
    out.push({ date, open: new Date(newYorkInstant(date, 9) + 30 * 60_000).toISOString(),
      close: new Date(newYorkInstant(date, 16)).toISOString() });
  }
  return out;
}

/** A slow drift around $500 before the split date and around $125 on and after it: raw, unadjusted. */
function rawClose(date: string, index: number): number {
  const drift = 1 + 0.002 * index;
  return date < SPLIT_DATE ? 500 * drift : 125 * drift;
}

/** A synthetic cash dividend after the split (review M1). */
const DIVIDEND_DATE = "2020-09-21";

function deps(options: { reportsSplit: boolean; reportsDividend?: boolean; ignoresDateFilter?: boolean }): AlpacaEquityDependencies {
  const days = calendar();
  const assets: NormalizedAlpacaAsset[] = [{ symbol: "AAPL", name: "Apple", exchange: "NASDAQ",
    securityType: "stock", classificationSource: "fixture", status: "active", tradable: true, fractionable: true }];
  const actions: EquityCorporateAction[] = options.reportsSplit ? [{ id: "fixture-split-2020-08-31",
    canonicalInstrumentId: AAPL, providerSymbol: "AAPL", type: "split", exDate: SPLIT_DATE,
    processDate: SPLIT_DATE, dataQuality: "complete", splitRatio: 4 }] : [];
  if (options.reportsDividend) actions.push({ id: "fixture-dividend-2020-09-21", canonicalInstrumentId: AAPL,
    providerSymbol: "AAPL", type: "dividend", exDate: DIVIDEND_DATE, processDate: DIVIDEND_DATE,
    dataQuality: "complete", cashAmount: 0.5, currency: "USD" });
  return {
    list: async () => assets,
    calendar: async (startDate, endDate) => days.filter((d) => d.date >= startDate && d.date <= endDate),
    corporateActions: async (_symbol, _id, startDate, endDate) => options.ignoresDateFilter ? actions
      : actions.filter((a) => a.exDate >= startDate && a.exDate <= endDate),
    tickers: async () => [],
    bars: async (symbol, interval, startMs, endMs) => {
      assert.equal(interval, "1d", "this fixture serves daily bars only");
      const rows: Candle[] = [];
      days.forEach((day, index) => {
        const t = newYorkInstant(day.date, 0);
        if (t < startMs || t > endMs) return;
        const c = rawClose(day.date, index);
        rows.push({ symbol, interval, openTime: t, closeTime: t + DAY - 1, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 });
      });
      return rows;
    },
  };
}

function registry(options: { reportsSplit: boolean; reportsDividend?: boolean; ignoresDateFilter?: boolean } = { reportsSplit: true }): ProviderRegistry {
  const value = new ProviderRegistry();
  value.register(createAlpacaUsEquityAdapter(deps(options), {
    id: "alpaca-us-equities-fixture", access: { mode: "public", proof: "official_contract" },
  }));
  return value;
}

const FROM = Date.parse("2020-08-03T00:00:00Z");
const TO = Date.parse("2020-09-30T00:00:00Z");
/** Close on the last trading day before the split date, and on the split date. */
const closesAround = (bars: number[][]): { before: number; after: number } => {
  const exMs = newYorkInstant(SPLIT_DATE, 0);
  const before = bars.filter((b) => b[0]! < exMs).at(-1)!;
  const after = bars.find((b) => b[0]! >= exMs)!;
  return { before: before[4]!, after: after[4]! };
};

async function candles(reg: ProviderRegistry, query: string) {
  const app = Fastify(); await app.register(marketCatalogRoutesFor(reg)); await app.ready();
  try {
    return await app.inject({ method: "GET", url: `/api/market/v1/candles/${encodeURIComponent(AAPL)}?interval=1d&format=compact&session=regular&${query}` });
  } finally { await app.close(); }
}

test("raw is the provider's own prices: a ~4x step at the split date stays in the series", async () => {
  const res = await candles(registry(), `from=${FROM}&to=${TO}&adjustment=raw`);
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  const { before, after } = closesAround(body.bars);
  assert.ok(before / after > 3.5, `raw step ${before} → ${after}`);
  assert.equal(body.marketData.adjustmentMode, "raw");
  assert.equal(body.marketData.executionCompatible, true);
  assert.deepEqual(body.marketData.corporateActionIds, []);
  assert.equal(body.marketData.adjustedThrough, undefined, "raw bars are not anchored to anything");
  assert.equal(body.marketData.feed.id, "iex");
});

test("split-adjusted replays the reported split onto raw bars: no step, names the action and its anchor", async () => {
  const res = await candles(registry(), `from=${FROM}&to=${TO}&adjustment=split`);
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  const { before, after } = closesAround(body.bars);
  assert.ok(Math.abs(before / after - 1) < 0.01, `adjusted ${before} → ${after}`);
  assert.equal(body.marketData.adjustmentMode, "split");
  assert.equal(body.marketData.executionCompatible, false, "an adjusted series is never execution prices");
  assert.deepEqual(body.marketData.corporateActionIds, ["fixture-split-2020-08-31"]);
  assert.equal(body.marketData.adjustedThrough, chartAdjustmentAnchor());
});

test("a split the provider does not report is not invented: split mode then draws the raw step", async () => {
  const res = await candles(registry({ reportsSplit: false }), `from=${FROM}&to=${TO}&adjustment=split`);
  assert.equal(res.statusCode, 200, res.body);
  const { before, after } = closesAround(res.json().bars);
  assert.ok(before / after > 3.5, "without a corporate action the discontinuity is left as the provider served it");
  assert.deepEqual(res.json().marketData.corporateActionIds, []);
});

test("a chart window that ends before the split is anchored at today, so it agrees with the window that crosses it", async () => {
  const early = Date.parse("2020-08-20T00:00:00Z");
  const chart = await candles(registry(), `from=${FROM}&to=${early}&adjustment=split`);
  assert.equal(chart.statusCode, 200, chart.body);
  const crossing = await candles(registry(), `from=${FROM}&to=${TO}&adjustment=split`);
  const byOpen = new Map((crossing.json().bars as number[][]).map((b) => [b[0], b[4]]));
  for (const bar of chart.json().bars as number[][]) assert.equal(bar[4], byOpen.get(bar[0]!), "one scale across windows");
  assert.ok((chart.json().bars as number[][]).at(-1)![4]! < 200);
  // A result page reads the run's own window, as the engine does (`readSessionWindow`): no later split.
  const backtest = await candles(registry(), `from=${FROM}&to=${early}&adjustment=split&purpose=backtest`);
  assert.equal(backtest.statusCode, 200, backtest.body);
  assert.ok((backtest.json().bars as number[][]).at(-1)![4]! > 400, "window-anchored, like the backtest that produced it");
  assert.equal(backtest.json().marketData.adjustedThrough, "2020-08-20");
});

test("execution and alert purposes still refuse adjusted prices", async () => {
  const res = await candles(registry(), `from=${FROM}&to=${TO}&adjustment=split&purpose=execution`);
  assert.equal(res.statusCode, 422);
  assert.match(res.body, /execution prices must be raw/);
});

// ── Review M1: one scale across windows, in every mode that is served ──────

const BOTH = { reportsSplit: true, reportsDividend: true };

test("the same bar has the same value in two overlapping windows, in every adjustment mode", async () => {
  const a = `from=${FROM}&to=${TO}`;
  const b = `from=${Date.parse("2020-08-17T00:00:00Z")}&to=${Date.parse("2020-10-15T00:00:00Z")}`;
  for (const mode of ["raw", "split", "dividend", "all"] as const) {
    const first = await candles(registry(BOTH), `${a}&adjustment=${mode}`);
    const second = await candles(registry(BOTH), `${b}&adjustment=${mode}`);
    assert.equal(first.statusCode, 200, `${mode}: ${first.body}`);
    assert.equal(second.statusCode, 200, `${mode}: ${second.body}`);
    const byOpen = new Map((second.json().bars as number[][]).map((bar) => [bar[0], bar]));
    let shared = 0;
    for (const bar of first.json().bars as number[][]) {
      const other = byOpen.get(bar[0]);
      if (!other) continue;
      shared += 1;
      assert.deepEqual(bar.slice(1, 5), other.slice(1, 5), `${mode}: ${new Date(bar[0]!).toISOString()}`);
    }
    assert.ok(shared > 20, `${mode}: the windows overlap`);
  }
});

test("the dividend is priced from the close before its ex-date", async () => {
  const res = await candles(registry(BOTH), `from=${FROM}&to=${TO}&adjustment=dividend`);
  const raw = await candles(registry(BOTH), `from=${FROM}&to=${TO}&adjustment=raw`);
  const exMs = newYorkInstant(DIVIDEND_DATE, 0);
  const rawBefore = (raw.json().bars as number[][]).filter((bar) => bar[0]! < exMs).at(-1)!;
  const adjBefore = (res.json().bars as number[][]).filter((bar) => bar[0]! < exMs).at(-1)!;
  assert.ok(Math.abs(adjBefore[4]! - rawBefore[4]! * (rawBefore[4]! - 0.5) / rawBefore[4]!) < 1e-9);
  assert.deepEqual(res.json().marketData.corporateActionIds, ["fixture-dividend-2020-09-21"],
    "dividend mode applies dividends only");
});

test("a dividend-adjusted read that ends before a later dividend is refused in words; split-adjusted is still served", async () => {
  const early = Date.parse("2020-09-10T00:00:00Z");
  for (const mode of ["dividend", "all"] as const) {
    const res = await candles(registry(BOTH), `from=${FROM}&to=${early}&adjustment=${mode}`);
    assert.equal(res.statusCode, 422, `${mode}: ${res.body}`);
    assert.match(res.json().error, /need the close before the 2020-09-21 dividend, which is after this range/);
    assert.match(res.json().error, /Choose Raw or Split-adjusted/);
  }
  const split = await candles(registry(BOTH), `from=${FROM}&to=${early}&adjustment=split`);
  assert.equal(split.statusCode, 200, split.body);
  // A result page reads the run's own window, which never sees a later dividend: served.
  const backtest = await candles(registry(BOTH), `from=${FROM}&to=${early}&adjustment=all&purpose=backtest`);
  assert.equal(backtest.statusCode, 200, backtest.body);
});

test("recheck R2: an action whose ex-date is after the read's anchor is never applied, whatever the provider's date filter returns", async () => {
  const early = Date.parse("2020-09-10T00:00:00Z");
  const leaky = { reportsSplit: true, reportsDividend: true, ignoresDateFilter: true };
  // A backtest-anchored read ends before the dividend: served, and identical to a provider that filters by ex-date.
  const strict = await candles(registry(BOTH), `from=${FROM}&to=${early}&adjustment=all&purpose=backtest`);
  const loose = await candles(registry(leaky), `from=${FROM}&to=${early}&adjustment=all&purpose=backtest`);
  assert.equal(loose.statusCode, 200, loose.body);
  assert.ok((strict.json().bars as number[][]).length > 20, "the window has bars");
  assert.deepEqual(loose.json().bars, strict.json().bars);
  // A window ending before the split, anchored at its own end, is not split-adjusted by a later split.
  const preSplit = Date.parse("2020-08-20T00:00:00Z");
  const raw = await candles(registry(leaky), `from=${FROM}&to=${preSplit}&adjustment=raw&purpose=backtest`);
  const split = await candles(registry(leaky), `from=${FROM}&to=${preSplit}&adjustment=split&purpose=backtest`);
  assert.equal(split.statusCode, 200, split.body);
  assert.ok((raw.json().bars as number[][]).length > 5, "the window has bars");
  assert.ok((split.json().bars as number[][]).at(-1)![4]! > 400, "pre-split prices are not divided by a later split");
  assert.deepEqual(split.json().bars, raw.json().bars);
});

test("a refusal is not counted against the provider's health", async () => {
  const reg = registry(BOTH);
  for (let i = 0; i < 4; i += 1) {
    await candles(reg, `from=${FROM}&to=${Date.parse("2020-09-10T00:00:00Z")}&adjustment=dividend`);
  }
  const ok = await candles(reg, `from=${FROM}&to=${TO}&adjustment=raw`);
  assert.equal(ok.statusCode, 200, "the provider is still healthy after four refusals");
  assert.equal(reg.health("alpaca-us-equities-fixture").consecutiveFailures, 0);
});

// ── Pine indicators compute on the series the chart draws ──────────────────

async function pine(t: import("node:test").TestContext, input: Record<string, unknown>) {
  const { reg, ...payload } = input as Record<string, unknown> & { reg?: ProviderRegistry };
  t.mock.method(pool, "query", async () => { throw new Error("reached the Binance store"); });
  const previous = config.authEnabled;
  config.authEnabled = true;
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => { req.user = { id: ADMIN_USER_ID, role: "admin", sessionVersion: 1 }; });
  await app.register(pineRoutesFor(reg ?? registry()));
  t.after(async () => { config.authEnabled = previous; await app.close(); t.mock.restoreAll(); });
  return app.inject({ method: "POST", url: "/api/pine/run", payload: {
    source: '//@version=5\nindicator("c")\nplot(close, "c")', symbol: AAPL, timeframe: "1d",
    startTime: "2020-08-17T00:00:00.000Z", endTime: "2020-09-15T00:00:00.000Z", ...payload } });
}

const plotted = (body: { times: number[]; plots: { data: (number | null)[] }[] }) => {
  const exMs = newYorkInstant(SPLIT_DATE, 0);
  const at = body.times.findIndex((time) => (time < 1e12 ? time * 1000 : time) >= exMs);
  assert.ok(at > 0, "the run spans the split date");
  return { before: body.plots[0]!.data[at - 1]!, after: body.plots[0]!.data[at]! };
};

test("a Pine indicator on a stock reads the chart's adjustment and says which series it used", async (t) => {
  const res = await pine(t, { adjustment: "split" });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.ok, true, res.body);
  assert.deepEqual(body.series, { adjustment: "split", session: "regular", feed: "iex" });
  const { before, after } = plotted(body);
  assert.ok(Math.abs(before / after - 1) < 0.01, `split-adjusted close ${before} → ${after}`);
});

test("a Pine indicator without an adjustment stays on raw bars, as before, and says so", async (t) => {
  const res = await pine(t, {});
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.series.adjustment, "raw");
  const { before, after } = plotted(body);
  assert.ok(before / after > 3.5);
});

test("a Pine indicator on dividend-adjusted bars it cannot price is refused in words, not a 502", async (t) => {
  const res = await pine(t, { adjustment: "dividend", reg: registry(BOTH) });
  assert.equal(res.statusCode, 422, res.body);
  assert.equal(res.json().code, "market_semantics");
  assert.match(res.json().error, /need the close before the 2020-09-21 dividend/);
});

test("an unknown adjustment is refused before any read", async (t) => {
  const res = await pine(t, { adjustment: "smoothed" });
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /adjustment must be raw, split, dividend or all/);
});
