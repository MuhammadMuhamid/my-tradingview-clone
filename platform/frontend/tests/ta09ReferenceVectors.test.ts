/**
 * TA-09 candlestick patterns, checked against TA-Lib's own CDL* output.
 *
 * `fixtures/ta09/candlestick_patterns.json` is written by `fixtures/ta09/gen_ta09.py`
 * (TA-Lib 0.8.4, campaign ORACLE venv), never by this code. Two bar sets:
 * the 2000 BTCUSDT 4h bars, and 60 000 whole-number synthetic bars full of
 * gaps, dojis, shadowless candles and exact ties, regenerated here by
 * `synthBars` (checksum checked first). Asserted: every bar, exactly — the
 * value (±100, ±80) on the pure function, and the label (bar, side, colour)
 * on the study.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { populatedCategories, searchStudies, studyById } from "../lib/native/catalog";
import { CANDLE_PATTERNS, CANDLE_PATTERN_STUDIES } from "../lib/native/batches/ta09Studies";
import { mergeTailSegment, newNativeStudy, runNativeStudy, type NativeStudyOutput } from "../lib/native/compute";
import { defaultParams } from "../lib/native/registry";
import { DOWN, UP } from "../lib/native/shared";
import type { Candle } from "../lib/types";
import { synthBars } from "./fixtures/ta09/synthBars";

interface PatternVector {
  study: string;
  function: string;
  params: { penetration?: number };
  lookback: number;
  btc: string;
  synth: string;
}
interface Doc {
  reference: string;
  btc: { sha256: string; bars: number };
  synth: { seed: number; bars: number; "sha256_of_o,h,l,c;": string };
  patterns: PatternVector[];
}

const RAW = fs.readFileSync(path.join(__dirname, "fixtures", "binance-btcusdt-4h.json"));
const BTC_ROWS = (JSON.parse(RAW.toString("utf8")) as { rows: number[][] }).rows;
const DOC = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "ta09", "candlestick_patterns.json"), "utf8")) as Doc;
const SYNTH = synthBars(DOC.synth.bars, DOC.synth.seed);

const candlesOf = (rows: number[][]): Candle[] => rows.map((r, i) => ({
  symbol: "T", interval: "4h", openTime: 1_700_000_000_000 + i * 14_400_000, closeTime: 1_700_000_000_000 + (i + 1) * 14_400_000 - 1,
  open: r[0]!, high: r[1]!, low: r[2]!, close: r[3]!, volume: 1,
}));
const BTC = candlesOf(BTC_ROWS.map((r) => r.slice(1, 5)));
const ohlc = (rows: number[][]) => ({
  open: rows.map((r) => r[0]!), high: rows.map((r) => r[1]!), low: rows.map((r) => r[2]!), close: rows.map((r) => r[3]!),
});

const CODES: Record<string, number> = { a: 100, b: -100, c: 80, d: -80 };
/** The vector's sparse text as a dense array (see the JSON's notes). */
function decode(text: string, n: number): number[] {
  const out = new Array<number>(n).fill(0);
  let at = 0;
  for (const m of text.matchAll(/(\d+)([abcd])/g)) {
    at += Number(m[1]);
    out[at] = CODES[m[2]!]!;
  }
  return out;
}

const specOf = (id: string) => CANDLE_PATTERNS.find((p) => p.id === id)!;

test("TA-09 — the vectors were made by TA-Lib from the bars this test reads", () => {
  assert.match(DOC.reference, /^TA-Lib 0\.8\.4 CDL\*/);
  assert.equal(createHash("sha256").update(RAW).digest("hex"), DOC.btc.sha256);
  const text = SYNTH.map((r) => r.join(",")).join(";");
  assert.equal(createHash("sha256").update(text).digest("hex"), DOC.synth["sha256_of_o,h,l,c;"],
    "synthBars no longer matches gen_ta09.py's synth_bars");
});

test("TA-09 — every pattern study has a TA-Lib vector, under its own function, with TA-Lib's lookback", () => {
  assert.equal(CANDLE_PATTERN_STUDIES.length, 32);
  for (const spec of CANDLE_PATTERNS) {
    const v = DOC.patterns.find((p) => p.study === spec.id && p.params.penetration === spec.penetration);
    assert.ok(v, `${spec.id} has no vector at its default params`);
    assert.equal(v.function, spec.talib);
    assert.equal(spec.lookback, v.lookback, `${spec.id} lookback`);
    const def = studyById(spec.id)!;
    assert.equal(def.warmup(defaultParams(def)), v.lookback);
    assert.equal(def.category, "patterns");
  }
});

