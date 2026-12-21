/**
 * TA-01 studies, checked against values we did not compute with this code.
 *
 * ── Where the expected numbers come from ───────────────────────────────────
 *
 * `fixtures/ta01/ref_ta.py` is a stdlib-only Python implementation of each
 * study, written from the published formula cited in each vector file, NOT
 * from `lib/ta/core`. It runs on `fixtures/binance-btcusdt-4h.json` — the same
 * real bars `tradingViewNumericParity.test.ts` compares against TradingView —
 * and before it writes anything it asserts that its own building blocks (SMA,
 * EMA, RMA, true range, RSI, ADX, Bollinger) reproduce TradingView's read-outs
 * at the parity bar to 1e-9. Regenerate with:
 *
 *   python3 -I tests/fixtures/ta01/ref_ta.py tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta01
 *
 * Each vector holds the first 300 bars computed from bar 0 (`null` = an
 * expected na) and the value at the parity bar computed over the whole file.
 *
 * ── What is asserted ───────────────────────────────────────────────────────
 *
 * Exactly the same na positions, and every value within 1e-9 relative — the
 * tolerance the TradingView parity test uses.
 *
 * ── Four definitions that still need a TradingView read-out ────────────────
 *
 * For these the published formula and TradingView's script may differ in a
 * convention. This test pins OUR chosen definition (documented per study in
 * DEFINITION_TO_CONFIRM below) so it cannot drift, and the owner can compare it
 * with one read-out from TradingView's chart model at the parity bar:
 *
 *   chandelier      classic LeBeau: highest HIGH / lowest LOW, no ratchet
 *   chande_kroll    which line TradingView labels "Stop Long" / "Stop Short"
 *   connors_rsi     percent rank over the PREVIOUS 100 values; bar-0 streak −1
 *   volatility_stop true-range band before ATR exists; extreme resets on a flip
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { studyById } from "../lib/native/catalog";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import { genericMa } from "../lib/ta/core";
import type { Candle } from "../lib/types";

interface Fixture { rows: number[][] }
interface Vector {
  study: string;
  fixture: { sha256: string; parity_bar: { index: number; openTime: number } };
  first_valid_index: Record<string, number | null>;
  at_parity_bar: Record<string, number | null>;
  plots: Record<string, (number | null)[]>;
}

const FIXTURE_FILE = path.join(__dirname, "fixtures", "binance-btcusdt-4h.json");
const RAW = fs.readFileSync(FIXTURE_FILE);
const FIXTURE = JSON.parse(RAW.toString("utf8")) as Fixture;
const CANDLES: Candle[] = FIXTURE.rows.map((r) => ({
  symbol: "BTCUSDT", interval: "4h",
  openTime: r[0]!, closeTime: r[0]! + 4 * 3_600_000 - 1,
  open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]!,
}));

const load = (id: string): Vector =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "ta01", `${id}.json`), "utf8")) as Vector;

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

/**
 * Each study: the params the vector was computed with (in the study's own
 * input keys) and which vector series is which plot. Spelled out rather than
 * inferred so a renamed plot fails here instead of being silently skipped.
 */
const CASES: { id: string; params: NativeParams; plots: Record<string, string> }[] = [
  { id: "alma", params: { length: 9, offset: 0.85, sigma: 6, source: "close" }, plots: { alma: "alma" } },
  {
    id: "alligator",
    params: { jawLength: 13, jawOffset: 8, teethLength: 8, teethOffset: 5, lipsLength: 5, lipsOffset: 3 },
    plots: { jaw: "jaw", teeth: "teeth", lips: "lips" },
  },
  { id: "chandelier", params: { length: 22, mult: 3 }, plots: { long: "long", short: "short" } },
  { id: "chande_kroll", params: { p: 10, x: 1, q: 9 }, plots: { highStop: "highStop", lowStop: "lowStop" } },
  { id: "volatility_stop", params: { length: 20, factor: 2, source: "close" }, plots: { stop: "stop" } },
  { id: "chaikin_osc", params: { fast: 3, slow: 10 }, plots: { osc: "osc" } },
  { id: "smi", params: { kLength: 10, dLength: 3, emaLength: 3 }, plots: { smi: "smi", signal: "signal" } },
  {
    id: "connors_rsi", params: { rsiLength: 3, streakLength: 2, rankLength: 100, source: "close" },
    plots: { crsi: "crsi" },
  },
  { id: "ulcer", params: { length: 14, source: "close" }, plots: { ui: "ui" } },
  {
    id: "kst",
    params: { roc1: 10, roc2: 15, roc3: 20, roc4: 30, sma1: 10, sma2: 10, sma3: 10, sma4: 15, signal: 9, source: "close" },
    plots: { kst: "kst", signal: "signal" },
  },
  { id: "mass_index", params: { length: 10, emaLength: 9 }, plots: { mi: "mi" } },
  { id: "bop", params: {}, plots: { bop: "bop" } },
  { id: "bull_bear_power", params: { length: 13 }, plots: { bbp: "bbp" } },
  { id: "rvgi", params: { length: 10 }, plots: { rvi: "rvi", signal: "signal" } },
  { id: "eom", params: { length: 14, divisor: 10000 }, plots: { eom: "eom" } },
];

