/**
 * OWNER17 CH-02: weekly, monthly, quarterly and yearly bars, built from real
 * daily bars by CALENDAR (owner decision 2026-12-17; `lib/resolution` header).
 *
 * The same module is the backend's `data/resolution.ts` byte for byte
 * (`tests/resolution.test.ts`), so these pin the server's fold as well.
 *
 * CH-03: the interval menu offers only what the instrument's provider can
 * serve (`lib/timeframes.resolutionOffered`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calendarPeriod, calendarWireFields, describeResolution, EVERY_DAY, foldBars, marketDateOf, parseResolution,
  partialCalendarBarNote, tradingDaysFromDates, UTC_CALENDAR, weekdayTradingDays,
  type CalendarConvention, type FoldableBar,
} from "../lib/resolution";
import { expandCompact } from "../lib/api";
import { chartMarketClosed } from "../lib/useMarketSession";
import { marketCalendarFor } from "../lib/instrument";
import {
  ALL_RESOLUTIONS_CAPABILITY, chipLabel, nativeOnlyNotice, parseCustomEntry, resolutionOffered,
  storedFallbackFor, storedIntervalFor,
} from "../lib/timeframes";
import { barsBehind, formingOpenTime, lastClosedOpenTime, tailGapBars } from "../lib/historyFreshness";

const DAY = 86_400_000;
const NEW_YORK: CalendarConvention = { timeZone: "America/New_York", dayStartMinutes: 0 };
/** OANDA's `D` bar for a date opens at 17:00 New York the evening before. */
const OANDA: CalendarConvention = { timeZone: "America/New_York", dayStartMinutes: -420 };
const iso = (ms: number) => new Date(ms).toISOString();

function day(openIso: string, o: number, h: number, l: number, c: number, v = 10): FoldableBar {
  const openTime = Date.parse(openIso);
  return { symbol: "X", interval: "1d", openTime, open: o, high: h, low: l, close: c, volume: v,
    closeTime: openTime + DAY - 1 };
}

const plan = (id: string) => {
  const found = parseResolution(id);
  assert.ok(found, `${id} must parse`);
  return found;
};

test("calendar ids: W/M uppercase, offered counts only, one spelling", () => {
  for (const id of ["1W", "2W", "1M", "2M", "3M", "4M", "6M", "12M"]) {
    assert.equal(plan(id).calendar, true, id);
    assert.equal(plan(id).source, "1d", `${id} is built from daily bars`);
  }
  for (const bad of ["1w", "3W", "5M", "13M", "01M", "1Y", "7d", "1q"]) {
    assert.equal(parseResolution(bad), null, `${bad} must be refused`);
  }
  assert.equal(parseResolution("1m")?.calendar, undefined, "1m is still a minute");
  assert.equal(describeResolution("1W"), "1 week");
  assert.equal(describeResolution("3M"), "3 months (quarter)");
  assert.equal(describeResolution("12M"), "12 months (year)");
  assert.equal(chipLabel("1W"), "W");
  assert.equal(chipLabel("3M"), "3M");
  assert.deepEqual(parseCustomEntry("2", "W"), { resolution: "2W" });
  assert.match((parseCustomEntry("3", "W") as { error: string }).error, /Weeks: 1 or 2/);
  assert.match((parseCustomEntry("5", "M") as { error: string }).error, /Months: 1, 2, 3, 4, 6, 12/);
});

test("a calendar fold refuses to guess the market's calendar", () => {
  assert.throws(() => foldBars([day("2026-01-05T00:00:00Z", 1, 1, 1, 1)], plan("1W")),
    /calendar convention/);
});

