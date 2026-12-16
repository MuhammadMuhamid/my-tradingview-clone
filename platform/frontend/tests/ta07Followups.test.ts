/**
 * REVIEW-TA-07 follow-ups: F1 (Hilbert/MAMA hold state on na), F2 (annualise
 * by timeframe and market hours), F3 (rolling percentile speed), F4 (KDJ and
 * Premier Stochastic after a window with no range, vs TA-Lib on synthetic bars
 * from `fixtures/ta08/gen_ta08.py`), F7 (WaveTrend minimum).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { studyById } from "../lib/native/catalog";
import { defaultParams, normalizeParams } from "../lib/native/registry";
import { periodsPerYear, tradingCalendar } from "../lib/native/annualisation";
import { hilbertTransform, mesaAdaptiveMa, percentileNearestRank } from "../lib/ta/batches/ta07";
import type { Candle } from "../lib/types";

interface Vector {
  params: Record<string, number>;
  bars?: number[][];
  plots: Record<string, (number | null)[]>;
}
const RAW = fs.readFileSync(path.join(__dirname, "fixtures", "binance-btcusdt-4h.json"));
const toCandles = (rows: number[][]): Candle[] => rows.map((r) => ({
  symbol: "BTCUSDT", interval: "4h",
  openTime: r[0]!, closeTime: r[0]! + 4 * 3_600_000 - 1,
  open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]!,
}));
const CANDLES = toCandles((JSON.parse(RAW.toString("utf8")) as { rows: number[][] }).rows);
const load = (dir: string, file: string): Vector =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", dir, `${file}.json`), "utf8")) as Vector;
const rel = (a: number, b: number) => Math.abs(a - b) / Math.max(1, Math.abs(b));

test("F1 — one na in the source no longer blanks the Hilbert studies or MAMA", () => {
  const x = CANDLES.slice(0, 300).map((c) => c.close);
  const gap = x.slice();
  gap[150] = NaN;
  const without = [...x.slice(0, 150), ...x.slice(151)];
  const ht = hilbertTransform(gap);
  const htRef = hilbertTransform(without);
  const ma = mesaAdaptiveMa(gap);
  const maRef = mesaAdaptiveMa(without);
  assert.ok(Number.isNaN(ht.period[150]!) && Number.isNaN(ma.mama[150]!), "the na bar itself is na");
  for (let i = 151; i < 300; i++) {
    // The gap holds state: every later bar equals the series with that bar removed.
    for (const k of ["period", "phase", "sine", "leadsine", "trendline", "trendmode"] as const) {
      assert.ok(Number.isFinite(ht[k][i]!), `${k}[${i}] is na after the gap`);
      assert.equal(ht[k][i], htRef[k][i - 1], `${k}[${i}]`);
    }
    assert.equal(ma.mama[i], maRef.mama[i - 1]);
    assert.equal(ma.fama[i], maRef.fama[i - 1]);
  }
});

test("F2 — Sharpe, Sortino and Rogers-Satchell annualise by the chart's timeframe and market hours", () => {
  // The calendar comes from the symbol: crypto 24×365, US stock 6.5 h × 252, FX 24 × 260.
  assert.equal(periodsPerYear("4h", "BTCUSDT"), 2190);
  assert.equal(periodsPerYear("1m", "BTCUSDT"), 525_600);
  assert.equal(periodsPerYear("1d", "BTCUSDT"), 365);
  const stock = "instrument:v1:ALPACA:stock:AAPL:USD:USD:cash";
  const fx = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
  assert.deepEqual(tradingCalendar(stock), { days: 252, hours: 6.5 });
  assert.equal(periodsPerYear("1d", stock), 252);
  assert.equal(periodsPerYear("1h", stock), 252 * 7, "a 6.5 h session has seven 1 h bars");
  assert.equal(periodsPerYear("1h", fx), 260 * 24);
  // Default (0) uses the chart's factor; the TA-07 TA-Lib vectors (365) scale by √(2190/365) on 4h.
  for (const [id, plot, file] of [["sharpe_ratio", "sharpe", "sharpe_ratio"], ["sortino_ratio", "sortino", "sortino_ratio"],
    ["rogers_satchell", "rs", "rogers_satchell"]] as const) {
    const def = studyById(id)!;
    assert.equal(defaultParams(def).annualFactor, 0);
    const v = load("ta07", file);
    const want = Object.values(v.plots)[0]!;
    const got = def.compute({ candles: CANDLES.slice(0, want.length), params: defaultParams(def), interval: "4h" }).plots[plot]!;
    let n = 0;
    want.forEach((e, i) => {
      if (e === null) return assert.ok(Number.isNaN(got[i]!));
      assert.ok(rel(got[i]!, e * Math.sqrt(6)) <= 1e-9, `${id}[${i}]`);
      n++;
    });
    assert.ok(n > 200);
  }
});

test("F3 — rolling percentile is the sorted-window nearest rank, and fast at length 1000", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const x = Array.from({ length: 3000 }, (_, i) => (i % 97 === 5 ? NaN : Math.round(rnd() * 50)));
  for (const [len, pct] of [[10, 50], [33, 0], [33, 100], [100, 37]] as const) {
    const got = percentileNearestRank(x, len, pct);
    const rank = Math.min(len, Math.max(1, Math.ceil((pct / 100) * len)));
    for (let i = 0; i < x.length; i++) {
      const w = i >= len - 1 ? x.slice(i - len + 1, i + 1) : null;
      const want = w && w.every(Number.isFinite) ? w.slice().sort((a, b) => a - b)[rank - 1]! : NaN;
      assert.ok(Object.is(got[i], want), `len ${len} p${pct} [${i}]: ${got[i]} vs ${want}`);
    }
  }
  const big = Array.from({ length: 10_000 }, () => rnd() * 1000);
  const t0 = performance.now();
  percentileNearestRank(big, 1000, 50);
  const ms = performance.now() - t0;
  assert.ok(ms < 400, `length 1000 over 10k bars took ${ms.toFixed(0)} ms (was ~1 500 ms with a sort per bar)`);
});

test("F4 — KDJ and Premier Stochastic resume on TA-Lib's values after a window with no range", () => {
  for (const [file, id, plots] of [["kdj_flat", "kdj", { k: "k", d: "d", j: "j" }], ["premier_stoch_flat", "premier_stoch", { pso: "pso" }]] as const) {
    const v = load("ta08", file);
    const candles = toCandles(v.bars!);
    const def = studyById(id)!;
    const out = def.compute({ candles, params: normalizeParams(def, v.params), interval: "1h" });
    let afterFlat = 0;
    for (const [vid, pid] of Object.entries(plots)) {
      // TA-Lib's own seeding differs in the first bars (TA-07 vectors cover them); compare from bar 100.
      for (let i = 100; i < v.plots[vid]!.length; i++) {
        const e = v.plots[vid]![i];
        const m = out.plots[pid]![i]!;
        if (e === null) { assert.ok(Number.isNaN(m), `${file}:${pid}[${i}] should be na inside the flat`); continue; }
        assert.ok(rel(m, e) <= 1e-9, `${file}:${pid}[${i}]: ${m} vs TA-Lib ${e}`);
        if (i >= 250 && i < 300) afterFlat++;
      }
    }
    assert.ok(afterFlat >= 40, `${file}: the bars right after the flat stretch are compared`);
  }
});

test("F7 — WaveTrend's channel length cannot be 1 (na on every bar)", () => {
  const def = studyById("wavetrend")!;
  const ch = def.inputs.find((i) => i.key === "channelLength");
  assert.equal(ch?.kind === "number" ? ch.min : null, 2);
  assert.equal(normalizeParams(def, { channelLength: 1 }).channelLength, 2);
});
