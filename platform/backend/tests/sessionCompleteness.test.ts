/**
 * DATA-06: closed-session periods are not missing bars.
 *
 * EUR/USD daily reported "15 missing of 50": every weekend slot was counted
 * as expected. FX/metals completeness now counts only slots that overlap the
 * instrument's declared weekly session, on the provider's own bar grid;
 * U.S. equities count against the exchange calendar, holidays included.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { candleCompleteness } from "../src/api/routes/marketCatalog";
import { newYorkInstant } from "../src/market/liveRelay";
import { oandaFxInstrument, oandaMetalInstrument } from "../src/market/officialTraditionalAdapters";
import { expectedEquityBars } from "../src/market/usEquities";
import { weeklySessionOpen } from "../src/market/traditionalMarkets";
import type { Candle } from "../src/types/market";

const DAY = 86_400_000;
const EURUSD = oandaFxInstrument("EUR_USD", "EUR", "USD", 0.0001);
const XAUUSD = oandaMetalInstrument("XAU_USD", "XAU", "USD", 0.001);

function candle(openTime: number, stepMs: number): Candle {
  return { symbol: "EUR_USD", interval: stepMs >= DAY ? "1d" : "15m", openTime, closeTime: openTime + stepMs - 1,
    open: 1.08, high: 1.09, low: 1.07, close: 1.085, volume: 100 };
}

/** OANDA's daily candles: open 17:00 New York, Sunday through Thursday (5 a week). */
function oandaDailyOpens(fromDate: string, weeks: number): number[] {
  const out: number[] = [];
  const start = Date.parse(`${fromDate}T12:00:00Z`);
  for (let day = 0; day < weeks * 7; day += 1) {
    const date = new Date(start + day * DAY).toISOString().slice(0, 10);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (weekday <= 4) out.push(newYorkInstant(date, 17)); // Sun..Thu
  }
  return out;
}

test("FX daily: 50 OANDA daily bars over ten weeks (a DST change inside) have no missing bars", () => {
  // 2026-10-04 is a Sunday; New York leaves DST on 2026-11-01.
  const opens = oandaDailyOpens("2026-10-04", 10).slice(0, 50);
  const rows = opens.map((time) => candle(time, DAY));
  const now = opens[opens.length - 1]! + 3 * DAY; // Sunday after the last Thursday bar
  const start = opens[0]!;
  const end = now;
  const before = candleCompleteness(rows, start, end, DAY, false, undefined, undefined, now);
  assert.ok(before.missingBars >= 15, `without the session model every weekend slot is "missing" (${before.missingBars})`);
  const after = candleCompleteness(rows, start, end, DAY, false, undefined, EURUSD.sessions, now);
  assert.deepEqual(after, { complete: true, missingBars: 0, truncated: false });
});

test("FX daily: a missing weekday IS still reported", () => {
  const opens = oandaDailyOpens("2026-10-04", 4);
  const holed = opens.filter((_, index) => index !== 7); // drop one Monday-evening bar
  const now = opens[opens.length - 1]! + DAY + 1;
  const result = candleCompleteness(holed.map((time) => candle(time, DAY)), opens[0]!, now, DAY, false, undefined,
    EURUSD.sessions, now);
  assert.equal(result.missingBars, 1);
  assert.equal(result.complete, false);
});

test("FX 15m across a weekend: Friday 17:00 to Sunday 17:05 New York is closed, not missing", () => {
  const STEP = 15 * 60_000;
  const fridayClose = newYorkInstant("2026-12-11", 17) - 60_000; // 16:59 Fri
  const sundayOpen = newYorkInstant("2026-12-13", 17) + 5 * 60_000; // 17:05 Sun
  const rows: Candle[] = [];
  for (let t = newYorkInstant("2026-12-11", 12); t < fridayClose; t += STEP) rows.push(candle(t, STEP));
  // OANDA's first 15m candle after the reopen is 17:00 (it holds 17:05 onward).
  for (let t = sundayOpen - 5 * 60_000; t < sundayOpen + 6 * 3_600_000; t += STEP) rows.push(candle(t, STEP));
  const now = sundayOpen + 6 * 3_600_000 + STEP;
  const start = rows[0]!.openTime;
  const before = candleCompleteness(rows, start, now, STEP, false, undefined, undefined, now);
  assert.ok(before.missingBars > 150, `a weekend of 15m slots was counted (${before.missingBars})`);
  assert.deepEqual(candleCompleteness(rows, start, now, STEP, false, undefined, EURUSD.sessions, now),
    { complete: true, missingBars: 0, truncated: false });
});

test("OANDA metals keep their own hours: Sunday 18:00 to Friday 17:00 New York, daily 17:00-18:00 break", () => {
  const at = (date: string, hour: number, minute = 0) => newYorkInstant(date, hour) + minute * 60_000;
  assert.equal(weeklySessionOpen(XAUUSD.sessions, at("2026-12-13", 17, 30)), false, "Sunday 17:30: FX open, gold not yet");
  assert.equal(weeklySessionOpen(EURUSD.sessions, at("2026-12-13", 17, 30)), true);
  assert.equal(weeklySessionOpen(XAUUSD.sessions, at("2026-12-13", 18, 1)), true);
  assert.equal(weeklySessionOpen(XAUUSD.sessions, at("2026-12-15", 17, 30)), false, "daily break");
  assert.equal(weeklySessionOpen(XAUUSD.sessions, at("2026-12-18", 16, 59)), true, "Friday before the close");
  assert.equal(weeklySessionOpen(XAUUSD.sessions, at("2026-12-19", 12)), false, "Saturday");
});

test("U.S. equities: a holiday and a weekend are not expected sessions (exchange calendar)", () => {
  // Thanksgiving 2026 is Thursday 2026-11-26; the calendar simply has no row for it.
  const day = (date: string) => ({ date, open: `${date}T14:30:00Z`, close: `${date}T21:00:00Z` });
  const calendar = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27", "2026-11-30"].map(day);
  const start = Date.parse("2026-11-23T00:00:00Z");
  const end = Date.parse("2026-12-01T00:00:00Z");
  assert.equal(expectedEquityBars(calendar, "1d", start, end, "regular"), 5, "Thanksgiving and the weekend are not expected");
  assert.equal(expectedEquityBars(calendar, "1h", start, end, "regular"), 5 * 7, "regular session hours only, no overnight");
});

test("a holiday inside the weekly session is counted, and the count says why it may be one", async () => {
  const { HOLIDAY_LIMITATION } = await import("../src/api/routes/marketCatalog");
  const DAY = 86_400_000;
  // OANDA daily bars open 17:00 New York, Sunday–Thursday; no bar for 2026-12-24 (Christmas).
  const opens: number[] = [];
  for (let d = 0; d < 21; d += 1) {
    const date = new Date(Date.parse("2026-12-13T12:00:00Z") + d * DAY).toISOString().slice(0, 10);
    if (new Date(`${date}T12:00:00Z`).getUTCDay() <= 4 && date !== "2026-12-24") opens.push(newYorkInstant(date, 17));
  }
  const now = opens[opens.length - 1]! + 3 * DAY;
  const rows = opens.map((t) => candle(t, DAY));
  assert.deepEqual(candleCompleteness(rows, opens[0]!, now, DAY, false, undefined, EURUSD.sessions, now),
    { complete: false, missingBars: 1, truncated: false, limitation: HOLIDAY_LIMITATION });
});
