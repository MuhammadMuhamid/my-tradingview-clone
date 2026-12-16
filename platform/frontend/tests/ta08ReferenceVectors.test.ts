/**
 * TA-08 studies, checked against values we did not compute with this code.
 *
 * Two generators write `fixtures/ta08/`:
 *   gen_ta08.py     TA-Lib 0.8.4 / pandas-ta-classic 0.9.0 / numpy (campaign ORACLE venv)
 *   gen_ta08_oa.mjs the OpenAlgo indicator library's own MIT JavaScript, run unmodified
 *
 * The REVIEW-TA-07 follow-ups (F1–F4, F7) are in `ta07Followups.test.ts`.
 *
 * Asserted per study: na positions (exact for TA-Lib/pandas-ta/numpy vectors;
 * for OpenAlgo vectors, which fill partial windows, ours must be na exactly
 * before our own declared first bar and defined wherever both are), values
 * within 1e-9 relative from the vector's `converged_from` bar (the notes say
 * why a seed differs), the parity-bar value over all 2000 bars, and the
 * warm-up length.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { searchStudies, studyById } from "../lib/native/catalog";
import { TA08_STUDIES } from "../lib/native/batches/ta08Studies";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import { cyberCycle, standardError } from "../lib/ta/batches/ta08";
import type { Candle } from "../lib/types";

interface Vector {
  study: string;
  reference: string;
  params: NativeParams;
  fixture?: { sha256: string; parity_bar: { index: number; openTime: number } };
  bars?: number[][];
  first_valid_index: Record<string, number | null>;
  ours_first_valid?: Record<string, number> | null;
  converged_from?: number;
  at_parity_bar?: Record<string, number | null>;
  plots: Record<string, (number | null)[]>;
}

const RAW = fs.readFileSync(path.join(__dirname, "fixtures", "binance-btcusdt-4h.json"));
const toCandles = (rows: number[][], symbol = "BTCUSDT"): Candle[] => rows.map((r) => ({
  symbol, interval: "4h",
  openTime: r[0]!, closeTime: r[0]! + 4 * 3_600_000 - 1,
  open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]!,
}));
const CANDLES = toCandles((JSON.parse(RAW.toString("utf8")) as { rows: number[][] }).rows);
const load = (file: string): Vector =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "ta08", `${file}.json`), "utf8")) as Vector;

const rel = (a: number, b: number) => Math.abs(a - b) / Math.max(1, Math.abs(b));

interface Case {
  file: string;
  id: string;
  /** vector series → plot id */
  plots: Record<string, string>;
  /** Vector made with non-default params (the vector's `params` are used). */
  defaults?: false;
}

const CASES: Case[] = [
  // TA-Lib / pandas-ta-classic / numpy
  { file: "asi", id: "asi", plots: { asi: "asi", si: "si" } },
  { file: "bias", id: "bias", plots: { bias: "bias" } },
  { file: "gator", id: "gator", plots: { upper: "upper", lower: "lower" } },
  { file: "relative_volume", id: "relative_volume", plots: { rvol: "rvol" } },
  { file: "ehlers_highpass", id: "ehlers_highpass", plots: { hp: "hp" } },
  { file: "ehlers_highpass_2p", id: "ehlers_highpass", plots: { hp: "hp" }, defaults: false },
  { file: "ttm_trend", id: "ttm_trend", plots: { trend: "trend" } },
  {
    file: "standard_error_bands", id: "standard_error_bands",
    plots: { middle: "middle", upper: "upper", lower: "lower", stderr: "stderr" },
  },
  // OpenAlgo MIT JavaScript
  { file: "volume_roc", id: "volume_roc", plots: { vroc: "vroc" } },
  { file: "bbi", id: "bbi", plots: { bbi: "bbi" } },
  { file: "apz", id: "apz", plots: { middle: "middle", upper: "upper", lower: "lower" } },
  { file: "coral_trend", id: "coral_trend", plots: { coral: "coral" } },
  { file: "decycler", id: "decycler", plots: { decycler: "decycler" } },
  { file: "reflex", id: "reflex", plots: { reflex: "reflex" } },
  { file: "trendflex", id: "trendflex", plots: { trendflex: "trendflex" } },
  { file: "ultimate_smoother", id: "ultimate_smoother", plots: { us: "us" } },
  { file: "cyber_cycle", id: "cyber_cycle", plots: { cycle: "cycle", trigger: "trigger" } },
  { file: "laguerre_filter", id: "laguerre_filter", plots: { laguerre: "laguerre" } },
  { file: "voss", id: "voss", plots: { filt: "filt", voss: "voss" } },
];

test("TA-08 — every vector was made from the bars this test reads, by an independent library", () => {
  const sha = createHash("sha256").update(RAW).digest("hex");
  for (const c of CASES) {
    const v = load(c.file);
    assert.equal(v.study, c.id);
    assert.equal(v.fixture!.sha256, sha, `${c.file}: vector computed from a different fixture`);
    assert.equal(CANDLES[v.fixture!.parity_bar.index]!.openTime, v.fixture!.parity_bar.openTime);
    assert.match(v.reference, /^(TA-Lib|pandas-ta-classic|numpy|OpenAlgo indicator library \(MIT\)) /,
      `${c.file}: reference library not recorded`);
  }
});

