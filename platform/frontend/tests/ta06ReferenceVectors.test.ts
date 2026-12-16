/**
 * TA-06 studies, checked against values we did not compute with this code.
 *
 * `fixtures/ta06/ref_ta06.py` is a stdlib-only Python implementation of each
 * study, written from TradingView's published built-in definitions, NOT from
 * `lib/ta/batches/ta06`. Its primitives are TA-01's, which reproduce
 * TradingView's own read-outs at the parity bar to 1e-9 (re-asserted by the
 * script before it writes). Regenerate with:
 *
 *   python3 -I tests/fixtures/ta06/ref_ta06.py tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta06
 *
 * Asserted per study: identical na positions over the first 300 real bars,
 * every value within 1e-9 relative, the value at the parity bar over all 2000
 * bars, and the first bar with a value. Plus hand-worked examples for the
 * edge cases the fixture does not reach (ties, flat data).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { searchStudies, studyById } from "../lib/native/catalog";
import { CHOP_ZONE_COLORS } from "../lib/native/batches/ta06Studies";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import {
  chopZoneBand, klingerOscillator, rankCorrelationIndex, relativeVolatilityIndex, rollingMedianNearestRank,
  trendStrengthIndex, volumeIndex,
} from "../lib/ta/batches/ta06";
import type { Candle } from "../lib/types";

interface Vector {
  study: string;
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
  JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "ta06", `${id}.json`), "utf8")) as Vector;

const TOLERANCE = 1e-9;

function sameSeries(where: string, mine: readonly number[], expected: readonly (number | null)[]): void {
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
    assert.ok(rel <= TOLERANCE, `${where}[${i}]: expected ${e}, got ${m} (rel ${rel.toExponential(2)})`);
  }
}

function sameValue(where: string, mine: number, expected: number | null): void {
  if (expected === null) { assert.ok(Number.isNaN(mine), `${where}: expected na, got ${mine}`); return; }
  const rel = Math.abs(mine - expected) / Math.max(1, Math.abs(expected));
  assert.ok(rel <= TOLERANCE, `${where}: expected ${expected}, got ${mine} (rel ${rel.toExponential(2)})`);
}

/** Vector file, the study's params (its own keys) and vector series → plot id. */
const CASES: { file: string; id: string; params: NativeParams; plots: Record<string, string>; defaults?: false }[] = [
  { file: "net_volume", id: "net_volume", params: {}, plots: { nv: "nv" } },
  { file: "nvi", id: "nvi", params: { emaLength: 255 }, plots: { index: "index", ema: "ema" } },
  { file: "pvi", id: "pvi", params: { emaLength: 255 }, plots: { index: "index", ema: "ema" } },
  { file: "klinger", id: "klinger", params: { fast: 34, slow: 55, signal: 13 }, plots: { kvo: "kvo", signal: "signal" } },
  { file: "pvo", id: "pvo", params: { fast: 12, slow: 26, signal: 9 }, plots: { pvo: "pvo", signal: "signal", hist: "hist" } },
  { file: "trend_strength", id: "trend_strength", params: { length: 14, source: "close" }, plots: { tsi: "tsi" } },
  {
    file: "relative_volatility", id: "relative_volatility",
    params: { length: 10, emaLength: 14, source: "close" }, plots: { rvi: "rvi" },
  },
  {
    file: "bbtrend", id: "bbtrend",
    params: { shortLength: 20, longLength: 50, mult: 2, source: "close" }, plots: { bbtrend: "bbtrend" },
  },
  { file: "chop_zone", id: "chop_zone", params: {}, plots: { angle: "angle" } },
  {
    file: "pmo", id: "pmo",
    params: { firstLength: 35, secondLength: 20, signal: 10, source: "close" }, plots: { pmo: "pmo", signal: "signal" },
  },
  { file: "rci", id: "rci", params: { length: 10, source: "close" }, plots: { rci: "rci" } },
  {
    file: "rci_ribbon", id: "rci_ribbon",
    params: { shortLength: 10, middleLength: 30, longLength: 50, source: "close" },
    plots: { short: "short", middle: "middle", long: "long" },
  },
  {
    file: "smi_ergodic", id: "smi_ergodic",
    params: { longLength: 20, shortLength: 5, signal: 5, source: "close" }, plots: { erg: "erg", signal: "signal" },
  },
  {
    file: "smi_ergodic_osc", id: "smi_ergodic_osc",
    params: { longLength: 20, shortLength: 5, signal: 5, source: "close" }, plots: { osc: "osc" },
  },
  {
    file: "woodies_cci", id: "woodies_cci",
    params: { turboLength: 6, length: 14, source: "close" }, plots: { cci: "cci", turbo: "turbo" },
  },
  {
    file: "ma_cross", id: "ma_cross",
    params: { shortLength: 9, longLength: 21, maType: "SMA", source: "close" },
    plots: { short: "short", long: "long", cross: "cross" },
  },
  {
    file: "ma_ribbon", id: "ma_ribbon",
    params: {
      ma1Type: "SMA", ma1Length: 20, ma2Type: "SMA", ma2Length: 50,
      ma3Type: "SMA", ma3Length: 100, ma4Type: "SMA", ma4Length: 200,
    },
    plots: { ma1: "ma1", ma2: "ma2", ma3: "ma3", ma4: "ma4" },
  },
  {
    file: "ma_ribbon_types", id: "ma_ribbon", defaults: false,
    params: {
      ma1Type: "EMA", ma1Length: 20, ma2Type: "RMA", ma2Length: 50,
      ma3Type: "WMA", ma3Length: 30, ma4Type: "VWMA", ma4Length: 40,
    },
    plots: { ma1: "ma1", ma2: "ma2", ma3: "ma3", ma4: "ma4" },
  },
  {
    file: "median", id: "median",
    params: { source: "hl2", length: 3, atrLength: 14, atrMult: 2 },
    plots: { median: "median", ema: "ema", upper: "upper", lower: "lower" },
  },
];

