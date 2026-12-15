/**
 * PINE-03: timestamp, str.format_time, bar-time components, runtime.error,
 * strategy.risk.allow_entry_in, barstate.islastconfirmedhistory, and plain-English
 * diagnostics for unsupported or failing constructs.
 *
 * Expected values are computed by hand from the Pine reference's rules:
 * numeric timestamp() reads the exchange timezone unless one is given; the
 * date-string form defaults to GMT+0; str.format_time defaults to
 * "yyyy-MM-dd'T'HH:mm:ssZ" in syminfo.timezone; IANA zones apply DST for the date.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { Broker } from "../src/engine/broker";
import { PineInterpreter } from "../src/pine/interpreter";
import { formatTime, parseDateString, resolveZone, zonedToUtc } from "../src/pine/timeFns";
import { executePine, compilePine } from "../src/pine/runner.worker";

// 2024-03-09 00:00 UTC, hourly: crosses the US DST start (2024-03-10 07:00 UTC).
const T0 = Date.UTC(2024, 2, 9);
function bars(n = 50): Bars {
  const time = Array.from({ length: n }, (_, i) => T0 + i * 3_600_000);
  return {
    symbol: "TESTUSDT", interval: "1h", time, closeTime: time.map((t) => t + 3_599_999),
    open: time.map((_, i) => 100 + i), high: time.map((_, i) => 102 + i), low: time.map((_, i) => 99 + i),
    close: time.map((_, i) => 101 + i), volume: time.map(() => 10), length: n,
  };
}
const B = bars();

function lastPlots(src: string, opts: { timezone?: string } = {}): Record<string, number | null> {
  const out = new PineInterpreter(src).run({ bars: B, startIdx: 0, endIdx: B.length - 1, ...opts });
  return Object.fromEntries(out.plots.map((p) => [p.title, p.data.at(-1) ?? null]));
}
function lastLabels(src: string, opts: { timezone?: string } = {}): string[] {
  return new PineInterpreter(src).run({ bars: B, startIdx: 0, endIdx: B.length - 1, ...opts })
    .drawings.labels.map((l) => l.text);
}

test("timestamp: numeric, timezone and date-string overloads", () => {
  const p = lastPlots(`//@version=5
indicator("ts")
plot(timestamp(2024, 3, 10, 12, 0), "utc")
plot(timestamp("America/New_York", 2024, 3, 10, 12, 0), "ny_after_dst")
plot(timestamp("America/New_York", 2024, 3, 9, 12, 0, 30), "ny_before_dst")
plot(timestamp("GMT+0530", 2024, 1, 1, 0, 0), "fixed")
plot(timestamp("2024-03-10T12:00:00+02:00"), "iso")
plot(timestamp("2024-03-10"), "iso_date")
plot(timestamp("10 Mar 2024 12:00:00 -0500"), "rfc")
plot(timestamp(2024, 13, 1), "rollover")
plot(timestamp(2024, na, 1), "na")
`);
  assert.equal(p.utc, Date.UTC(2024, 2, 10, 12));
  assert.equal(p.ny_after_dst, Date.UTC(2024, 2, 10, 16)); // EDT, UTC-4
  assert.equal(p.ny_before_dst, Date.UTC(2024, 2, 9, 17, 0, 30)); // EST, UTC-5
  assert.equal(p.fixed, Date.UTC(2023, 11, 31, 18, 30));
  assert.equal(p.iso, Date.UTC(2024, 2, 10, 10));
  assert.equal(p.iso_date, Date.UTC(2024, 2, 10));
  assert.equal(p.rfc, Date.UTC(2024, 2, 10, 17));
  assert.equal(p.rollover, Date.UTC(2025, 0, 1));
  assert.equal(p.na, null);
});

test("timestamp(y, m, d…) without a timezone reads the exchange timezone (RunOptions.timezone)", () => {
  const src = `//@version=5\nindicator("ts")\nplot(timestamp(2024, 3, 10, 12, 0), "t")\nplot(hour, "h")\n`;
  assert.equal(lastPlots(src).t, Date.UTC(2024, 2, 10, 12));
  const ny = lastPlots(src, { timezone: "America/New_York" });
  assert.equal(ny.t, Date.UTC(2024, 2, 10, 16));
  // last bar opens 2024-03-11 01:00 UTC = 2024-03-10 21:00 EDT
  assert.equal(ny.h, 21);
});

test("bar-time components and their function forms", () => {
  // Last bar: 2024-03-11 01:00 UTC, a Monday.
  const p = lastPlots(`//@version=5
indicator("parts")
plot(year, "y")
plot(month, "mo")
plot(dayofmonth, "d")
plot(dayofweek, "dow")
plot(hour, "h")
plot(minute, "mi")
plot(hour(time, "UTC+5"), "h5")
plot(dayofweek(time, "America/New_York"), "dow_ny")
plot(dayofweek == dayofweek.monday ? 1 : 0, "is_monday")
plot(hour[1], "h_prev")
`);
  assert.deepEqual(p, { y: 2024, mo: 3, d: 11, dow: 2, h: 1, mi: 0, h5: 6, dow_ny: 1, is_monday: 1, h_prev: 0 });
});

test("str.format_time: default format, IANA zone with DST, quoting", () => {
  const texts = lastLabels(`//@version=5
indicator("fmt")
if barstate.islast
    label.new(bar_index, close, str.format_time(time))
    label.new(bar_index, close, str.format_time(time, "yyyy-MM-dd HH:mm z Z", "America/New_York"))
    label.new(bar_index, close, str.format_time(time, "EEE d MMM yy, h:mm a 'at' 'o''clock' ''", "UTC-5"))
    label.new(bar_index, close, str.format_time(na))
`);
  assert.deepEqual(texts, [
    "2024-03-11T01:00:00+0000",
    "2024-03-10 21:00 EDT -0400",
    "Sun 10 Mar 24, 8:00 PM at o'clock '",
    "NaN",
  ]);
  // The exchange timezone is the default.
  assert.deepEqual(lastLabels(`//@version=5
indicator("fmt")
if barstate.islast
    label.new(bar_index, close, str.format_time(time, "HH:mm Z"))
`, { timezone: "Asia/Kolkata" }), ["06:30 +0530"]);
});

test("time helpers: unknown zones and format letters are refused by name", () => {
  assert.throws(() => resolveZone("Mars/Olympus"), /unsupported timezone 'Mars\/Olympus'/);
  assert.throws(() => formatTime(0, "yyyy Q", resolveZone("UTC")), /format letter 'Q'/);
  assert.throws(() => parseDateString("next tuesday"), /could not read the date 'next tuesday'/);
  assert.equal(zonedToUtc(resolveZone("Europe/London"), 2024, 7, 1, 9, 0, 0), Date.UTC(2024, 6, 1, 8));
  assert.throws(
    () => lastPlots(`//@version=5\nindicator("x")\nplot(timestamp("Nowhere/Land", 2024, 1, 1))`),
    (err: Error & { line?: number }) => /unsupported timezone 'Nowhere\/Land'/.test(err.message) && err.line === 3,
  );
});

test("runtime.error stops the run with the script's message, but not the declaration pass", () => {
  const src = `//@version=5
indicator("guard")
f(x) =>
    if na(x)
        runtime.error("Parameter 'source' cannot be na.")
    x
plot(f(close))
plot(bar_index == 40 ? f(na) : 0)
`;
  // The editor's compile pass runs on an all-na bar and must not fire the guard.
  assert.deepEqual(PineInterpreter.compile(src).errors, []);
  assert.throws(
    () => lastPlots(src),
    (err: Error & { line?: number }) =>
      err.message === "the script stopped with its own error: Parameter 'source' cannot be na." && err.line === 5,
  );
});

test("strategy.risk.allow_entry_in: long is the long-only broker's behaviour; short opens nothing, with a warning", () => {
  const strat = (allow: string) => `//@version=5
strategy("s")
strategy.risk.allow_entry_in(${allow})
if bar_index % 10 == 0
    strategy.entry("L", strategy.long)
if bar_index % 10 == 5
    strategy.close("L")
`;
  const run = (allow: string) => {
    const broker = new Broker({ initialCapital: 10_000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 100 });
    const out = new PineInterpreter(strat(allow)).run({ bars: B, startIdx: 0, endIdx: B.length - 1, broker });
    return { trades: broker.closed.length, warnings: out.meta.warnings.map((w) => w.message) };
  };
  const all = run("strategy.direction.all");
  const long = run("strategy.direction.long");
  const short = run("strategy.direction.short");
  assert.ok(all.trades > 0);
  assert.equal(long.trades, all.trades);
  assert.equal(short.trades, 0);
  assert.match(short.warnings.join("\n"), /long-only, so no position will open/);
});

test("barstate.islastconfirmedhistory is the last (completed) bar", () => {
  const out = new PineInterpreter(`//@version=5
indicator("b")
plot(barstate.islastconfirmedhistory ? 1 : 0)
`).run({ bars: B, startIdx: 0, endIdx: B.length - 1 });
  const d = out.plots[0]!.data;
  assert.equal(d.at(-1), 1);
  assert.equal(d.slice(0, -1).every((v) => v === 0), true);
});

test("diagnostics: unsupported functions and engine faults are plain sentences with a line, never JS errors", () => {
  const cases: [string, RegExp, number][] = [
    [`indicator("x")\nplot(ta.notARealFunction(close, 5))`, /^unknown function 'ta\.notARealFunction': it is not a built-in this engine supports/, 2],
    [`indicator("x")\nplot(close)\nbreak`, /^'break' can only be used inside a for or while loop$/, 3],
    [`indicator("x")\nn = close / 0 * 0\nplot(close[n])`, /^history offset is na/, 3],
  ];
  for (const [src, re, line] of cases) {
    const res = executePine({ source: src, bars: B, startIdx: 0, endIdx: B.length - 1, broker: null, timeBudgetMs: 5_000 });
    assert.equal(res.kind, "script-error", src);
    const err = (res as { errors: { line: number; message: string }[] }).errors[0]!;
    assert.match(err.message, re);
    assert.equal(err.line, line);
    assert.doesNotMatch(err.message, /undefined|is not a function|TypeError|at .*\.ts:\d+/);
  }
  const compiled = compilePine({ mode: "compile", source: `indicator("x")\nplot(close)\nbreak` });
  assert.equal(compiled.kind, "compiled");
  assert.match((compiled as { errors: { message: string }[] }).errors[0]!.message, /'break' can only be used/);
});
