/**
 * R25 COMPAT — the standard built-ins, through the CATALOGUE, against
 * textbook formulas written here and nowhere else.
 *
 * `tradingViewNumericParity.test.ts` compares the `lib/ta/core` functions with
 * TradingView read-outs at one bar. This test asks the two questions that one
 * does not:
 *
 *   1. Are the DEFAULT INPUTS a user gets from the Indicators dialog the
 *      documented standard ones (RSI 14, MACD 12/26/9, BB 20/2, ATR 14, …)?
 *   2. Does every bar of the study the user actually applies — `def.compute`
 *      from the catalogue, with those defaults — equal an independent
 *      implementation of the published definition, warm-up (na) positions
 *      included?
 *
 * The reference functions below are deliberately written from the published
 * definitions (Wilder 1978 for RSI/ATR/ADX; Appel for MACD; Bollinger; Lane
 * for Stochastic; TradingView's Pine reference for `ta.supertrend` and
 * session VWAP) and import NOTHING from `lib/ta`. Conventions follow the
 * Pine Script v5 reference, because that is what users compare against:
 *   - EMA/RMA seed with the SMA of the first `length` values (na before);
 *   - true range on bar 0 is high − low (`ta.atr` uses `ta.tr(true)`);
 *   - Bollinger uses the POPULATION standard deviation (`ta.stdev`, biased);
 *   - Stochastic %K = SMA(raw %K, smoothK), %D = SMA(%K, smoothD);
 *   - Supertrend: hl2 ± factor·ATR(RMA) with Pine's band ratchet.
 *
 * Fixture: real Binance BTCUSDT 4h bars (`fixtures/binance-btcusdt-4h.json`),
 * the bars the TradingView parity test verified bar-for-bar.
 *
 * Tolerance: 1e-9 relative (as the parity test). The max absolute difference
 * per plot is printed as a diagnostic and recorded in
 * docs/INDICATOR_STRATEGY_COMPATIBILITY.md.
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
const O = CANDLES.map((c) => c.open);
const H = CANDLES.map((c) => c.high);
const L = CANDLES.map((c) => c.low);
const C = CANDLES.map((c) => c.close);
const V = CANDLES.map((c) => c.volume);
const N = CANDLES.length;
void O;

// ── Independent reference implementations (textbook / Pine reference) ─────

const nan = (): number[] => new Array<number>(N).fill(NaN);

function refSma(src: readonly number[], len: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  for (let i = len - 1; i < src.length; i++) {
    let s = 0;
    let ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      if (!Number.isFinite(src[j]!)) { ok = false; break; }
      s += src[j]!;
    }
    if (ok) out[i] = s / len;
  }
  return out;
}

/** Exponential smoothing with factor `alpha`, seeded by the first full SMA window. */
function refSeededSmooth(src: readonly number[], len: number, alpha: number): number[] {
  const seed = refSma(src, len);
  const out = new Array<number>(src.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (Number.isNaN(prev)) {
      if (Number.isFinite(seed[i]!)) { prev = seed[i]!; out[i] = prev; }
      continue;
    }
    prev = alpha * src[i]! + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}
const refEma = (src: readonly number[], len: number) => refSeededSmooth(src, len, 2 / (len + 1));
/** Wilder's smoothing (RMA / SMMA): alpha = 1/len. */
const refRma = (src: readonly number[], len: number) => refSeededSmooth(src, len, 1 / len);

function refTr(): number[] {
  return H.map((h, i) => i === 0
    ? h - L[i]!
    : Math.max(h - L[i]!, Math.abs(h - C[i - 1]!), Math.abs(L[i]! - C[i - 1]!)));
}

function refRsi(src: readonly number[], len: number): number[] {
  const up = nan();
  const dn = nan();
  for (let i = 1; i < N; i++) {
    const ch = src[i]! - src[i - 1]!;
    up[i] = Math.max(ch, 0);
    dn[i] = Math.max(-ch, 0);
  }
  const u = refRma(up, len);
  const d = refRma(dn, len);
  return u.map((x, i) => {
    const y = d[i]!;
    if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
    if (y === 0) return 100;
    if (x === 0) return 0;
    return 100 - 100 / (1 + x / y);
  });
}

function refStdevPop(src: readonly number[], len: number): number[] {
  const mean = refSma(src, len);
  return mean.map((m, i) => {
    if (Number.isNaN(m)) return NaN;
    let s = 0;
    for (let j = i - len + 1; j <= i; j++) s += (src[j]! - m) ** 2;
    return Math.sqrt(s / len);
  });
}

function refStochRaw(len: number): number[] {
  const out = nan();
  for (let i = len - 1; i < N; i++) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - len + 1; j <= i; j++) { hh = Math.max(hh, H[j]!); ll = Math.min(ll, L[j]!); }
    // Pine `ta.stoch`: 100 * (close - lowest) / (highest - lowest); na on a zero range.
    out[i] = hh === ll ? NaN : (100 * (C[i]! - ll)) / (hh - ll);
  }
  return out;
}

