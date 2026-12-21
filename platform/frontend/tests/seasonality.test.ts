/**
 * R23 C2: seasonality math — calendar alignment, normalisation, partial and
 * excluded periods, missing days, forming bar, market-date conventions.
 * Every expected number below is computed by hand from the fixture.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { seasonality, templateDay, median, type DailyBar } from "../lib/analysis/seasonality";
import { UTC_CALENDAR } from "../lib/resolution";

const D = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const DAY = 86_400_000;

/** One 24/7 daily bar per UTC day from `from` to `to` inclusive, close from `price(i)`. */
function daily(from: string, to: string, price: (i: number, ms: number) => number): DailyBar[] {
  const out: DailyBar[] = [];
  for (let t = D(from), i = 0; t <= D(to); t += DAY, i++) out.push({ openTime: t, close: price(i, t) });
  return out;
}

test("template day aligns 1 March and 31 December in every year", () => {
  assert.equal(templateDay(0, 1), 0);
  assert.equal(templateDay(1, 29), 59);
  assert.equal(templateDay(2, 1), 60);
  assert.equal(templateDay(11, 31), 365);
});

test("median of even and odd sets", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
});

test("a year is normalised to the previous year's last close; first year starts from its first close", () => {
  // 2023-06-15 .. 2025-03-10, close rises 1 per day from 100.
  const bars = daily("2023-06-15", "2025-03-10", (i) => 100 + i);
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2025-03-11") + 3_600_000, sessionMarket: false });
  assert.equal(s.start, "2023-06-15");
  assert.equal(s.end, "2025-03-10");
  const [y23, y24, y25] = s.years;
  assert.equal(y23!.basis, "first_close");
  assert.deepEqual(y23!.flags, ["starts_late"]);
  assert.equal(y23!.basisDate, "2023-06-15");
  assert.equal(y23!.returnPct, null, "a part-year has no annual return");
  assert.equal(y23!.points[0]!.pct, 0);
  // 2024: basis = 2023-12-31 close. Days from 2023-06-15 to 2023-12-31 = 199 → close 299.
  assert.equal(y24!.basis, "prior_year_close");
  assert.equal(y24!.basisClose, 299);
  assert.deepEqual(y24!.flags, []);
  // 2024-12-31 is 366 days later → close 665.
  assert.ok(Math.abs(y24!.returnPct! - (665 / 299 - 1) * 100) < 1e-9);
  assert.equal(y24!.points[0]!.x, 0);
  assert.equal(y24!.points.at(-1)!.x, 365);
  assert.deepEqual(y25!.flags, ["current_year"]);
  assert.equal(y25!.returnPct, null);
  // Non-leap 2025: 1 March sits at x = 60, the same as in leap 2024.
  assert.equal(y25!.points.find((p) => p.date === "2025-03-01")!.x, 60);
  assert.equal(y24!.points.find((p) => p.date === "2024-03-01")!.x, 60);
});

test("monthly returns: first month excluded, current month partial, complete months in statistics", () => {
  const bars = daily("2023-06-15", "2025-03-10", (i) => 100 + i);
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2025-03-11") + 3_600_000, sessionMarket: false });
  const cell = (y: number, m: number) => s.cells.find((c) => c.year === y && c.month === m)!;
  assert.equal(cell(2023, 5).status, "excluded");
  assert.match(cell(2023, 5).reason!, /previous month/);
  // July 2023: end of June close (2023-06-30 = index 15 → 115), end of July (index 46 → 146).
  assert.equal(cell(2023, 6).status, "complete");
  assert.ok(Math.abs(cell(2023, 6).returnPct! - (146 / 115 - 1) * 100) < 1e-9);
  assert.equal(cell(2025, 2).status, "partial");
  assert.match(cell(2025, 2).reason!, /to 2025-03-10/);
  // March statistics: only March 2024 is complete (2025 is partial).
  const march = s.stats[2]!;
  assert.equal(march.count, 1);
  // July: only 2023 and 2024.
  assert.equal(s.stats[6]!.count, 2);
  assert.equal(s.stats[6]!.positivePct, 100);
});

test("statistics: count, mean, median, positive frequency, range", () => {
  // Jan returns: 2021 +10 %, 2022 −20 %, 2023 +30 %, built from month-end closes.
  const ends: Record<string, number> = {
    "2020-12-31": 100, "2021-01-31": 110, "2021-12-31": 100, "2022-01-31": 80, "2022-12-31": 100, "2023-01-31": 130,
  };
  const bars = daily("2020-12-01", "2023-02-28", (_i, ms) => ends[new Date(ms).toISOString().slice(0, 10)] ?? 100);
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2023-03-01") + DAY, sessionMarket: false });
  const jan = s.stats[0]!;
  assert.equal(jan.count, 3);
  assert.ok(Math.abs(jan.mean! - 20 / 3) < 1e-9);
  assert.ok(Math.abs(jan.median! - 10) < 1e-9);
  assert.ok(Math.abs(jan.positivePct! - 200 / 3) < 1e-9);
  assert.ok(Math.abs(jan.min! + 20) < 1e-9);
  assert.ok(Math.abs(jan.max! - 30) < 1e-9);
});

