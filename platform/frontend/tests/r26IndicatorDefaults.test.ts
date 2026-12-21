/**
 * R26-D1 — indicator defaults and warm-up against their documented definitions.
 *
 * Golden values here are computed BY HAND from the public definitions (the
 * Pine v5 reference manual's `ta.dmi` / `ta.rma` / `ta.tr`, TradingView's
 * built-in "Moving Average Exponential" and "Pivot Points Standard" sources as
 * the owner's `indicators2.rtf` carries them). The long-series checks live in
 * `r25IndicatorCompatibility.test.ts` (2,000 real bars against an independent
 * implementation written in that test).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { adx, pivotLevels } from "@/lib/ta/core";
import { pivotPointsStudy } from "@/lib/native/levels";
import { runNativeStudy, newNativeStudy } from "@/lib/native/compute";
import { studyById } from "@/lib/native/catalog";
import { defaultParams, normalizeParams } from "@/lib/native/registry";
import type { Candle } from "@/lib/types";

const bars = (closes: number[]): Candle[] => closes.map((c, i) => ({
  openTime: Date.UTC(2026, 0, 1) + i * 4 * 3_600_000, closeTime: Date.UTC(2026, 0, 1) + (i + 1) * 4 * 3_600_000 - 1,
  open: c, high: c, low: c, close: c, volume: 1,
}) as Candle);

const close6 = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// ── +DI / −DI / ADX warm-up ────────────────────────────────────────────────
//
//  bar  high  low  close   +DM  −DM  TR (ta.tr: na on bar 0)
//   0    10    8     9      na   na   na
//   1    12    9    11       2    0   max(3, 3, 0) = 3
//   2    13   10    12       1    0   max(3, 2, 1) = 3
//   3    12    9    10       0    1   max(3, 0, 3) = 3
//   4    11    7     8       0    2   max(4, 1, 3) = 4
//
// len = 2 (rma α = 1/2, seeded with the SMA of bars 1–2):
//   bar 2: TRs 3, +DMs 1.5, −DMs 0      → +DI 50,      −DI 0,       DX 100
//   bar 3: TRs 3, +DMs 0.75, −DMs 0.5   → +DI 25,      −DI 16.667,  DX 20
//          ADX(2) seed = (100 + 20) / 2 = 60
//   bar 4: TRs 3.5, +DMs 0.375, −DMs 1.25 → +DI 10.714…, −DI 35.714…, DX 53.846…
//          ADX = (53.846… + 60) / 2 = 56.923…
// Seeding the true range from bar 0 (high − low = 2, the pre-R26 code) gives
// TRs 2.75 at bar 2 and +DI 54.5 instead of 50.
const H = [10, 12, 13, 12, 11];
const L = [8, 9, 10, 9, 7];
const C = [9, 11, 12, 10, 8];

test("R26-D1 — +DI/−DI/ADX(2,2) equal a hand computation of the Pine ta.dmi definition", () => {
  const out = adx(H, L, C, 2, 2);
  const want = {
    plusDi: [NaN, NaN, 50, 25, 0.375 / 3.5 * 100],
    minusDi: [NaN, NaN, 0, 0.5 / 3 * 100, 1.25 / 3.5 * 100],
    adx: [NaN, NaN, NaN, 60, NaN],
  };
  // ADX at bar 4 spelled out: DX = |10.714 − 35.714| / (10.714 + 35.714) × 100.
  const p4 = 0.375 / 3.5 * 100;
  const m4 = 1.25 / 3.5 * 100;
  want.adx[4] = (Math.abs(p4 - m4) / (p4 + m4) * 100 + 60) / 2;
  for (const key of ["plusDi", "minusDi", "adx"] as const) {
    want[key].forEach((w, i) => {
      const got = out[key][i]!;
      if (Number.isNaN(w)) assert.ok(Number.isNaN(got), `${key}[${i}] should be na, got ${got}`);
      else assert.ok(close6(got, w), `${key}[${i}] = ${got}, want ${w}`);
    });
  }
  assert.ok(close6(out.adx[4]!, 56.92307692307692));
});

test("R26-D1 — no range leaves DI na (fixnan has nothing to repeat) and a zero DI sum divides by 1", () => {
  // TR = 0 everywhere → DI stays na (fixnan has nothing to repeat); a positive
  // TR with no directional movement gives DI 0, DI sum 0, and DX 0 (not na).
  const flat = adx([5, 5, 5, 5, 5], [5, 5, 5, 5, 5], [5, 5, 5, 5, 5], 2, 2);
  assert.ok(flat.plusDi.every((x) => Number.isNaN(x)), "no range at all: DI is na");
  // Range but no directional movement (inside bars around a constant close).
  const hi = [6, 6, 6, 6, 6, 6];
  const lo = [4, 4, 4, 4, 4, 4];
  const cl = [5, 5, 5, 5, 5, 5];
  const still = adx(hi, lo, cl, 2, 2);
  assert.deepEqual(still.plusDi.slice(2), [0, 0, 0, 0]);
  assert.deepEqual(still.minusDi.slice(2), [0, 0, 0, 0]);
  assert.deepEqual(still.adx.slice(3), [0, 0, 0], "sum == 0 ? 1 : sum → DX 0, not na");
});

// ── Moving Average default ─────────────────────────────────────────────────

test("R26-D1 — Moving Average defaults to EMA 9 (TradingView's MA Exponential / MA Simple default length)", () => {
  const def = studyById("ma")!;
  assert.deepEqual(defaultParams(def), { maType: "EMA", length: 9, source: "close" });
  // Hand check, closes 1…10: the EMA(9) seed at bar 8 is the SMA of 1…9 = 5,
  // then α = 2/(9+1) = 0.2: bar 9 = 0.2·10 + 0.8·5 = 6.
  const out = def.compute({ candles: bars([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), params: defaultParams(def), interval: "4h" })
    .plots.ma as number[];
  assert.ok(out.slice(0, 8).every((x) => Number.isNaN(x)));
  assert.ok(close6(out[8]!, 5) && close6(out[9]!, 6), `got ${out[8]}, ${out[9]}`);
});

test("R26-D1 — a saved Moving Average keeps its own length; only a missing length takes the new default", () => {
  const def = studyById("ma")!;
  // Every study this app saves stores all of its inputs (defaultParams), so a
  // study saved as "EMA 50" — by choice or as the old default — stays EMA 50.
  assert.equal(normalizeParams(def, { maType: "EMA", length: 50, source: "close" }).length, 50);
  assert.equal(normalizeParams(def, { maType: "SMA", length: 200, source: "hl2" }).length, 200);
  assert.equal(normalizeParams(def, { maType: "SMA" }).length, 9);
});

// ── Pivot Points Standard "Auto" on daily and longer charts ────────────────

/** One bar per UTC day from 2023-01-01 to 2025-03-31; price = year·100 + month. */
const DAILY: Candle[] = [];
for (let t = Date.UTC(2023, 0, 1); t < Date.UTC(2025, 3, 1); t += 86_400_000) {
  const d = new Date(t);
  const base = d.getUTCFullYear() * 100 + d.getUTCMonth();
  DAILY.push({ openTime: t, closeTime: t + 86_399_999, open: base, high: base + 1 + d.getUTCDate() / 100,
    low: base - 1, close: base + 0.5, volume: 1 } as Candle);
}