function refSessionVwap(): number[] {
  const DAY = 86_400_000;
  const out = nan();
  let day = -1;
  let pv = 0;
  let vv = 0;
  for (let i = 0; i < N; i++) {
    const d = Math.floor(CANDLES[i]!.openTime / DAY);
    if (d !== day) { day = d; pv = 0; vv = 0; }
    const hlc3 = (H[i]! + L[i]! + C[i]!) / 3;
    pv += hlc3 * V[i]!;
    vv += V[i]!;
    out[i] = vv === 0 ? NaN : pv / vv;
  }
  return out;
}

/**
 * The owner's requested "Supertrend" (platform/indicators.rtf: the public v4
 * `study("Supertrend")` script, ATR Period 10, Source hl2, Multiplier 3,
 * "Change ATR Calculation Method" on = RMA ATR). Transcribed line by line.
 */
function refSupertrendV4(period: number, mult: number): number[] {
  const atr = refRma(refTr(), period);
  const line = nan();
  let upPrev = NaN;
  let dnPrev = NaN;
  let trend = 1;
  for (let i = 0; i < N; i++) {
    const src = (H[i]! + L[i]!) / 2;
    let up = src - mult * atr[i]!;
    const up1 = Number.isNaN(upPrev) ? up : upPrev; // nz(up[1], up)
    const prevClose = i > 0 ? C[i - 1]! : NaN;
    up = prevClose > up1 ? Math.max(up, up1) : up;
    let dn = src + mult * atr[i]!;
    const dn1 = Number.isNaN(dnPrev) ? dn : dnPrev;
    dn = prevClose < dn1 ? Math.min(dn, dn1) : dn;
    if (Number.isFinite(atr[i]!)) {
      trend = trend === -1 && C[i]! > dn1 ? 1 : trend === 1 && C[i]! < up1 ? -1 : trend;
      line[i] = trend === 1 ? up : dn;
    }
    upPrev = up;
    dnPrev = dn;
  }
  return line;
}

/** Pine v5 reference `pine_supertrend(factor, atrPeriod)` (ta.supertrend), line only. */
function refTaSupertrend(factor: number, period: number): number[] {
  const atr = refRma(refTr(), period);
  const line = nan();
  let prevUpper = NaN;
  let prevLower = NaN;
  let prevSt = NaN;
  for (let i = 0; i < N; i++) {
    const src = (H[i]! + L[i]!) / 2;
    let upper = src + factor * atr[i]!;
    let lower = src - factor * atr[i]!;
    const pl = Number.isNaN(prevLower) ? 0 : prevLower;
    const pu = Number.isNaN(prevUpper) ? 0 : prevUpper;
    const prevClose = i > 0 ? C[i - 1]! : NaN;
    lower = lower > pl || prevClose < pl ? lower : pl;
    upper = upper < pu || prevClose > pu ? upper : pu;
    let d: number;
    if (i === 0 || Number.isNaN(atr[i - 1]!)) d = 1;
    else if (prevSt === pu) d = C[i]! > upper ? -1 : 1;
    else d = C[i]! < lower ? 1 : -1;
    const st = d === -1 ? lower : upper;
    line[i] = st;
    prevUpper = upper;
    prevLower = lower;
    prevSt = st;
  }
  return line;
}