test("weeks start Monday (ISO) and cross the year boundary as one week (UTC crypto)", () => {
  // Mon 29 Dec 2025 … Sun 4 Jan 2026 is ONE ISO week; Mon 5 Jan opens the next.
  const bars = [
    day("2025-12-28T00:00:00Z", 9, 9, 9, 9, 1), // Sunday: the previous week
    day("2025-12-29T00:00:00Z", 10, 12, 9, 11, 2),
    day("2025-12-31T00:00:00Z", 11, 15, 10, 14, 3),
    day("2026-01-01T00:00:00Z", 14, 14, 8, 13, 4),
    day("2026-01-04T00:00:00Z", 13, 13, 12, 12, 5),
    day("2026-01-05T00:00:00Z", 12, 16, 12, 16, 6),
  ];
  const weeks = foldBars(bars, plan("1W"), { calendar: UTC_CALENDAR, asOfMs: Date.parse("2026-01-06T12:00:00Z") });
  assert.deepEqual(weeks.map((w) => iso(w.openTime)),
    ["2025-12-22T00:00:00.000Z", "2025-12-29T00:00:00.000Z", "2026-01-05T00:00:00.000Z"]);
  const span = weeks[1]!;
  assert.deepEqual([span.open, span.high, span.low, span.close, span.volume], [10, 15, 8, 12, 14],
    "first open, max high, min low, last close, summed volume");
  assert.equal(iso(span.closeTime), "2026-01-04T23:59:59.999Z");
  assert.equal(span.sourceBarCount, 4, "days that traded — nothing filled in");
  assert.equal(span.complete, true);
  assert.equal(weeks[2]!.complete, false, "the current week is still forming");
  // 2W counts weeks from Monday 1970-01-05.
  const twoWeeks = calendarPeriod(Date.parse("2026-01-07T00:00:00Z"), plan("2W"), UTC_CALENDAR);
  assert.equal((twoWeeks.openTime - Date.parse("1970-01-05T00:00:00Z")) % (14 * DAY), 0);
  assert.equal(twoWeeks.closeTime + 1 - twoWeeks.openTime, 14 * DAY);
});