test("TA-01 — the vectors were made from the bars this test reads", () => {
  const sha = createHash("sha256").update(RAW).digest("hex");
  for (const c of CASES) {
    const v = load(c.id);
    assert.equal(v.study, c.id);
    assert.equal(v.fixture.sha256, sha, `${c.id}: vector computed from a different fixture`);
    assert.equal(CANDLES[v.fixture.parity_bar.index]!.openTime, v.fixture.parity_bar.openTime);
  }
});

test("TA-01 — every shortlisted study is registered, and the vector params are its defaults", () => {
  for (const c of CASES) {
    const def = studyById(c.id);
    assert.ok(def, `${c.id} is not in the registry`);
    assert.deepEqual(normalizeParams(def, c.params), defaultParams(def),
      `${c.id}: the vector was computed with non-default params`);
    for (const plot of Object.values(c.plots)) {
      assert.ok(def.plots.some((p) => p.id === plot), `${c.id} has no plot ${plot}`);
    }
  }
});

for (const c of CASES) {
  test(`TA-01 — ${c.id} matches the independent reference, na positions included`, () => {
    const def = studyById(c.id)!;
    const v = load(c.id);
    const n = Object.values(v.plots)[0]!.length;
    const head = def.compute({ candles: CANDLES.slice(0, n), params: normalizeParams(def, c.params), interval: "4h" });
    const full = def.compute({ candles: CANDLES, params: normalizeParams(def, c.params), interval: "4h" });
    for (const [vectorId, plotId] of Object.entries(c.plots)) {
      sameSeries(`${c.id}:${plotId}`, head.plots[plotId]!, v.plots[vectorId]!);
      const at = v.fixture.parity_bar.index;
      sameValue(`${c.id}:${plotId} @parity bar`, full.plots[plotId]![at]!, v.at_parity_bar[vectorId]!);
      const firstValid = head.plots[plotId]!.findIndex((x) => !Number.isNaN(x));
      assert.equal(firstValid, v.first_valid_index[vectorId], `${c.id}:${plotId} warm-up length`);
    }
  });
}

test("TA-01 — ALMA is also a moving-average type, the same numbers as the study", () => {
  const v = load("alma");
  const close = CANDLES.slice(0, 300).map((x) => x.close);
  sameSeries("genericMa(ALMA)", genericMa("ALMA", close, 9, []), v.plots.alma!);
  const ma = studyById("ma")!;
  const out = ma.compute({
    candles: CANDLES.slice(0, 300), params: normalizeParams(ma, { maType: "ALMA", length: 9, source: "close" }),
    interval: "4h",
  });
  sameSeries("ma(maType=ALMA)", out.plots.ma!, v.plots.alma!);
});

test("TA-01 — Volatility Stop colours by the side the reference says it is on", () => {
  const def = studyById("volatility_stop")!;
  const v = load("volatility_stop");
  const out = def.compute({ candles: CANDLES.slice(0, 300), params: defaultParams(def), interval: "4h" });
  const trend = v.plots.trend!;
  const up = out.colors!.stop!;
  for (let i = 0; i < trend.length; i++) {
    const side = trend[i] === 1 ? "up" : "down";
    assert.equal(up[i] === "#089981" ? "up" : "down", side, `volatility_stop side at ${i}`);
  }
});

test("TA-01 — the Alligator's lines are shifted forward by their offsets, not recomputed", () => {
  const def = studyById("alligator")!;
  const out = def.compute({ candles: CANDLES.slice(0, 300), params: defaultParams(def), interval: "4h" });
  assert.deepEqual(out.plotOffsets, { jaw: 8, teeth: 5, lips: 3 });
});

/**
 * The four definitions that need a TradingView read-out (see the header). Each
 * pins the convention chosen, so changing it is a deliberate act.
 */
