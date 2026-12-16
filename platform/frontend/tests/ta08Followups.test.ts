/**
 * REVIEW-TA-08 follow-ups (TA-09). L4 (Jurik names in the bundled Pine
 * library) is tested on the backend, in `tests/librarySeed.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { searchStudies, studyById } from "../lib/native/catalog";
import { vossPredictor } from "../lib/ta/batches/ta08";

const CLOSES = (JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "binance-btcusdt-4h.json"), "utf8")) as
  { rows: number[][] }).rows.slice(0, 600).map((r) => r[4]!);

test("L1 — an na bar in the Voss source is skipped and holds the filter's state", () => {
  // Bar 300 is na: every later bar must equal the series with that bar removed.
  const gap = 300;
  const gappy = CLOSES.map((v, i) => (i === gap ? NaN : v));
  const removed = CLOSES.filter((_, i) => i !== gap);
  const a = vossPredictor(gappy);
  const b = vossPredictor(removed);
  for (const key of ["voss", "filt"] as const) {
    assert.ok(Number.isNaN(a[key][gap]!), `${key}[${gap}] is na`);
    for (let i = 0; i < gappy.length; i++) {
      if (i === gap) continue;
      const j = i < gap ? i : i - 1;
      const x = a[key][i]!;
      const y = b[key][j]!;
      assert.ok(Object.is(x, y) || Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(y)), `${key}[${i}]: ${x} vs ${y}`);
    }
  }
  // A study source's leading na warm-up is skipped as well, rather than read as zeros.
  const lead = vossPredictor([NaN, NaN, NaN, NaN, ...CLOSES]).voss.slice(4);
  const plain = vossPredictor(CLOSES).voss;
  for (let i = 0; i < plain.length; i++) assert.ok(Object.is(lead[i], plain[i]), `lead voss[${i}]`);
});

test("L3 — 'RVOL' finds TradingView's Relative Volume at Time first and TA-Lib's prior-bar RVOL next", () => {
  for (const q of ["RVOL", "relative volume", "rvol"]) {
    assert.deepEqual(searchStudies(q).slice(0, 2).map((d) => d.id), ["rvol_at_time", "relative_volume"], q);
  }
  const rv = studyById("relative_volume")!;
  assert.equal(rv.name, "Relative Volume (Prior Bars)");
  assert.ok(!(rv.aliases ?? []).some((a) => a.toLowerCase() === "rvol" || a.toLowerCase() === "relative volume"),
    "no bare alias shared with rvol_at_time");
  assert.equal(searchStudies("TA-Lib RVOL")[0]?.id, "relative_volume");
});

test("L2 — the ASI says its scale is 1/T and what T means", () => {
  const asi = studyById("asi")!;
  assert.match(asi.description, /1\/T/);
  const t = asi.inputs.find((i) => i.key === "limitMove")!;
  assert.equal(t.kind === "number" && t.defval, 3, "TA-Lib's default is kept");
  assert.match(t.tooltip ?? "", /limit move|largest move/i);
  assert.match(t.tooltip ?? "", /±100/);
});