test("TA-06 — the vectors were made from the bars this test reads", () => {
  const sha = createHash("sha256").update(RAW).digest("hex");
  for (const c of CASES) {
    const v = load(c.file);
    assert.equal(v.study, c.file);
    assert.equal(v.fixture.sha256, sha, `${c.file}: vector computed from a different fixture`);
    assert.equal(CANDLES[v.fixture.parity_bar.index]!.openTime, v.fixture.parity_bar.openTime);
  }
});

test("TA-06 — every study is registered, and each default vector uses TradingView's defaults", () => {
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
});

for (const c of CASES) {
  test(`TA-06 — ${c.file} matches the independent reference, na positions included`, () => {
    const def = studyById(c.id)!;
    const v = load(c.file);
    const n = Object.values(v.plots)[0]!.length;
    const params = normalizeParams(def, c.params);
    const head = def.compute({ candles: CANDLES.slice(0, n), params, interval: "4h" });
    const full = def.compute({ candles: CANDLES, params, interval: "4h" });
    for (const [vectorId, plotId] of Object.entries(c.plots)) {
      sameSeries(`${c.file}:${plotId}`, head.plots[plotId]!, v.plots[vectorId]!);
      sameValue(`${c.file}:${plotId} @parity bar`, full.plots[plotId]![v.fixture.parity_bar.index]!,
        v.at_parity_bar[vectorId]!);
      const firstValid = head.plots[plotId]!.findIndex((x) => !Number.isNaN(x));
      assert.equal(firstValid === -1 ? null : firstValid, v.first_valid_index[vectorId],
        `${c.file}:${plotId} warm-up length`);
    }
  });
}

test("TA-06 — Woodies CCI colours its histogram by the reference's side rule", () => {
  const def = studyById("woodies_cci")!;
  const side = load("woodies_cci").plots.side!;
  const out = def.compute({ candles: CANDLES.slice(0, side.length), params: defaultParams(def), interval: "4h" });
  const colors = out.colors!.hist!;
  for (let i = 0; i < side.length; i++) {
    if (side[i] === null) { assert.equal(colors[i], null, `side na at ${i}`); continue; }
    assert.equal(colors[i], side[i] === 1 ? "#2ebd85" : "#f6465d", `woodies side at ${i}`);
  }
  // The histogram is the CCI(14) itself.
  sameSeries("woodies hist", out.plots.hist!, load("woodies_cci").plots.cci!);
});

test("TA-06 — Chop Zone draws a unit column coloured by TradingView's nine angle bands", () => {
  const def = studyById("chop_zone")!;
  const angle = load("chop_zone").plots.angle!;
  const out = def.compute({ candles: CANDLES.slice(0, angle.length), params: {}, interval: "4h" });
  const bands: [number, number][] = [
    [5, 0], [4, 1], [3.57, 1], [3, 2], [2.14, 2], [1, 3], [0.71, 3], [0.5, 8], [0, 8],
    [-0.5, 8], [-0.71, 7], [-2, 7], [-2.14, 6], [-3, 6], [-3.57, 5], [-4, 5], [-5, 4], [-30, 4], [30, 0],
  ];
  for (const [a, band] of bands) assert.equal(chopZoneBand(a), band, `band of ${a}°`);
  for (let i = 0; i < angle.length; i++) {
    const a = angle[i];
    if (a === null) {
      assert.ok(Number.isNaN(out.plots.zone![i]!));
      assert.equal(out.colors!.zone![i], null);
      continue;
    }
    assert.equal(out.plots.zone![i], 1);
    assert.equal(out.colors!.zone![i], CHOP_ZONE_COLORS[chopZoneBand(a!)]);
  }
});

