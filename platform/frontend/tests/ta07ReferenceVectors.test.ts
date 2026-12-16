/**
 * TA-07 studies, checked against values we did not compute with this code.
 *
 * `fixtures/ta07/gen_ta07.py` runs TA-Lib (the C library, via its Python
 * wrapper) on the same BTCUSDT 4h bars and writes one vector per study; each
 * vector also records how far pandas-ta-classic's own implementation
 * (talib=False) is from TA-Lib, so a convention difference is visible rather
 * than hidden. Regenerate with the campaign oracle venv:
 *
 *   <venv>/bin/python -I tests/fixtures/ta07/gen_ta07.py tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta07
 *
 * Asserted per study: identical na positions over the first 300 real bars,
 * every value within 1e-9 relative (1e-8 for the Hilbert-transform family,
 * whose two independent implementations themselves agree to ~1e-10), the value
 * at the parity bar over all 2000 bars, and the first bar with a value.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CATEGORY_LABELS, populatedCategories, searchStudies, studyById } from "../lib/native/catalog";
import { TA07_STUDIES } from "../lib/native/batches/ta07Studies";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import { superSmoother, trima, vidya } from "../lib/ta/batches/ta07";
import type { Candle } from "../lib/types";

interface Vector {
  study: string;
  reference: string;
  fixture: { sha256: string; parity_bar: { index: number; openTime: number } };
  first_valid_index: Record<string, number | null>;
  at_parity_bar: Record<string, number | null>;
  plots: Record<string, (number | null)[]>;
}

const RAW = fs.readFileSync(path.join(__dirname, "fixtures", "binance-btcusdt-4h.json"));
const CANDLES: Candle[] = (JSON.parse(RAW.toString("utf8")) as { rows: number[][] }).rows.map((r) => ({
  symbol: "BTCUSDT", interval: "4h",
  openTime: r[0]!, closeTime: r[0]! + 4 * 3_600_000 - 1,
  open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]!,
}));
const load = (id: string): Vector =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "ta07", `${id}.json`), "utf8")) as Vector;

function sameSeries(where: string, mine: readonly number[], expected: readonly (number | null)[], tol: number): void {
  assert.ok(mine.length >= expected.length, `${where}: produced ${mine.length} bars`);
  for (let i = 0; i < expected.length; i++) {
    const e = expected[i];
    const m = mine[i]!;
    if (e === null || e === undefined) {
      assert.ok(Number.isNaN(m), `${where}[${i}]: expected na, got ${m}`);
      continue;
    }
    assert.ok(Number.isFinite(m), `${where}[${i}]: expected ${e}, got ${m}`);
    const rel = Math.abs(m - e) / Math.max(1, Math.abs(e));
    assert.ok(rel <= tol, `${where}[${i}]: expected ${e}, got ${m} (rel ${rel.toExponential(2)})`);
  }
}

function sameValue(where: string, mine: number, expected: number | null, tol: number): void {
  if (expected === null) { assert.ok(Number.isNaN(mine), `${where}: expected na, got ${mine}`); return; }
  const rel = Math.abs(mine - expected) / Math.max(1, Math.abs(expected));
  assert.ok(rel <= tol, `${where}: expected ${expected}, got ${mine} (rel ${rel.toExponential(2)})`);
}

interface Case {
  /** Vector file in fixtures/ta07 (= the study id unless a variant). */
  file: string;
  id: string;
  /** The study's own params; must equal its defaults unless `defaults: false`. */
  params: NativeParams;
  /** vector series → plot id */
  plots: Record<string, string>;
  defaults?: false;
  tolerance?: number;
}

const HT = 1e-8;
const CASES: Case[] = [
  // ── batch 1 ──
  { file: "t3", id: "t3", params: { length: 5, vfactor: 0.7, source: "close" }, plots: { t3: "t3" } },
  { file: "trima", id: "trima", params: { length: 20, source: "close" }, plots: { trima: "trima" } },
  { file: "zlema", id: "zlema", params: { length: 20, source: "close" }, plots: { zlema: "zlema" } },
  { file: "vidya", id: "vidya", params: { length: 20, cmoLength: 9, source: "close" }, plots: { vidya: "vidya" } },
  { file: "frama", id: "frama", params: { length: 16 }, plots: { frama: "frama" } },
  { file: "mama", id: "mama", params: { fastLimit: 0.5, slowLimit: 0.05, source: "close" }, plots: { mama: "mama", fama: "fama" } },
  { file: "ht_trendline", id: "ht_trendline", params: { source: "close" }, plots: { trendline: "trendline" }, tolerance: HT },
  { file: "super_smoother", id: "super_smoother", params: { length: 10, source: "close" }, plots: { ssf: "super_smoother" } },
  {
    file: "accbands", id: "accbands", params: { length: 20, factor: 4 },
    plots: { upper: "upper", middle: "middle", lower: "lower" },
  },
  { file: "ht_dcperiod", id: "ht_dcperiod", params: { source: "close" }, plots: { period: "period" }, tolerance: HT },
  { file: "ht_dcphase", id: "ht_dcphase", params: { source: "close" }, plots: { phase: "phase" }, tolerance: HT },
  {
    file: "ht_phasor", id: "ht_phasor", params: { source: "close" },
    plots: { inphase: "inphase", quadrature: "quadrature" }, tolerance: HT,
  },
  { file: "ht_sine", id: "ht_sine", params: { source: "close" }, plots: { sine: "sine", leadsine: "leadsine" }, tolerance: HT },
  { file: "ht_trendmode", id: "ht_trendmode", params: { source: "close" }, plots: { mode: "mode" }, tolerance: HT },
];

