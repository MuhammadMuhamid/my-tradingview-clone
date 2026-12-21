/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * RESBT-04: OANDA metals stop early, or all day, on U.S. market holidays, and
 * a backtest across one must complete without inventing a bar, while any
 * other long hole is still refused.
 *
 * Every hole here is one OANDA's own XAU_USD 1h bars show (read-only practice
 * reads, C/EVIDENCE/resbt04/holes.md): the fixture's bars over each window are
 * exactly the observed opens (the metals week minus the hours listed below);
 * prices are synthetic. In New York time:
 *   Memorial Day   Mon 25 May 2026: last bar 14:00, next 18:00 (no 15:00, 16:00 bars).
 *   Good Friday    Fri 3 Apr 2026: last bar Thu 16:00, next Sun 18:00 (Thu 18:00 to Fri 16:00 gone).
 *   Independence   Fri 3 Jul 2026 (4 July is a Saturday): last bar 12:00, next Sun 18:00.
 *   Christmas      Wed 24 Dec 2025: last bar 13:00, next Thu 25 Dec 18:00.
 * Summer dates are EDT (UTC − 4); December is EST (UTC − 5).
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { executeBacktest } from "../src/engine/backtester";
import { BacktestMarketError, forgetRememberedReads, metalsHolidayClosure, readSpotFeed, resolveSpotMarket, usMetalsHolidays,
  weeklySessionOpen } from "../src/engine/marketSource";
import { OANDA_METALS_SESSIONS } from "../src/market/officialTraditionalAdapters";
import { pineRoutesFor } from "../src/api/routes/pine";
import { checkBacktestMarket } from "../src/api/backtestMarket";
import { executePineCombination } from "../src/pine/searchCombination";
import { pool } from "../src/db/pool";
import { config } from "../src/config";
import { ADMIN_USER_ID } from "../src/repositories/users";
import { fxHttp, fxRegistry } from "./support/sessionMarkets";
import type { BacktestRow } from "../src/types/backtest";

const H = 3_600_000;
const XAU = "instrument:v1:OANDA:commodity:XAU:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const LATE = Date.parse("2026-12-01T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);
/** UTC hour opens [from, to) as a missing-bar predicate. */
const hours = (from: string, to: string) => (t: number) => t >= Date.parse(from) && t < Date.parse(to);
const registry = (missing: (t: number) => boolean) => fxRegistry(fxHttp({ metals: true, now: LATE, missing }));

/** OANDA XAU_USD 1h, Memorial Day 2026: no 19:00Z or 20:00Z bar (15:00, 16:00 EDT); 21:00Z is the daily break. */
const MEMORIAL = hours("2026-05-25T19:00:00Z", "2026-05-25T21:00:00Z");
const GOOD_FRIDAY = hours("2026-04-02T22:00:00Z", "2026-04-03T21:00:00Z");
const JULY_3 = hours("2026-07-03T17:00:00Z", "2026-07-03T21:00:00Z");
const CHRISTMAS = hours("2025-12-24T19:00:00Z", "2025-12-25T22:00:00Z");

async function feed(symbol: string, missing: (t: number) => boolean, startIso: string, endIso: string) {
  forgetRememberedReads();
  const reg = registry(missing);
  const market = await resolveSpotMarket(reg, symbol);
  return readSpotFeed(reg, market, { interval: "1h", fromMs: Date.parse(startIso), startMs: Date.parse(startIso),
    endMs: Date.parse(endIso), nowMs: LATE });
}
const refusedNotHoliday = (from: string, to: string) => (e: Error) => e instanceof BacktestMarketError
  && e.message.includes(`no bar from ${from} UTC to ${to} UTC, and the market was open then (OANDA metals trade`)
  && /missing hours are taken as closed only on a U\.S\. market holiday, when OANDA metals close early or all day\./.test(e.message);

