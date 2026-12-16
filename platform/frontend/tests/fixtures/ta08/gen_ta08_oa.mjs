/**
 * TA-08 reference vectors written by the OpenAlgo indicator library's own JavaScript
 * (indicators/MIT/, MIT; ports by marketcalls of mihakralj/pinescript, MIT), NOT by our TypeScript.
 *
 * The OpenAlgo modules are third-party code: each is imported unmodified from the directory given
 * on the command line and handed only the bars and its settings; it is given no host helpers beyond
 * `nulls` (number -> number|null) and `sourceValues` (bar field / hl2 / hlc3 / ohlc4).
 *
 *   node tests/fixtures/ta08/gen_ta08_oa.mjs tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta08 \
 *        <SOURCES>/marketcalls_openalgo-js-indicator-library/indicators/MIT
 *
 * Same vector format as TA-07's (rows[0:bars] of every plot, null = na, the parity-bar value over all
 * 2000 bars, the first bar with a value). Our seeding follows the published listings, OpenAlgo's
 * sometimes does not; `converged_from` is the bar from which the test compares values, and the notes
 * say why. `ours_first_valid` is OUR first value where OpenAlgo also fills a partial window before it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [fixturePath, outDir, oaDir, only] = process.argv.slice(2);
const raw = fs.readFileSync(fixturePath);
const rows = JSON.parse(raw.toString("utf8")).rows;
const bars = rows.map((r) => ({ time: r[0] / 1000, open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] }));
const parityMs = Date.UTC(2026, 8, 13);
const at = rows.findIndex((r) => r[0] === parityMs);

const host = {
  sourceValues: (b, s) => b.map((x) => (s === "hl2" ? (x.high + x.low) / 2 : s === "hlc3" ? (x.high + x.low + x.close) / 3
    : s === "ohlc4" ? (x.open + x.high + x.low + x.close) / 4 : x[s])),
  nulls: (a) => a.map((v) => (Number.isFinite(v) ? v : null)),
};
async function run(name, settings) {
  let def;
  const mod = await import(pathToFileURL(path.join(oaDir, `oa-${name}.js`)).href);
  mod.default({ ...host, registerIndicator: (d) => { def = d; }, withAlpha: (c) => c });
  const s = {};
  for (const i of def.inputs ?? []) s[i.key] = i.default;
  return def.calc(bars, { ...s, ...settings });
}
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

const OA = "OpenAlgo indicator library (MIT) ";
const SPECS = [
  { study: "volume_roc", name: "Volume Rate of Change", params: { length: 12 }, oa: "vroc", settings: { period: 12, calcType: "Percent" },
    plots: { vroc: "vroc" }, citation: ["oa-vroc.js (calcType Percent)"], notes: "100 * (volume - volume[12]) / volume[12]." },
  { study: "bbi", name: "Bull and Bear Index", params: { p1: 3, p2: 6, p3: 12, p4: 24, source: "close" }, oa: "bbi",
    settings: { p1: 3, p2: 6, p3: 12, p4: 24, source: "close" }, plots: { bbi: "bbi" }, citation: ["oa-bbi.js"],
    notes: "(SMA3 + SMA6 + SMA12 + SMA24) / 4. OpenAlgo also averages partial windows before bar 23; ours starts at bar 23.", oursFirst: { bbi: 23 } },
  { study: "apz", name: "Adaptive Price Zone", params: { length: 20, bandPct: 2, source: "close" }, oa: "apz",
    settings: { period: 20, bandPct: 2, source: "close" }, plots: { middle: "middle", upper: "upper", lower: "lower" },
    citation: ["oa-apz.js", "Lee Leibfarth, TASC Sep 2006"], convergedFrom: 60,
    notes: "Double EMA (period sqrt(20)) of price, bands 2 double EMAs of high-low. OpenAlgo bias-corrects zero-seeded EMAs; ours seed at the first value; equal to 1e-9 from bar 52." },
  { study: "coral_trend", name: "Coral Trend", params: { length: 21, cd: 0.4, source: "close" }, oa: "coral",
    settings: { period: 21, cd: 0.4, source: "close" }, plots: { coral: "coral" }, citation: ["oa-coral.js", "LazyBear, Coral Trend Indicator (TradingView)"],
    convergedFrom: 160, notes: "Six cascaded EMAs recombined with cd-weights. OpenAlgo (like LazyBear's nz()) seeds every stage at 0; ours at the first price; equal to 1e-9 from bar 147." },
  { study: "decycler", name: "Ehlers Decycler", params: { period: 60, source: "close" }, oa: "decycler",
    settings: { period: 60, source: "close" }, plots: { decycler: "decycler" }, citation: ["oa-decycler.js", "John Ehlers, Decyclers, TASC Sep 2015"],
    notes: "close - 2-pole high-pass(60); high-pass 0 on bars 0-1 as in Ehlers' listing. Identical from bar 0." },
  { study: "reflex", name: "Ehlers Reflex", params: { length: 20, source: "close" }, oa: "reflex",
    settings: { period: 20, source: "close" }, plots: { reflex: "reflex" }, citation: ["oa-reflex.js", "John Ehlers, Reflex, TASC Feb 2020"],
    bars: 1000, convergedFrom: 700, oursFirst: { reflex: 20 },
    notes: "Super Smoother (length/2, exact pi) of (x+x1)/2, deviation from the line through filt[length] and filt, RMS-normalised (alpha 0.04). OpenAlgo seeds the filter from 0 and fills partial windows; the 0.96 RMS memory makes the two agree to 1e-9 from bar 644." },
  { study: "trendflex", name: "Ehlers Trendflex", params: { length: 20, source: "close" }, oa: "trendflex",
    settings: { period: 20, source: "close" }, plots: { trendflex: "trendflex" }, citation: ["oa-trendflex.js", "John Ehlers, Reflex, TASC Feb 2020"],
    bars: 1000, convergedFrom: 700, oursFirst: { trendflex: 20 },
    notes: "As Reflex, but the mean of filt - filt[k], k = 1..length. OpenAlgo fills partial windows from bar 1; agree to 1e-9 from bar 504." },
  { study: "ultimate_smoother", name: "Ehlers Ultimate Smoother", params: { length: 20, source: "close" }, oa: "usf",
    settings: { length: 20, source: "close" }, plots: { us: "usf" }, citation: ["oa-usf.js", "John Ehlers, The Ultimate Smoother, TASC Apr 2024"],
    convergedFrom: 100, notes: "Ours: the price on the first three bars as in Ehlers' listing; OpenAlgo starts the recursion at bar 0 with fallbacks; agree to 1e-9 from bar 79." },
  { study: "cyber_cycle", name: "Ehlers Cyber Cycle", params: { alpha: 0.07, source: "hl2" }, oa: "ccyc",
    settings: { alpha: 0.07, source: "hl2" }, plots: { cycle: "cycle", trigger: "trigger" },
    citation: ["oa-ccyc.js", "John Ehlers, Cybernetic Analysis for Stocks and Futures (2004)"], oursFirst: { cycle: 2, trigger: 3 },
    notes: "Ehlers' start-up (P - 2P1 + P2)/4 for six bars, then the 2-pole high-pass of the 4-bar FIR smooth; trigger = cycle[1]. OpenAlgo pads bars 0-1 with the current price; ours starts where P2 exists." },
  { study: "laguerre_filter", name: "Ehlers Laguerre Filter", params: { gamma: 0.8, source: "close" }, oa: "laguerre",
    settings: { gamma: 0.8, source: "close" }, plots: { laguerre: "laguerre" },
    citation: ["oa-laguerre.js", "John Ehlers, Time Warp - Without Space Travel (2004)"],
    notes: "Four-stage Laguerre cascade seeded at the first price, weights 1-2-2-1. Identical from bar 0." },
  { study: "voss", name: "Ehlers Voss Predictive Filter", params: { period: 20, predict: 3, bandwidth: 0.25, source: "close" }, oa: "voss",
    settings: { period: 20, predict: 3, bandwidth: 0.25, source: "close" }, plots: { filt: "filt", voss: "voss" },
    citation: ["oa-voss.js", "John Ehlers, A Peek Into The Future, TASC Aug 2019"],
    notes: "Band-pass (0 on bars 0-5 as in the listing) and the Voss predictor of order 3*predict. Identical from bar 0." },
];

const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
for (const s of SPECS) {
  if (only && !only.split(",").includes(s.study)) continue;
  const out = await run(s.oa, s.settings);
  const n = s.bars ?? 400;
  const plots = {}, first = {}, parity = {};
  for (const [pid, key] of Object.entries(s.plots)) {
    const a = out[key].map(num);
    plots[pid] = a.slice(0, n);
    const f = a.findIndex((x) => x !== null);
    first[pid] = f < 0 ? null : f;
    parity[pid] = a[at];
  }
  const doc = {
    study: s.study, name: s.name, reference: OA + `oa-${s.oa}.js (port of mihakralj/pinescript, MIT)`,
    citation: s.citation, params: s.params, notes: s.notes,
    fixture: { path: "platform/frontend/tests/fixtures/binance-btcusdt-4h.json", sha256, bars_in_fixture: rows.length,
      vector_bars: `rows[0:${n}], computed causally from row 0`, parity_bar: { index: at, openTime: parityMs } },
    oa_settings: s.settings, first_valid_index: first, ours_first_valid: s.oursFirst ?? null,
    converged_from: s.convergedFrom ?? 0, at_parity_bar: parity,
    tolerance: "1e-9 relative from converged_from; null = na", plots,
  };
  fs.writeFileSync(path.join(outDir, `${s.study}.json`), JSON.stringify(doc, null, 0) + "\n");
  console.log(s.study, JSON.stringify(first));
}
