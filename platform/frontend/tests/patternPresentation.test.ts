/**
 * OWNER17 CH-04 — pattern PRESENTATION: views, the grouped legend, and
 * scale-aware marker grouping. The detectors are not involved: every input
 * here is a detector answer, and nothing is re-derived from bar prices.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ChartMarker } from "../components/CandleChart";
import { placePatterns, patternMarker, type PatternAnalysis } from "../lib/candleOverlay";
import { classicalOverlays, type ClassicalOccurrence } from "../lib/classicalPatterns";
import {
  candlePatternsInView, chartPatternsInView, chartStatusRequest, groupPatternMarks, labelClearsHeader,
  measuredBarSpacing, MIN_GROUP_PX, PATTERN_VIEWS, patternLegendId, patternLegendOverlays,
  patternLegendText, RECENT_PATTERN_BARS, recentFloorTime, tallyPatterns, viewFor, type PatternMark,
} from "../lib/patternPresentation";
import type { Candle } from "../lib/types";

const HOUR = 3_600_000;
const bars = (n: number): Candle[] => Array.from({ length: n }, (_, i) => ({
  symbol: "BTCUSDT", interval: "1h", openTime: i * HOUR, closeTime: (i + 1) * HOUR - 1,
  open: 100, high: 110 + (i % 5), low: 90, close: 100, volume: 1,
}));

const candleHit = (index: number, id = "doji", name = "Doji", direction: "bull" | "bear" | "none" = "none") => ({
  id, name, direction, bars: 1, confirmation: "bar_close" as const, predictive_claim: false as const,
  strength: 0.8, basis: "geometry", open_time: index * HOUR, confirmed_at: (index + 1) * HOUR,
  detector_id: "d", detector_version: "2.0.0", settings_hash: "h",
});
const candleAnalysis = (hits: ReturnType<typeof candleHit>[]): PatternAnalysis => ({
  detector_id: "d", detector_version: "2.0.0", catalog_observed_at: "x", confirmation: "bar_close",
  causal: true, predictive_claim: false, settings: {}, settings_hash: "h", catalog_size: 44,
  input_end_open_time: null, patterns: hits,
  source: { venue: "BINANCE", market_type: "spot", symbol: "BTCUSDT", timeframe: "1h", ohlc: "x",
    as_of: 0, closed_bars_analyzed: 0, forming_bars_excluded: 0 },
});

function chartHit(over: Partial<ClassicalOccurrence> & { at: number }): ClassicalOccurrence {
  const { at, ...rest } = over;
  return {
    id: "double_top", name: "Double Top", family: "double", direction: "bear", confirmation: "close",
    pivot_basis: "confirmed_5_5", target_basis: "measured_move", predictive_claim: false,
    occurrence_id: `o-${at}`, anchors: [], start_index: 0, end_index: 0, detected_at_index: at,
    detected_open_time: at * HOUR, detected_at: (at + 1) * HOUR, state: "formed", formation: "formed",
    status: "awaiting", breakout: null, invalidation: { price: null, basis: "x", triggered: null },
    target: null, prospective_targets: [], ambiguity: null, boundaries: { upper: null, lower: null },
    quality: { score: 0.9 }, detector_id: "c", detector_version: "1.1.0", settings_hash: "h",
    ...rest,
  };
}

// ── views ─────────────────────────────────────────────────────────────────

test("Recent is the last 100 completed bars; All is everything; candles have no Active", () => {
  const series = bars(400);
  // Bar 399 is forming: the detector's last analysed bar is 398 (review L1).
  const floor = recentFloorTime(series, 398 * HOUR);
  assert.equal(floor, 299 * HOUR, "the 100 completed bars are 299…398");
  const placed = placePatterns(candleAnalysis([candleHit(10), candleHit(298), candleHit(299), candleHit(398)]), series);
  assert.deepEqual(candlePatternsInView(placed, "recent", floor).map((p) => p.index), [299, 398]);
  assert.equal(candlePatternsInView(placed, "all", floor).length, 4);
  assert.deepEqual(candlePatternsInView(placed, "recent", null), [], "no analysed end, no guess");
  assert.deepEqual(PATTERN_VIEWS.candle, ["recent", "all"],
    "a candlestick formation has no target or invalidation, so Active is not offered");
  assert.equal(viewFor("candle", "active"), "recent");
  assert.equal(RECENT_PATTERN_BARS, 100);
});

test("Active is the detector's own unresolved lifecycle, nothing recomputed", () => {
  const series = bars(400);
  const patterns = [
    chartHit({ at: 20, status: "awaiting" }),
    chartHit({ at: 350, status: "reached" }),
    chartHit({ at: 360, status: "failed" }),
    chartHit({ at: 370, status: "indefinable" }),
  ];
  const floor = recentFloorTime(series, 399 * HOUR);
  assert.deepEqual(chartPatternsInView(patterns, "active", floor).map((p) => p.status), ["awaiting"],
    "an old awaiting pattern is still active; every resolved one is not");
  assert.deepEqual(chartPatternsInView(patterns, "recent", floor).map((p) => p.status),
    ["reached", "failed", "indefinable"]);
  assert.equal(chartPatternsInView(patterns, "all", floor).length, 4);
});

test("Recent places a chart pattern by its breakout bar when it has one", () => {
  const series = bars(400);
  const broke = chartHit({ at: 100, breakout: { index: 390, open_time: 390 * HOUR, confirmed_at: 391 * HOUR,
    price: 1, direction: "bear", first_known_at_index: 390, first_known_at: 391 * HOUR } });
  assert.equal(chartPatternsInView([broke], "recent", recentFloorTime(series, 399 * HOUR)).length, 1);
});

test("Active asks the detector for the awaiting set, so its newest-100 cap cannot drop one (L2)", () => {
  assert.equal(chartStatusRequest("active", "all"), "awaiting");
  assert.equal(chartStatusRequest("recent", "all"), "all");
  assert.equal(chartStatusRequest("all", "all"), "all");
  assert.equal(chartStatusRequest("active", "formed"), "formed", "a formation filter is the user's");
});

// ── the grouped legend ───────────────────────────────────────────────────

test("the legend is name × count, most frequent first, the rest counted", () => {
  const tally = tallyPatterns([
    { id: "a", name: "Doji" }, { id: "b", name: "Hammer" }, { id: "a", name: "Doji" },
    { id: "c", name: "Harami" }, { id: "d", name: "Engulfing" }, { id: "a", name: "Doji" },
  ]);
  assert.deepEqual(tally.map((row) => [row.name, row.count]),
    [["Doji", 3], ["Engulfing", 1], ["Hammer", 1], ["Harami", 1]]);
  assert.equal(patternLegendText(tally), "Doji ×3 · Engulfing ×1 · Hammer ×1 · +1 more");
  assert.equal(patternLegendText([]), "none in view");
  // Review L3: "none" only about an analysis that ran.
  assert.equal(patternLegendText([], 3, "scanning"), "scanning…");
  assert.equal(patternLegendText(tally, 3, "unavailable"), "unavailable");
});

test("chart-pattern geometry folds into ONE legend row per kind, with no per-plot values", () => {
  const series = bars(10);
  const hit = chartHit({
    at: 5, anchors: [
      { index: 1, open_time: HOUR, price: 110, kind: "high", confirmed_at_index: 2, confirmed_at: 3 * HOUR },
      { index: 5, open_time: 5 * HOUR, price: 110, kind: "high", confirmed_at_index: 6, confirmed_at: 7 * HOUR },
    ],
    boundaries: { upper: null, lower: { start: { index: 2, open_time: 2 * HOUR, price: 100 },
      end: { index: 4, open_time: 4 * HOUR, price: 100 } } },
    prospective_targets: [{ price: 90, direction: "bear", basis: "x" }],
  });
  const analysis = { ...candleAnalysis([]), patterns: [hit] } as unknown as Parameters<typeof classicalOverlays>[0];
  const geometry = classicalOverlays(analysis, series, null, true);
  assert.ok(geometry.length >= 3, "anchors, a boundary and a target");
  const legend = patternLegendOverlays("chart", geometry);
  const rows = new Set(legend.map((overlay) => overlay.instanceId));
  assert.deepEqual([...rows], [patternLegendId("chart")], "one legend row, not one per plot");
  assert.ok(legend.every((overlay) => overlay.instanceTitle === "Chart patterns"));
  assert.ok(legend.every((overlay) => overlay.instanceParams === ""), "R24 C: no counts on the plot");
  assert.ok(legend.every((overlay) => overlay.statusValueVisible === false));
  assert.deepEqual(legend[0]!.data, [], "the row's carrier draws nothing");
  // The geometry itself is unchanged: same ids, same points.
  assert.deepEqual(legend.slice(1).map((o) => [o.id, o.data]), geometry.map((o) => [o.id, o.data]));
});

// ── scale-aware markers ──────────────────────────────────────────────────

const mark = (index: number, over: Partial<ChartMarker> = {}, name = "Doji"): PatternMark => ({
  kind: "candle", index, name,
  marker: { category: "event", time: index * 3600, position: "belowBar", color: "#2ebd85",
    shape: "arrowUp", text: `${name} · 80% fit`, ...over },
});

test("markers that would overlap at this spacing become one counted marker", () => {
  const marks = [mark(10), mark(11), mark(12), mark(100)];
  // 2px per bar: 10..12 are 4px apart — one group; 100 is 176px away — alone,
  // and far enough that both labels fit.
  const out = groupPatternMarks(marks, 2);
  assert.equal(out.length, 2);
  assert.equal(out[0]!.text, "Doji ×3", "a same-pattern group names the pattern and counts it");
  assert.equal(out[0]!.time, 12 * 3600, "a group sits on its NEWEST member's bar, never earlier");
  assert.equal(out[1]!.text, "Doji · 80% fit");
});

test("zooming in splits the group and brings every name back", () => {
  const marks = [mark(10), mark(20), mark(30)];
  assert.equal(groupPatternMarks(marks, 1).length, 1, "1px per bar: all three overlap");
  const wide = groupPatternMarks(marks, 40);
  assert.equal(wide.length, 3);
  assert.ok(wide.every((m) => m.text === "Doji · 80% fit"), "40px per bar: 400px apart, all named");
});

test("same-bar markers always group, so the library never stacks them up into the header", () => {
  const out = groupPatternMarks([mark(5), mark(5, {}, "Hammer")], 200);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.text, "×2");
  assert.equal(out[0]!.shape, "arrowUp", "a shared shape is kept");
});

test("a mixed group is neutral, and kinds and sides never merge", () => {
  const bear = mark(6, { position: "aboveBar", shape: "arrowDown", color: "#f6465d" }, "Star");
  const chart: PatternMark = { ...mark(6), kind: "chart" };
  const out = groupPatternMarks([mark(5), mark(6, { color: "#f6465d", shape: "circle" }, "Spin"), bear, chart], 2);
  assert.equal(out.length, 3, "candle-below, candle-above and chart-below stay apart");
  const mixed = out.find((m) => m.text === "×2")!;
  assert.equal(mixed.color, "#9c9c9c");
  assert.equal(mixed.shape, "circle");
});

test("single names that would collide drop their text, newest first keeps its name", () => {
  // 40px apart: wide enough for two shapes, far too narrow for two names.
  const out = groupPatternMarks([mark(1), mark(2)], 40);
  assert.equal(out.length, 2);
  assert.equal(out[1]!.text, "Doji · 80% fit", "the newest keeps its label");
  assert.equal(out[0]!.text, "", "the older keeps its marker, colour and direction");
  assert.ok(out[0]!.shape && out[0]!.color);
  assert.ok(MIN_GROUP_PX <= 40);
});

/** n per drawn marker: a group says ×n; a single is one. */
const drawnCount = (m: ChartMarker): number => Number(/×(\d+)$/.exec(m.text)?.[1] ?? 1);

