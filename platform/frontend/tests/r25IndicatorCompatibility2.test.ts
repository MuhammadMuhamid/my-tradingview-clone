/**
 * R25 COMPAT, batch 2 — more standard built-ins through the CATALOGUE against
 * formulas transcribed here from TradingView's published built-in scripts
 * (Pine v5 reference definitions). Same fixture and tolerance as
 * `r25IndicatorCompatibility.test.ts`; nothing here imports `lib/ta`.
 *
 * `from` (where given) starts the comparison past a bar-0 convention the
 * reference scripts leave to Pine's na rules (e.g. `ta.cum` of an na change);
 * both sides must still agree on na from there on.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { studyById } from "../lib/native/catalog";
import { defaultParams, normalizeParams, type NativeParams } from "../lib/native/registry";
import type { Candle } from "../lib/types";

const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "binance-btcusdt-4h.json"), "utf8"),
) as { rows: number[][] };
const CANDLES: Candle[] = FIXTURE.rows.map((r) => ({
  symbol: "BTCUSDT", interval: "4h",
  openTime: r[0]!, closeTime: r[0]! + 4 * 3_600_000 - 1,
  open: r[1]!, high: r[2]!, low: r[3]!, close: r[4]!, volume: r[5]!,
}));
const H = CANDLES.map((c) => c.high);
const L = CANDLES.map((c) => c.low);
const C = CANDLES.map((c) => c.close);
const V = CANDLES.map((c) => c.volume);
const N = CANDLES.length;
const HL2 = H.map((h, i) => (h + L[i]!) / 2);
const HLC3 = H.map((h, i) => (h + L[i]! + C[i]!) / 3);

// ── Reference primitives (Pine semantics: na in a window → na) ─────────────
type S = readonly number[];
const nan = (): number[] => new Array<number>(N).fill(NaN);
const map = (f: (i: number) => number): number[] => Array.from({ length: N }, (_, i) => f(i));
function window(src: S, len: number, f: (w: number[]) => number): number[] {
  return map((i) => {
    if (i < len - 1) return NaN;
    const w = src.slice(i - len + 1, i + 1) as number[];
    return w.some((x) => !Number.isFinite(x)) ? NaN : f(w);
  });
}
const sum = (src: S, len: number) => window(src, len, (w) => w.reduce((a, b) => a + b, 0));
const sma = (src: S, len: number) => window(src, len, (w) => w.reduce((a, b) => a + b, 0) / len);
const highest = (src: S, len: number) => window(src, len, (w) => Math.max(...w));
const lowest = (src: S, len: number) => window(src, len, (w) => Math.min(...w));
const stdevPop = (src: S, len: number) => window(src, len, (w) => {
  const m = w.reduce((a, b) => a + b, 0) / len;
  return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / len);
});
const meanDev = (src: S, len: number) => window(src, len, (w) => {
  const m = w.reduce((a, b) => a + b, 0) / len;
  return w.reduce((a, b) => a + Math.abs(b - m), 0) / len;
});
const wma = (src: S, len: number) => window(src, len, (w) => {
  let num = 0;
  for (let k = 0; k < len; k++) num += w[k]! * (k + 1);
  return num / ((len * (len + 1)) / 2);
});
function smooth(src: S, len: number, alpha: number): number[] {
  const out = nan();
  let prev = NaN;
  let run = 0;
  for (let i = 0; i < N; i++) {
    const v = src[i]!;
    if (Number.isNaN(prev)) {
      run = Number.isFinite(v) ? run + 1 : 0;
      if (run >= len) {
        prev = 0;
        for (let k = i - len + 1; k <= i; k++) prev += src[k]!;
        prev /= len;
        out[i] = prev;
      }
      continue;
    }
    prev = alpha * v + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}
const ema = (src: S, len: number) => smooth(src, len, 2 / (len + 1));
const rma = (src: S, len: number) => smooth(src, len, 1 / len);
const change = (src: S, n = 1) => map((i) => (i < n ? NaN : src[i]! - src[i - n]!));
const lag = (src: S, n: number) => map((i) => (i < n ? NaN : src[i - n]!));
const tr1 = map((i) => (i === 0
  ? NaN // `ta.tr` (handle_na=false) — used by Vortex / Choppiness through atr(1)
  : Math.max(H[i]! - L[i]!, Math.abs(H[i]! - C[i - 1]!), Math.abs(L[i]! - C[i - 1]!))));
const trTrue = map((i) => (i === 0 ? H[0]! - L[0]! : tr1[i]!)); // `ta.tr(true)`, as in `ta.atr`
const zip = (a: S, b: S, f: (x: number, y: number) => number) => map((i) => f(a[i]!, b[i]!));
function cum(src: S): number[] {
  let acc = 0;
  return src.map((v) => (acc += Number.isFinite(v) ? v : 0));
}
function rsi(src: S, len: number): number[] {
  const ch = change(src);
  const up = rma(ch.map((x) => Math.max(x, 0)), len);
  const dn = rma(ch.map((x) => Math.max(-x, 0)), len);
  return zip(up, dn, (u, d) => (Number.isNaN(u) || Number.isNaN(d) ? NaN : d === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / d)));
}
const stoch = (src: S, hi: S, lo: S, len: number) => {
  const hh = highest(hi, len);
  const ll = lowest(lo, len);
  return map((i) => (hh[i] === ll[i] ? NaN : (100 * (src[i]! - ll[i]!)) / (hh[i]! - ll[i]!)));
};

// ── Comparison ──────────────────────────────────────────────────────────────
const TOLERANCE = 1e-9;
const RESULTS: string[] = [];

function run(id: string, params?: NativeParams): Record<string, number[]> {
  const def = studyById(id);
  assert.ok(def, `${id} is not in the catalogue`);
  const p = params ? normalizeParams(def, params) : defaultParams(def);
  return def.compute({ candles: CANDLES, params: p, interval: "4h" }).plots as Record<string, number[]>;
}

function check(label: string, mine: S | undefined, ref: S, from = 0): void {
  assert.ok(mine, `${label}: plot missing`);
  let maxAbs = 0;
  let maxRel = 0;
  let compared = 0;
  for (let i = from; i < N; i++) {
    const e = ref[i]!;
    const m = mine[i]!;
    if (Number.isNaN(e)) {
      assert.ok(Number.isNaN(m), `${label}[${i}]: reference is na, study gave ${m}`);
      continue;
    }
    assert.ok(Number.isFinite(m), `${label}[${i}]: reference ${e}, study gave ${m}`);
    const abs = Math.abs(m - e);
    maxAbs = Math.max(maxAbs, abs);
    maxRel = Math.max(maxRel, abs / Math.max(1, Math.abs(e)));
    compared++;
  }
  assert.ok(compared > N / 2, `${label}: only ${compared} bars compared`);
  assert.ok(maxRel <= TOLERANCE, `${label}: max relative diff ${maxRel.toExponential(3)} > ${TOLERANCE}`);
  RESULTS.push(`${label.padEnd(30)} bars=${String(compared).padStart(5)}  maxAbs=${maxAbs.toExponential(2)}  maxRel=${maxRel.toExponential(2)}`);
}

// ── Momentum ────────────────────────────────────────────────────────────────

test("Stochastic RSI (14, 14, 3, 3)", () => {
  const out = run("stochrsi");
  const k = sma(stoch(rsi(C, 14), rsi(C, 14), rsi(C, 14), 14), 3);
  check("StochRSI %K", out.k, k);
  check("StochRSI %D", out.d, sma(k, 3));
});

test("CCI (20, hlc3)", () => {
  const m = sma(HLC3, 20);
  const d = meanDev(HLC3, 20);
  check("CCI(20)", run("cci").cci, map((i) => (HLC3[i]! - m[i]!) / (0.015 * d[i]!)));
});

test("Williams %R (14)", () => {
  const hh = highest(H, 14);
  const ll = lowest(L, 14);
  check("Williams %R(14)", run("willr").wr, map((i) => (100 * (C[i]! - hh[i]!)) / (hh[i]! - ll[i]!)));
});

test("Rate of Change (9) and Momentum (10)", () => {
  check("ROC(9)", run("roc").roc, map((i) => (i < 9 ? NaN : (100 * (C[i]! - C[i - 9]!)) / C[i - 9]!)));
  check("Momentum(10)", run("momentum").mom, change(C, 10));
});

test("Chande Momentum Oscillator (9)", () => {
  const m = change(C);
  const up = sum(m.map((x) => (Number.isNaN(x) ? NaN : Math.max(x, 0))), 9);
  const dn = sum(m.map((x) => (Number.isNaN(x) ? NaN : Math.max(-x, 0))), 9);
  check("CMO(9)", run("cmo").cmo, zip(up, dn, (u, d) => (100 * (u - d)) / (u + d)));
});

test("Awesome Oscillator (5, 34)", () => {
  check("AO(5,34)", run("ao").ao, zip(sma(HL2, 5), sma(HL2, 34), (a, b) => a - b));
});

test("Percentage Price Oscillator (12, 26, 9)", () => {
  const out = run("ppo");
  const ppo = zip(ema(C, 12), ema(C, 26), (f, s) => ((f - s) / s) * 100);
  const sig = ema(ppo, 9); // seeded once the PPO line exists
  check("PPO line", out.ppo, ppo);
  check("PPO signal", out.signal, sig);
  check("PPO histogram", out.hist, zip(ppo, sig, (a, b) => a - b));
});

test("True Strength Index (25, 13, 13)", () => {
  const out = run("tsi");
  const pc = change(C);
  const ds = (src: S) => ema(ema(src, 25), 13);
  const num = ds(pc);
  const den = ds(pc.map(Math.abs));
  const tsi = zip(num, den, (a, b) => 100 * (a / b));
  check("TSI line", out.tsi, tsi);
  check("TSI signal", out.signal, ema(tsi, 13));
});

test("Ultimate Oscillator (7, 14, 28)", () => {
  const lowMin = map((i) => (i === 0 ? NaN : Math.min(L[i]!, C[i - 1]!)));
  const highMax = map((i) => (i === 0 ? NaN : Math.max(H[i]!, C[i - 1]!)));
  const bp = zip(C, lowMin, (c, m) => c - m);
  const tr = zip(highMax, lowMin, (h, l) => h - l);
  const avg = (n: number) => zip(sum(bp, n), sum(tr, n), (a, b) => a / b);
  const a7 = avg(7);
  const a14 = avg(14);
  const a28 = avg(28);
  check("UO(7,14,28)", run("uo").uo, map((i) => (100 * (4 * a7[i]! + 2 * a14[i]! + a28[i]!)) / 7));
});

test("Elder Force Index (13)", () => {
  const raw = change(C).map((x, i) => x * V[i]!);
  check("EFI(13)", run("efi").efi, ema(raw, 13));
});

test("Detrended Price Oscillator (21, not centred)", () => {
  const ma = sma(C, 21);
  const back = Math.floor(21 / 2) + 1;
  check("DPO(21)", run("dpo").dpo, map((i) => C[i]! - (i < back ? NaN : ma[i - back]!)));
});

test("Coppock Curve (WMA 10 of ROC 14 + ROC 11)", () => {
  const roc = (n: number) => map((i) => (i < n ? NaN : (100 * (C[i]! - C[i - n]!)) / C[i - n]!));
  const r14 = roc(14);
  const r11 = roc(11);
  check("Coppock(10,14,11)", run("coppock").coppock, wma(zip(r14, r11, (a, b) => a + b), 10));
});

// ── Volume ──────────────────────────────────────────────────────────────────

test("On-Balance Volume", () => {
  const signed = change(C).map((x, i) => Math.sign(x) * V[i]!);
  check("OBV", run("obv").obv, cum(signed), 1);
});

test("Money Flow Index (14, hlc3)", () => {
  const ch = change(HLC3);
  const up = sum(map((i) => (Number.isNaN(ch[i]!) ? NaN : ch[i]! <= 0 ? 0 : HLC3[i]! * V[i]!)), 14);
  const dn = sum(map((i) => (Number.isNaN(ch[i]!) ? NaN : ch[i]! >= 0 ? 0 : HLC3[i]! * V[i]!)), 14);
  check("MFI(14)", run("mfi").mfi, zip(up, dn, (u, d) => 100 - 100 / (1 + u / d)), 15);
});

const MFV = map((i) => {
  const h = H[i]!;
  const l = L[i]!;
  const c = C[i]!;
  return (c === h && c === l) || h === l ? 0 : ((2 * c - l - h) / (h - l)) * V[i]!;
});

test("Chaikin Money Flow (20) and Accumulation/Distribution", () => {
  check("CMF(20)", run("cmf").cmf, zip(sum(MFV, 20), sum(V, 20), (a, b) => a / b));
  check("Accumulation/Distribution", run("ad").ad, cum(MFV));
});

test("Price Volume Trend and Volume Oscillator (5, 10)", () => {
  check("PVT", run("pvt").pvt, cum(map((i) => (i === 0 ? NaN : ((C[i]! - C[i - 1]!) / C[i - 1]!) * V[i]!))), 1);
  check("Volume Oscillator(5,10)", run("volosc").osc, zip(ema(V, 5), ema(V, 10), (s, l) => (100 * (s - l)) / l));
});

// ── Volatility, channels, trend ─────────────────────────────────────────────

test("Donchian Channels (20)", () => {
  const out = run("donchian");
  const up = highest(H, 20);
  const lo = lowest(L, 20);
  check("Donchian upper", out.upper, up);
  check("Donchian lower", out.lower, lo);
  check("Donchian basis", out.basis, zip(up, lo, (a, b) => (a + b) / 2));
});

test("Keltner Channels (EMA 20, ATR 10, ×2)", () => {
  const out = run("keltner");
  const basis = ema(C, 20);
  const atr = rma(trTrue, 10);
  check("Keltner basis", out.basis, basis);
  check("Keltner upper", out.upper, zip(basis, atr, (b, a) => b + 2 * a));
  check("Keltner lower", out.lower, zip(basis, atr, (b, a) => b - 2 * a));
});

test("Bollinger %B and Band Width (20, 2)", () => {
  const basis = sma(C, 20);
  const sd = stdevPop(C, 20);
  check("Bollinger %B", run("bbpercent").b, map((i) => (C[i]! - (basis[i]! - 2 * sd[i]!)) / (4 * sd[i]!)));
  const w = run("bbwidth").w!;
  const ratio = map((i) => (4 * sd[i]!) / basis[i]!);
  // TradingView's current "Bollinger BandWidth" plots ×100; older copies plot the ratio.
  const i0 = w.findIndex((x) => Number.isFinite(x));
  const scale = Math.abs(w[i0]! / ratio[i0]! - 100) < 1e-6 ? 100 : 1;
  check(`Bollinger BandWidth (×${scale})`, w, ratio.map((x) => x * scale));
  RESULTS.push(`(info) Bollinger BandWidth scale ×${scale}`);
});

test("Standard Deviation (20) and Z-Score (20)", () => {
  const sd = stdevPop(C, 20);
  check("StdDev(20)", run("stdev").value, sd);
  const m = sma(C, 20);
  check("Z-Score(20)", run("zscore").z, map((i) => (C[i]! - m[i]!) / sd[i]!));
});

test("Envelopes (SMA 20, 2 %)", () => {
  const out = run("envelopes");
  const basis = sma(C, 20);
  check("Envelope basis", out.basis, basis);
  check("Envelope upper", out.upper, basis.map((b) => b * 1.02));
  check("Envelope lower", out.lower, basis.map((b) => b * 0.98));
});

test("Vortex Indicator (14) and Choppiness Index (14)", () => {
  const out = run("vortex");
  const vmp = map((i) => (i === 0 ? NaN : Math.abs(H[i]! - L[i - 1]!)));
  const vmm = map((i) => (i === 0 ? NaN : Math.abs(L[i]! - H[i - 1]!)));
  const str = sum(trTrue, 14);
  check("VI+(14)", out.plus, zip(sum(vmp, 14), str, (a, b) => a / b), 14);
  check("VI−(14)", out.minus, zip(sum(vmm, 14), str, (a, b) => a / b), 14);
  const hh = highest(H, 14);
  const ll = lowest(L, 14);
  const s = sum(trTrue, 14);
  check("Choppiness(14)", run("chop").chop, map((i) => (100 * Math.log10(s[i]! / (hh[i]! - ll[i]!))) / Math.log10(14)), 14);
});

test("Ichimoku Cloud (9, 26, 52) — Conversion and Base lines", () => {
  const out = run("ichimoku");
  const donch = (n: number) => zip(highest(H, n), lowest(L, n), (a, b) => (a + b) / 2);
  check("Ichimoku Conversion(9)", out.conversion, donch(9));
  check("Ichimoku Base(26)", out.base, donch(26));
});

test("Linear Regression Curve (100) = ta.linreg(close, 100, 0)", () => {
  const n = 100;
  const curve = map((i) => {
    if (i < n - 1) return NaN;
    let sx = 0, sy = 0, sxy = 0, sxx = 0;
    for (let k = 0; k < n; k++) {
      const x = k;
      const y = C[i - n + 1 + k]!;
      sx += x; sy += y; sxy += x * y; sxx += x * x;
    }
    const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    const intercept = (sy - slope * sx) / n;
    return intercept + slope * (n - 1);
  });
  check("LinReg Curve(100)", run("linregcurve").curve, curve);
});

test("Aroon (14) — pinned to OUR definition (length bars); TradingView window to confirm", () => {
  /*
   * DEFINITION TO CONFIRM (ledger §E): `lib/ta/core.aroon` documents
   * TradingView's script as `ta.highestbars(high, length)`; the classical
   * (StockCharts) definition, and some copies of TradingView's script, use
   * `length + 1` bars. One TradingView read-out decides it. Pinned here:
   * window of `length` bars, ties → the most recent bar.
   */
  const out = run("aroon");
  const n = 14;
  const bars = (src: S, better: (a: number, b: number) => boolean) => map((i) => {
    if (i < n - 1) return NaN;
    let best = i;
    for (let j = i; j > i - n; j--) if (better(src[j]!, src[best]!)) best = j;
    return (100 * (n - (i - best))) / n;
  });
  check("Aroon Up(14) [length bars]", out.up, bars(H, (a, b) => a > b));
  check("Aroon Down(14) [length bars]", out.down, bars(L, (a, b) => a < b));
});

