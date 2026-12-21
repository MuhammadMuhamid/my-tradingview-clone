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
    + "invalidation both still unresolved at the last completed bar. All: everything the detector "
    + "returned (its 100 newest).",
};

export function isPatternView(value: unknown): value is PatternView {
  return value === "recent" || value === "active" || value === "all";
}

/** A view a kind cannot offer falls back to its nearest honest one. */
export function viewFor(kind: PatternKind, view: PatternView): PatternView {
  return PATTERN_VIEWS[kind].includes(view) ? view : "recent";
}

/**
 * The open time of the oldest bar in "Recent": the 100th COMPLETED bar back
 * from `endOpenTime`, the last bar the detector analysed
 * (`input_end_open_time`). The forming bar is never one of the hundred (L1).
 * Null when the window cannot say — then Recent shows nothing rather than
 * guessing.
 */
export function recentFloorTime(
  candles: readonly Candle[], endOpenTime: number | null | undefined,
): number | null {
  if (endOpenTime === null || endOpenTime === undefined || candles.length === 0) return null;
  let end = -1;
  for (let i = candles.length - 1; i >= 0; i -= 1) {
    if (candles[i]!.openTime <= endOpenTime) { end = i; break; }
  }
  if (end < 0) return null;
  return candles[Math.max(0, end - RECENT_PATTERN_BARS + 1)]!.openTime;
}

/** Candlestick occurrences the view shows. */
export function candlePatternsInView(
  placed: readonly PlacedPattern[], view: PatternView, floorTime: number | null,
): PlacedPattern[] {
  if (viewFor("candle", view) === "all") return [...placed];
  if (floorTime === null) return [];
  return placed.filter((item) => item.pattern.open_time >= floorTime);
}

/** The bar a chart pattern is marked on: its breakout, else where it was detected. */
export function chartPatternEventTime(pattern: ClassicalOccurrence): number {
  return pattern.breakout?.open_time ?? pattern.detected_open_time;
}

/** Chart-pattern occurrences the view shows, from the detector's own lifecycle. */
export function chartPatternsInView(
  patterns: readonly ClassicalOccurrence[], view: PatternView, floorTime: number | null,
): ClassicalOccurrence[] {
  if (view === "all") return [...patterns];
  if (view === "active") return patterns.filter((pattern) => pattern.status === "awaiting");
  if (floorTime === null) return [];
  return patterns.filter((pattern) => chartPatternEventTime(pattern) >= floorTime);
}

/**
 * The classical detector's `status_filter` for a view (review L2).
 *
 * The detector keeps at most its newest `max_results` (100) AFTER filtering.
 * Asking for every status and keeping the awaiting ones here could therefore
 * lose old awaiting patterns on a crowded window, so Active asks the detector
 * for exactly the awaiting set. Recent and All ask for the formation filter
 * the user chose; All is then "all the detector returns", capped at its 100
 * newest, which the view help says.
 */
export function chartStatusRequest<S extends string>(view: PatternView, status: S): S | "awaiting" {
  return view === "active" && status === "all" ? "awaiting" : status;
}

/** Plain words for what the chart-pattern view shows (Indicators → Patterns). */
export const CHART_VIEW_PHRASE: Record<PatternView, string> = {
  recent: `chart patterns from the last ${RECENT_PATTERN_BARS} completed bars`,
  active: "chart patterns still awaiting their target or invalidation",
  all: "every chart pattern the detector returned",
};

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
 * and the rest are counted, not listed. The full list, with every count, is
 * the kind's panel — its per-pattern rows (review L4).
 *
 * `none in view` is said only about an analysis that RAN (review L3): while
 * it runs the row says `scanning…`, and where it could not run — an error, a
 * calendar interval, an instrument the detectors cannot serve — `unavailable`.
 */
export type PatternLegendState = "ready" | "scanning" | "unavailable";