test("TA-08 — every study is registered, has a vector, and default vectors use the defaults", () => {
  for (const c of CASES) {
    const def = studyById(c.id);
    assert.ok(def, `${c.id} is not in the registry`);
    if (c.defaults !== false) {
      assert.deepEqual(normalizeParams(def, load(c.file).params), defaultParams(def),
        `${c.file}: the vector was computed with non-default params`);
    }
    for (const plot of Object.values(c.plots)) assert.ok(def.plots.some((p) => p.id === plot), `${c.id} has no plot ${plot}`);
  }
  const checked = new Set(CASES.map((c) => c.id));
  for (const def of TA08_STUDIES) assert.ok(checked.has(def.id), `${def.id} has no reference vector`);
});

for (const c of CASES) {
  test(`TA-08 — ${c.file} matches ${c.file.includes("_2p") ? "TA-Lib SWAK_2PHP" : "its reference"}`, () => {
    const def = studyById(c.id)!;
    const v = load(c.file);
    const params = normalizeParams(def, v.params);
    const n = Object.values(v.plots)[0]!.length;
    const from = v.converged_from ?? 0;
    const head = def.compute({ candles: CANDLES.slice(0, n), params, interval: "4h" });
    const full = def.compute({ candles: CANDLES, params, interval: "4h" });
    let compared = 0;
    for (const [vid, pid] of Object.entries(c.plots)) {
      const mine = head.plots[pid]!;
      const want = v.plots[vid]!;
      const ownFirst = v.ours_first_valid?.[vid];
      for (let i = 0; i < want.length; i++) {
        const e = want[i];
        const m = mine[i]!;
        if (ownFirst !== undefined && i < ownFirst) {
          assert.ok(Number.isNaN(m), `${c.file}:${pid}[${i}] is before our declared first bar ${ownFirst}`);
          continue;
        }
        if (e === null || e === undefined) { assert.ok(Number.isNaN(m), `${c.file}:${pid}[${i}]: expected na, got ${m}`); continue; }
        assert.ok(Number.isFinite(m), `${c.file}:${pid}[${i}]: expected ${e}, got ${m}`);
        if (i < from) continue;
        assert.ok(rel(m, e) <= 1e-9, `${c.file}:${pid}[${i}]: expected ${e}, got ${m} (rel ${rel(m, e).toExponential(2)})`);
        compared++;
      }
      const p = v.at_parity_bar![vid]!;
      const fm = full.plots[pid]![v.fixture!.parity_bar.index]!;
      if (p === null) assert.ok(Number.isNaN(fm));
      else assert.ok(rel(fm, p) <= 1e-9, `${c.file}:${pid} @parity: ${fm} vs ${p}`);
      const first = mine.findIndex((x) => !Number.isNaN(x));
      assert.equal(first, ownFirst ?? v.first_valid_index[vid], `${c.file}:${pid} warm-up length`);
    }
    assert.ok(compared >= 200, `${c.file}: only ${compared} values compared`);
  });
}

test("TA-08 — the Gator is drawn displaced, as Williams and MT4 draw it", () => {
  const def = studyById("gator")!;
  const out = def.compute({ candles: CANDLES.slice(0, 300), params: defaultParams(def), interval: "4h" });
  assert.deepEqual(out.plotOffsets, { upper: 5, lower: 3 });
});

test("TA-08 — the new studies are found by the names traders type", () => {
  const first = (q: string) => searchStudies(q)[0]?.id;
  assert.equal(first("ASI"), "asi");
  assert.equal(first("BIAS"), "bias");
  assert.equal(first("Gator"), "gator");
  // REVIEW-TA-08 L3: TradingView's RVOL (at time) first, this one next.
  assert.deepEqual(searchStudies("RVOL").slice(0, 2).map((d) => d.id), ["rvol_at_time", "relative_volume"]);
  assert.equal(first("VROC"), "volume_roc");
  assert.equal(first("BBI"), "bbi");
  assert.equal(first("APZ"), "apz");
  assert.equal(first("Coral"), "coral_trend");
  assert.equal(first("standard error"), "standard_error_bands");
  assert.equal(first("TTM trend"), "ttm_trend");
  assert.equal(first("decycler"), "decycler");
  assert.equal(first("reflex"), "reflex");
  assert.equal(first("trendflex"), "trendflex");
  assert.equal(first("ultimate smoother"), "ultimate_smoother");
  assert.equal(first("cyber cycle"), "cyber_cycle");
  assert.equal(first("Laguerre filter"), "laguerre_filter");
  assert.equal(first("Voss"), "voss");
  assert.equal(first("high-pass"), "ehlers_highpass");
});

test("TA-08 — the standard error is numpy's least-squares residual, by hand on a tiny window", () => {
  // y = 1, 3, 2 on x = 0, 1, 2: fit 1.5 + 0.5x, residuals −0.5, 1, −0.5, SSE 1.5, n − 2 = 1.
  assert.ok(Math.abs(standardError([1, 3, 2], 3)[2]! - Math.sqrt(1.5)) < 1e-12);
  assert.ok(Number.isNaN(standardError([1, 3, 2], 3)[1]!));
});

test("TA-08 — a study source's na warm-up does not blank the Cyber Cycle", () => {
  const x = CANDLES.slice(0, 200).map((c) => c.close);
  const gappy = [NaN, NaN, NaN, ...x];
  const a = cyberCycle(gappy).cycle.slice(3);
  const b = cyberCycle(x).cycle;
  for (let i = 0; i < b.length; i++) assert.ok(Object.is(a[i], b[i]) || Math.abs(a[i]! - b[i]!) < 1e-12, `cycle[${i}]`);
});