test("TRIX (18) — classic percent ROC of the triple EMA; differs in scale from TradingView's script", () => {
  /*
   * DIFFERS (ledger §E): TradingView's TRIX plots 10000 × change(EMA³(ln close)),
   * i.e. ≈ 100 × our value (basis points of a log-smoothed series). Ours is
   * Hutson's classic 100 × ROC₁(EMA³(close)). Pinned; the ratio is recorded.
   */
  const e3 = ema(ema(ema(C, 18), 18), 18);
  const ours = map((i) => (i === 0 ? NaN : (100 * (e3[i]! - e3[i - 1]!)) / e3[i - 1]!));
  const out = run("trix");
  check("TRIX(18) [classic %]", out.trix, ours);
  const tv = change(ema(ema(ema(C.map(Math.log), 18), 18), 18)).map((x) => 10000 * x);
  let maxDev = 0;
  for (let i = 0; i < N; i++) {
    if (!Number.isFinite(tv[i]!) || !Number.isFinite(ours[i]!)) continue;
    maxDev = Math.max(maxDev, Math.abs(tv[i]! - 100 * ours[i]!));
  }
  RESULTS.push(`(info) TRIX: |TradingView-form − 100 × ours| max ${maxDev.toExponential(2)}`);
});

test("R25 COMPAT batch 2 — summary", () => {
  console.log(`\n# R25 COMPAT batch 2 reference diffs (${N} bars)\n${RESULTS.join("\n")}`);
});

void lag;
