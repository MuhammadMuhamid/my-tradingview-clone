import assert from "node:assert/strict";
import test from "node:test";
import {
  classicalExportCsv, classicalMarkers, classicalOverlays, type ClassicalAnalysis,
} from "../lib/classicalPatterns";
import type { Candle } from "../lib/types";

const HOUR = 3_600_000;
const candles: Candle[] = Array.from({ length: 8 }, (_, index) => ({
  symbol: "BTCUSDT", interval: "1h",
  openTime: index * HOUR, closeTime: (index + 1) * HOUR - 1,
  open: 100, high: 112, low: 88, close: 100, volume: 10,
}));

const analysis: ClassicalAnalysis = {
  detector_id: "trading-scene-classical-patterns", detector_version: "1.1.0",
  catalog_observed_at: "2026-09-08", catalog_size: 16, search_horizon_bars: 600,
  confirmation: "close", pivot_confirmation: { left_bars: 5, right_bars: 5 },
  causal: true, predictive_claim: false, settings: { bar_duration_ms: HOUR }, settings_hash: "abc",
  input_end_open_time: 7 * HOUR,
  source: { venue: "BINANCE", market_type: "spot", symbol: "BTCUSDT", timeframe: "1h",
    ohlc: "caller_supplied_binance_spot", as_of: 8 * HOUR,
    closed_bars_analyzed: 8, forming_bars_excluded: 0 },
  patterns: [{
    id: "double_top", name: "Double Top", family: "double", direction: "bear",
    confirmation: "close", pivot_basis: "confirmed_5_5", target_basis: "measured_move",
    predictive_claim: false, occurrence_id: "double-1", start_index: 1, end_index: 5,
    detected_at_index: 5, detected_open_time: 5 * HOUR, detected_at: 6 * HOUR,
    state: "formed", formation: "formed", status: "awaiting",
    anchors: [
      { index: 1, open_time: HOUR, price: 110, kind: "high", confirmed_at_index: 2, confirmed_at: 3 * HOUR },
      { index: 3, open_time: 3 * HOUR, price: 100, kind: "low", confirmed_at_index: 4, confirmed_at: 5 * HOUR },
      { index: 5, open_time: 5 * HOUR, price: 110, kind: "high", confirmed_at_index: 5, confirmed_at: 6 * HOUR },
    ],
    breakout: { index: 6, open_time: 6 * HOUR, confirmed_at: 7 * HOUR, price: 100,
      direction: "bear", first_known_at_index: 6, first_known_at: 7 * HOUR },
    invalidation: { price: 110, basis: "last_opposite_pivot", triggered: null },
    target: { price: 90, direction: "bear", basis: "measured", reached: null },
    prospective_targets: [], ambiguity: null,
    boundaries: {
      upper: null,
      lower: { start: { index: 3, open_time: 3 * HOUR, price: 100 },
        end: { index: 5, open_time: 5 * HOUR, price: 100 } },
    },
    quality: { symmetry: 1, score: 0.9 }, detector_id: "trading-scene-classical-patterns",
    detector_version: "1.1.0", settings_hash: "abc",
  }],
};

test("classical geometry uses exact server times and draws measured target", () => {
  const overlays = classicalOverlays(analysis, candles, null, true);
  assert.deepEqual(overlays.map((item) => item.id), [
    "classical:double-1:price", "classical:double-1:lower", "classical:double-1:target",
  ]);
  assert.deepEqual(overlays[0]!.data.map((point) => point.time), [3600, 10800, 18000]);
  assert.deepEqual(overlays[2]!.data.map((point) => point.value), [90, 90]);
  // A far-away target is drawn, but must not squash the candles' auto-fit.
  assert.deepEqual(overlays.map((item) => item.autoscale), [undefined, undefined, "exclude"]);
});

test("geometry refuses an anchor time that is absent instead of shifting it", () => {
  const clipped = candles.filter((bar) => bar.openTime !== 3 * HOUR);
  const overlays = classicalOverlays(analysis, clipped, null, false);
  assert.equal(overlays.find((item) => item.id.endsWith(":lower")), undefined);
  assert.deepEqual(overlays[0]!.data.map((point) => point.time), [3600, 18000]);
});

test("selection filters geometry and markers from the same occurrence", () => {
  assert.equal(classicalOverlays(analysis, candles, new Set(), true).length, 0);
  assert.equal(classicalMarkers(analysis, new Set()).length, 0);
  const markers = classicalMarkers(analysis, new Set(["double_top"]));
  assert.equal(markers.length, 1);
  assert.equal(markers[0]!.time, 21600);
  assert.match(markers[0]!.text, /Double Top · awaiting · 90% geometry/);
});

test("bidirectional bearish breakouts place their down marker above the bar", () => {
  const bidirectional = structuredClone(analysis);
  bidirectional.patterns[0]!.direction = "both";
  const [marker] = classicalMarkers(bidirectional, null);
  assert.equal(marker!.shape, "arrowDown");
  assert.equal(marker!.position, "aboveBar");
});

