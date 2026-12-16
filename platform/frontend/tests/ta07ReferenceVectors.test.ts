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
import { SQUEEZE_STATE_COLORS, TA07_STUDIES } from "../lib/native/batches/ta07Studies";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import {
  percentileNearestRank, rollingKurtosis, rollingSkew, rollingSortino, superSmoother, trima, vidya, williamsAccumDist,
} from "../lib/ta/batches/ta07";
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

function sameSeries(
  where: string, mine: readonly number[], expected: readonly (number | null)[], tol: number, from = 0
): void {
  assert.ok(mine.length >= expected.length, `${where}: produced ${mine.length} bars`);
  assert.ok(from < expected.length - 100, `${where}: fewer than 100 compared bars`);
  for (let i = 0; i < expected.length; i++) {
    const e = expected[i];
    const m = mine[i]!;
    if (e === null || e === undefined) {
      assert.ok(Number.isNaN(m), `${where}[${i}]: expected na, got ${m}`);
      continue;
    }
    assert.ok(Number.isFinite(m), `${where}[${i}]: expected ${e}, got ${m}`);
    if (i < from) continue;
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
  /**
   * Values are compared from this bar on; na positions everywhere. For a study
   * whose first few hundred bars are a seeding convention on which the
   * reference libraries themselves disagree (the vector's notes say which),
   * and whose values then agree to 1e-12.
   */
  convergedFrom?: number;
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
  // ── batch 2 ──
  { file: "kdj", id: "kdj", params: { length: 9, kSmooth: 3, dSmooth: 3 }, plots: { k: "k", d: "d", j: "j" } },
  {
    file: "stc", id: "stc", params: { cycleLength: 10, fastLength: 23, slowLength: 50, source: "close" },
    plots: { stc: "stc" }, convergedFrom: 240,
  },
  {
    file: "squeeze_momentum", id: "squeeze_momentum", params: { bbLength: 20, bbMult: 2, kcLength: 20, kcMult: 1.5 },
    plots: { momentum: "momentum" },
  },
  {
    file: "wavetrend", id: "wavetrend", params: { channelLength: 10, averageLength: 21, signalLength: 4 },
    plots: { wt1: "wt1", wt2: "wt2" },
  },
  { file: "accelerator", id: "accelerator", params: { fast: 5, slow: 34, signal: 5 }, plots: { ac: "ac" } },
  { file: "imi", id: "imi", params: { length: 14 }, plots: { imi: "imi" } },
  { file: "forecast_osc", id: "forecast_osc", params: { length: 14, source: "close" }, plots: { fosc: "fosc" } },
  { file: "psychological_line", id: "psychological_line", params: { length: 12, source: "close" }, plots: { psy: "psy" } },
  { file: "qstick", id: "qstick", params: { length: 10 }, plots: { qstick: "qstick" } },
  { file: "efficiency_ratio", id: "efficiency_ratio", params: { length: 10, source: "close" }, plots: { er: "er" } },
  { file: "vhf", id: "vhf", params: { length: 28, source: "close" }, plots: { vhf: "vhf" } },
  { file: "center_of_gravity", id: "center_of_gravity", params: { length: 10, source: "close" }, plots: { cg: "cg" } },
  {
    file: "derivative_osc", id: "derivative_osc",
    params: { rsiLength: 14, firstLength: 5, secondLength: 3, signalLength: 9, source: "close" }, plots: { dosc: "dosc" },
  },
  {
    file: "macd_v", id: "macd_v", params: { fast: 12, slow: 26, signal: 9 },
    plots: { macdv: "macdv", signal: "signal", hist: "hist" }, convergedFrom: 320,
  },
  { file: "premier_stoch", id: "premier_stoch", params: { length: 8, smoothing: 5 }, plots: { pso: "pso" } },
  // ── batch 3 ──
  { file: "chaikin_volatility", id: "chaikin_volatility", params: { length: 10, rocLength: 10 }, plots: { cv: "cv" } },
  { file: "rogers_satchell", id: "rogers_satchell", params: { length: 10, annualFactor: 365 }, plots: { rs: "rs" }, defaults: false },
  { file: "market_facilitation", id: "market_facilitation", params: {}, plots: { mfi: "mfi" } },
  { file: "williams_ad", id: "williams_ad", params: {}, plots: { wad: "wad" } },
  { file: "kurtosis", id: "kurtosis", params: { length: 30, source: "close" }, plots: { kurtosis: "kurtosis" } },
  { file: "skewness", id: "skewness", params: { length: 30, source: "close" }, plots: { skew: "skew" } },
  { file: "mean_deviation", id: "mean_deviation", params: { length: 20, source: "close" }, plots: { mad: "mad" } },
  {
    file: "rolling_percentile", id: "rolling_percentile", params: { length: 100, percentile: 50, source: "close" },
    plots: { value: "value" },
  },
  { file: "sharpe_ratio", id: "sharpe_ratio", params: { length: 20, annualFactor: 365, source: "close" }, plots: { sharpe: "sharpe" }, defaults: false },
  { file: "sortino_ratio", id: "sortino_ratio", params: { length: 20, annualFactor: 365, source: "close" }, plots: { sortino: "sortino" }, defaults: false },
  { file: "butterworth", id: "butterworth", params: { length: 20, source: "close" }, plots: { filter: "butterworth" } },
  { file: "gaussian_filter", id: "gaussian_filter", params: { length: 20, source: "close" }, plots: { filter: "gaussian_filter" } },
  { file: "bandpass", id: "bandpass", params: { length: 20, bandwidth: 0.1, source: "close" }, plots: { bp: "bp" } },
  // ── batch 4 ──
  { file: "laguerre_rsi", id: "laguerre_rsi", params: { gamma: 0.5, source: "close" }, plots: { lrsi: "lrsi" } },
  { file: "brar", id: "brar", params: { length: 26 }, plots: { ar: "ar", br: "br" } },
  { file: "ebsw", id: "ebsw", params: { length: 40, bars: 10, source: "close" }, plots: { ebsw: "ebsw" } },
  { file: "ibs", id: "ibs", params: {}, plots: { ibs: "ibs" } },
  { file: "gann_hilo", id: "gann_hilo", params: { highLength: 13, lowLength: 21 }, plots: { hilo: "hilo" } },
  { file: "pgo", id: "pgo", params: { length: 14 }, plots: { pgo: "pgo" } },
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
      sameSeries(`${c.file}:${plotId}`, head.plots[plotId]!, v.plots[vectorId]!, tol, c.convergedFrom ?? 0);
      sameValue(`${c.file}:${plotId} @parity bar`, full.plots[plotId]![v.fixture.parity_bar.index]!,
        v.at_parity_bar[vectorId]!, tol);
      const firstValid = head.plots[plotId]!.findIndex((x) => !Number.isNaN(x));
      assert.equal(firstValid === -1 ? null : firstValid, v.first_valid_index[vectorId],
        `${c.file}:${plotId} warm-up length`);
    }
  });
}