function drawnSpans(bars: Candle[], interval: string): { x1: number; x2: number; y1: number }[] {
  const study = { ...newNativeStudy(pivotPointsStudy, "pv"), params: { ...defaultParams(pivotPointsStudy), lookBack: 50 } };
  return runNativeStudy(pivotPointsStudy, study, bars, interval, 2).drawings!.lines;
}

test("R26-D1 — Auto on a 1D chart draws MONTHLY pivots, on 1W and 1M charts YEARLY pivots", () => {
  // 1D: the March 2025 segment comes from February 2025 (high = base + 1 + 28/100).
  const daily = drawnSpans(DAILY, "1d");
  const march = daily.filter((l) => l.x1 === Date.UTC(2025, 2, 1) / 1000);
  assert.ok(march.length > 0, "a segment for March 2025");
  assert.equal(march[0]!.x2, Date.UTC(2025, 3, 1) / 1000);
  const feb = { open: 202501, high: 202501 + 1 + 0.28, low: 202500, close: 202501.5 };
  assert.ok(march.some((l) => Math.abs(l.y1 - (feb.high + feb.low + feb.close) / 3) < 1e-9),
    "P of March = (H+L+C)/3 of February");
  assert.equal(pivotLevels(feb, "Traditional")[0]!.name, "P");
  // 1W / 1M (calendar resolutions; fold the same days into ISO weeks / months):
  // 2025 is governed by calendar 2024: H = 202411 + 1.31, L = 202399, C = 202411.5.
  const y2024 = { open: 202400, high: 202411 + 1 + 0.31, low: 202399, close: 202411.5 };
  const wantP = (y2024.high + y2024.low + y2024.close) / 3;
  for (const interval of ["1W", "1M"]) {
    const lines = drawnSpans(DAILY, interval);
    const y2025 = lines.filter((l) => l.x1 === Date.UTC(2025, 0, 1) / 1000);
    assert.ok(y2025.length > 0, `${interval}: a segment starting 2025-01-01`);
    assert.equal(y2025[0]!.x2, Date.UTC(2026, 0, 1) / 1000, `${interval}: the segment spans the year`);
    assert.ok(y2025.some((l) => Math.abs(l.y1 - wantP) < 1e-9), `${interval}: P = (H+L+C)/3 of 2024`);
  }
});

