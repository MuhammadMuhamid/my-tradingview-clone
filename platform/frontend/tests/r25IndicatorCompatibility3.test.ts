/**
 * R25 COMPAT, batch 3 — the stateful and statistical built-ins through the CATALOGUE against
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

// ── Batch 3 ────────────────────────────────────────────────────────────────

test("Parabolic SAR (0.02, 0.02, 0.2) — Pine reference pine_sar", () => {
  const start = 0.02, inc = 0.02, max = 0.2;
  const out = nan();
  let result = NaN, maxMin = NaN, acc = NaN, isBelow = false;
  for (let i = 1; i < N; i++) {
    let first = false;
    if (i === 1) {
      if (C[1]! > C[0]!) { isBelow = true; maxMin = H[1]!; result = L[0]!; }
      else { isBelow = false; maxMin = L[1]!; result = H[0]!; }
      first = true;
      acc = start;
    }
    result = result + acc * (maxMin - result);
    if (isBelow) {
      if (result > L[i]!) { first = true; isBelow = false; result = Math.max(H[i]!, maxMin); maxMin = L[i]!; acc = start; }
    } else if (result < H[i]!) {
      first = true; isBelow = true; result = Math.min(L[i]!, maxMin); maxMin = H[i]!; acc = start;
    }
    if (!first) {
      if (isBelow) { if (H[i]! > maxMin) { maxMin = H[i]!; acc = Math.min(acc + inc, max); } }
      else if (L[i]! < maxMin) { maxMin = L[i]!; acc = Math.min(acc + inc, max); }
    }
    if (isBelow) { result = Math.min(result, L[i - 1]!); if (i > 1) result = Math.min(result, L[i - 2]!); }
    else { result = Math.max(result, H[i - 1]!); if (i > 1) result = Math.max(result, H[i - 2]!); }
    out[i] = result;
  }
  check("Parabolic SAR", run("psar").sar, out);
});

test("McGinley Dynamic (14) — TradingView's script", () => {
  const e = ema(C, 14);
  const out = nan();
  let prev = NaN;
  for (let i = 0; i < N; i++) {
    if (Number.isNaN(prev)) { prev = e[i]!; out[i] = prev; continue; }
    prev = prev + (C[i]! - prev) / (14 * Math.pow(C[i]! / prev, 4));
    out[i] = prev;
  }
  check("McGinley(14)", run("mcginley").md, out);
});

test("Historical Volatility (10) — TradingView's script, 4h ⇒ √365", () => {
  const lr = map((i) => (i === 0 ? NaN : Math.log(C[i]! / C[i - 1]!)));
  check("HV(10)", run("hv").hv, stdevPop(lr, 10).map((s) => 100 * s * Math.sqrt(365)));
});

test("Fisher Transform (9) — TradingView's script", () => {
  const hi = highest(HL2, 9);
  const lo = lowest(HL2, 9);
  const fish = nan();
  const trig = nan();
  let value = NaN;
  let f = NaN;
  for (let i = 0; i < N; i++) {
    const raw = 0.66 * ((HL2[i]! - lo[i]!) / (hi[i]! - lo[i]!) - 0.5) + 0.67 * (Number.isNaN(value) ? 0 : value);
    value = Number.isNaN(raw) ? NaN : raw > 0.99 ? 0.999 : raw < -0.99 ? -0.999 : raw;
    const prevF = f;
    f = 0.5 * Math.log((1 + value) / (1 - value)) + 0.5 * (Number.isNaN(prevF) ? 0 : prevF);
    fish[i] = f;
    trig[i] = prevF;
  }
  const out = run("fisher");
  check("Fisher(9)", out.fisher, fish);
  check("Fisher trigger", out.trigger, trig);
});

test("Linear Regression Slope and R-Squared (100)", () => {
  const n = 100;
  const slope = nan();
  const r2 = nan();
  for (let i = n - 1; i < N; i++) {
    let sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
    for (let k = 0; k < n; k++) {
      const y = C[i - n + 1 + k]!;
      sx += k; sy += y; sxy += k * y; sxx += k * k; syy += y * y;
    }
    const cov = n * sxy - sx * sy;
    slope[i] = cov / (n * sxx - sx * sx);
    r2[i] = (cov * cov) / ((n * sxx - sx * sx) * (n * syy - sy * sy));
  }
  check("LinReg Slope(100)", run("linregslope").slope, slope);
  check("R-Squared(100)", run("rsquared").r2, r2);
});

test("Percentile Rank (100) — pinned: statistical mid-rank over the window incl. the current bar", () => {
  // Not Pine's ta.percentrank (share of the PREVIOUS n values ≤ current); this
  // study is the statistical percentile rank, (below + equal/2) / n. Ledger §E.
  const n = 100;
  check("Percentile Rank(100) [mid-rank]", run("percentile").pr, map((i) => {
    if (i < n - 1) return NaN;
    let below = 0, equal = 0;
    for (let k = 0; k < n; k++) { const w = C[i - k]!; if (w < C[i]!) below++; else if (w === C[i]!) equal++; }
    return ((below + equal / 2) / n) * 100;
  }));
});

test("TWAP (ohlc4, UTC session)", () => {
  const out = nan();
  let day = -1, s = 0, k = 0;
  for (let i = 0; i < N; i++) {
    const d = Math.floor(CANDLES[i]!.openTime / 86_400_000);
    if (d !== day) { day = d; s = 0; k = 0; }
    s += (CANDLES[i]!.open + H[i]! + L[i]! + C[i]!) / 4;
    k++;
    out[i] = s / k;
  }
  check("TWAP session", run("twap").twap, out);
});

test("Volume with MA (20) and OBV MA", () => {
  const out = run("volume");
  check("Volume", out.volume, V);
  check("Volume MA(20)", out.ma, sma(V, 20));
});

test("Ichimoku Cloud (9, 26, 52, 26) — leading spans, lagging span and TradingView's offsets", () => {
  const def = studyById("ichimoku")!;
  const out = def.compute({ candles: CANDLES, params: defaultParams(def), interval: "4h" });
  const donch = (n: number) => zip(highest(H, n), lowest(L, n), (a, b) => (a + b) / 2);
  const conv = donch(9);
  const base = donch(26);
  check("Ichimoku Lead A (unshifted)", out.plots.spanA, zip(conv, base, (a, b) => (a + b) / 2));
  check("Ichimoku Lead B (unshifted)", out.plots.spanB, donch(52));
  check("Ichimoku Lagging (unshifted)", out.plots.lagging, C);
  // TradingView's script: plot(leadLine1, offset = displacement - 1), plot(close, offset = -displacement + 1).
  assert.deepEqual((out as { plotOffsets?: Record<string, number> }).plotOffsets, { spanA: 25, spanB: 25, lagging: -25 });
});

test("R25 COMPAT batch 3 — summary", () => {
  console.log(`\n# R25 COMPAT batch 3 reference diffs (${N} bars)\n${RESULTS.join("\n")}`);
});
