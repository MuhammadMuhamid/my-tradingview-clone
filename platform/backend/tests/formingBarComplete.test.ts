/**
 * R22-01: `complete` never calls a forming bar finished.
 *
 * `foldBars` marked every NATIVE bar `complete: true` — including the one
 * still forming at the read — and a derived (or session-anchored) bucket whose
 * source bars were all present but whose last source bar was itself still
 * forming. The calendar path already said "complete = the period has ended
 * AND is whole"; the intraday paths said only "is whole", so the same field
 * meant two things and a reader of the public `bars` JSON could not tell a
 * forming bar from a closed one.
 *
 * Every internal closed-bar consumer cuts by `closeTime` against its own clock
 * (alerts, backtests, Pine, the pattern detectors, the paper reference), so
 * none was mis-served; these tests pin the flag itself and those cuts, at the
 * boundaries that matter: the last millisecond of a bar, W and M periods, and
 * a session-anchored bucket in New York time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { foldBars, parseResolution, shortOfSourceBars, UTC_CALENDAR, EVERY_DAY, type FoldableBar } from "../src/data/resolution";
import { resolveWindow } from "../src/data/resolvedCandles";
import { toCompact } from "../src/data/candleWire";
import { completedAtOrBefore } from "../src/pine/horizon";
import { foldRegularSessionBars } from "../src/market/usEquities";
import type { Candle } from "../src/types/market";

const MIN5 = 300_000;
const DAY = 86_400_000;

function bars(from: number, step: number, n: number, interval = "5m"): FoldableBar[] {
  return Array.from({ length: n }, (_, i) => {
    const openTime = from + i * step;
    return { symbol: "X", interval, openTime, closeTime: openTime + step - 1,
      open: 10 + i, high: 11 + i, low: 9 + i, close: 10.5 + i, volume: 1 };
  });
}

test("a native bar is complete only once its close has passed", () => {
  const plan = parseResolution("5m")!;
  const rows = bars(0, MIN5, 3);
  const lastClose = rows[2]!.closeTime;
  const forming = foldBars(rows, plan, { asOfMs: lastClose });
  assert.deepEqual(forming.map((bar) => bar.complete), [true, true, false],
    "the bar in its last millisecond is still forming");
  assert.equal(forming[2]!.sourceBarCount, 1, "it is whole — one native bar — just not finished");
  const closed = foldBars(rows, plan, { asOfMs: lastClose + 1 });
  assert.deepEqual(closed.map((bar) => bar.complete), [true, true, true]);
});

test("a derived bucket with every source bar present is still forming until its close", () => {
  const plan = parseResolution("10m")!;
  const rows = bars(0, MIN5, 4); // two whole 10m buckets
  const inside = foldBars(rows, plan, { asOfMs: 17 * 60_000 });
  assert.equal(inside[1]!.sourceBarCount, 2);
  assert.equal(inside[1]!.complete, false, "10:10–10:20 at 10:17 has both 5m bars but has not closed");
  assert.equal(foldBars(rows, plan, { asOfMs: 20 * 60_000 })[1]!.complete, true);
  // The served window agrees, and the closed-but-short refusal is unchanged.
  assert.equal(resolveWindow(rows, plan, undefined, 17 * 60_000).at(-1)!.complete, false);
  assert.throws(() => resolveWindow(rows.slice(0, 3), plan, undefined, 20 * 60_000), /incomplete/);
});

test("W and M periods close at their calendar boundary, to the millisecond", () => {
  const week = parseResolution("1W")!;
  const month = parseResolution("1M")!;
  // Mon 2026-11-30 .. Sun 2026-12-06 (UTC week), then into December.
  const mon = Date.UTC(2026, 10, 30);
  const days = bars(mon, DAY, 7, "1d");
  const sundayEnd = mon + 7 * DAY - 1;
  const opts = { calendar: UTC_CALENDAR, tradingDays: EVERY_DAY };
  assert.equal(foldBars(days, week, { ...opts, asOfMs: sundayEnd })[0]!.complete, false);
  assert.equal(foldBars(days, week, { ...opts, asOfMs: sundayEnd + 1 })[0]!.complete, true);
  const nov30 = foldBars(days.slice(0, 1), month, { ...opts, asOfMs: Date.UTC(2026, 11, 1) - 1 });
  assert.equal(nov30[0]!.complete, false, "November is forming until its last millisecond ends");
  const done = foldBars(bars(Date.UTC(2026, 10, 1), DAY, 30, "1d"), month, { ...opts, asOfMs: Date.UTC(2026, 11, 1) });
  assert.equal(done[0]!.complete, true);
});

test("a New York session bucket is forming until the session clock passes its end", () => {
  // 2026-12-18 (Fri) regular session 09:30–16:00 ET = 14:30–21:00 UTC.
  const day = { date: "2026-12-18", open: "2026-12-18T14:30:00Z", close: "2026-12-18T21:00:00Z" };
  const open = Date.parse(day.open);
  const source = bars(open, 15 * 60_000, 4, "15m") as Candle[];
  const hourEnd = open + 3_600_000;
  const forming = foldRegularSessionBars(source, "1h", 3_600_000, 15 * 60_000, [day], hourEnd - 1);
  assert.equal(forming[0]!.sourceBarCount, 4);
  assert.equal(forming[0]!.complete, false, "09:30–10:30 ET is not finished at 10:29:59.999");
  assert.equal(foldRegularSessionBars(source, "1h", 3_600_000, 15 * 60_000, [day], hourEnd)[0]!.complete, true);
  // The shortened last bucket of the day closes at the bell, not an hour later.
  const last = bars(Date.parse("2026-12-18T20:30:00Z"), 15 * 60_000, 2, "15m") as Candle[];
  const bell = Date.parse(day.close);
  const tail = foldRegularSessionBars(last, "1h", 3_600_000, 15 * 60_000, [day], bell);
  assert.equal(tail[0]!.closeTime, bell - 1);
  assert.equal(tail[0]!.complete, true);
});

test("the compact wire names the forming bar, native included, and only that bar", () => {
  const plan = parseResolution("5m")!;
  const rows = bars(0, MIN5, 3);
  const forming = toCompact(foldBars(rows, plan, { asOfMs: rows[2]!.closeTime }), "X", "5m");
  assert.deepEqual(forming.forming, { openTime: rows[2]!.openTime, sourceBarCount: 1, expectedSourceBarCount: 1 });
  assert.equal(toCompact(foldBars(rows, plan, { asOfMs: rows[2]!.closeTime + 1 }), "X", "5m").forming, undefined);
});

test("closed-bar consumers cut the forming bar by time, whatever the flag says", () => {
  const rows = bars(0, MIN5, 3);
  const now = rows[2]!.closeTime; // the third bar is still forming
  // A backtest/Pine horizon at the read: only bars closed by then.
  assert.deepEqual(completedAtOrBefore(rows, rows[1]!.closeTime).map((bar) => bar.openTime), [0, MIN5]);
  // The alert runner's and the paper reference's rule: closeTime + 1 <= now.
  assert.equal(rows.filter((bar) => bar.closeTime + 1 <= now).length, 2);
  // Genuine provider flats (open = high = low = close, zero volume) are never altered.
  const flat = { ...rows[0]!, high: 10, low: 10, open: 10, close: 10, volume: 0 };
  const out = foldBars([flat], parseResolution("5m")!, { asOfMs: flat.closeTime + 1 })[0]!;
  assert.deepEqual([out.open, out.high, out.low, out.close, out.volume, out.complete], [10, 10, 10, 10, 0, true]);
});

test("a hole is told from a bar still forming by the counts, not by `complete`", () => {
  const plan = parseResolution("10m")!;
  const rows = bars(0, MIN5, 4);
  const forming = foldBars(rows, plan, { asOfMs: 17 * 60_000 })[1]!;
  assert.equal(forming.complete, false);
  assert.equal(shortOfSourceBars(forming), false, "whole and forming is not a hole");
  const holed = foldBars([rows[0]!, rows[1]!, rows[3]!], plan, { asOfMs: 60 * 60_000 })[1]!;
  assert.equal(shortOfSourceBars(holed), true, "a closed bucket missing a 5m bar is a hole");
  assert.equal(shortOfSourceBars(foldBars(rows, parseResolution("5m")!, { asOfMs: 0 })[3]!), false,
    "a forming native bar is never short");
});