test("TA-07 — Squeeze Momentum's dots carry the reference's squeeze state", () => {
  const def = studyById("squeeze_momentum")!;
  const state = load("squeeze_momentum").plots.squeeze!;
  const out = def.compute({ candles: CANDLES.slice(0, state.length), params: defaultParams(def), interval: "4h" });
  const want = { 1: SQUEEZE_STATE_COLORS.on, [-1]: SQUEEZE_STATE_COLORS.off, 0: SQUEEZE_STATE_COLORS.none } as Record<number, string>;
  let on = 0;
  for (let i = 0; i < state.length; i++) {
    const s = state[i];
    if (s === null) { assert.equal(out.colors!.squeeze![i], null, `squeeze state na at ${i}`); continue; }
    assert.equal(out.colors!.squeeze![i], want[s!], `squeeze state at ${i}`);
    assert.equal(out.plots.squeeze![i], 0, "the dots sit on the zero line");
    if (s === 1) on++;
  }
  assert.ok(on > 0, "the fixture contains at least one squeeze");
});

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
  assert.equal(first("KDJ"), "kdj");
  assert.equal(first("STC"), "stc");
  assert.equal(first("TTM squeeze"), "squeeze_momentum");
  assert.equal(first("WaveTrend"), "wavetrend");
  assert.equal(first("accelerator"), "accelerator");
  assert.equal(first("MACD-V"), "macd_v");
  assert.equal(first("VHF"), "vhf");
  assert.equal(first("efficiency ratio"), "efficiency_ratio");
  assert.equal(first("WAD"), "williams_ad");
  assert.equal(first("sharpe"), "sharpe_ratio");
  assert.equal(first("sortino"), "sortino_ratio");
  assert.equal(first("kurtosis"), "kurtosis");
  assert.equal(first("butterworth"), "butterworth");
  assert.equal(first("band pass"), "bandpass");
  assert.equal(first("Laguerre"), "laguerre_rsi");
  assert.equal(first("BRAR"), "brar");
  assert.equal(first("EBSW"), "ebsw");
  assert.equal(first("IBS"), "ibs");
  assert.equal(first("Gann HiLo"), "gann_hilo");
  assert.equal(first("PGO"), "pgo");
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
  // Nearest rank: p50 of [5,1,4,2,3] is the ceil(2.5) = 3rd smallest = 3; p0 is the minimum,
  // p100 the maximum, and p20 of five values the 1st smallest.
  const w = [5, 1, 4, 2, 3];
  assert.equal(percentileNearestRank(w, 5, 50)[4], 3);
  assert.equal(percentileNearestRank(w, 5, 0)[4], 1);
  assert.equal(percentileNearestRank(w, 5, 100)[4], 5);
  assert.equal(percentileNearestRank(w, 5, 20)[4], 1);
  // A window with no variance has no skew or kurtosis (na, not 0 or ±Infinity).
  assert.ok(Number.isNaN(rollingSkew([2, 2, 2, 2], 4)[3]!));
  assert.ok(Number.isNaN(rollingKurtosis([2, 2, 2, 2], 4)[3]!));
  // Symmetric data has zero skew.
  assert.ok(Math.abs(rollingSkew([1, 2, 3, 4, 5], 5)[4]!) < 1e-15);
  // Sortino: a window with no losing bar has no downside deviation → na.
  assert.ok(Number.isNaN(rollingSortino([1, 2, 3, 4, 5], 3)[4]!));
  // Williams A/D: up close from 10 to 12 with low 11 adds 12 − min(11, 10) = 2;
  // down close to 9 with high 13 adds 9 − max(13, 12) = −4; unchanged adds 0.
  assert.deepEqual(williamsAccumDist([10, 12, 13, 9], [10, 11, 8, 8], [10, 12, 9, 9]), [0, 2, -2, -2]);
});