/** TradingView's built-in "Average Directional Index" / DMI script (Wilder). */
function refAdx(diLen: number, adxLen: number): { adx: number[]; plus: number[]; minus: number[] } {
  const plusDm = nan();
  const minusDm = nan();
  const tr = nan(); // `ta.tr` (handle_na = false): na on bar 0
  for (let i = 1; i < N; i++) {
    const up = H[i]! - H[i - 1]!;
    const down = L[i - 1]! - L[i]!;
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
    tr[i] = Math.max(H[i]! - L[i]!, Math.abs(H[i]! - C[i - 1]!), Math.abs(L[i]! - C[i - 1]!));
  }
  const trS = refRma(tr, diLen);
  const pS = refRma(plusDm, diLen);
  const mS = refRma(minusDm, diLen);
  const plus = pS.map((p, i) => (100 * p) / trS[i]!);
  const minus = mS.map((m, i) => (100 * m) / trS[i]!);
  const dx = plus.map((p, i) => {
    const s = p + minus[i]!;
    return Math.abs(p - minus[i]!) / (s === 0 ? 1 : s);
  });
  const adx = refRma(dx, adxLen).map((x) => 100 * x);
  return { adx, plus, minus };
}

/**
 * LazyBear "Volume Flow Indicator" (platform/indicators2.rtf), defaults:
 * length 130, coef 0.2, vcoef 2.5, signalLength 5, smoothVFI false.
 */
function refVfiLazyBear(length: number, coef: number, vcoef: number, signalLength: number): { vfi: number[]; vfima: number[] } {
  const typical = H.map((h, i) => (h + L[i]! + C[i]!) / 3);
  const inter = typical.map((t, i) => (i === 0 ? NaN : Math.log(t) - Math.log(typical[i - 1]!)));
  const vinter = refStdevPop(inter, 30);
  const smaVol = refSma(V, length);
  const vave = smaVol.map((_, i) => (i === 0 ? NaN : smaVol[i - 1]!));
  const vcp = typical.map((t, i) => {
    const cutoff = coef * vinter[i]! * C[i]!;
    const vmax = vave[i]! * vcoef;
    const vc = V[i]! < vmax ? V[i]! : vmax;
    const mf = i === 0 ? NaN : t - typical[i - 1]!;
    return mf > cutoff ? vc : mf < -cutoff ? -vc : 0; // Pine: na comparisons are false
  });
  const vfi = nan();
  for (let i = length - 1; i < N; i++) {
    let s = 0;
    let ok = true;
    for (let j = i - length + 1; j <= i; j++) { if (Number.isNaN(vcp[j]!)) { ok = false; break; } s += vcp[j]!; }
    if (ok && Number.isFinite(vave[i]!) && vave[i] !== 0) vfi[i] = s / vave[i]!;
  }
  const first = vfi.findIndex((x) => !Number.isNaN(x));
  const vfima = [...new Array<number>(first).fill(NaN), ...refEma(vfi.slice(first), signalLength)];
  return { vfi, vfima };
}

// ── Comparison ──────────────────────────────────────────────────────────────

const TOLERANCE = 1e-9;

interface Diff { maxAbs: number; maxRel: number; compared: number }

function compare(where: string, mine: readonly number[], ref: readonly number[]): Diff {
  assert.equal(mine.length, ref.length, `${where}: length`);
  let maxAbs = 0;
  let maxRel = 0;
  let compared = 0;
  for (let i = 0; i < ref.length; i++) {
    const e = ref[i]!;
    const m = mine[i]!;
    if (Number.isNaN(e)) {
      assert.ok(Number.isNaN(m), `${where}[${i}]: reference is na (warm-up), study gave ${m}`);
      continue;
    }
    assert.ok(Number.isFinite(m), `${where}[${i}]: reference ${e}, study gave ${m}`);
    const abs = Math.abs(m - e);
    const rel = abs / Math.max(1, Math.abs(e));
    maxAbs = Math.max(maxAbs, abs);
    maxRel = Math.max(maxRel, rel);
    compared++;
  }
  assert.ok(compared > N / 2, `${where}: only ${compared} bars compared`);
  assert.ok(maxRel <= TOLERANCE, `${where}: max relative diff ${maxRel.toExponential(3)} > ${TOLERANCE}`);
  return { maxAbs, maxRel, compared };
}

const RESULTS: string[] = [];

function run(id: string, params?: NativeParams): Record<string, number[]> {
  const def = studyById(id);
  assert.ok(def, `${id} is not in the catalogue`);
  const p = params ? normalizeParams(def, params) : defaultParams(def);
  return def.compute({ candles: CANDLES, params: p, interval: "4h" }).plots as Record<string, number[]>;
}

