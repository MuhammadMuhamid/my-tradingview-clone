/**
 * TA-04 session studies, checked against values we did not compute with this
 * code.
 *
 * ── Where the expected numbers come from ───────────────────────────────────
 *
 * `fixtures/ta04/ref_sessions.py` is a stdlib-only Python implementation of
 * each study from its definition — time zones from Python's zoneinfo, not the
 * browser's Intl; VWAP deviation as Σv(p−vwap)²/Σv with fsum, not a shifted
 * accumulator. It runs on the real NEARUSDT 1h bars in `fixtures/nearusdt-1h.json`.
 * Regenerate with (from a scratch directory):
 *
 *   python3 -I <frontend>/tests/fixtures/ta04/ref_sessions.py \
 *     <frontend>/tests/fixtures/nearusdt-1h.json <frontend>/tests/fixtures/ta04
 *
 * Every bar of every plot is compared, na positions included, at 1e-9
 * relative. The edge cases below (DST, gaps, not-applicable timeframes, no
 * lookahead) are hand-derived on synthetic bars.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { studyById } from "../lib/native/catalog";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import { vwap as coreVwap } from "../lib/ta/core";
import {
  openingRange, periodKeys, relativeVolumeAtTime, sessionIds, zoneOffsetMs,
} from "../lib/ta/batches/sessions";
import type { Candle } from "../lib/types";

const HOUR = 3_600_000;
const MIN = 60_000;
const DAY = 86_400_000;

const FIXTURE_FILE = path.join(__dirname, "fixtures", "nearusdt-1h.json");
const RAW = fs.readFileSync(FIXTURE_FILE);
const CANDLES: Candle[] = (JSON.parse(RAW.toString("utf8")) as { bars: number[][] }).bars.map((r) => ({
  symbol: "NEARUSDT", interval: "1h",
  openTime: r[0]!, closeTime: r[0]! + HOUR - 1,
  open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]!,
}));

interface Vector {
  case: string;
  study: string;
  params: NativeParams;
  fixture: { sha256: string };
  plots: Record<string, (number | null)[]>;
}

const DIR = path.join(__dirname, "fixtures", "ta04");
const VECTORS: Vector[] = fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")) as Vector);

const TOLERANCE = 1e-9;

function sameSeries(where: string, mine: readonly number[], expected: readonly (number | null)[]): void {
  assert.equal(mine.length, expected.length, `${where}: length`);
  for (let i = 0; i < expected.length; i++) {
    const e = expected[i];
    const m = mine[i]!;
    if (e === null || e === undefined) {
      assert.ok(Number.isNaN(m), `${where}[${i}]: expected na, got ${m}`);
      continue;
    }
    assert.ok(Number.isFinite(m), `${where}[${i}]: expected ${e}, got ${m}`);
    const rel = Math.abs(m - e) / Math.max(1, Math.abs(e));
    assert.ok(rel <= TOLERANCE, `${where}[${i}]: expected ${e}, got ${m} (rel ${rel.toExponential(2)})`);
  }
}

function synthetic(startMs: number, count: number, stepMs: number, f: (i: number) => number = (i) => 100 + i): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const p = f(i);
    return {
      symbol: "X", interval: "1m", openTime: startMs + i * stepMs, closeTime: startMs + (i + 1) * stepMs - 1,
      open: p, high: p + 1, low: p - 1, close: p, volume: 10 + (i % 7),
    };
  });
}

// ── independent vectors ─────────────────────────────────────────────────────

test("TA-04 — every vector was made from the bars this test reads, for a registered study", () => {
  assert.ok(VECTORS.length >= 18, `only ${VECTORS.length} vectors`);
  const sha = createHash("sha256").update(RAW).digest("hex");
  for (const v of VECTORS) {
    assert.equal(v.fixture.sha256, sha, `${v.case}: vector from a different fixture`);
    const def = studyById(v.study);
    assert.ok(def, `${v.case}: ${v.study} is not registered`);
    for (const plot of Object.keys(v.plots)) {
      assert.ok(def.plots.some((p) => p.id === plot), `${v.study} has no plot ${plot}`);
    }
    // The vector's params are real inputs and survive the normaliser as written.
    const normal = normalizeParams(def, v.params);
    for (const [k, value] of Object.entries(v.params)) assert.equal(normal[k], value, `${v.case}.${k}`);
  }
});

for (const v of VECTORS) {
  test(`TA-04 — ${v.case} matches the independent reference on every bar`, () => {
    const def = studyById(v.study)!;
    const out = def.compute({ candles: CANDLES, params: normalizeParams(def, v.params), interval: "1h" });
    assert.equal(out.unavailable, undefined, `${v.case} claims not to apply`);
    for (const [plot, expected] of Object.entries(v.plots)) sameSeries(`${v.case}:${plot}`, out.plots[plot]!, expected);
  });
}

test("TA-04 — the default VWAP is the line it was before the anchor existed (UTC day, core vwap)", () => {
  const def = studyById("vwap")!;
  const out = def.compute({ candles: CANDLES, params: defaultParams(def), interval: "1h" });
  const hlc3 = CANDLES.map((c) => (c.high + c.low + c.close) / 3);
  const starts = CANDLES.map((c, i) => i === 0 || Math.floor(c.openTime / DAY) !== Math.floor(CANDLES[i - 1]!.openTime / DAY));
  const before = coreVwap(hlc3, CANDLES.map((c) => c.volume), starts);
  for (let i = 0; i < CANDLES.length; i++) {
    assert.ok(Math.abs(out.plots.vwap![i]! - before[i]!) <= 1e-12 * Math.abs(before[i]!), `bar ${i}`);
  }
  // A layout saved with the old single input loads onto the new defaults.
  assert.deepEqual(normalizeParams(def, { source: "hlc3" }), defaultParams(def));
  // Band #1 shows by default, #2 and #3 are Style options, as on TradingView.
  assert.deepEqual(def.plots.filter((p) => !p.hiddenByDefault).map((p) => p.id), ["vwap", "upper1", "lower1"]);
});

test("TA-04 — no duplicate VWAP: one `vwap` study carries the anchor, and search finds it", () => {
  const ids = ["vwap_anchored", "anchored_vwap"].filter((id) => studyById(id) !== null);
  assert.deepEqual(ids, []);
});

// ── no lookahead ────────────────────────────────────────────────────────────

test("TA-04 — every session study gives a prefix the same values as the full run (nothing repaints)", () => {
  const cut = 613;
  for (const v of VECTORS) {
    const def = studyById(v.study)!;
    const params = normalizeParams(def, v.params);
    const full = def.compute({ candles: CANDLES, params, interval: "1h" });
    const head = def.compute({ candles: CANDLES.slice(0, cut), params, interval: "1h" });
    for (const plot of Object.keys(v.plots)) {
      for (let i = 0; i < cut; i++) {
        const a = full.plots[plot]![i]!;
        const b = head.plots[plot]![i]!;
        assert.ok(Object.is(a, b) || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a)),
          `${v.case}:${plot}[${i}] full=${a} prefix=${b}`);
      }
    }
  }
});

test("TA-04 — previous-session levels appear only after the session's last bar", () => {
  const def = studyById("prev_session_hlc")!;
  const out = def.compute({ candles: CANDLES, params: defaultParams(def), interval: "1h" });
  const ids = sessionIds(CANDLES.map((c) => c.openTime), 570, 960, "America/New_York", HOUR);
  for (let i = 1; i < CANDLES.length; i++) {
    // A change of published level happens exactly on the first bar after a session.
    const changed = out.plots.high![i] !== out.plots.high![i - 1]
      && !(Number.isNaN(out.plots.high![i]!) && Number.isNaN(out.plots.high![i - 1]!));
    if (changed) assert.ok(!Number.isNaN(ids[i - 1]!) && ids[i] !== ids[i - 1], `published at ${i}`);
  }
});

// ── daylight saving ─────────────────────────────────────────────────────────

test("TA-04 — DST: New York 09:30 is 13:30 UTC in summer and 14:30 UTC in winter", () => {
  // 2026-03-06 (EST) and 2026-03-09 (EDT); US DST began 2026-03-08.
  const winter = Date.UTC(2026, 2, 6, 14, 30);
  const summer = Date.UTC(2026, 2, 9, 13, 30);
  assert.equal(zoneOffsetMs(winter, "America/New_York"), -5 * HOUR);
  assert.equal(zoneOffsetMs(summer, "America/New_York"), -4 * HOUR);
  const bars = [winter - 15 * MIN, winter, summer - 15 * MIN, summer];
  const ids = sessionIds(bars, 570, 960, "America/New_York", 15 * MIN);
  assert.ok(Number.isNaN(ids[0]!) && !Number.isNaN(ids[1]!), "winter open at 14:30 UTC");
  assert.ok(Number.isNaN(ids[2]!) && !Number.isNaN(ids[3]!), "summer open at 13:30 UTC");
});

test("TA-04 — DST: London opening range on the day clocks go back still starts at 08:00 local", () => {
  // UK clocks went back 2026-10-25 01:00 UTC. 08:00 BST on the 24th = 07:00 UTC;
  // 08:00 GMT on the 25th = 08:00 UTC.
  const start = Date.UTC(2026, 9, 24, 0, 0);
  const candles = synthetic(start, 48 * 4, 15 * MIN);
  const r = openingRange(candles.map((c) => c.high), candles.map((c) => c.low), candles.map((c) => c.openTime),
    480, 30, "Europe/London", 15 * MIN);
  const at = (utcH: number, day: number) => candles.findIndex((c) => c.openTime === Date.UTC(2026, 9, day, utcH, 0));
  const d1 = at(7, 24);
  const d2 = at(8, 25);
  assert.ok(Number.isNaN(r.high[d1 - 1]!), "nothing before the first 08:00 BST");
  // Hand-derived: bars at 07:00 and 07:15 UTC on the 24th (prices 128, 129).
  assert.equal(r.high[d1 + 1], 130); assert.equal(r.low[d1 + 1], 127);
  assert.equal(r.high[d1 + 10], 130, "held after the window");
  // On the 25th the range is the bars at 08:00 and 08:15 UTC: indices 128, 129.
  assert.equal(candles[d2]!.close, 100 + 128);
  assert.equal(r.high[d2 + 1], 230); assert.equal(r.low[d2 + 1], 227);
  // The bar before the new day's 08:00 GMT still holds the 24th's range.
  assert.equal(r.high[d2 - 1], 130);
});

test("TA-04 — DST: the repeated hour never steps a session key backwards", () => {
  // US clocks went back 2026-11-01 06:00 UTC (02:00 EDT → 01:00 EST). A session
  // starting 01:30 local would otherwise reset at 05:30 UTC, step back, and reset.
  const times = Array.from({ length: 16 }, (_, i) => Date.UTC(2026, 10, 1, 4, 0) + i * 15 * MIN);
  const keys = periodKeys(times, "session", "America/New_York", 15 * MIN, 90);
  for (let i = 1; i < keys.length; i++) assert.ok(keys[i]! >= keys[i - 1]!, `key went back at ${i}`);
  // Exactly one reset: at 01:30 EDT (05:30 UTC).
  const resets = keys.flatMap((k, i) => (i > 0 && k !== keys[i - 1] ? [i] : []));
  assert.deepEqual(resets.map((i) => new Date(times[i]!).toISOString()), ["2026-11-01T05:30:00.000Z"]);
});

// ── gaps and NaN ────────────────────────────────────────────────────────────

test("TA-04 — a missing bar inside a session neither ends it nor is invented", () => {
  const candles = synthetic(Date.UTC(2026, 0, 5, 0, 0), 30 * 24, HOUR).filter((_, i) => i % 24 !== 12);
  const def = studyById("adr")!;
  const out = def.compute({ candles, params: { ...defaultParams(def), length: 3 }, interval: "1h" });
  // Every synthetic day: high − low of 24 hourly bars (12:00 missing) = (p23+1) − (p0−1) = 25.
  const day4 = candles.findIndex((c) => c.openTime === Date.UTC(2026, 0, 8, 0, 0));
  assert.ok(Number.isNaN(out.plots.adr![day4 - 1]!), "two completed days are not three");
  assert.equal(out.plots.adr![day4], 25);
});

test("TA-04 — a NaN price or volume adds nothing to VWAP or TWAP and carries the value", () => {
  const candles = synthetic(Date.UTC(2026, 0, 5, 0, 0), 6, HOUR);
  candles[3] = { ...candles[3]!, volume: Number.NaN };
  const vwap = studyById("vwap")!.compute({ candles, params: defaultParams(studyById("vwap")!), interval: "1h" });
  assert.equal(vwap.plots.vwap![3], vwap.plots.vwap![2]);
  // Hand-derived: hlc3 = p, bars 0..2 prices 100,101,102 volumes 10,11,12.
  assert.ok(Math.abs(vwap.plots.vwap![2]! - (100 * 10 + 101 * 11 + 102 * 12) / 33) < 1e-12);
});

test("TA-04 — RVOL compares with the same wall-clock time of past sessions", () => {
  // 1h bars over 4 UTC days, volume 10 everywhere except 20 on day 3 at 05:00.
  const candles = synthetic(Date.UTC(2026, 0, 5, 0, 0), 96, HOUR).map((c, i) => ({ ...c, volume: i === 72 + 5 ? 20 : 10 }));
  const r = relativeVolumeAtTime(candles.map((c) => c.volume), candles.map((c) => c.openTime), 0, "UTC", HOUR, 3, false);
  assert.ok(Number.isNaN(r[71]!), "two past sessions are not three");
  assert.equal(r[72], 1);
  assert.equal(r[77], 2);
  const cum = relativeVolumeAtTime(candles.map((c) => c.volume), candles.map((c) => c.openTime), 0, "UTC", HOUR, 3, true);
  // Cumulative at 05:00 on day 3: (5·10 + 20) / (6·10) = 70/60.
  assert.ok(Math.abs(cum[77]! - 70 / 60) < 1e-12);
});

// ── timeframes where a study does not apply ─────────────────────────────────

test("TA-04 — on daily bars the time-of-day studies draw nothing and say why", () => {
  const daily = synthetic(Date.UTC(2026, 0, 1), 60, DAY);
  for (const id of ["trading_sessions", "opening_range", "rvol_at_time", "prev_session_hlc"]) {
    const def = studyById(id)!;
    const out = def.compute({ candles: daily, params: defaultParams(def), interval: "1d" });
    assert.match(out.unavailable ?? "", /intraday/i, `${id} gives no reason`);
    for (const series of Object.values(out.plots)) assert.ok(series.every((v) => Number.isNaN(v)), `${id} drew`);
  }
  // ADR and the calendar studies DO apply on daily bars.
  for (const id of ["adr", "vwap", "twap", "mtp_ohl"]) {
    const def = studyById(id)!;
    const out = def.compute({ candles: daily, params: defaultParams(def), interval: "1d" });
    assert.equal(out.unavailable, undefined, `${id} should apply on daily bars`);
  }
});

test("TA-04 — a bar longer than the anchor period is refused, not averaged into garbage", () => {
  // This platform's longest bar is 1d (lib/resolution), so a weekly bar cannot
  // reach a study as a readable interval. The maths refuses it anyway: a weekly
  // bar belongs to no single day, but does belong to a month.
  const weeks = Array.from({ length: 8 }, (_, i) => Date.UTC(2026, 0, 5) + i * 7 * DAY);
  assert.ok(periodKeys(weeks, "session", "UTC", 7 * DAY).every((k) => Number.isNaN(k)));
  assert.ok(periodKeys(weeks, "month", "UTC", 7 * DAY).every((k) => Number.isFinite(k)));
  // A daily bar IS the session-anchor day: every anchor applies, one VWAP reset per bar.
  const daily = synthetic(Date.UTC(2026, 0, 5), 40, DAY);
  for (const anchor of ["session", "week", "month"]) {
    const def = studyById("vwap")!;
    const out = def.compute({ candles: daily, params: { ...defaultParams(def), anchor }, interval: "1d" });
    assert.equal(out.unavailable, undefined, anchor);
  }
  const vwap = studyById("vwap")!;
  const perDay = vwap.compute({ candles: daily, params: defaultParams(vwap), interval: "1d" });
  for (let i = 0; i < daily.length; i++) assert.ok(Math.abs(perDay.plots.vwap![i]! - daily[i]!.close) < 1e-9);
});

test("TA-04 — an interval the study cannot read is said, not drawn as nothing", () => {
  const bars = synthetic(Date.UTC(2026, 0, 5), 30, 7 * DAY);
  for (const id of ["vwap", "twap", "mtp_ohl", "adr", "trading_sessions", "opening_range", "rvol_at_time", "prev_session_hlc"]) {
    const def = studyById(id)!;
    const out = def.compute({ candles: bars, params: defaultParams(def), interval: "1w" });
    assert.match(out.unavailable ?? "", /interval cannot be read/, id);
    for (const series of Object.values(out.plots)) assert.ok(series.every((v) => Number.isNaN(v)), `${id} drew`);
  }
});

test("TA-04 — an opening range the bars cannot form says so", () => {
  const def = studyById("opening_range")!;
  // 1h bars: 30 minutes is not a whole number of bars.
  const out = def.compute({ candles: CANDLES, params: defaultParams(def), interval: "1h" });
  assert.match(out.unavailable ?? "", /whole number of bars/);
  // 1h bars, 60 minutes from 09:30 New York: no bar opens at :30.
  const misaligned = def.compute({ candles: CANDLES, params: { ...defaultParams(def), minutes: 60 }, interval: "1h" });
  assert.match(misaligned.unavailable ?? "", /No bar on this chart opens at 09:30 New York/);
});
