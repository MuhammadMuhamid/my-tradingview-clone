/**
 * How detected patterns are PRESENTED on a chart — never whether they exist.
 *
 * OWNER17 CH-04. A live pane read "974 detected patterns", "5 chart patterns",
 * a carpet of markers, and a stack of truncated pattern names and target rows
 * laid over the pane header. Every one of those facts came from the two
 * canonical detectors (the Screener's candlestick engine and the classical
 * P3 engine), and every one of them was true; the chart simply printed them
 * all, at once, at every zoom.
 *
 * Nothing in this module decides whether a bar is a pattern, and nothing in it
 * reads a bar's prices to do so. It takes what the detectors returned and
 * answers four presentation questions:
 *
 *   1. which occurrences the chosen VIEW shows (Recent / Active / All);
 *   2. how many of each pattern there are, grouped by kind, for the legend;
 *   3. which markers would overlap at the current bar spacing, and so are
 *      drawn as one counted marker until the user zooms in;
 *   4. which marker labels would land on the pane's header, and so are not
 *      printed there.
 */
import type { ChartMarker } from "@/components/CandleChart";
import type { ChartOverlay } from "@/lib/chartSeries";
import { PATTERN_NEUTRAL_COLOR, type PlacedPattern } from "@/lib/candleOverlay";
import type { ClassicalOccurrence } from "@/lib/classicalPatterns";
import type { Candle } from "@/lib/types";

/* ── views ─────────────────────────────────────────────────────────────── */

export type PatternView = "recent" | "active" | "all";
export type PatternKind = "candle" | "chart";

/**
 * "Recent" is the newest hundred completed bars of the loaded window.
 *
 * A fixed bar count rather than "what is on screen": the view must not change
 * what it shows because the user scrolled, and a hundred bars is a day of 15m,
 * four days of 1h and about five months of 1D — recent at every interval.
 */
export const RECENT_PATTERN_BARS = 100;

/**
 * The views each kind can honestly offer.
 *
 * A candlestick formation is complete the moment its bar closes: the detector
 * returns no target and no invalidation for it, so there is nothing that could
 * still be "active". Offering Active for candles would mean inventing a
 * resolution rule the detector does not have, so the candle controls offer
 * Recent and All and say why. A chart pattern's lifecycle IS returned —
 * `status` is `awaiting` until the detector sees a close-confirmed target or
 * invalidation (or both on one bar: `indefinable`) — so Active is exactly the
 * awaiting ones, as of the last completed bar, with no lookahead.
 */
export const PATTERN_VIEWS: Record<PatternKind, readonly PatternView[]> = {
  candle: ["recent", "all"],
  chart: ["recent", "active", "all"],
};

export const PATTERN_VIEW_LABEL: Record<PatternView, string> = {
  recent: "Recent", active: "Active", all: "All",
};

export const PATTERN_VIEW_HELP: Record<PatternKind, string> = {
  candle: `Recent is the last ${RECENT_PATTERN_BARS} completed bars. A candlestick formation has no target `
    + "or invalidation to resolve, so there is no Active view for it.",
  chart: `Recent: confirmed in the last ${RECENT_PATTERN_BARS} completed bars. Active: target and `
    + "invalidation both still unresolved at the last completed bar.",
};

export function isPatternView(value: unknown): value is PatternView {
  return value === "recent" || value === "active" || value === "all";
}

/** A view a kind cannot offer falls back to its nearest honest one. */
export function viewFor(kind: PatternKind, view: PatternView): PatternView {
  return PATTERN_VIEWS[kind].includes(view) ? view : "recent";
}

/** Candlestick occurrences the view shows. `barCount` is the placed window's length. */
export function candlePatternsInView(
  placed: readonly PlacedPattern[], view: PatternView, barCount: number,
): PlacedPattern[] {
  if (viewFor("candle", view) === "all") return [...placed];
  const floor = barCount - RECENT_PATTERN_BARS;
  return placed.filter((item) => item.index >= floor);
}

/** The bar a chart pattern is marked on: its breakout, else where it was detected. */
export function chartPatternEventTime(pattern: ClassicalOccurrence): number {
  return pattern.breakout?.open_time ?? pattern.detected_open_time;
}

/** Chart-pattern occurrences the view shows, from the detector's own lifecycle. */
export function chartPatternsInView(
  patterns: readonly ClassicalOccurrence[], view: PatternView, candles: readonly Candle[],
): ClassicalOccurrence[] {
  if (view === "all") return [...patterns];
  if (view === "active") return patterns.filter((pattern) => pattern.status === "awaiting");
  if (candles.length === 0) return [];
  const floor = candles[Math.max(0, candles.length - RECENT_PATTERN_BARS)]!.openTime;
  return patterns.filter((pattern) => chartPatternEventTime(pattern) >= floor);
}

/* ── the grouped legend ────────────────────────────────────────────────── */

export interface PatternTally { id: string; name: string; count: number }