function check(label: string, mine: readonly number[] | undefined, ref: readonly number[]): void {
  assert.ok(mine, `${label}: plot missing`);
  const d = compare(label, mine, ref);
  RESULTS.push(`${label.padEnd(34)} bars=${String(d.compared).padStart(5)}  maxAbs=${d.maxAbs.toExponential(2)}  maxRel=${d.maxRel.toExponential(2)}`);
}

// ── Defaults are the documented standard ones ──────────────────────────────

test("R25 COMPAT — catalogue defaults are the documented standard inputs", () => {
  const want: Record<string, NativeParams> = {
    rsi: { length: 14, source: "close" },
    macd: { fast: 12, slow: 26, signal: 9, source: "close" },
    bb: { length: 20, mult: 2, maType: "SMA", source: "close" },
    atr: { length: 14 },
    // TradingView's "Stochastic" built-in: %K Length 14, %K Smoothing 1, %D Smoothing 3.
    stoch: { kLength: 14, kSmooth: 1, dSmooth: 3 },
    supertrend: { period: 10, multiplier: 3, atrMethod: "rma" },
    adx: { diLength: 14, adxLength: 14 },
  };
  for (const [id, params] of Object.entries(want)) {
    const def = studyById(id)!;
    const d = defaultParams(def);
    for (const [k, v] of Object.entries(params)) assert.equal(d[k], v, `${id}.${k} default`);
  }
  const vwap = defaultParams(studyById("vwap")!);
  assert.equal(vwap.source, "hlc3");
  assert.equal(vwap.anchor, "session");
});

// ── Every bar equals the reference ─────────────────────────────────────────

test("R25 COMPAT — SMA and EMA (Moving Average study) equal the reference at 9, 20, 50, 200", () => {
  for (const len of [9, 20, 50, 200]) {
    check(`SMA(${len}, close)`, run("ma", { maType: "SMA", length: len, source: "close" }).ma, refSma(C, len));
    check(`EMA(${len}, close)`, run("ma", { maType: "EMA", length: len, source: "close" }).ma, refEma(C, len));
  }
  // The study's own default (EMA 50) is one of the above.
  check("MA default (EMA 50)", run("ma").ma, refEma(C, 50));
});

test("R25 COMPAT — RSI(14) uses Wilder's smoothing", () => {
  check("RSI(14) default", run("rsi").rsi, refRsi(C, 14));
});

test("R25 COMPAT — MACD(12, 26, 9) line, signal and histogram", () => {
  const out = run("macd");
  const line = refEma(C, 12).map((f, i) => f - refEma(C, 26)[i]!);
  // Signal = EMA(9) of the MACD line, seeded once the line exists.
  const firstLine = line.findIndex((x) => !Number.isNaN(x));
  const sigTail = refEma(line.slice(firstLine), 9);
  const signal = [...new Array<number>(firstLine).fill(NaN), ...sigTail];
  check("MACD line default", out.macd, line);
  check("MACD signal default", out.signal, signal);
  check("MACD histogram default", out.hist, line.map((m, i) => m - signal[i]!));
});

test("R25 COMPAT — Bollinger Bands(20, 2) on an SMA basis with population σ", () => {
  const out = run("bb");
  const basis = refSma(C, 20);
  const sd = refStdevPop(C, 20);
  check("BB basis default", out.basis, basis);
  check("BB upper default", out.upper, basis.map((b, i) => b + 2 * sd[i]!));
  check("BB lower default", out.lower, basis.map((b, i) => b - 2 * sd[i]!));
});

test("R25 COMPAT — ATR(14) is Wilder's RMA of the true range", () => {
  check("ATR(14) default", run("atr").atr, refRma(refTr(), 14));
});

test("R25 COMPAT — Stochastic default (14, 1, 3) and slow (14, 3, 3)", () => {
  const raw = refStochRaw(14);
  const fast = run("stoch");
  check("Stoch %K (14,1,3) default", fast.k, raw);
  check("Stoch %D (14,1,3) default", fast.d, refSma(raw, 3));
  const slow = run("stoch", { kLength: 14, kSmooth: 3, dSmooth: 3 });
  const k = refSma(raw, 3);
  check("Stoch %K (14,3,3)", slow.k, k);
  check("Stoch %D (14,3,3)", slow.d, refSma(k, 3));
});

