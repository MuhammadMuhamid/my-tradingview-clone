/**
 * TA-05 structure studies, checked against values we did not compute with this
 * code.
 *
 * ── Where the expected numbers come from ───────────────────────────────────
 *
 * `fixtures/ta05/ref_structure.py` is a stdlib-only Python implementation of
 * each study from the TradingView script it is named after (zig-zag of Auto
 * Fib Retracement, Williams Fractals, the Divergence Indicator) or from the
 * study's own help text (trendlines, fib extension, Andrews pitchfork). Its
 * RSI matches TA-Lib's to 4e-14 and its ATR matches TA-Lib's once the seed has
 * decayed (TradingView's tr on bar 0 is high − low; TA-Lib skips bar 0).
 * Regenerate with (from a scratch directory):
 *
 *   python3 -I <frontend>/tests/fixtures/ta05/ref_structure.py \
 *     <frontend>/tests/fixtures/nearusdt-1h.json <frontend>/tests/fixtures/ta05
 *
 * The hand-derived cases below pin each formula on bars small enough to check
 * on paper, and the confirmation tests prove that no pivot reaches a value
 * before the bar at which it became knowable.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { searchStudies, studyById } from "../lib/native/catalog";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import {
  andrewsPitchfork, fibExtensionPrice, pitchforkAt, williamsFractals, zigZagPivots, zigZagWindow,
} from "../lib/ta/batches/structure";
import type { Candle } from "../lib/types";

const HOUR = 3_600_000;
const FIXTURE_FILE = path.join(__dirname, "fixtures", "nearusdt-1h.json");
const RAW = fs.readFileSync(FIXTURE_FILE);
const CANDLES: Candle[] = (JSON.parse(RAW.toString("utf8")) as { bars: number[][] }).bars.map((r) => ({
  symbol: "NEARUSDT", interval: "1h",
  openTime: r[0]!, closeTime: r[0]! + HOUR - 1,
  open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]!,
}));
const HIGH = CANDLES.map((c) => c.high);
const LOW = CANDLES.map((c) => c.low);
const CLOSE = CANDLES.map((c) => c.close);

interface Point { index: number; price: number; isHigh: boolean; confirmIndex: number }
interface Vector {
  case: string;
  study: string;
  params: NativeParams;
  fixture: { sha256: string };
  plots?: Record<string, (number | null)[]>;
  points?: Point[];
}

const DIR = path.join(__dirname, "fixtures", "ta05");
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
    const rel = Math.abs(m - e) / Math.max(1, Math.abs(e));
    assert.ok(rel <= TOLERANCE, `${where}[${i}]: expected ${e}, got ${m}`);
  }
}

function candlesOf(high: number[], low: number[], close?: number[]): Candle[] {
  return high.map((h, i) => ({
    symbol: "X", interval: "1h", openTime: Date.UTC(2026, 0, 1) + i * HOUR,
    closeTime: Date.UTC(2026, 0, 1) + (i + 1) * HOUR - 1,
    open: close?.[i] ?? (h + low[i]!) / 2, high: h, low: low[i]!, close: close?.[i] ?? (h + low[i]!) / 2, volume: 1,
  }));
}

const run = (id: string, candles: readonly Candle[], params?: NativeParams) => {
  const def = studyById(id)!;
  return def.compute({ candles, params: normalizeParams(def, params ?? {}), interval: "1h" });
};

// ── registration ────────────────────────────────────────────────────────────

test("TA-05 — the batch is registered once, with no duplicate of an existing study", () => {
  for (const id of ["zigzag", "williams_fractals", "auto_fib_ext", "auto_trendlines", "auto_pitchfork", "rsi_divergence"]) {
    assert.ok(studyById(id), `${id} not registered`);
  }
  // DeMark pivots belong on `pivots` as a type, not as a second pivots study.
  assert.equal(studyById("pivots_dm"), null);
  // Search lands on the study a TradingView user means.
  const expected: Record<string, string> = {
    "zig zag": "zigzag", "williams fractals": "williams_fractals", "fractals": "williams_fractals",
    "auto fib extension": "auto_fib_ext", "auto fib retracement": "auto_fib", "pitchfork": "auto_pitchfork",
    "auto trendlines": "auto_trendlines", "rsi divergence": "rsi_divergence", "pivot points high low": "swings",
  };
  for (const [query, id] of Object.entries(expected)) assert.equal(searchStudies(query)[0]?.id, id, query);
  // Projected levels and lines never refit the price scale.
  for (const id of ["auto_fib_ext", "auto_trendlines", "auto_pitchfork"]) assert.equal(studyById(id)!.autoscale, "exclude", id);
  // Nothing that can repaint is offered as another study's source.
  for (const id of ["williams_fractals", "auto_fib_ext", "auto_trendlines", "auto_pitchfork"]) {
    assert.ok(studyById(id)!.plots.every((p) => p.notASource || p.drawingOnly), id);
  }
  const div = studyById("rsi_divergence")!;
  assert.deepEqual(div.plots.filter((p) => !p.notASource).map((p) => p.id), ["rsi"]);
});

// ── independent vectors ─────────────────────────────────────────────────────

test("TA-05 — every vector was made from the bars this test reads, with real inputs", () => {
  assert.ok(VECTORS.length >= 13, `only ${VECTORS.length} vectors`);
  const sha = createHash("sha256").update(RAW).digest("hex");
  for (const v of VECTORS) {
    assert.equal(v.fixture.sha256, sha, v.case);
    const def = studyById(v.study)!;
    const normal = normalizeParams(def, v.params);
    for (const [k, value] of Object.entries(v.params)) assert.equal(normal[k], value, `${v.case}.${k}`);
    for (const plot of Object.keys(v.plots ?? {})) assert.ok(def.plots.some((p) => p.id === plot), `${v.study}.${plot}`);
  }
});

for (const v of VECTORS.filter((x) => x.plots)) {
  test(`TA-05 — ${v.case} matches the independent reference on every bar`, () => {
    const out = run(v.study, CANDLES, v.params);
    for (const [plot, expected] of Object.entries(v.plots!)) sameSeries(`${v.case}:${plot}`, out.plots[plot]!, expected);
  });
}

for (const v of VECTORS.filter((x) => x.points)) {
  test(`TA-05 — ${v.case}: the same zig-zag points, and the chart draws exactly them`, () => {
    const deviation = Number(v.params.deviation);
    const depth = Number(v.params.depth);
    const mine = zigZagPivots(HIGH, LOW, CLOSE, deviation, depth);
    assert.equal(mine.length, v.points!.length, "point count");
    v.points!.forEach((p, k) => {
      assert.equal(mine[k]!.index, p.index, `point ${k} bar`);
      assert.equal(mine[k]!.price, p.price, `point ${k} price`);
      assert.equal(mine[k]!.isHigh, p.isHigh, `point ${k} side`);
      assert.equal(mine[k]!.confirmIndex, p.confirmIndex, `point ${k} confirmation`);
    });
    const out = run("zigzag", CANDLES, v.params);
    const lines = out.drawings!.lines;
    assert.equal(lines.length, v.points!.length - 1);
    lines.forEach((ln, k) => {
      const a = v.points![k]!;
      const b = v.points![k + 1]!;
      assert.equal(ln.x1, Math.floor(CANDLES[a.index]!.openTime / 1000));
      assert.equal(ln.x2, Math.floor(CANDLES[b.index]!.openTime / 1000));
      assert.deepEqual([ln.y1, ln.y2], [a.price, b.price]);
    });
  });
}

// ── confirmation: nothing is known before it could be ──────────────────────

test("TA-05 — fractal and divergence marks never change once their bar has closed", () => {
  const cases: [string, NativeParams][] = [
    ["williams_fractals", { periods: 2 }], ["williams_fractals", { periods: 5 }],
    ["rsi_divergence", {}], ["rsi_divergence", { length: 9, left: 3, right: 2, rangeLower: 2, rangeUpper: 40 }],
  ];
  for (const [id, params] of cases) {
    const full = run(id, CANDLES, params);
    for (const cut of [137, 400, 401, 402, 777]) {
      const head = run(id, CANDLES.slice(0, cut), params);
      for (const [plot, series] of Object.entries(head.plots)) {
        for (let i = 0; i < cut; i++) {
          assert.ok(Object.is(series[i], full.plots[plot]![i]), `${id}:${plot}[${i}] at cut ${cut}`);
        }
      }
    }
  }
});

test("TA-05 — a zig-zag point, fib extension or pitchfork never uses a pivot before its confirmation bar", () => {
  for (let cut = 60; cut <= CANDLES.length; cut += 47) {
    const h = HIGH.slice(0, cut);
    const l = LOW.slice(0, cut);
    const c = CLOSE.slice(0, cut);
    const points = zigZagPivots(h, l, c, 3, 10);
    for (const p of points) assert.ok(p.confirmIndex <= cut - 1, `cut ${cut}: point at ${p.index} confirmed at ${p.confirmIndex}`);
    // Every point but the newest is final: the full run has it too.
    const later = zigZagPivots(HIGH, LOW, CLOSE, 3, 10);
    points.slice(0, -1).forEach((p, k) => assert.deepEqual(later[k], p, `cut ${cut}: point ${k} was revised`));
    if (points.length < 3) continue;
    const [a, b, cc] = points.slice(-3) as [typeof points[0], typeof points[0], typeof points[0]];
    const candles = CANDLES.slice(0, cut);
    const ext = run("auto_fib_ext", candles, { deviation: 3, depth: 10 });
    assert.ok(Math.abs(ext.plots.fib_1![cut - 1]! - (cc.price + b.price - a.price)) < 1e-12, `cut ${cut}`);
    const fork = run("auto_pitchfork", candles, { deviation: 3, depth: 10 });
    assert.ok(Number.isFinite(fork.plots.median![cut - 1]!), `cut ${cut}`);
  }
});

test("TA-05 — warm-up: zig-zag points appear exactly floor(depth/2) bars after their pivot", () => {
  assert.equal(zigZagWindow(10), 5);
  assert.equal(zigZagWindow(4), 2);
  assert.equal(zigZagWindow(31), 15);
});

// ── hand-derived ────────────────────────────────────────────────────────────

test("TA-05 — fib extension: a leg 100→200 pulled back to 150 puts 1 at 250 and 1.618 at 311.8", () => {
  const p = (index: number, price: number, isHigh: boolean) => ({ index, price, isHigh, confirmIndex: index, changePct: NaN });
  const ext = { a: p(0, 100, false), b: p(10, 200, true), c: p(20, 150, false) };
  assert.equal(fibExtensionPrice(ext, 0), 150);
  assert.equal(fibExtensionPrice(ext, 1), 250);
  assert.ok(Math.abs(fibExtensionPrice(ext, 1.618) - 311.8) < 1e-9);
  assert.ok(Math.abs(fibExtensionPrice(ext, 0.618) - 211.8) < 1e-9);
});

test("TA-05 — pitchfork: median from P1 through the P2–P3 midpoint, tines parallel through P2 and P3", () => {
  // P1 (0, 100), P2 (10, 200) high, P3 (20, 150): midpoint (15, 175), slope 75/15 = 5.
  const f = andrewsPitchfork({ index: 0, price: 100 }, { index: 10, price: 200 }, { index: 20, price: 150 }, true);
  assert.equal(f.slope, 5);
  assert.deepEqual(pitchforkAt(f, 30), { median: 250, upper: 300, lower: 200 });
  assert.deepEqual(pitchforkAt(f, 15), { median: 175, upper: 225, lower: 125 });
});

test("TA-05 — Williams fractal: up to four equal highs before the bar are allowed, after it none", () => {
  // highs 1 2 3 3 2 1 0: bar 3 has a flat top on its left (bar 2 equal), two lower
  // on each side beyond that → an up fractal, stored at bar 5 (= 3 + 2).
  // Bar 2 is not: bar 3 after it is not strictly lower.
  const high = [1, 2, 3, 3, 2, 1, 0];
  const low = high.map((h) => h - 0.5);
  const r = williamsFractals(high, low, 2);
  assert.deepEqual(r.up.map((v, i) => (Number.isNaN(v) ? null : [i, v])).filter(Boolean), [[5, 3]]);
  // The study draws it back on bar 3.
  const out = run("williams_fractals", candlesOf(high, low), { periods: 2 });
  assert.deepEqual(out.plotOffsets, { up: -2, down: -2 });
  // Five equal highs before the bar are one too many.
  const tooFlat = [1, 2, 5, 5, 5, 5, 5, 5, 4, 3];
  const r2 = williamsFractals(tooFlat, tooFlat.map((h) => h - 0.5), 2);
  assert.ok(Number.isNaN(r2.up[9]!), "bar 7 has five equal highs before it");
  // Four are allowed: drop one.
  const flat4 = [1, 2, 5, 5, 5, 5, 5, 4, 3];
  const r3 = williamsFractals(flat4, flat4.map((h) => h - 0.5), 2);
  assert.equal(r3.up[8], 5);
});

test("TA-05 — trendline: rising support through two higher swing lows, extended along its slope", () => {
  // A flat 100/99 range with swing lows at bar 10 (90) and bar 30 (95), left = right = 3.
  const n = 60;
  const low = Array.from({ length: n }, (_, i) => (i === 10 ? 90 : i === 30 ? 95 : 99));
  const high = Array.from({ length: n }, () => 101);
  const out = run("auto_trendlines", candlesOf(high, low), { left: 3, right: 3, count: 1 });
  // Slope (95 − 90) / 20 = 0.25; bar 50 → 90 + 0.25 · 40 = 100.
  assert.equal(out.plots.up1![50], 100);
  assert.equal(out.plots.up1![10], 90);
  assert.ok(Number.isNaN(out.plots.up1![9]!));
  assert.ok(out.plots.down1!.every((v) => Number.isNaN(v)), "flat highs make no falling line");
  // Before bar 33 (30 + 3) the second low is unconfirmed: a prefix has no line.
  const head = run("auto_trendlines", candlesOf(high, low).slice(0, 33), { left: 3, right: 3, count: 1 });
  assert.ok(head.plots.up1!.every((v) => Number.isNaN(v)));
});

test("TA-05 — RSI divergence marks are the RSI at the pivot, stored R bars later and drawn back on it", () => {
  const params = defaultParams(studyById("rsi_divergence")!);
  const out = run("rsi_divergence", CANDLES, params);
  const right = Number(params.right);
  assert.deepEqual(out.plotOffsets, { bull: -right, hiddenBull: -right, bear: -right, hiddenBear: -right });
  let marks = 0;
  for (const plot of ["bull", "hiddenBull", "bear", "hiddenBear"]) {
    out.plots[plot]!.forEach((v, t) => {
      if (Number.isNaN(v)) return;
      marks++;
      assert.equal(v, out.plots.rsi![t - right], `${plot}[${t}]`);
    });
  }
  assert.ok(marks > 0);
});