test("H2: every group carries its count at realistic density, and counts add up to the occurrences", () => {
  // ~65% of 1,500 bars carry a hit, Doji-heavy, as on the owner's 974-pattern pane.
  let seed = 7;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const marks: PatternMark[] = [];
  for (let i = 0; i < 1500; i += 1) {
    if (rand() < 0.65) marks.push(mark(i, {}, rand() < 0.7 ? "Doji" : "Hammer"));
    if (rand() < 0.15) marks.push(mark(i, { position: "aboveBar", shape: "arrowDown", color: "#f6465d" }, "Star"));
  }
  for (const px of [0.5, 2, 6, 14, 30]) {
    const out = groupPatternMarks(marks, px, (_m, position) => position === "belowBar");
    const groups = out.filter((m) => /×\d+$/.test(m.text));
    for (const m of out) {
      if (m.id?.startsWith("pattern-group:")) assert.match(m.text, /×\d+$/, `${px}px: a group lost its count`);
    }
    assert.ok(groups.length > 0 || px === 30);
    assert.equal(out.reduce((sum, m) => sum + drawnCount(m), 0), marks.length,
      `${px}px: every occurrence is counted exactly once`);
  }
});

test("H2: a group whose named label collides falls back to its bare count", () => {
  // Two same-pattern groups 40px apart: `Doji ×3` (≈50px) cannot fit twice.
  const out = groupPatternMarks([mark(0), mark(1), mark(2), mark(10), mark(11), mark(12)], 4);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((m) => m.text), ["×3", "Doji ×3"], "the newest keeps the name; neither loses ×3");
});