test("the holiday calendar: computed dates match the holidays OANDA's metals bars show (2025, 2026)", () => {
  const list = (y: number) => [...usMetalsHolidays(y)].map(([d, h]) => `${d} ${h.name}${h.closedAllDay ? " (closed)" : ""}`).sort();
  assert.deepEqual(list(2026), [
    "2026-01-01 New Year's Day (closed)", "2026-01-19 MLK Day", "2026-02-16 Presidents' Day", "2026-04-03 Good Friday (closed)",
    "2026-05-25 Memorial Day", "2026-06-19 Juneteenth", "2026-07-03 Independence Day", "2026-09-07 Labor Day",
    "2026-11-26 Thanksgiving", "2026-11-27 the day after Thanksgiving", "2026-12-24 Christmas Eve", "2026-12-25 Christmas Day (closed)"]);
  const y2025 = usMetalsHolidays(2025);
  assert.equal(y2025.get("2025-04-18")?.name, "Good Friday");
  assert.equal(y2025.get("2025-07-04")?.name, "Independence Day");
  assert.equal(y2025.get("2025-11-28")?.name, "the day after Thanksgiving");
  // 2027: Christmas on a Saturday is observed Friday 24 December (closed all day); 1 January 2022 (a Saturday) has none.
  assert.deepEqual(usMetalsHolidays(2027).get("2027-12-24"), { name: "Christmas Day", closedAllDay: true });
  assert.equal([...usMetalsHolidays(2022).values()].some((h) => h.name === "New Year's Day"), false);
});