/** Pattern name × count, most frequent first, then by name. */
export function tallyPatterns(items: readonly { id: string; name: string }[]): PatternTally[] {
  const byId = new Map<string, PatternTally>();
  for (const item of items) {
    const row = byId.get(item.id);
    if (row) row.count += 1;
    else byId.set(item.id, { id: item.id, name: item.name, count: 1 });
  }
  return [...byId.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export const PATTERN_KIND_TITLE: Record<PatternKind, string> = {
  candle: "Candle patterns", chart: "Chart patterns",
};

/**
 * One line: `Doji ×312 · Hammer - Bullish ×40 · +12 more` — what the chart is
 * drawing, after the view and the per-pattern choices.
 *
 * The legend clips rather than wraps (§9), so the most frequent patterns lead
 * and the rest are counted, not listed; the full list is the row's tooltip.
 */
export function patternLegendText(tally: readonly PatternTally[], limit = 3): string {
  if (tally.length === 0) return "none in view";
  const head = tally.slice(0, limit).map((row) => `${row.name} ×${row.count}`);
  const rest = tally.length - limit;
  return rest > 0 ? `${head.join(" · ")} · +${rest} more` : head.join(" · ");
}

export const PATTERN_LEGEND_COLOR = PATTERN_NEUTRAL_COLOR;

/** The study identity a kind's legend row and its geometry share. */
export const patternLegendId = (kind: PatternKind): string => `pattern-legend:${kind}`;

/**
 * The legend row for one kind, plus that kind's geometry folded into it.
 *
 * Each classical boundary, anchor path and target used to be its own legend
 * row — `Double Top upper`, `Target ↑ · Double Top · awaiting`, … — four rows
 * per pattern, every one truncated, stacked over the header. They now carry
 * the kind's instance identity, so the legend draws ONE row per kind with the
 * grouped counts as its parameters, and no per-plot values (a boundary's price
 * at the crosshair is not what this row is for).
 *
 * The first element is a point-less carrier: candlestick patterns are markers,
 * not series, and the row must exist even when no geometry is drawable.
 */
export function patternLegendOverlays(
  kind: PatternKind, tally: readonly PatternTally[], geometry: readonly ChartOverlay[] = [],
): ChartOverlay[] {
  const id = patternLegendId(kind);
  // The title is the kind alone: the panel's summary already carries the
  // detector's total, and the row says what is DRAWN, pattern by pattern.
  const title = PATTERN_KIND_TITLE[kind];
  const params = patternLegendText(tally);
  const member = (overlay: ChartOverlay): ChartOverlay => ({
    ...overlay, instanceId: id, instanceTitle: title, instanceParams: params,
    statusValueVisible: false, priceScaleLabelVisible: false,
  });
  return [
    member({ id, title, color: PATTERN_LEGEND_COLOR, paneId: "price", data: [] }),
    ...geometry.map(member),
  ];
}

/* ── scale-aware markers ───────────────────────────────────────────────── */

export interface PatternMark {
  kind: PatternKind;
  /** Bar index in the loaded window — the chart's logical position. */
  index: number;
  /** Pattern name, for a group whose members are all the same pattern. */
  name: string;
  /** The marker as a single occurrence would draw it, label included. */
  marker: ChartMarker;
}

/**
 * Library default bar spacing (lightweight-charts `barSpacing: 6`), used
 * until the pane has reported a visible range to measure.
 */
export const DEFAULT_BAR_SPACING_PX = 6;
/**
 * The library draws a marker shape at least 12px wide; 24 keeps two shapes and
 * a short count label (`×12`) apart.
 */
export const MIN_GROUP_PX = 24;
/** Average advance of the library's 12px marker font, for a label's width. */
const LABEL_CHAR_PX = 6.5;
const LABEL_GAP_PX = 6;

export const GROUP_COLOR = PATTERN_LEGEND_COLOR;

const labelWidth = (text: string): number => text.length * LABEL_CHAR_PX + 4;

interface Cluster {
  kind: PatternKind;
  position: ChartMarker["position"];
  members: PatternMark[];
  /** Centre in plot pixels, from the newest member's bar. */
  x: number;
}

function clusterSide(marks: PatternMark[], pxPerBar: number): Cluster[] {
  const sorted = [...marks].sort((a, b) => a.index - b.index);
  const out: Cluster[] = [];
  let current: Cluster | null = null;
  let start = 0;
  for (const mark of sorted) {
    if (current && (mark.index - start) * pxPerBar < MIN_GROUP_PX) {
      current.members.push(mark);
      current.x = mark.index * pxPerBar;
      continue;
    }
    start = mark.index;
    current = {
      kind: mark.kind, position: mark.marker.position, members: [mark], x: mark.index * pxPerBar,
    };
    out.push(current);
  }
  return out;
}

function clusterMarker(cluster: Cluster): ChartMarker {
  const newest = cluster.members[cluster.members.length - 1]!;
  if (cluster.members.length === 1) return { ...newest.marker };
  const same = <T>(pick: (m: PatternMark) => T): T | null => {
    const first = pick(cluster.members[0]!);
    return cluster.members.every((m) => pick(m) === first) ? first : null;
  };
  const name = same((m) => m.name);
  return {
    category: "event",
    id: `pattern-group:${cluster.kind}:${cluster.position}:${newest.marker.time}`,
    time: newest.marker.time,
    position: cluster.position,
    color: same((m) => m.marker.color) ?? GROUP_COLOR,
    shape: same((m) => m.marker.shape) ?? "circle",
    text: name ? `${name} ×${cluster.members.length}` : `×${cluster.members.length}`,
  };
}

/**
 * Markers at the current bar spacing: overlapping occurrences become one
 * counted marker, and a label is printed only where it has room.
 *
 * Grouping is per kind and per side, so a counted marker never mixes a
 * candlestick formation with a chart pattern. Markers on the same bar always
 * group — the library would otherwise stack them upward, into the header. A
 * group is drawn on its NEWEST member's bar, so it never appears earlier than
 * the last occurrence it stands for.
 *
 * Labels are placed newest first; one that would overlap a label already
 * placed on the same side, or that `labelAllowed` rejects (the header band),
 * keeps its marker and drops its text. Zooming in widens the spacing, groups
 * split, and the names come back.
 */
export function groupPatternMarks(
  marks: readonly PatternMark[],
  pxPerBar: number,
  labelAllowed: (mark: PatternMark, position: ChartMarker["position"]) => boolean = () => true,
): ChartMarker[] {
  const spacing = Number.isFinite(pxPerBar) && pxPerBar > 0 ? pxPerBar : DEFAULT_BAR_SPACING_PX;
  const sides = new Map<string, PatternMark[]>();
  for (const mark of marks) {
    const key = `${mark.kind}|${mark.marker.position}`;
    const list = sides.get(key);
    if (list) list.push(mark); else sides.set(key, [mark]);
  }
  const clusters = [...sides.values()].flatMap((list) => clusterSide(list, spacing));
  const drawn = clusters.map((cluster) => ({ cluster, marker: clusterMarker(cluster) }));
  for (const position of ["aboveBar", "belowBar"] as const) {
    const side = drawn.filter((item) => item.cluster.position === position)
      .sort((a, b) => b.cluster.x - a.cluster.x);
    const placed: Array<{ left: number; right: number }> = [];
    for (const item of side) {
      const text = item.marker.text;
      if (!text) continue;
      const newest = item.cluster.members[item.cluster.members.length - 1]!;
      const half = labelWidth(text) / 2;
      const box = { left: item.cluster.x - half, right: item.cluster.x + half };
      const clear = placed.every((other) =>
        box.right + LABEL_GAP_PX <= other.left || box.left >= other.right + LABEL_GAP_PX);
      if (clear && labelAllowed(newest, position)) placed.push(box);
      else item.marker = { ...item.marker, text: "" };
    }
  }
  return drawn.map((item) => item.marker).sort((a, b) => a.time - b.time);
}

/**
 * Plot pixels per bar, measured from the pane's width and how many loaded bars
 * fall in its visible range. Null range → the library's default spacing.
 */
export function measuredBarSpacing(
  plotWidth: number, candles: readonly Candle[], range: { fromMs: number; toMs: number } | null,
): number {
  if (!range || candles.length === 0 || !(plotWidth > 0)) return DEFAULT_BAR_SPACING_PX;
  let count = 0;
  for (const bar of candles) if (bar.openTime >= range.fromMs && bar.openTime <= range.toMs) count += 1;
  return count > 0 ? plotWidth / count : DEFAULT_BAR_SPACING_PX;
}

/**
 * The pane's top band, where the series legend and the study rows are laid
 * over the plot: an identity row, the two pattern rows and a little air.
 */
export const HEADER_BAND_PX = 76;
/**
 * How far above its bar's high an above-bar label's top edge sits: the shape
 * (up to 30px at wide spacing, 12 at most zooms), the library's margins and
 * one 12px line of text.
 */
const LABEL_RISE_PX = 34;

/**
 * Whether an above-bar label on a bar with this high clears the header band.
 *
 * Estimated from the visible bars' range in auto-scale, the chart's own top
 * and bottom margins and the pane height — the same arithmetic the library's
 * auto-scale does. A below-bar label hangs under its bar and never reaches
 * the header. Where the estimate cannot be made (a flat range) the label is
 * allowed, because the alternative is never labelling anything.
 */
export function labelClearsHeader(input: {
  high: number; visibleHigh: number; visibleLow: number; plotHeight: number;
  marginTop: number; marginBottom: number;
}): boolean {
  const span = input.visibleHigh - input.visibleLow;
  if (!(span > 0) || !(input.plotHeight > 0)) return true;
  const usable = input.plotHeight * Math.max(0, 1 - input.marginTop - input.marginBottom);
  const y = input.marginTop * input.plotHeight + ((input.visibleHigh - input.high) / span) * usable;
  return y - LABEL_RISE_PX >= HEADER_BAND_PX;
}