test("TA-06 — hand-worked edge cases the fixture does not reach", () => {
  // RCI with a tie is the CORRELATION of price ranks with bar order (TradingView Help,
  // RCI), not the 1 − 6Σd²/(n(n²−1)) shortcut, which is only equal without ties.
  // Oldest-first [1,2,2,3]: time ranks 1..4 (Σdx² = 5), price ranks 1, 2.5, 2.5, 4
  // (Σdy² = 4.5, Σdxdy = 4.5) → 100·4.5/√(5·4.5) = 94.868…; the shortcut gave 95.
  const r = rankCorrelationIndex([1, 2, 2, 3], 4);
  assert.ok(Number.isNaN(r[2]!));
  assert.ok(Math.abs(r[3]! - 100 * 4.5 / Math.sqrt(22.5)) < 1e-12, `RCI tie case: ${r[3]}`);
  // Nine equal closes then a higher one: ranks 5×9, 10 → Σdy² = 22.5, Σdxdy = 22.5,
  // Σdx² = 82.5 → 52.22 (the shortcut gave 63.64).
  const r9 = rankCorrelationIndex([5, 5, 5, 5, 5, 5, 5, 5, 5, 6], 10)[9]!;
  assert.ok(Math.abs(r9 - 100 * 22.5 / Math.sqrt(82.5 * 22.5)) < 1e-12, `RCI 5×9,6: ${r9}`);
  // A flat window has no rank order at all: na, not +50.
  assert.ok(Number.isNaN(rankCorrelationIndex([5, 5, 5, 5, 5, 5, 5, 5, 5, 5], 10)[9]!));
  // A steady fall reads −100, a steady rise +100.
  assert.equal(rankCorrelationIndex([5, 4, 3, 2, 1], 5)[4], -100);
  assert.equal(rankCorrelationIndex([1, 2, 3, 4, 5], 5)[4], 100);
  // Trend Strength: a straight line correlates perfectly with time; flat data has no correlation.
  assert.ok(Math.abs(trendStrengthIndex([10, 12, 14, 16, 18], 5)[4]! - 1) < 1e-12);
  assert.ok(Number.isNaN(trendStrengthIndex([7, 7, 7, 7, 7], 5)[4]!));
  // NVI starts at 1000 ("This indicator uses 1000" — TradingView Help, NVI and PVI):
  // close 100→110 on falling volume adds 10 %, 110→99 on rising volume is ignored,
  // 99→99 on falling volume adds 0. PVI is the mirror image.
  const close = [100, 110, 99, 99];
  const volume = [50, 40, 60, 10];
  assert.deepEqual(volumeIndex(close, volume, "negative"), [1000, 1010, 1010, 1010]);
  assert.deepEqual(volumeIndex(close, volume, "positive"), [1000, 1000, 990, 990]);
  // Klinger: an unchanged typical price counts as UP (`>= 0`). Fast 1, slow 2 makes
  // kvo = sv − EMA2(sv). Bars hlc3 10, 10 (unchanged → +5), 9 (→ −7): EMA2 seeds at
  // bar 2 with (5 − 7)/2 = −1, so kvo[2] = −7 − (−1) = −6. Treating "unchanged" as
  // down would give −7 − (−6) = −1.
  const k = klingerOscillator([10, 10, 9], [10, 10, 9], [10, 10, 9], [1, 5, 7], 1, 2, 1);
  assert.ok(Number.isNaN(k.kvo[1]!));
  assert.equal(k.kvo[2], -6);
  // RVI, stdev length 2, EMA length 1 (so RVI is 100 on an up bar, 0 on a down bar,
  // na where the deviation is 0): [1, 3, 3, 5, 5, 3] → [na, 100, na, 100, na, 0].
  const rv = relativeVolatilityIndex([1, 3, 3, 5, 5, 3], 2, 1);
  assert.deepEqual(rv.map((x) => (Number.isNaN(x) ? null : x)), [null, 100, null, 100, null, 0]);
  // An unchanged close with a non-zero deviation is credited to the DOWN side
  // (`change <= 0 → up = 0`): stdev(3) of [3, 2, 2] > 0 and 2 → 2 gives RVI 0, not 50.
  assert.equal(relativeVolatilityIndex([1, 3, 2, 2], 3, 1)[3], 0);
  // Median of an EVEN window is the LOWER middle value (nearest rank ⌈n/2⌉).
  assert.deepEqual(rollingMedianNearestRank([4, 1, 3, 2], 4).slice(3), [2]);
  assert.deepEqual(rollingMedianNearestRank([5, 1, 9], 3).slice(2), [5]);
});