test("R25 COMPAT — VWAP default: hlc3, reset each UTC session", () => {
  check("VWAP session default", run("vwap").vwap, refSessionVwap());
});

test("R25 COMPAT — Supertrend(10, 3) is the owner's v4 Supertrend script, bar for bar", () => {
  const mine = run("supertrend").line!;
  check("Supertrend(10,3) line default", mine, refSupertrendV4(10, 3));
  // Recorded, not asserted: Pine v5 `ta.supertrend` is a DIFFERENT definition
  // (it compares close with the CURRENT ratcheted band; the v4 script with the
  // PREVIOUS bar's band), so the two lines disagree on some bars around flips.
  const ta = refTaSupertrend(3, 10);
  let differ = 0;
  let compared = 0;
  for (let i = 0; i < N; i++) {
    if (Number.isNaN(mine[i]!) || Number.isNaN(ta[i]!)) continue;
    compared++;
    if (Math.abs(mine[i]! - ta[i]!) / Math.max(1, Math.abs(ta[i]!)) > 1e-9) differ++;
  }
  RESULTS.push(`(info) vs Pine v5 ta.supertrend: ${differ}/${compared} bars differ`);
});

test("R25 COMPAT — ADX / DMI (14, 14) matches TradingView's ADX script", () => {
  const out = run("adx");
  const ref = refAdx(14, 14);
  check("ADX(14,14) default", out.adx, ref.adx);
  // KNOWN DIFFERENCE (documented in the ledger, not fixed in R25): the engine
  // smooths the true range from bar 0 (high − low) while the Pine script's
  // `ta.rma(ta.tr, len)` starts at bar 1 (`ta.tr` is na without a previous
  // close). +DI and −DI share that denominator, so ADX (a ratio of them) is
  // unaffected, and the DI lines converge geometrically. Asserted: same na
  // positions, and agreement within 1e-9 well inside the study's warm-up.
  const warmup = studyById("adx")!.warmup(defaultParams(studyById("adx")!));
  for (const [label, mine, want] of [["+DI(14)", out.plusDi!, ref.plus], ["−DI(14)", out.minusDi!, ref.minus]] as const) {
    let lastBad = -1;
    let early = 0;
    for (let i = 0; i < N; i++) {
      assert.equal(Number.isNaN(mine[i]!), Number.isNaN(want[i]!), `${label}[${i}] na position`);
      if (Number.isNaN(want[i]!)) continue;
      const rel = Math.abs(mine[i]! - want[i]!) / Math.max(1, Math.abs(want[i]!));
      early = Math.max(early, rel);
      if (rel > TOLERANCE) lastBad = i;
    }
    assert.ok(lastBad < warmup, `${label}: still differs at bar ${lastBad} (warm-up ${warmup})`);
    check(`${label} after bar ${lastBad + 1}`, mine.map((x, i) => (i <= lastBad ? NaN : x)), want.map((x, i) => (i <= lastBad ? NaN : x)));
    RESULTS.push(`(info) ${label} warm-up: max rel diff ${early.toExponential(2)}, converged (<1e-9) from bar ${lastBad + 1}`);
  }
});

test("R25 COMPAT — Volume Flow Indicator is LazyBear's script (VFI and its EMA signal)", () => {
  const def = studyById("vfi")!;
  const d = defaultParams(def);
  assert.deepEqual(
    { length: d.length, coef: d.coef, volumeCoef: d.volumeCoef, signalLength: d.signalLength, smoothVFI: d.smoothVFI },
    { length: 130, coef: 0.2, volumeCoef: 2.5, signalLength: 5, smoothVFI: false });
  const out = run("vfi");
  const ref = refVfiLazyBear(130, 0.2, 2.5, 5);
  check("VFI(130) default", out.vfi, ref.vfi);
  check("VFI signal EMA(5) default", out.vfima, ref.vfima);
});

test("R25 COMPAT — summary of max differences", () => {
  // Printed so the ledger records measured numbers rather than "it passed".
  console.log(`\n# R25 COMPAT reference diffs on binance-btcusdt-4h (${N} bars)\n${RESULTS.join("\n")}`);
  assert.ok(RESULTS.length >= 20);
});