test("M1: drawn markers of one kind and side are never closer than MIN_GROUP_PX", () => {
  // The reviewer's case: [0,3,4] at 6px drew a group at 3 and a single at 4, 6px apart.
  const out = groupPatternMarks([mark(0), mark(3), mark(4)], 6);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.text, "Doji ×3");
  assert.equal(out[0]!.time, 4 * 3600, "drawn on the newest member");
  let seed = 3;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const marks = Array.from({ length: 600 }, (_, i) => i).filter(() => rand() < 0.4).map((i) => mark(i));
  for (const px of [1, 3, 6, 9, 20]) {
    const drawn = groupPatternMarks(marks, px).map((m) => m.time / 3600);
    for (let i = 1; i < drawn.length; i += 1) {
      assert.ok((drawn[i]! - drawn[i - 1]!) * px >= MIN_GROUP_PX,
        `${px}px: markers at bars ${drawn[i - 1]} and ${drawn[i]} overlap`);
    }
  }
});

test("a label refused by the header band keeps its marker and loses only its text", () => {
  const out = groupPatternMarks([mark(1, { position: "aboveBar" })], 50, () => false);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.text, "");
});

test("bar spacing is measured from the visible bars, with the library default before any range", () => {
  const series = bars(500);
  assert.equal(measuredBarSpacing(800, series, null), 6);
  assert.equal(measuredBarSpacing(800, series, { fromMs: 100 * HOUR, toMs: 299 * HOUR }), 4);
});