export function patternLegendText(
  tally: readonly PatternTally[], limit = 3, state: PatternLegendState = "ready",
): string {
  if (state === "scanning") return "scanning…";
  if (state === "unavailable") return "unavailable";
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
  kind: PatternKind, geometry: readonly ChartOverlay[] = [],
): ChartOverlay[] {
  /*
   * R24 C (owner): the default plot carries NO pattern diagnostics — no
   * counts, no "none in view", no scanning/unavailable text, no chip. An
   * enabled kind has one ordinary study row: its title and its verbs (eye,
   * settings → the details panel, remove). Counts, scan state and errors are
   * that panel's, on demand.
   */
  const id = patternLegendId(kind);
  const title = PATTERN_KIND_TITLE[kind];
  const member = (overlay: ChartOverlay): ChartOverlay => ({
    ...overlay, instanceId: id, instanceTitle: title, instanceParams: "",
    statusValueVisible: false, priceScaleLabelVisible: false,
  });
  return [
    member({ id, title, color: PATTERN_LEGEND_COLOR, paneId: "price", data: [] }),
    ...geometry.map(member),
  ];
}

/** Which pattern kind a legend instance id names, if it is a pattern row. */
export function patternKindOfLegend(instanceId: string): PatternKind | null {
  return instanceId === patternLegendId("candle") ? "candle"
    : instanceId === patternLegendId("chart") ? "chart" : null;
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
 * The closest two DRAWN markers of one kind and side may be. The library
 * draws a shape at least 12px wide; 36 keeps two shapes and two three-digit
 * counts (`×999`, about 30px with its gap) apart, so a group's count always
 * has room beside its neighbour's (review H2).
 */
export const MIN_GROUP_PX = 36;
/** Average advance of the library's 12px marker font, for a label's width. */
const LABEL_CHAR_PX = 6.5;
const LABEL_GAP_PX = 6;

export const GROUP_COLOR = PATTERN_LEGEND_COLOR;

const labelWidth = (text: string): number => text.length * LABEL_CHAR_PX + 4;

interface Cluster {
  kind: PatternKind;
  position: ChartMarker["position"];
  /** Oldest first; the last is the newest, whose bar the marker is drawn on. */
  members: PatternMark[];
  /** Drawn centre in plot pixels: the newest member's bar. */
  x: number;
}

/**
 * Clusters anchored where they are DRAWN (review M1).
 *
 * Walked newest first: a cluster starts at its newest mark — the bar it is
 * drawn on — and takes every older mark within `MIN_GROUP_PX` of it. The next
 * cluster starts at the first mark outside that reach, so consecutive drawn
 * markers are always at least `MIN_GROUP_PX` apart, and no cluster spans more
 * than that, however dense the data.
 */
function clusterSide(marks: PatternMark[], pxPerBar: number): Cluster[] {
  const sorted = [...marks].sort((a, b) => b.index - a.index);
  const out: Cluster[] = [];
  let current: Cluster | null = null;
  let anchor = 0;
  for (const mark of sorted) {
    if (current && (anchor - mark.index) * pxPerBar < MIN_GROUP_PX) {
      current.members.unshift(mark);
      continue;
    }
    anchor = mark.index;
    current = {
      kind: mark.kind, position: mark.marker.position, members: [mark], x: mark.index * pxPerBar,
    };
    out.push(current);
  }
  return out.reverse();
}

function clusterMarker(cluster: Cluster): { marker: ChartMarker; count: string | null } {
  const newest = cluster.members[cluster.members.length - 1]!;
  if (cluster.members.length === 1) return { marker: { ...newest.marker }, count: null };
  const same = <T>(pick: (m: PatternMark) => T): T | null => {
    const first = pick(cluster.members[0]!);
    return cluster.members.every((m) => pick(m) === first) ? first : null;
  };
  const name = same((m) => m.name);
  const count = `×${cluster.members.length}`;
  return {
    count,
    marker: {
      category: "event",
      id: `pattern-group:${cluster.kind}:${cluster.position}:${newest.marker.time}`,
      time: newest.marker.time,
      position: cluster.position,
      color: same((m) => m.marker.color) ?? GROUP_COLOR,
      shape: same((m) => m.marker.shape) ?? "circle",
      text: name ? `${name} ${count}` : count,
    },
  };
}

/**
 * Markers at the current bar spacing: overlapping occurrences become one
 * counted marker, and a name is printed only where it has room.
 *
 * Grouping is per kind and per side, so a counted marker never mixes a
 * candlestick formation with a chart pattern. Markers on the same bar always
 * group — the library would otherwise stack them upward, into the header. A
 * group is drawn on its NEWEST member's bar, so it never appears earlier than
 * the last occurrence it stands for.
 *
 * A group's COUNT is never dropped (review H2): it is what tells a group of
 * twelve from one occurrence. Groups are labelled first; a group whose
 * `Doji ×3` would collide, or reach the header band, falls back to its bare
 * `×3`, which `MIN_GROUP_PX` leaves room for. Single occurrences are named
 * afterwards, newest first, only where the name fits and `labelAllowed`
 * accepts it; one that does not keeps its marker, colour and direction.
 * Zooming in widens the spacing, groups split, and the names come back.
 */
export function groupPatternMarks(
  marks: readonly PatternMark[],
  pxPerBar: number,
  labelAllowed: (mark: PatternMark, position: ChartMarker["position"]) => boolean = () => true,
  /**
   * R25: the plot's right edge in the same coordinates as a mark's drawn x
   * (`index × pxPerBar`). A name centred on one of the newest bars ran under
   * the price scale and was cut there ("Double Bot"), right where the axis's
   * hover "+" lives. A name that would cross it is not printed; the marker,
   * and a group's count, stay.
   */
  plotRightX: number = Infinity,
): ChartMarker[] {
  const spacing = Number.isFinite(pxPerBar) && pxPerBar > 0 ? pxPerBar : DEFAULT_BAR_SPACING_PX;
  const sides = new Map<string, PatternMark[]>();
  for (const mark of marks) {
    const key = `${mark.kind}|${mark.marker.position}`;
    const list = sides.get(key);
    if (list) list.push(mark); else sides.set(key, [mark]);
  }
  const clusters = [...sides.values()].flatMap((list) => clusterSide(list, spacing));
  const drawn = clusters.map((cluster) => ({ cluster, ...clusterMarker(cluster) }));
  for (const position of ["aboveBar", "belowBar"] as const) {
    const side = drawn.filter((item) => item.cluster.position === position)
      .sort((a, b) => b.cluster.x - a.cluster.x);
    const placed: Array<{ left: number; right: number }> = [];
    const boxOf = (x: number, text: string) => {
      const half = labelWidth(text) / 2;
      return { left: x - half, right: x + half };
    };
    const clear = (box: { left: number; right: number }) => box.right <= plotRightX
      && placed.every((other) =>
        box.right + LABEL_GAP_PX <= other.left || box.left >= other.right + LABEL_GAP_PX);
    // Groups first: their count is kept whatever happens.
    for (const item of side) {
      if (item.count === null) continue;
      const newest = item.cluster.members[item.cluster.members.length - 1]!;
      const full = boxOf(item.cluster.x, item.marker.text);
      if (item.marker.text !== item.count && clear(full) && labelAllowed(newest, position)) {
        placed.push(full);
        continue;
      }
      item.marker = { ...item.marker, text: item.count };
      placed.push(boxOf(item.cluster.x, item.count));
    }
    // Then single occurrences' names, where they fit.
    for (const item of side) {
      if (item.count !== null || !item.marker.text) continue;
      const newest = item.cluster.members[0]!;
      const box = boxOf(item.cluster.x, item.marker.text);
      if (clear(box) && labelAllowed(newest, position)) placed.push(box);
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

/**
 * R23 A6: what the dock's numbers mean, in one sentence, on demand (its
 * tooltip and the first line of the opened panel) instead of three bare
 * counts on the chip: `23 found in the loaded bars · 0 drawn in the All view
 * with the patterns switched on · 8 awaiting a breakout or invalidation`.
 */
export function patternCountsText(input: {
  total: number; shown: number; view: PatternView; awaiting?: number;
}): string {
  const parts = [
    `${input.total} found in the loaded bars`,
    `${input.shown} drawn in the ${PATTERN_VIEW_LABEL[input.view]} view with the patterns switched on`,
  ];
  if (input.awaiting !== undefined) parts.push(`${input.awaiting} awaiting a breakout or invalidation`);
  return parts.join(" · ");
}