test("TA-06 — searching the TradingView names finds each new study first", () => {
  const expectations: [string, string][] = [
    ["Net Volume", "net_volume"], ["Negative Volume Index", "nvi"], ["NVI", "nvi"],
    ["Positive Volume Index", "pvi"], ["PVI", "pvi"], ["Klinger Oscillator", "klinger"],
    ["Percentage Volume Oscillator", "pvo"], ["PVO", "pvo"], ["Trend Strength Index", "trend_strength"],
    ["Relative Volatility Index", "relative_volatility"], ["BBTrend", "bbtrend"], ["Chop Zone", "chop_zone"],
    ["Price Momentum Oscillator", "pmo"], ["PMO", "pmo"], ["Rank Correlation Index", "rci"], ["RCI", "rci"],
    ["RCI Ribbon", "rci_ribbon"], ["SMI Ergodic Indicator", "smi_ergodic"],
    ["SMI Ergodic Oscillator", "smi_ergodic_osc"], ["Woodies CCI", "woodies_cci"], ["MA Cross", "ma_cross"],
    ["MovingAvg Cross", "ma_cross"], ["MovingAvg2Line Cross", "ma_cross"],
    ["Moving Average Ribbon", "ma_ribbon"], ["MA Ribbon", "ma_ribbon"], ["Median", "median"],
  ];
  for (const [query, id] of expectations) {
    assert.equal(searchStudies(query)[0]?.id, id, `"${query}" → ${searchStudies(query).slice(0, 3).map((d) => d.id)}`);
  }
});

/**
 * Built-ins we already computed but that TradingView's own title did not find:
 * the Help Center titles (EVIDENCE/ta01/tv_live_titles_20261214.txt, with the
 * parenthesised abbreviation dropped) and their usual short forms.
 */
test("TA-06 — TradingView's titles for studies we already had find them first", () => {
  const expectations: [string, string][] = [
    ["Simple Moving Average", "ma"], ["Exponential Moving Average", "ma"], ["Weighted Moving Average", "ma"],
    ["Smoothed Moving Average", "ma"], ["Smoothed MA", "ma"], ["SMMA", "ma"], ["Hull Moving Average", "ma"],
    ["Hull MA", "ma"], ["Volume-Weighted Moving Average", "ma"], ["Double Exponential Moving Average", "ma"],
    ["Triple EMA", "ma"], ["Moving Averages", "ma"],
    ["On Balance Volume", "obv"], ["Average Directional Index", "adx"], ["Elder's Force Index", "efi"],
    ["Envelope", "envelopes"], ["ENV", "envelopes"], ["Bollinger Bands %b", "bbpercent"],
    ["Bollinger BandWidth", "bbwidth"], ["Donchian Channels", "donchian"], ["Money Flow", "mfi"],
    ["Money Flow Index", "mfi"], ["Accumulation Distribution", "ad"], ["ADL", "ad"],
    ["Multi-Time Period Charts", "prevperiod"], ["True Strength Index", "tsi"], ["Volume Oscillator", "volosc"],
  ];
  for (const [query, id] of expectations) {
    assert.equal(searchStudies(query)[0]?.id, id, `"${query}" → ${searchStudies(query).slice(0, 3).map((d) => d.id)}`);
  }
});

/**
 * Conventions chosen where TradingView's script is not published verbatim or
 * where it would print a value with no data behind it. Pinned so changing one
 * is deliberate; each needs one TradingView read-out at the parity bar.
 */
const DEFINITION_TO_CONFIRM: Record<string, string> = {
  klinger: "TradingView's simplified form: volume signed by change(hlc3) >= 0, EMA34 − EMA55, EMA13 signal (the Help article describes Klinger's dm/cm volume force)",
  net_volume: "bar 0 is na (TradingView prints 0 there)",
  relative_volatility: "EMA inputs are na until stdev(10) exists, so the first value is at bar 22",
  median: "inputs hl2 / 3 / ATR 14 / ×2 and an EMA(length) of the median",
  woodies_cci: "source close, and the published colour fallback (cci14 < 0 → the up colour)",
};

test("TA-06 — the conventions awaiting a TradingView read-out are pinned", () => {
  for (const id of Object.keys(DEFINITION_TO_CONFIRM)) assert.ok(studyById(id), id);
  const nv = studyById("net_volume")!.compute({ candles: CANDLES.slice(0, 3), params: {}, interval: "4h" });
  assert.ok(Number.isNaN(nv.plots.nv![0]!));
  const kvo = studyById("klinger")!.compute({ candles: CANDLES.slice(0, 120), params: defaultParams(studyById("klinger")!), interval: "4h" });
  assert.equal(kvo.plots.kvo!.findIndex((x) => !Number.isNaN(x)), 55, "bar 0 has no direction, so EMA55 seeds on bars 1..55");
});