test("an above-bar label near the top of the scale would reach the header; lower ones clear it", () => {
  const box = { visibleHigh: 200, visibleLow: 100, plotHeight: 500, marginTop: 0.1, marginBottom: 0.08 };
  assert.equal(labelClearsHeader({ ...box, high: 200 }), false, "the highest bar sits under the legend");
  assert.equal(labelClearsHeader({ ...box, high: 150 }), true);
  assert.equal(labelClearsHeader({ ...box, visibleHigh: 100, high: 100 }), true, "a flat range is not refused");
});

test("candle markers still come from the one placement path, with the full name", () => {
  const series = bars(10);
  const [placed] = placePatterns(candleAnalysis([candleHit(3, "hammer", "Hammer", "bull")]), series);
  const marker = patternMarker(placed!);
  assert.equal(marker.text, "Hammer · 80% fit");
  assert.equal(marker.shape, "arrowUp");
});

test("the presentation module contains no pattern logic and reads no bar prices to classify", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "lib", "patternPresentation.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  for (const forbidden of [/hammer/i, /engulf/i, /\bdoji\b/i, /marubozu/i, /\.close\s*[<>]/, /\.open\b/]) {
    assert.doesNotMatch(code, forbidden);
  }
});

test("R24 C: an enabled kind is one plain study row — no counts, no state, no 'none in view'", async () => {
  const { patternLegendOverlays, patternCountsText, patternKindOfLegend, patternLegendId } =
    await import("../lib/patternPresentation");
  const row = patternLegendOverlays("chart");
  assert.equal(row.length, 1, "the row exists while the study is on, drawing or not");
  assert.equal(row[0]?.instanceTitle, "Chart patterns");
  assert.equal(row[0]?.instanceParams, "");
  assert.equal(patternLegendOverlays("candle")[0]?.instanceTitle, "Candle patterns");
  assert.equal(patternKindOfLegend(patternLegendId("candle")), "candle");
  assert.equal(patternKindOfLegend("rsi-1"), null);
  // The counts remain — in the details panel's text.
  assert.equal(patternCountsText({ total: 23, shown: 0, view: "all", awaiting: 8 }),
    "23 found in the loaded bars · 0 drawn in the All view with the patterns switched on · 8 awaiting a breakout or invalidation");
});

test("R25: a name that would run under the price scale is not printed; the marker and a group's count stay", () => {
  // 20px per bar, plot right edge after bar 49 (50 bars × 20px = 1000px).
  const right = 50 * 20;
  const single = groupPatternMarks([mark(49, {}, "Double Bottom")], 20, undefined, right);
  assert.equal(single.length, 1, "the newest bar keeps its marker");
  assert.equal(single[0]!.text, "", "its name would cross the plot's right edge");
  const inside = groupPatternMarks([mark(30, {}, "Double Bottom")], 20, undefined, right);
  assert.equal(inside[0]!.text, "Double Bottom · 80% fit", "well inside the plot it is named");
  const group = groupPatternMarks([mark(48), mark(49)], 20, undefined, right);
  assert.equal(group[0]!.text, "×2", "a clipped group keeps its count");
  assert.equal(groupPatternMarks([mark(49, {}, "Double Bottom")], 20)[0]!.text, "Double Bottom · 80% fit",
    "without an edge (the old call) nothing changes");
});
