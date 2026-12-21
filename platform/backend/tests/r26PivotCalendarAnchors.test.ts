/**
 * R26-D1 — calendar pivot anchors for alerts, folded from closed daily bars on
 * the chart's own UTC edges (`pivotPeriodBounds`). Hand-checkable fixtures.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CALENDAR_PIVOT_ANCHORS, dailyBarsForAnchor, foldCalendarAnchor, isPivotAlertAnchor, pivotAnchorLabel,
} from "../src/engine/pivotLevels";
import { pivotPeriodBounds } from "../src/ta/core";
import { ALERT_HISTORY_BARS } from "../src/types/maAlerts";
import { validateCondition, type AlertCondition } from "../src/alerts/alertConditions";

const D = 86_400_000;
const day = (t: number, o: number, h: number, l: number, c: number) =>
  ({ openTime: t, closeTime: t + D - 1, open: o, high: h, low: l, close: c });

test("pivotPeriodBounds: ISO week from Monday, calendar month / quarter / year, UTC", () => {
  const wed = Date.UTC(2026, 11, 16, 13); // Wednesday 16 Dec 2026
  assert.deepEqual(pivotPeriodBounds(wed, "1w"), { start: Date.UTC(2026, 11, 14), end: Date.UTC(2026, 11, 21) });
  assert.deepEqual(pivotPeriodBounds(wed, "1M"), { start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) });
  assert.deepEqual(pivotPeriodBounds(wed, "3M"), { start: Date.UTC(2026, 9, 1), end: Date.UTC(2027, 0, 1) });
  assert.deepEqual(pivotPeriodBounds(wed, "12M"), { start: Date.UTC(2026, 0, 1), end: Date.UTC(2027, 0, 1) });
  assert.deepEqual(pivotPeriodBounds(Date.UTC(2026, 11, 20, 23), "1w").start, Date.UTC(2026, 11, 14), "Sunday ends the week");
});

test("foldCalendarAnchor: monthly OHLC by hand; the forming month and a month cut by the read are dropped", () => {
  // 15 Oct … 3 Dec 2026, one bar a day: open = high − 2, high = day-of-month + 100·month, low = high − 5, close = high − 1.
  const bars = [];
  for (let t = Date.UTC(2026, 9, 15); t <= Date.UTC(2026, 11, 3); t += D) {
    const d = new Date(t);
    const hi = d.getUTCDate() + 100 * (d.getUTCMonth() + 1);
    bars.push(day(t, hi - 2, hi, hi - 5, hi - 1));
  }
  const now = Date.UTC(2026, 11, 4, 0, 0, 5);
  const periods = foldCalendarAnchor(bars, "1M", { nowMs: now, continuous: true });
  // October starts mid-month in the read → dropped; December is forming → dropped.
  assert.equal(periods.length, 1);
  const nov = periods[0]!;
  assert.deepEqual(nov, {
    open: 1101 - 2, high: 1130, low: 1101 - 5, close: 1130 - 1,
    openTime: Date.UTC(2026, 10, 1), closeTime: Date.UTC(2026, 11, 1) - 1,
  });
});

test("foldCalendarAnchor: on a 24/7 market the period needs its last day's bar; a session market does not", () => {
  const mon = Date.UTC(2026, 11, 7);
  const fiveDays = Array.from({ length: 5 }, (_, i) => day(mon + i * D, 10, 12, 8, 11)); // Mon–Fri only
  const now = Date.UTC(2026, 11, 14, 12);
  assert.equal(foldCalendarAnchor(fiveDays, "1w", { nowMs: now, continuous: true }).length, 0);
  const session = foldCalendarAnchor(fiveDays, "1w", { nowMs: now, continuous: false });
  assert.equal(session.length, 1);
  assert.equal(session[0]!.openTime, mon);
  // A session week is not counted before its calendar end.
  assert.equal(foldCalendarAnchor(fiveDays, "1w", { nowMs: Date.UTC(2026, 11, 13), continuous: false }).length, 0);
});

test("anchors: every calendar anchor fits the alert history window; labels never read as minutes", () => {
  for (const a of CALENDAR_PIVOT_ANCHORS) {
    assert.ok(dailyBarsForAnchor(a) <= ALERT_HISTORY_BARS, `${a} needs ${dailyBarsForAnchor(a)} daily bars`);
    assert.ok(isPivotAlertAnchor(a));
  }
  assert.equal(pivotAnchorLabel("1M"), "monthly");
  assert.equal(pivotAnchorLabel("1m"), "1m");
  assert.equal(pivotAnchorLabel("1d"), "1d");
  assert.ok(isPivotAlertAnchor("4h") && !isPivotAlertAnchor("fortnight") && !isPivotAlertAnchor("1W"));
});

test("validateCondition refuses an anchor the runner cannot watch", () => {
  const base = { kind: "pivot_level", pivotType: "Traditional", levelName: "P", mode: "touch",
    nearMinPct: 0, nearMaxPct: 1 } as const;
  assert.equal(validateCondition({ ...base, anchor: "1M" } as unknown as AlertCondition), null);
  assert.match(validateCondition({ ...base, anchor: "fortnight" } as unknown as AlertCondition) ?? "", /anchor must be one of/);
});