test("a U.S. holiday week is the days that traded, on New York exchange dates", () => {
  // Thanksgiving 2026 is Thursday 26 November: no bar. Alpaca's daily bars
  // open at New York midnight (05:00Z in EST).
  const bars = [
    day("2026-11-23T05:00:00Z", 100, 104, 99, 103, 1_000),
    day("2026-11-24T05:00:00Z", 103, 106, 102, 105, 2_000),
    day("2026-11-25T05:00:00Z", 105, 105, 97, 98, 3_000),
    day("2026-11-27T05:00:00Z", 98, 101, 96, 100, 500),
  ];
  const [week, ...rest] = foldBars(bars, plan("1W"), { calendar: NEW_YORK, asOfMs: Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(rest.length, 0);
  assert.equal(iso(week!.openTime), "2026-11-23T05:00:00.000Z", "Monday, New York midnight");
  assert.equal(iso(week!.closeTime), "2026-11-30T04:59:59.999Z");
  assert.deepEqual([week!.open, week!.high, week!.low, week!.close, week!.volume], [100, 106, 96, 100, 6_500]);
  assert.equal(week!.sourceBarCount, 4);
  assert.equal(week!.complete, true, "a holiday week is complete with four days in it");
  assert.equal(week!.expectedSourceBarCount, undefined, "no fixed day count is claimed");
});

test("month, quarter and year boundaries: exchange time zone vs UTC crypto vs OANDA's 17:00 day", () => {
  const instant = Date.parse("2026-04-01T02:00:00Z"); // 31 March, 22:00 in New York
  assert.equal(iso(calendarPeriod(instant, plan("3M"), UTC_CALENDAR).openTime), "2026-04-01T00:00:00.000Z",
    "UTC: already the second quarter");
  assert.equal(iso(calendarPeriod(instant, plan("3M"), NEW_YORK).openTime), "2026-01-01T05:00:00.000Z",
    "New York: still the first quarter (EST on 1 January)");
  assert.equal(iso(calendarPeriod(instant, plan("1M"), NEW_YORK).closeTime), "2026-04-01T03:59:59.999Z",
    "March closes at New York midnight, EDT");
  // OANDA's bar opening 17:00 New York on 31 March trades on 1 April.
  // Review F3: the CONTENT starts at 17:00 New York the evening before; the
  // bar is LABELLED by its own trading period (New York midnight of the 1st).
  const oandaApril = Date.parse("2026-03-31T21:00:00Z");
  assert.equal(iso(calendarPeriod(oandaApril, plan("1M"), OANDA).startTime), "2026-03-31T21:00:00.000Z");
  assert.equal(iso(calendarPeriod(oandaApril, plan("1M"), OANDA).openTime), "2026-04-01T04:00:00.000Z");
  assert.equal(iso(calendarPeriod(oandaApril - 1, plan("1M"), OANDA).startTime), "2026-02-28T22:00:00.000Z",
    "the bar before it is March's, whose content opened 17:00 New York on 28 February (EST)");
  assert.equal(iso(calendarPeriod(oandaApril - 1, plan("1M"), OANDA).openTime), "2026-03-01T05:00:00.000Z",
    "and it reads March");

  const months = foldBars([
    day("2026-03-30T04:00:00Z", 1, 2, 1, 2), day("2026-03-31T04:00:00Z", 2, 3, 2, 3),
    day("2026-04-01T04:00:00Z", 3, 4, 3, 4), day("2026-12-31T05:00:00Z", 4, 5, 4, 5),
    day("2027-01-04T05:00:00Z", 5, 6, 5, 6),
  ], plan("12M"), { calendar: NEW_YORK, asOfMs: Date.parse("2027-01-05T00:00:00Z") });
  assert.deepEqual(months.map((m) => iso(m.openTime)), ["2026-01-01T05:00:00.000Z", "2027-01-01T05:00:00.000Z"]);
  assert.deepEqual(months.map((m) => m.complete), [true, false], "the current year is incomplete");
  const quarters = foldBars([
    day("2026-03-31T00:00:00Z", 1, 2, 1, 2), day("2026-04-01T00:00:00Z", 2, 3, 2, 3),
  ], plan("3M"), { calendar: UTC_CALENDAR, asOfMs: Date.parse("2026-04-02T00:00:00Z") });
  assert.deepEqual(quarters.map((q) => iso(q.openTime)), ["2026-01-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z"]);
  assert.equal(iso(quarters[0]!.closeTime), "2026-03-31T23:59:59.999Z");
});

test("volume: the sum of valid volumes; none where the source has none", () => {
  const withGap = foldBars([
    day("2026-06-01T00:00:00Z", 1, 1, 1, 1, Number.NaN),
    day("2026-06-02T00:00:00Z", 1, 1, 1, 1, 7),
    day("2026-06-03T00:00:00Z", 1, 1, 1, 1, Number.NaN),
    day("2026-06-04T00:00:00Z", 1, 1, 1, 1, 5),
  ], plan("1M"), { calendar: UTC_CALENDAR, asOfMs: Date.parse("2026-07-02T00:00:00Z") });
  assert.equal(withGap[0]!.volume, 12);
  const none = foldBars([
    day("2026-06-01T00:00:00Z", 1, 1, 1, 1, Number.NaN),
    day("2026-06-02T00:00:00Z", 1, 1, 1, 1, Number.NaN),
  ], plan("1M"), { calendar: UTC_CALENDAR });
  assert.ok(Number.isNaN(none[0]!.volume), "no volume is invented for a source without one");
});

test("an adjusted daily series passes through unchanged (no re-scaling, no mixing)", () => {
  // Split-adjusted closes as a provider returns them: the fold only picks.
  const adjusted = [
    day("2020-08-24T04:00:00Z", 125.86, 128.79, 123.94, 125.86),
    day("2020-08-31T04:00:00Z", 127.58, 131.0, 126.0, 129.04),
    day("2020-09-01T04:00:00Z", 132.76, 134.8, 130.53, 134.18),
  ];
  const [august, september] = foldBars(adjusted, plan("1M"), { calendar: NEW_YORK, asOfMs: Date.parse("2021-01-01T00:00:00Z") });
  assert.deepEqual([august!.open, august!.high, august!.low, august!.close], [125.86, 131.0, 123.94, 129.04]);
  assert.deepEqual([september!.open, september!.close], [132.76, 134.18]);
  assert.throws(() => foldBars([...adjusted].reverse(), plan("1M"), { calendar: NEW_YORK }), /out-of-order/);
});

test("calendar charts: freshness measured by period, consumers refuse in words", () => {
  const now = Date.parse("2026-12-17T12:00:00Z"); // a Thursday
  assert.equal(iso(formingOpenTime(now, "1W")), "2026-12-14T00:00:00.000Z");
  assert.equal(iso(lastClosedOpenTime(now, "1W")), "2026-12-07T00:00:00.000Z");
  assert.equal(iso(lastClosedOpenTime(now, "1M")), "2026-11-01T00:00:00.000Z");

  assert.equal(storedIntervalFor("1W"), null, "the backtester gets no stored interval for a week");
  assert.equal(storedFallbackFor("1M"), "1d", "the visible preselection is the daily bars, said out loud");
  const notice = nativeOnlyNotice("1W", "the backtester")!;
  assert.match(notice, /cannot run on 1W \(1 week\) bars/);
  assert.match(notice, /pick 1D or shorter/);
  assert.doesNotMatch(notice, /folded from 7/, "a week is never described as 7 x 1d");
});

test("CH-03: the menu offers only what the instrument's provider serves", () => {
  const alpaca = { sources: ["1m", "5m", "15m", "1h", "1d"], calendar: true };
  for (const id of ["1s", "5s", "30s", "45s"]) {
    assert.equal(resolutionOffered(id, alpaca), false, `${id} must not be offered on a U.S. stock`);
  }
  for (const id of ["1m", "2m", "3m", "45m", "2h", "4h", "1d", "1W", "1M", "12M"]) {
    assert.equal(resolutionOffered(id, alpaca), true, `${id} is exact on Alpaca's bars`);
  }
  assert.equal(resolutionOffered("2m", { sources: ["5m", "1h"], calendar: true }), false,
    "nothing finer than the provider's finest bar");
  assert.equal(resolutionOffered("1s", ALL_RESOLUTIONS_CAPABILITY), true, "a Binance pair has real 1s klines");
  assert.equal(resolutionOffered("1s", { sources: null, calendar: true }), false,
    "seconds wait until a native 1s source is confirmed");
  assert.equal(resolutionOffered("1W", { sources: ["1m", "1h"], calendar: true }), false, "no daily bars");
  assert.equal(resolutionOffered("1W", { sources: ["1d"], calendar: false }), false, "no daily-bar calendar");
});

// ── Review fixes (MERGE-AFTER-FIXES, 2026-12-17) ────────────────────────────

test("F1: a finished period short of trading days is flagged, holidays are not missing", () => {
  const asOf = Date.parse("2026-12-01T00:00:00Z");
  // Crypto (UTC, every day trades): the week of 2026-06-01 with 5 of 7 days.
  const crypto = foldBars(["01", "02", "03", "05", "07"].map((d) => day(`2026-06-${d}T00:00:00Z`, 1, 2, 1, 2)),
    plan("1W"), { calendar: UTC_CALENDAR, asOfMs: asOf, tradingDays: EVERY_DAY });
  assert.equal(crypto.length, 1, "drawn, not refused and not padded");
  assert.deepEqual([crypto[0]!.complete, crypto[0]!.sourceBarCount, crypto[0]!.expectedSourceBarCount], [false, 5, 7]);
  assert.equal(partialCalendarBarNote(crypto[0]!, asOf), "Built from 5 of 7 trading days");
  const whole = foldBars(["01", "02", "03", "04", "05", "06", "07"].map((d) => day(`2026-06-${d}T00:00:00Z`, 1, 2, 1, 2)),
    plan("1W"), { calendar: UTC_CALENDAR, asOfMs: asOf, tradingDays: EVERY_DAY });
  assert.equal(whole[0]!.complete, true);
  assert.equal(partialCalendarBarNote(whole[0]!, asOf), null);

  // U.S. equities: the Thanksgiving week 2026 has four session days (Thu 26th closed).
  const sessions = tradingDaysFromDates(["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27"]);
  const holidayWeek = foldBars(["23", "24", "25", "27"].map((d) => day(`2026-11-${d}T05:00:00Z`, 1, 2, 1, 2)),
    plan("1W"), { calendar: NEW_YORK, asOfMs: asOf, tradingDays: sessions });
  assert.deepEqual([holidayWeek[0]!.complete, holidayWeek[0]!.expectedSourceBarCount], [true, 4],
    "a holiday is not a missing day");
  const hole = foldBars(["23", "24", "27"].map((d) => day(`2026-11-${d}T05:00:00Z`, 1, 2, 1, 2)),
    plan("1W"), { calendar: NEW_YORK, asOfMs: asOf, tradingDays: sessions });
  assert.equal(partialCalendarBarNote(hole[0]!, asOf), "Built from 3 of 4 trading days");

  // OANDA: Monday-Friday trading dates, 25 December closed; bars open 17:00 New York the day before.
  const oandaDays = weekdayTradingDays([[12, 25], [1, 1]]);
  const christmas = foldBars(["2025-12-21T22:00:00Z", "2025-12-22T22:00:00Z", "2025-12-23T22:00:00Z",
    "2025-12-25T22:00:00Z"].map((t) => day(t, 1, 2, 1, 2)), plan("1W"),
  { calendar: OANDA, asOfMs: asOf, tradingDays: oandaDays });
  assert.deepEqual([christmas[0]!.complete, christmas[0]!.expectedSourceBarCount], [true, 4],
    "Mon-Wed and Fri traded; 25 December is not counted missing");
  // The forming period is incomplete by time, and carries no "built from" note yet.
  const forming = foldBars([day("2026-11-30T00:00:00Z", 1, 2, 1, 2)], plan("1W"),
    { calendar: UTC_CALENDAR, asOfMs: asOf, tradingDays: EVERY_DAY });
  assert.equal(partialCalendarBarNote(forming[0]!, asOf), null);

  // The wire carries the counts of a short bar, and the chart's candle keeps them.
  const wire = calendarWireFields(crypto);
  assert.deepEqual(wire.partialDays, [[crypto[0]!.openTime, 5, 7]]);
  const [candle] = expandCompact({ format: "compact-v1", symbol: "X", interval: "1W", stepMs: 7 * DAY, count: 1,
    bars: [[crypto[0]!.openTime, 1, 2, 1, 2, 50]], ...wire });
  assert.deepEqual([candle!.sourceBarCount, candle!.expectedSourceBarCount], [5, 7]);
  assert.equal(calendarWireFields(whole).partialDays, undefined, "a whole bar adds nothing to the wire");
});

test("F3: OANDA calendar bars are labelled by their trading period; content keeps the 17:00 day", () => {
  const asOf = Date.parse("2027-02-01T00:00:00Z");
  // OANDA D bars opening 17:00 New York on 28 Feb (= 1 March) and 31 Dec 2025 (= 1 Jan 2026).
  const march = foldBars([day("2026-02-27T22:00:00Z", 1, 2, 1, 2), day("2026-03-01T22:00:00Z", 3, 4, 3, 4)],
    plan("1M"), { calendar: OANDA, asOfMs: asOf });
  assert.deepEqual(march.map((m) => iso(m.openTime)), ["2026-02-01T05:00:00.000Z", "2026-03-01T05:00:00.000Z"],
    "the bar trading on 2 March (opened 17:00 NY, 1 March) reads March, not February");
  const years = foldBars([day("2025-12-30T22:00:00Z", 1, 2, 1, 2), day("2025-12-31T22:00:00Z", 3, 4, 3, 4)],
    plan("12M"), { calendar: OANDA, asOfMs: asOf });
  assert.deepEqual(years.map((y) => new Date(y.openTime).getUTCFullYear()), [2025, 2026],
    "2 January's bar (opened 31 December 17:00 NY) falls in 2026, for yearly pivots");
  assert.equal(iso(years[0]!.closeTime), "2025-12-31T21:59:59.999Z", "the boundary stays 17:00 New York");
  assert.equal(marketDateOf(Date.parse("2026-02-28T22:00:00Z"), marketCalendarFor("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash")),
    "2026-03-01", "F7: a dated FX bar names its trading date, not the UTC day before");
});

test("F4: staleness counts calendar PERIODS, not nominal 31-day steps", () => {
  const now = Date.parse("2026-08-15T12:00:00Z");
  // The last closed quarter is Q2 (April); a Q1 bar is one quarter behind.
  assert.equal(barsBehind(Date.parse("2026-01-01T00:00:00Z"), "3M", now), 1);
  assert.equal(barsBehind(Date.parse("2026-04-01T00:00:00Z"), "3M", now), 0);
  // An equity month labelled at New York midnight is the same period.
  assert.equal(barsBehind(Date.parse("2026-07-01T04:00:00Z"), "1M", now), 0);
  const month = (isoOpen: string) => ({ ...day(isoOpen, 1, 1, 1, 1), interval: "1M" as const });
  assert.equal(tailGapBars([month("2026-01-01T00:00:00Z"), month("2026-03-01T00:00:00Z")], "1M"), 1,
    "February is missing (59 days / 31 would have said none)");
  assert.equal(tailGapBars([month("2026-02-01T00:00:00Z"), month("2026-03-01T00:00:00Z")], "1M"), 0);
  assert.equal(barsBehind(Date.parse("2025-01-01T00:00:00Z"), "12M", now), 0, "2025 is the last closed year");
});

test("F2: the countdown gives way to Market closed by relay state, else the session calendar", () => {
  assert.equal(chartMarketClosed("market_closed", null), true);
  assert.equal(chartMarketClosed("live", { open: false }), false, "a live feed is open whatever a minute-old poll says");
  assert.equal(chartMarketClosed(null, { open: false, reason: "Market closed" }), true, "45m / 1W: no relay, session decides");
  assert.equal(chartMarketClosed("reconnecting", { open: false }), true);
  assert.equal(chartMarketClosed(null, { open: null }), false, "unknown is not closed");
  assert.equal(chartMarketClosed(undefined, null), false);
});