// ── Library strategy names ─────────────────────────────────────────────────

test("R26-D1 — a library strategy is found by its name and by the strategy() title it had before", async () => {
  const { scriptMatches, FORMER_LIBRARY_TITLES } = await import("@/lib/scriptCatalogue");
  assert.equal(Object.keys(FORMER_LIBRARY_TITLES).length, 4);
  for (const [name, old] of Object.entries(FORMER_LIBRARY_TITLES)) {
    assert.ok(scriptMatches(name, old), `"${old}" finds ${name}`);
    assert.ok(scriptMatches(name, name));
  }
  assert.ok(!scriptMatches("EMA Crossover Strategy", "RSI Mean Reversion with SL/TP"));
});

// ── Tester: the close-based stop / target fill is said, not changed ────────

test("R26-D1 — the tester states how stops and targets fill, from the run's own engine corrections", async () => {
  const { fillModelNotes } = await import("@/lib/backtestFigures");
  const byDefault = fillModelNotes("native", null);
  assert.match(byDefault.heading, /engine default/);
  assert.ok(byDefault.notes.some((n) => /fills at that bar's CLOSE/.test(n) && /TradingView fills at the order price/.test(n)));
  assert.ok(byDefault.notes.some((n) => /bar magnifier/.test(n)));
  const legacy = fillModelNotes("native", { engineFingerprint: "engine:v2-corrected:netAvgTrade+lotDustExit" });
  assert.doesNotMatch(legacy.heading, /default/);
  assert.ok(legacy.notes.some((n) => /fill at their own price/.test(n)));
  assert.ok(!legacy.notes.some((n) => /bar magnifier/.test(n)));
  const recorded = fillModelNotes("native", { engineFingerprint: "engine:v2-corrected:executableCloseFills+barMagnifier" });
  assert.ok(recorded.notes.some((n) => /CLOSE/.test(n)));
  const pine = fillModelNotes("pine", null);
  assert.ok(pine.notes.some((n) => /fill at their own price/.test(n)));
  assert.ok(!pine.notes.some((n) => /CLOSE/.test(n)));
});