test("TA-07 — the vectors were made from the bars this test reads, by an independent library", () => {
  const sha = createHash("sha256").update(RAW).digest("hex");
  for (const c of CASES) {
    const v = load(c.file);
    assert.equal(v.study, c.file);
    assert.equal(v.fixture.sha256, sha, `${c.file}: vector computed from a different fixture`);
    assert.equal(CANDLES[v.fixture.parity_bar.index]!.openTime, v.fixture.parity_bar.openTime);
    assert.match(v.reference, /^(TA-Lib|pandas-ta-classic) /, `${c.file}: reference library not recorded`);
  }
});

test("TA-07 — every study is registered, and each default vector uses the study's defaults", () => {
  for (const c of CASES) {
    const def = studyById(c.id);
    assert.ok(def, `${c.id} is not in the registry`);
    if (c.defaults !== false) {
      assert.deepEqual(normalizeParams(def, c.params), defaultParams(def),
        `${c.id}: the vector was computed with non-default params`);
    }
    for (const plot of Object.values(c.plots)) {
      assert.ok(def.plots.some((p) => p.id === plot), `${c.id} has no plot ${plot}`);
    }
  }
  // Every TA-07 study has a vector: nothing in this batch ships unchecked.
  const checked = new Set(CASES.map((c) => c.id));
  for (const def of TA07_STUDIES) assert.ok(checked.has(def.id), `${def.id} has no reference vector`);
});

for (const c of CASES) {
  test(`TA-07 — ${c.file} matches the reference, na positions included`, () => {
    const def = studyById(c.id)!;
    const v = load(c.file);
    const tol = c.tolerance ?? 1e-9;
    const n = Object.values(v.plots)[0]!.length;
    const params = normalizeParams(def, c.params);
    const head = def.compute({ candles: CANDLES.slice(0, n), params, interval: "4h" });
    const full = def.compute({ candles: CANDLES, params, interval: "4h" });
    for (const [vectorId, plotId] of Object.entries(c.plots)) {
      sameSeries(`${c.file}:${plotId}`, head.plots[plotId]!, v.plots[vectorId]!, tol);
      sameValue(`${c.file}:${plotId} @parity bar`, full.plots[plotId]![v.fixture.parity_bar.index]!,
        v.at_parity_bar[vectorId]!, tol);
      const firstValid = head.plots[plotId]!.findIndex((x) => !Number.isNaN(x));
      assert.equal(firstValid === -1 ? null : firstValid, v.first_valid_index[vectorId],
        `${c.file}:${plotId} warm-up length`);
    }
  });
}

test("TA-07 — the new studies are found by the names traders type, and Cycles is a labelled category", () => {
  const first = (q: string) => searchStudies(q)[0]?.id;
  assert.equal(first("T3"), "t3");
  assert.equal(first("TRIMA"), "trima");
  assert.equal(first("ZLEMA"), "zlema");
  assert.equal(first("VIDYA"), "vidya");
  assert.equal(first("FRAMA"), "frama");
  assert.equal(first("MAMA"), "mama");
  assert.equal(first("super smoother"), "super_smoother");
  assert.equal(first("acceleration bands"), "accbands");
  assert.equal(first("dominant cycle"), "ht_dcperiod");
  assert.equal(first("sine wave"), "ht_sine");
  assert.ok(populatedCategories().includes("cycles"));
  assert.equal(CATEGORY_LABELS.cycles, "Cycles");
});

test("TA-07 — hand-worked edge cases the fixture does not reach", () => {
  // TRIMA's two SMAs: odd n=5 is SMA3 of SMA3 (weights 1,2,3,2,1)/9; even n=4 is
  // SMA3 of SMA2 (weights 1,2,2,1)/6.
  const x = [1, 2, 3, 4, 5, 6, 7];
  assert.ok(Math.abs(trima(x, 5)[4]! - (1 * 1 + 2 * 2 + 3 * 3 + 2 * 4 + 1 * 5) / 9) < 1e-12);
  assert.ok(Math.abs(trima(x, 4)[3]! - (1 * 1 + 2 * 2 + 2 * 3 + 1 * 4) / 6) < 1e-12);
  assert.ok(Number.isNaN(trima(x, 4)[2]!));
  // VIDYA on a flat series never moves off the first price (|CMO| = 0).
  const flat = vidya([5, 5, 5, 5, 5, 5], 3, 2);
  assert.deepEqual(flat.map((v) => (Number.isNaN(v) ? null : v)), [null, null, 5, 5, 5, 5]);
  // The Super Smoother is unit-gain: a constant series stays that constant.
  const ss = superSmoother(new Array(30).fill(7), 10);
  assert.ok(Number.isNaN(ss[8]!));
  for (let i = 9; i < 30; i++) assert.ok(Math.abs(ss[i]! - 7) < 1e-12, `ssf[${i}] = ${ss[i]}`);
});