test("Memorial Day 2026: OANDA's early close (no bar 15:00–18:00 New York) is packed as a closure, not refused", async () => {
  const out = await feed(XAU, MEMORIAL, "2026-05-21T00:00:00Z", "2026-05-29T00:00:00Z");
  assert.ok(!out.candles.some((c) => MEMORIAL(c.openTime)), "no bar invented in the early close");
  assert.ok(out.candles.some((c) => c.openTime === Date.parse("2026-05-25T18:00:00Z")), "14:00 EDT bar kept");
  assert.ok(out.candles.some((c) => c.openTime === Date.parse("2026-05-25T22:00:00Z")), "18:00 EDT reopen bar kept");
  assert.deepEqual(out.source.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2026-05-25T19:00", "2026-05-25T22:00"]]);
  assert.equal(out.source.closedDays![0]!.reason, "No 1h bar for 2 hours of OANDA's metals week on Memorial Day (25 May 2026): "
    + "OANDA metals close early or all day on U.S. market holidays, so these hours were taken as closed and the bars either "
    + "side packed together. No bar was invented.");
  assert.equal(out.source.noTradeBars, undefined);
});

test("the same two-hour hole on an ordinary Monday (18 May 2026) is still refused", async () => {
  await assert.rejects(feed(XAU, hours("2026-05-18T19:00:00Z", "2026-05-18T21:00:00Z"), "2026-05-14T00:00:00Z", "2026-05-22T00:00:00Z"),
    refusedNotHoliday("2026-05-18T19:00", "2026-05-18T22:00"));
});

test("a Memorial Day hole that runs past the 18:00 reopen, or starts before the early close, is refused", async () => {
  // The 18:00 EDT reopen bar (22:00Z) missing too: the hole reaches into Tuesday's trading day.
  await assert.rejects(feed(XAU, (t) => MEMORIAL(t) || t === Date.parse("2026-05-25T22:00:00Z"), "2026-05-21T00:00:00Z", "2026-05-29T00:00:00Z"),
    refusedNotHoliday("2026-05-25T19:00", "2026-05-25T23:00"));
  // The whole holiday session gone (Sunday 18:00 to Monday 17:00): metals trade until about 14:30 that day.
  await assert.rejects(feed(XAU, hours("2026-05-24T22:00:00Z", "2026-05-25T21:00:00Z"), "2026-05-21T00:00:00Z", "2026-05-29T00:00:00Z"),
    refusedNotHoliday("2026-05-22T21:00", "2026-05-25T22:00"));
});

test("Good Friday 2026: OANDA's whole-day closure (Thursday 17:00 to Sunday 18:00) is packed; a week later it is refused", async () => {
  const out = await feed(XAU, GOOD_FRIDAY, "2026-03-30T00:00:00Z", "2026-04-08T00:00:00Z");
  assert.deepEqual(out.source.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2026-04-02T21:00", "2026-04-05T22:00"]]);
  assert.match(out.source.closedDays![0]!.reason, /^No 1h bar for 23 hours of OANDA's metals week on Good Friday \(3 April 2026\)/);
  await assert.rejects(feed(XAU, hours("2026-04-09T22:00:00Z", "2026-04-10T21:00:00Z"), "2026-04-06T00:00:00Z", "2026-04-15T00:00:00Z"),
    refusedNotHoliday("2026-04-09T21:00", "2026-04-12T22:00"));
});

test("Independence Day observed Friday 3 July 2026 (13:00 close) and Christmas Eve/Day 2025 are packed with their names", async () => {
  const july = await feed(XAU, JULY_3, "2026-06-29T00:00:00Z", "2026-07-08T00:00:00Z");
  assert.deepEqual(july.source.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2026-07-03T17:00", "2026-07-05T22:00"]]);
  assert.match(july.source.closedDays![0]!.reason, /on Independence Day \(3 July 2026\)/);
  const xmas = await feed(XAU, CHRISTMAS, "2025-12-22T00:00:00Z", "2025-12-27T00:00:00Z");
  assert.deepEqual(xmas.source.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2025-12-24T19:00", "2025-12-25T23:00"]]);
  assert.match(xmas.source.closedDays![0]!.reason,
    /^No 1h bar for 26 hours of OANDA's metals week on Christmas Eve \(24 December 2025\) and Christmas Day \(25 December 2025\)/);
});

test("FX is unchanged: EUR/USD has no holiday early close, so a two-hour Memorial Day hole is still refused", async () => {
  await assert.rejects(feed(EURUSD, MEMORIAL, "2026-05-21T00:00:00Z", "2026-05-29T00:00:00Z"),
    (e: Error) => e instanceof BacktestMarketError && /taken as closed only on 25 December or 1 January/.test(e.message));
});

function strategyOnlyDatabase(t: TestContext): void {
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM strategies WHERE id/.test(sql)) {
      return { rows: [{ id: 7, key: "msb_st", name: "msb_st", description: null, pine_source: null }] };
    }
    throw new Error(`the canonical path reached the database: ${sql.slice(0, 60)}`);
  });
  t.after(() => { t.mock.restoreAll(); forgetRememberedReads(); });
}

test("a native gold 1h backtest across Memorial Day completes and records the closure", async (t) => {
  strategyOnlyDatabase(t);
  forgetRememberedReads();
  const row = {
    id: "00000000-0000-4000-8000-000000000019", strategyId: 7, configId: null, symbol: XAU, timeframe: "1h",
    startTime: "2026-05-04T00:00:00.000Z", endTime: "2026-06-12T00:00:00.000Z",
    params: { qty_cash: 10_000 }, initialCapital: 100_000, commissionPct: 0, slippageTicks: 0, holdoutFraction: null,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null,
  } as unknown as BacktestRow;
  const out = await executeBacktest(row, () => {}, { registry: registry(MEMORIAL), nowMs: LATE });
  const chart = (out.provenance as any).dataSource.feeds.find((f: any) => f.interval === "1h");
  assert.deepEqual(chart.closedDays.map((d: any) => [iso(d.fromMs), iso(d.toMs)]), [["2026-05-25T19:00", "2026-05-25T22:00"]]);
  assert.match(chart.closedDays[0].reason, /Memorial Day \(25 May 2026\)/);
});

test("a Pine strategy on gold 1h across Memorial Day runs and returns the closure", async (t) => {
  t.mock.method(pool, "query", async () => { throw new Error("reached the Binance store"); });
  const previous = config.authEnabled;
  config.authEnabled = true;
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => { req.user = { id: ADMIN_USER_ID, role: "admin", sessionVersion: 1 }; });
  await app.register(pineRoutesFor(registry(MEMORIAL)));
  t.after(async () => { config.authEnabled = previous; await app.close(); t.mock.restoreAll(); forgetRememberedReads(); });
  forgetRememberedReads();
  const source = `//@version=5\nstrategy("g")\nf = ta.sma(close, 5)\ns = ta.sma(close, 20)\n`
    + `if ta.crossover(f, s)\n    strategy.entry("L", strategy.long)\nif ta.crossunder(f, s)\n    strategy.close("L")`;
  const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source, symbol: XAU, timeframe: "1h",
    startTime: "2026-05-18T00:00:00.000Z", endTime: "2026-06-01T00:00:00.000Z", initialCapital: 100_000, qtyCash: 10_000,
    slippageTicks: 0 } });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { ok: boolean; market: { closedDays?: { fromMs: number; toMs: number; reason: string }[] } };
  assert.equal(body.ok, true, res.body);
  assert.deepEqual(body.market.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2026-05-25T19:00", "2026-05-25T22:00"]]);
  assert.match(body.market.closedDays![0]!.reason, /Memorial Day/);
});