for (const v of DOC.patterns) {
  const p = v.params.penetration;
  test(`TA-09 — ${v.study}${p === undefined ? "" : ` (penetration ${p})`} equals TA-Lib ${v.function} on every bar`, () => {
    const spec = specOf(v.study);
    let hits = 0;
    for (const [set, rows] of [["btc", BTC_ROWS.map((r) => r.slice(1, 5))], ["synth", SYNTH]] as const) {
      const want = decode(v[set], rows.length);
      const mine = spec.fn(ohlc(rows), p);
      assert.equal(mine.length, want.length);
      for (let i = 0; i < want.length; i++) {
        if (mine[i] !== want[i]) assert.fail(`${set}[${i}]: ${mine[i]} vs TA-Lib ${want[i]}`);
        if (want[i] !== 0) hits++;
      }
    }
    assert.ok(hits >= 3, `${v.study}: only ${hits} occurrences to compare`);

    // The study's labels: one per TA-Lib hit on BTC, on its bar, on the right side, in the right colour.
    const def = studyById(v.study)!;
    const params = { ...defaultParams(def), ...(p === undefined ? {} : { penetration: p }) };
    const out = def.compute({ candles: BTC, params, interval: "4h" });
    const want = decode(v.btc, BTC.length);
    const expected = want.flatMap((val, i) => {
      if (val === 0) return [];
      const bull = spec.polarity === "bull" || (spec.polarity === "signed" && val > 0);
      return [{ x: Math.floor(BTC[i]!.openTime / 1000), y: bull ? BTC[i]!.low : BTC[i]!.high, bull }];
    });
    const labels = out.drawings!.labels;
    assert.deepEqual(labels.map((l) => ({ x: l.x, y: l.y, bull: l.style === "style_label_up" })), expected);
    for (const l of labels) {
      assert.equal(l.text, spec.code);
      assert.equal(l.yloc, l.style === "style_label_up" ? "belowbar" : "abovebar");
      if (spec.polarity !== "neutral") assert.equal(l.color, l.style === "style_label_up" ? UP : DOWN);
    }
  });
}

test("TA-09 — a direction switched off in Style draws no labels of that direction", () => {
  const def = studyById("cdl_engulfing")!;
  const styles = { bullish: { color: "#123456", width: 1, visible: true }, bearish: { color: DOWN, width: 1, visible: false } };
  const out = def.compute({ candles: BTC, params: defaultParams(def), interval: "4h", styles });
  assert.ok(out.drawings!.labels.length > 50);
  assert.ok(out.drawings!.labels.every((l) => l.style === "style_label_up" && l.color === "#123456"));
});

test("TA-09 — found by name, by TA-Lib's function name, and all together as 'candlestick'", () => {
  const first = (q: string) => searchStudies(q)[0]?.id;
  assert.equal(first("hammer"), "cdl_hammer");
  assert.equal(first("engulfing"), "cdl_engulfing");
  assert.equal(first("bullish engulfing"), "cdl_engulfing");
  assert.equal(first("doji"), "cdl_doji");
  assert.equal(first("morning star"), "cdl_morning_star");
  assert.equal(first("three white soldiers"), "cdl_three_white_soldiers");
  assert.equal(first("CDL3BLACKCROWS"), "cdl_three_black_crows");
  const all = new Set(searchStudies("candlestick").map((d) => d.id));
  for (const def of CANDLE_PATTERN_STUDIES) assert.ok(all.has(def.id), `${def.id} not found by 'candlestick'`);
  assert.ok(populatedCategories().includes("patterns"));
});

test("TA-09 — a pattern with no occurrence says nothing is wrong; too few bars says not enough history", () => {
  const def = studyById("cdl_abandoned_baby")!;
  const applied = newNativeStudy(def, "k1");
  // Smooth rising bars: never an abandoned baby.
  const smooth = candlesOf(Array.from({ length: 300 }, (_, i) => [100 + i, 101.5 + i, 99.5 + i, 101 + i]));
  const none = runNativeStudy(def, applied, smooth, "4h", 2);
  assert.equal(none.drawings?.labels.length, 0);
  assert.equal(none.insufficient, false);
  assert.equal(runNativeStudy(def, applied, smooth.slice(0, 12), "4h", 2).insufficient, true);
  const found = runNativeStudy(studyById("cdl_doji")!, newNativeStudy(studyById("cdl_doji")!, "k2"), BTC, "4h", 2);
  assert.equal(found.insufficient, false);
  assert.ok(found.drawings!.labels.length > 0);
});

test("TA-09 — panned back, a bounded drawing study keeps the viewport's marks and the tail's", () => {
  const label = (x: number) => ({ x, y: 1, text: "D", color: UP, textColor: "#fff", style: "style_label_up", size: "small" });
  const out = (xs: number[]): NativeStudyOutput => ({
    overlays: [], decorations: [], values: {}, insufficient: false,
    drawings: { lines: [], boxes: [], labels: xs.map(label), tables: [] },
  });
  const merged = mergeTailSegment(out([10, 20, 30]), out([25, 40, 50]), 30, 40);
  assert.deepEqual(merged.drawings!.labels.map((l) => l.x), [10, 20, 40, 50]);
  // A study that draws nothing still merges to nothing.
  const plain = mergeTailSegment({ overlays: [], decorations: [], values: {}, insufficient: false },
    { overlays: [], decorations: [], values: {}, insufficient: false }, 30, 40);
  assert.equal(plain.drawings, undefined);
});