const DEFINITION_TO_CONFIRM: Record<string, string> = {
  chandelier: "LeBeau: HH(22) − 3·ATR(22) on HIGHS, LL(22) + 3·ATR(22) on LOWS; no direction ratchet",
  chande_kroll: "highStop = highest(HH(p) − x·ATR, q) (below price), lowStop = lowest(LL(p) + x·ATR, q) (above price)",
  connors_rsi: "percent rank = share of the PREVIOUS 100 ROC values ≤ the current one; bar-0 streak is −1",
  volatility_stop: "band = true range until ATR(20) exists (bar 0: stop = close); extreme resets to close on a flip",
};

test("TA-01 — definitions awaiting a TradingView read-out are pinned to the chosen convention", () => {
  const bars = CANDLES.slice(0, 300);
  const high = bars.map((b) => b.high);
  const close = bars.map((b) => b.close);

  // Chandelier: the long exit is measured from the highest HIGH, not the highest close.
  {
    const def = studyById("chandelier")!;
    const out = def.compute({ candles: bars, params: defaultParams(def), interval: "4h" });
    const atr = studyById("atr")!.compute({ candles: bars, params: { length: 22 }, interval: "4h" }).plots.atr!;
    const i = 250;
    const hh = Math.max(...high.slice(i - 21, i + 1));
    sameValue(DEFINITION_TO_CONFIRM.chandelier!, out.plots.long![i]!, hh - 3 * atr[i]!);
  }
  // Chande Kroll: `highStop` is the formula built from HIGHS minus ATR (the line
  // under price). Which TradingView label ("Stop Long"/"Stop Short") it maps to
  // is the open question; the formula each id carries is what is pinned.
  {
    const def = studyById("chande_kroll")!;
    const out = def.compute({ candles: bars, params: defaultParams(def), interval: "4h" });
    const atr = studyById("atr")!.compute({ candles: bars, params: { length: 10 }, interval: "4h" }).plots.atr!;
    const i = 250;
    let best = -Infinity;
    for (let k = i - 8; k <= i; k++) best = Math.max(best, Math.max(...high.slice(k - 9, k + 1)) - atr[k]!);
    sameValue(DEFINITION_TO_CONFIRM.chande_kroll!, out.plots.highStop![i]!, best);
  }
  // Connors RSI: no value before 100 previous ROC values exist (ROC starts at bar 1 → first at 101).
  {
    const v = load("connors_rsi");
    assert.equal(v.first_valid_index.crsi, 101, DEFINITION_TO_CONFIRM.connors_rsi);
    assert.equal((v.plots.streak ?? [])[0], -1, DEFINITION_TO_CONFIRM.connors_rsi);
  }
  // Volatility Stop: the first stop is the first close, before any ATR exists.
  {
    const def = studyById("volatility_stop")!;
    const out = def.compute({ candles: bars, params: defaultParams(def), interval: "4h" });
    assert.equal(out.plots.stop![0], close[0], DEFINITION_TO_CONFIRM.volatility_stop);
    assert.ok(Number.isFinite(out.plots.stop![5]!), DEFINITION_TO_CONFIRM.volatility_stop);
  }
});

test("TA-01 — the hidden TradingView names now find the study that computes them", async () => {
  const { searchStudies } = await import("../lib/native/catalog");
  const expect: [string, string][] = [
    ["LSMA", "linregcurve"],
    ["Least Squares Moving Average", "linregcurve"],
    // TA-06: these two now have dedicated studies with TradingView's defaults and scale.
    ["Percentage Volume Oscillator", "pvo"],
    ["SMI Ergodic", "smi_ergodic"],
    ["Aroon Oscillator", "aroon"],
    ["Arnaud Legoux", "alma"],
    ["Williams Alligator", "alligator"],
    ["Chandelier Exit", "chandelier"],
    ["Chande Kroll", "chande_kroll"],
    ["Volatility Stop", "volatility_stop"],
    ["Chaikin Oscillator", "chaikin_osc"],
    ["Stochastic Momentum Index", "smi"],
    ["Connors RSI", "connors_rsi"],
    ["Ulcer Index", "ulcer"],
    ["Know Sure Thing", "kst"],
    ["Mass Index", "mass_index"],
    ["Balance of Power", "bop"],
    ["Bull Bear Power", "bull_bear_power"],
    ["Relative Vigor Index", "rvgi"],
    ["Ease of Movement", "eom"],
  ];
  for (const [query, id] of expect) {
    assert.equal(searchStudies(query)[0]?.id, id, `searching "${query}"`);
  }
});