test("a Pine parameter search on gold 1h: the route's market check gives a spot market, and a combination across Memorial Day runs", async (t) => {
  const reg = registry(MEMORIAL);
  const check = await checkBacktestMarket(reg, { symbol: XAU, timeframe: "1h", startMs: Date.parse("2026-05-18T00:00:00Z"),
    commissionPct: undefined, binanceDefault: 0.1, feeds: [], nowMs: LATE });
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.ok((check as { spot: unknown }).spot, "a spot market, so the search route does not refuse it as not canonical");
  const source = `//@version=5\nstrategy("g")\nfast = input.int(5, "Fast")\nslow = input.int(20, "Slow")\n`
    + `f = ta.sma(close, fast)\ns = ta.sma(close, slow)\nif ta.crossover(f, s)\n    strategy.entry("L", strategy.long)\n`
    + `if ta.crossunder(f, s)\n    strategy.close("L")`;
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM optimization_runs WHERE id/.test(sql)) {
      return { rows: [{ pine_source: source, pine_settings: { qtyCash: 1000 }, pine_script_id: "s", pine_revision: "1", pine_name: "g" }] };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  });
  t.after(() => { t.mock.restoreAll(); forgetRememberedReads(); });
  forgetRememberedReads();
  const row = {
    id: "00000000-0000-4000-8000-000000000029", strategyId: null, configId: null, symbol: XAU, timeframe: "1h",
    startTime: "2026-05-18T00:00:00.000Z", endTime: "2026-06-01T00:00:00.000Z", params: { fast: 10, slow: 30 },
    initialCapital: 100_000, commissionPct: 0, slippageTicks: 0, holdoutFraction: null, status: "running", error: null,
    metrics: null, equityCurve: null, engineFingerprint: null, resultProvenance: null, segments: null,
    optimizationRunId: "00000000-0000-4000-8000-0000000000aa", pineRevision: 1,
  } as unknown as BacktestRow;
  const out = await executePineCombination(row, () => {}, { registry: reg, nowMs: LATE });
  const chart = (out.provenance as any).dataSource.feeds[0];
  assert.deepEqual(chart.closedDays.map((d: any) => [iso(d.fromMs), iso(d.toMs)]), [["2026-05-25T19:00", "2026-05-25T22:00"]]);
  assert.equal((out.provenance as any).sessionMode, "oanda_metals_week");
});

// REVIEW-RESBT-04 F1/F2/F4: the rule itself, on the metals week's own open hours.
const metalsOpen = weeklySessionOpen({ kind: "calendar", timezone: "America/New_York", calendarId: "OANDA_METALS_WEEK",
  supports24x7: false, weeklySessions: OANDA_METALS_SESSIONS });
/** New York wall clock → UTC ms. */
function ny(date: string, hhmm: string): number {
  for (const hoursBehind of [4, 5]) {
    const ms = Date.parse(`${date}T${hhmm}:00Z`) + hoursBehind * H;
    const back = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(ms)).replace(", ", "T");
    if (back === `${date}T${hhmm}`) return ms;
  }
  throw new Error(`no such New York time ${date} ${hhmm}`);
}
const closure = (from: [string, string], to: [string, string]) => metalsHolidayClosure(ny(...from), ny(...to), metalsOpen);

test("a hole inside a holiday that does not last to the 17:00 close is an outage, not a closure (F1)", () => {
  assert.equal(closure(["2025-01-20", "13:00"], ["2025-01-20", "18:00"]), "MLK Day (20 January 2025)");
  assert.equal(closure(["2025-01-20", "14:00"], ["2025-01-20", "16:00"]), null, "bars back at 16:00 on MLK Day");
  assert.equal(closure(["2025-04-17", "17:00"], ["2025-04-20", "18:00"]), "Good Friday (18 April 2025)");
  assert.equal(closure(["2025-04-17", "17:00"], ["2025-04-18", "10:00"]), null, "bars back Good Friday morning");
  assert.equal(closure(["2025-04-18", "09:00"], ["2025-04-20", "18:00"]), null, "bars stop mid-morning on Good Friday");
  assert.equal(closure(["2025-04-17", "15:00"], ["2025-04-20", "18:00"]), null, "starts before Thursday's close");
});