test("formed bidirectional patterns draw both prospective targets", () => {
  const formed = structuredClone(analysis);
  formed.patterns[0]!.direction = "both";
  formed.patterns[0]!.breakout = null;
  formed.patterns[0]!.target = null;
  formed.patterns[0]!.prospective_targets = [
    { direction: "bull", price: 120, basis: "prospective" },
    { direction: "bear", price: 80, basis: "prospective" },
  ];
  const ids = classicalOverlays(formed, candles, null, true).map((item) => item.id);
  assert.ok(ids.includes("classical:double-1:target-bull"));
  assert.ok(ids.includes("classical:double-1:target-bear"));
  assert.ok(classicalOverlays(formed, candles, null, true)
    .filter((item) => item.id.includes(":target-")).every((item) => item.autoscale === "exclude"));
});

test("a target breaking on the latest bar does not emit duplicate chart times", () => {
  const latest = structuredClone(analysis);
  latest.patterns[0]!.breakout!.open_time = 7 * HOUR;
  assert.equal(
    classicalOverlays(latest, candles, null, true).some((item) => item.id.endsWith(":target")),
    false,
  );
});

test("duplicate boundary timestamps are refused instead of crashing the chart", () => {
  const duplicate = structuredClone(analysis);
  duplicate.patterns[0]!.boundaries.lower!.end.open_time =
    duplicate.patterns[0]!.boundaries.lower!.start.open_time;
  assert.equal(
    classicalOverlays(duplicate, candles, null, false).some((item) => item.id.endsWith(":lower")),
    false,
  );
});

test("Research CSV repeats causal provenance and lifecycle fields", () => {
  const csv = classicalExportCsv(analysis);
  assert.match(csv, /"occurrence_id","pattern_id"/);
  assert.match(csv, /"breakout_bar_open_time","breakout_event_confirmed_at","breakout_first_known_at"/);
  assert.match(csv, /"target_reached_bar_open_time","target_reached_confirmed_at"/);
  assert.match(csv, /"invalidated_bar_open_time","invalidated_confirmed_at"/);
  assert.match(csv, /"double-1","double_top","Double Top","double","bear","formed","awaiting"/);
  assert.match(csv, /"trading-scene-classical-patterns","1.1.0","abc"/);
  assert.match(csv, /"predictive_claim"/);
});

/*
 * R20-01 (owner crash 2026-12-18, Coinbase BTC/USDT 4h): the detector used one
 * outside bar as both the first peak and the trough of a Double Top, so the
 * anchor path held two points at one time and the chart library asserted
 * "data must be asc ordered by time" — the whole route went down.
 */
test("an anchor path through one bar's high and low is split, never re-timed or dropped", () => {
  const base = analysis.patterns[0]!;
  const outside: ClassicalAnalysis = { ...analysis, patterns: [{ ...base, anchors: [
    { ...base.anchors[0]!, index: 1, open_time: HOUR, price: 112, kind: "high" },
    { ...base.anchors[1]!, index: 1, open_time: HOUR, price: 88, kind: "low" },
    { ...base.anchors[2]!, index: 5, open_time: 5 * HOUR, price: 111, kind: "high" },
  ] }] };
  const overlays = classicalOverlays(outside, candles, null, false);
  const paths = overlays.filter((item) => item.id.includes(":price"));
  // The vertical high→low step is the bar's own range; the drawable leg is low → second top.
  assert.deepEqual(paths.map((item) => item.id), ["classical:double-1:price"]);
  assert.deepEqual(paths[0]!.data, [{ time: 3600, value: 88 }, { time: 18000, value: 111 }]);
  for (const overlay of overlays) {
    for (let i = 1; i < overlay.data.length; i += 1) {
      assert.ok(overlay.data[i]!.time > overlay.data[i - 1]!.time, `${overlay.id} strictly ascending`);
    }
  }
  // The result itself is untouched: three anchors, same times and prices.
  assert.deepEqual(outside.patterns[0]!.anchors.map((a) => [a.open_time, a.price]),
    [[HOUR, 112], [HOUR, 88], [5 * HOUR, 111]]);
});

test("a same-time step in the middle of a path yields two drawable runs", () => {
  const base = analysis.patterns[0]!;
  const a = base.anchors[0]!;
  const mid: ClassicalAnalysis = { ...analysis, patterns: [{ ...base, anchors: [
    { ...a, open_time: HOUR, price: 110, kind: "high" },
    { ...a, open_time: 3 * HOUR, price: 112, kind: "high" },
    { ...a, open_time: 3 * HOUR, price: 90, kind: "low" },
    { ...a, open_time: 5 * HOUR, price: 108, kind: "high" },
  ] }] };
  const paths = classicalOverlays(mid, candles, null, false).filter((item) => item.id.includes(":price"));
  assert.deepEqual(paths.map((item) => [item.id, item.data.map((p) => p.time)]), [
    ["classical:double-1:price", [3600, 10800]],
    ["classical:double-1:price:2", [10800, 18000]],
  ]);
});