test("missing days: a 24/7 gap is counted; a missing month end excludes the month and the next", () => {
  // Drop 2024-02-10..12 (interior) and 2024-04-30 (month end).
  const drop = new Set(["2024-02-10", "2024-02-11", "2024-02-12", "2024-04-30"]);
  const bars = daily("2023-12-01", "2024-06-30", (i) => 100 + i)
    .filter((b) => !drop.has(new Date(b.openTime).toISOString().slice(0, 10)));
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2024-07-02"), sessionMarket: false });
  const cell = (m: number) => s.cells.find((c) => c.year === 2024 && c.month === m)!;
  assert.equal(cell(1).status, "complete");
  assert.equal(cell(1).missingDays, 3);
  assert.match(cell(1).reason!, /3 days without a bar/);
  assert.equal(cell(3).status, "excluded");
  assert.match(cell(3).reason!, /last close is 2024-04-29/);
  assert.equal(cell(4).status, "excluded", "May has no valid starting close");
  assert.equal(cell(5).status, "complete");
  // 4 interior/month-end gaps + 1 July (a completed day before "now" with no bar: trailing gaps count).
  assert.equal(s.years.find((y) => y.year === 2024)!.missingDays, 5);
  // Nothing is filled: the path skips the missing dates.
  assert.equal(s.years.find((y) => y.year === 2024)!.points.some((p) => p.date === "2024-02-11"), false);
});

test("session market: weekend and holiday month ends are within tolerance; closed days are not missing", () => {
  // Weekdays only, 2024-02-01..2024-04-30 (31 March 2024 is a Sunday, 29 March Good Friday is dropped).
  const bars = daily("2024-01-01", "2024-04-30", (i) => 100 + i).filter((b) => {
    const d = new Date(b.openTime);
    return d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && d.toISOString().slice(0, 10) !== "2024-03-29";
  });
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2024-05-02"), sessionMarket: true });
  const march = s.cells.find((c) => c.year === 2024 && c.month === 2)!;
  assert.equal(march.status, "complete", "last close 28 March is 3 days before the end");
  assert.equal(march.missingDays, 0);
  assert.equal(s.cells.find((c) => c.year === 2024 && c.month === 3)!.status, "complete");
});

test("the forming bar and invalid or duplicate bars never enter a figure", () => {
  const bars = daily("2024-01-01", "2024-03-05", (i) => 100 + i);
  bars.push({ openTime: D("2024-02-01"), close: 1 }); // duplicate date
  bars.push({ openTime: D("2024-02-02") + 1000, close: Number.NaN });
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2024-03-05") + 3_600_000, sessionMarket: false });
  assert.equal(s.formingExcluded, true);
  assert.equal(s.end, "2024-03-04");
  assert.equal(s.droppedBars, 2);
  const feb = s.cells.find((c) => c.year === 2024 && c.month === 1)!;
  // 2024-01-31 = index 30 → 130; 2024-02-29 = index 59 → 159.
  assert.ok(Math.abs(feb.returnPct! - (159 / 130 - 1) * 100) < 1e-9);
});

test("market dates follow the calendar convention (New York stock dates, OANDA 17:00 day)", () => {
  const ny = { timeZone: "America/New_York", dayStartMinutes: 0 };
  // A U.S. stock bar opening 2024-01-31 14:30 UTC is the 31 January session, not 1 February.
  const s = seasonality({ bars: [
    { openTime: Date.parse("2023-12-29T14:30:00Z"), close: 100 },
    { openTime: Date.parse("2024-01-31T14:30:00Z"), close: 110 },
  ], calendar: ny, nowMs: Date.parse("2024-02-02T15:00:00Z"), sessionMarket: true });
  const jan = s.cells.find((c) => c.year === 2024 && c.month === 0)!;
  assert.equal(jan.status, "complete");
  assert.ok(Math.abs(jan.returnPct! - 10) < 1e-9);
  // OANDA: a bar opening Sunday 2024-03-31 21:00 UTC (17:00 New York) trades on Monday 1 April.
  const oanda = { timeZone: "America/New_York", dayStartMinutes: -7 * 60 };
  const fx = seasonality({ bars: [{ openTime: Date.parse("2024-03-31T21:00:00Z"), close: 1.08 }],
    calendar: oanda, nowMs: Date.parse("2024-04-03T00:00:00Z"), sessionMarket: true });
  assert.equal(fx.start, "2024-04-01");
});

test("no bars: an empty, honest result", () => {
  const s = seasonality({ bars: [], calendar: UTC_CALENDAR, nowMs: D("2024-01-01"), sessionMarket: false });
  assert.equal(s.start, null);
  assert.equal(s.years.length, 0);
  assert.equal(s.stats.every((m) => m.count === 0 && m.mean === null), true);
});