test("Juneteenth is a metals holiday from 2022 only (F2)", () => {
  assert.equal(closure(["2021-06-18", "13:00"], ["2021-06-20", "18:00"]), null);
  assert.equal(closure(["2020-06-19", "13:00"], ["2020-06-21", "18:00"]), null);
  assert.equal(usMetalsHolidays(2021).has("2021-06-18"), false);
  assert.equal(usMetalsHolidays(2022).get("2022-06-20")?.name, "Juneteenth");
  assert.equal(closure(["2026-06-19", "13:00"], ["2026-06-21", "18:00"]), "Juneteenth (19 June 2026)");
});

test("the calendar 2020–2030: Good Friday by the computus and weekend shifts (F4)", () => {
  const goodFriday: Record<number, string> = { 2020: "04-10", 2021: "04-02", 2022: "04-15", 2023: "04-07",
    2024: "03-29", 2025: "04-18", 2026: "04-03", 2027: "03-26", 2028: "04-14", 2029: "03-30", 2030: "04-19" };
  for (const [year, day] of Object.entries(goodFriday)) {
    assert.deepEqual(usMetalsHolidays(Number(year)).get(`${year}-${day}`), { name: "Good Friday", closedAllDay: true }, year);
  }
  // Christmas on a Saturday is closed the Friday before; on a Sunday, the Monday after.
  assert.equal(usMetalsHolidays(2021).get("2021-12-24")?.name, "Christmas Day");
  assert.equal(usMetalsHolidays(2022).get("2022-12-26")?.name, "Christmas Day");
  assert.equal(closure(["2022-12-25", "18:00"], ["2022-12-26", "18:00"]), "Christmas Day (26 December 2022)");
  // 1 January on a Sunday moves to Monday; on a Saturday there is no holiday.
  assert.equal(usMetalsHolidays(2023).get("2023-01-02")?.name, "New Year's Day");
  assert.equal([...usMetalsHolidays(2022).values()].some((h) => h.name === "New Year's Day"), false);
  // 4 July on a Saturday (2020) early-closes Friday 3 July; on a Sunday (2027), Monday 5 July.
  assert.equal(usMetalsHolidays(2020).get("2020-07-03")?.name, "Independence Day");
  assert.equal(usMetalsHolidays(2027).get("2027-07-05")?.name, "Independence Day");
  // An ordinary 3 July (2025, a Thursday) is no holiday.
  assert.equal(closure(["2025-07-03", "13:00"], ["2025-07-03", "18:00"]), null);
  // Thanksgiving is the fourth Thursday, across the November DST change.
  assert.equal(closure(["2026-11-26", "13:00"], ["2026-11-26", "18:00"]), "Thanksgiving (26 November 2026)");
  assert.equal(closure(["2030-11-28", "13:00"], ["2030-11-28", "18:00"]), "Thanksgiving (28 November 2030)");
});

test("the catalog's missing-bar note names metals holidays only for metals (F5)", async () => {
  const { candleCompleteness, HOLIDAY_LIMITATION, METALS_HOLIDAY_LIMITATION } = await import("../src/api/routes/marketCatalog");
  const week = (calendarId: string) => ({ kind: "calendar" as const, timezone: "America/New_York", calendarId,
    supports24x7: false as const, weeklySessions: OANDA_METALS_SESSIONS });
  // A Monday with one 1h bar missing (Memorial Day 2026, 19:00Z).
  const start = Date.parse("2026-05-25T17:00:00Z");
  const rows = [17, 18, 20].map((h) => ({ openTime: Date.parse(`2026-05-25T${h}:00:00Z`) })) as never;
  const end = Date.parse("2026-05-25T20:00:00Z");
  assert.equal(candleCompleteness(rows, start, end, H, false, undefined, week("OANDA_METALS_WEEK"), LATE).limitation,
    METALS_HOLIDAY_LIMITATION);
  assert.equal(candleCompleteness(rows, start, end, H, false, undefined, week("OANDA_FX_WEEK"), LATE).limitation,
    HOLIDAY_LIMITATION);
  assert.match(HOLIDAY_LIMITATION, /25 December or 1 January/);
  assert.doesNotMatch(HOLIDAY_LIMITATION, /metal/i);
});