test("missing days include a past year's trailing gap and this year's to yesterday", () => {
  const bars = daily("2022-12-01", "2023-12-29", (i) => 100 + i); // 30 and 31 Dec 2023 absent
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2024-01-10"), sessionMarket: false });
  const y2023 = s.years.find((y) => y.year === 2023)!;
  assert.deepEqual(y2023.flags, ["ends_early"]);
  assert.equal(y2023.missingDays, 2);
  const live = seasonality({ bars: daily("2023-12-01", "2024-01-05", (i) => 100 + i), calendar: UTC_CALENDAR,
    nowMs: D("2024-01-09") + 1000, sessionMarket: false });
  assert.equal(live.years.find((y) => y.year === 2024)!.missingDays, 3, "6, 7 and 8 January have no bar yet");
});

/* ── R25 §3E: average trajectory, eligibility, Feb 29 alignment ── */
import { averageEligible, averagePath, templateLabel, valueAt } from "../lib/analysis/seasonality";

test("R25: valueAt is the close as of a date — no interpolation; 29 Feb in a non-leap year is 28 Feb's value", () => {
  // 2022-06-01 .. 2026-05-10: closes rise 1 a day; 2023 (non-leap) and 2024 (leap) are complete years.
  const bars = daily("2022-06-01", "2026-05-10", (i) => 100 + i);
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2026-05-11") + 3_600_000, sessionMarket: false });
  const y23 = s.years.find((y) => y.year === 2023)!, y24 = s.years.find((y) => y.year === 2024)!;
  assert.equal(valueAt(y23, 59)!.date, "2023-02-28", "no 29 Feb in 2023: the value there is 28 Feb's close");
  assert.equal(valueAt(y23, 59)!.pct, valueAt(y23, 58)!.pct);
  assert.equal(valueAt(y24, 59)!.date, "2024-02-29");
  assert.equal(templateLabel(59), "Feb 29");
  assert.equal(templateLabel(60), "Mar 1");
  assert.equal(templateLabel(365), "Dec 31");
  // A part-year has no value before its first close; a complete year is 0 % at the start of the year.
  const y22 = s.years.find((y) => y.year === 2022)!;
  assert.equal(valueAt(y22, 10), null);
  assert.equal(valueAt(y23, 0)!.date, "2023-01-01");
});

test("R25: the average uses complete years in range only (never the year in progress or a part-year), mean as of each date", () => {
  const bars = daily("2022-06-01", "2026-05-10", (i) => 100 + i);
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2026-05-11") + 3_600_000, sessionMarket: false });
  const eligible = averageEligible(s.years, 2020, 2026);
  assert.deepEqual(eligible.map((y) => y.year), [2023, 2024, 2025], "2022 starts late, 2026 is in progress");
  assert.deepEqual(averageEligible(s.years, 2024, 2024).map((y) => y.year), [2024]);
  assert.equal(averagePath(averageEligible(s.years, 2024, 2024)), null, "one year is not an average");
  const avg = averagePath(eligible)!;
  assert.equal(avg.length, 366, "every template day, 29 Feb included");
  for (const x of [0, 58, 59, 60, 200, 365]) {
    const expect = eligible.reduce((sum, y) => sum + valueAt(y, x)!.pct, 0) / eligible.length;
    assert.ok(Math.abs(avg[x]!.pct - expect) < 1e-12, `day ${x}`);
  }
  // Hand check on 31 Dec: each year's full-year return, averaged.
  const full = eligible.map((y) => y.returnPct!);
  assert.ok(Math.abs(avg[365]!.pct - full.reduce((a, b) => a + b, 0) / full.length) < 1e-9);
});

import { seasonalReadout } from "../lib/analysis/seasonality";

test("R25 review A2-1: the readout snaps ONCE — at n+0.4 and n+0.6 every row, the Average and the day agree", () => {
  // Prices that differ every day, so a row read one day off is visibly wrong.
  const bars = daily("2021-12-01", "2026-05-10", (i) => 100 + i + (i % 7) * 3);
  const s = seasonality({ bars, calendar: UTC_CALENDAR, nowMs: D("2026-05-11") + 3_600_000, sessionMarket: false });
  const eligible = averageEligible(s.years, 2022, 2025);
  const avg = averagePath(eligible)!;
  for (const [pointer, day] of [[180.4, 180], [180.6, 181], [-3, 0], [365.4, 365]] as const) {
    const r = seasonalReadout(eligible, avg, pointer);
    assert.equal(r.day, day);
    const years = r.rows.filter((x) => x.year !== "average");
    for (const row of years) {
      assert.equal(row.pct, valueAt(eligible.find((y) => y.year === row.year)!, day)!.pct, `${row.year} at ${pointer}`);
    }
    const mean = years.reduce((a, b) => a + b.pct, 0) / years.length;
    assert.ok(Math.abs(r.rows.find((x) => x.year === "average")!.pct - mean) < 1e-9, "the Average is the mean of the rows shown");
  }
});
