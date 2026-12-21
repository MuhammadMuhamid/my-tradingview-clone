/** Pure chart-series helpers shared by the renderer and deterministic tests. */
import type { Candle } from "@/lib/types";

export const PRICE_PANE_ID = "price";

export type ChartSeriesStyle =
  | "line" | "histogram" | "columns" | "circles" | "cross" | "stepline" | "area"
  | "candles" | "bars";

export interface ChartPoint {
  time: number;
  value: number | null;
  /** A dynamic Pine colour. Null means the point is deliberately hidden. */
  color?: string | null;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  wickColor?: string | null;
  borderColor?: string | null;
}

export interface ChartOverlay {
  id: string;
  title: string;
  color: string;
  width?: number;
  dashed?: boolean;
  lineStyle?: "solid" | "dashed" | "dotted";
  style?: ChartSeriesStyle;
  /** `price` for overlays; a stable indicator-instance key for oscillators. */
  paneId?: string;
  instanceId?: string;
  instanceTitle?: string;
  instanceParams?: string;
  /**
   * W2D-04: something the reader is owed about this instance that is not a
   * value — a comparison computed over fewer bars than were asked for. The
   * legend shows it as a muted info glyph on the instance's row, with the
   * sentence as its tooltip and accessible name; it is never laid over the
   * chart.
   */
  instanceNote?: string;
  precision?: number | null;
  /** R24c: how the legend prints the reading — `volume` is the compact `1.64K` / `40.06M` form. */
  valueFormat?: "volume";
  /** Per-study display switches from the study's Style tab. */
  priceScaleLabelVisible?: boolean;
  statusValueVisible?: boolean;
  statusInputVisible?: boolean;
  /** Hlines have two endpoints for the line renderer but one value at every bar. */
  constantValue?: number;
  /**
   * CHART-01: a LEVEL (an Auto Fib line), not a series that moves with the
   * bars. The price chart leaves it out of auto-fit and keeps it in the
   * candles' coordinates. Hlines (`constantValue`) are treated the same.
   */
  autoscale?: "exclude";
  /**
   * CHART-01: the dataset (`datasetKey`: SYMBOL|interval) a Pine run computed
   * this for. The price chart draws its points only while it shows that
   * dataset — a 1h result must not land on 15m bars held while 1h loads.
   */
  dataset?: string;
  data: ChartPoint[];
}

export interface ChartDecorationPoint {
  time: number;
  color: string | null;
}

/**
 * A volume profile drawn on the price pane.
 *
 * A decoration rather than an overlay because it is not a series in time: its
 * rows are intervals of PRICE, and the only thing time contributes is where
 * the histogram is anchored and how wide it is allowed to be. Giving it the
 * `ChartOverlay` shape would have meant one point per row with a fabricated
 * time, which is exactly the sort of lie the renderer then draws confidently.
 *
 * It travels the same path every other decoration does — study output or
 * drawing output, concatenated by the pane, grouped by `paneId`, handed to the
 * chart — so nothing between here and the canvas needed a new concept.
 */
export interface ChartProfileDecoration {
  kind: "profile";
  id: string;
  paneId: string;
  /** Legend title, e.g. "Visible Range Volume Profile". */
  title: string;
  /** Whether this is a chart-bar estimate or a lower-timeframe refinement. */
  basis: "chart" | "refined";
  /** Resolution of the bars that actually shaped the rows. */
  sourceInterval: string;
  /** User-facing provenance and estimate limitation. */
  basisNotice: string;
  /** Range the profile covers, in chart seconds. */
  from: number;
  to: number;
  /** Which edge of the range the rows grow from. */
  side: "left" | "right";
  /**
   * Share of the plot's width the widest row may take, 0.05–1 — or, with
   * `fitToRange`, share of this profile's own `from`–`to` span.
   */
  widthRatio: number;
  /**
   * Size against the profile's own span and clip to it. A session profile is
   * one of many side by side; sized against the plot, each would reach across
   * its neighbours.
   */
  fitToRange?: boolean;
  /**
   * Draw the value-area high and low as labelled edge lines. Only for the
   * profiles that have no VAH/VAL series of their own — the visible-range
   * study and the fixed range already plot theirs on the price scale.
   */
  showValueAreaEdges?: boolean;
  /** Rows, low price first. `high` is the row's upper price edge. */
  rows: readonly { low: number; high: number; total: number; up: number; down: number }[];
  /** Optional bracket letters for a TPO profile. */
  labels?: readonly { rowIndex: number; label: string }[];
  /** Row index of the point of control, or −1. */
  pocIndex: number;
  /** Row indices inside the value area, ascending; empty when there is none. */
  valueAreaRows: readonly number[];
  /** Largest row total, which is what the widths are scaled against. */
  peakVolume: number;
  /** Total, or up/down stacked. */
  split: "total" | "upDown";
  showValueArea: boolean;
  showPoc: boolean;
  /** Outline the range itself — what a fixed range needs and a visible one does not. */
  showRange: boolean;
  colors: {
    total: string;
    up: string;
    down: string;
    valueArea: string;
    poc: string;
  };
}

export type ChartDecoration =
  | ChartProfileDecoration
  | {
      kind: "fill";
      id: string;
      paneId: string;
      firstId: string;
      secondId: string;
      fillgaps: boolean;
      data: ChartDecorationPoint[];
    }
  | {
      kind: "background";
      id: string;
      paneId: string;
      data: ChartDecorationPoint[];
    };

export interface ChartBarColor {
  time: number;
  color: string | null;
}

export interface ChartPaneGroup {
  id: string;
  title: string;
  params: string;
  overlays: ChartOverlay[];
  decorations: ChartDecoration[];
}

/**
 * Number instances that a reader could not otherwise tell apart.
 *
 * Two applications of the same script with different inputs are already
 * distinct — "RSI · Length 14" against "RSI · Length 7". Only when the name
 * *and* the arguments match does an ordinal have anything to add, so only then
 * is one shown.
 */
export function labelDuplicateInstances<T extends { title: string; params: string }>(
  groups: T[]
): T[] {
  const total = new Map<string, number>();
  for (const g of groups) {
    const k = `${g.title}\u0000${g.params}`;
    total.set(k, (total.get(k) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return groups.map((g) => {
    const k = `${g.title}\u0000${g.params}`;
    if ((total.get(k) ?? 0) < 2) return g;
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return { ...g, title: `${g.title} (${n})` };
  });
}

export function groupChartOverlays(overlays: ChartOverlay[], decorations: ChartDecoration[] = []): {
  price: ChartOverlay[];
  priceDecorations: ChartDecoration[];
  panes: ChartPaneGroup[];
} {
  const price: ChartOverlay[] = [];
  const priceDecorations: ChartDecoration[] = [];
  const panes = new Map<string, ChartPaneGroup>();
  for (const overlay of overlays) {
    const paneId = overlay.paneId ?? PRICE_PANE_ID;
    if (paneId === PRICE_PANE_ID) {
      price.push(overlay);
      continue;
    }
    const existing = panes.get(paneId);
    if (existing) {
      existing.overlays.push(overlay);
    } else {
      panes.set(paneId, {
        id: paneId,
        title: overlay.instanceTitle || overlay.title,
        params: overlay.instanceParams ?? "",
        overlays: [overlay],
        decorations: [],
      });
    }
  }
  for (const decoration of decorations) {
    if (decoration.paneId === PRICE_PANE_ID) {
      priceDecorations.push(decoration);
      continue;
    }
    const existing = panes.get(decoration.paneId);
    if (existing) {
      existing.decorations.push(decoration);
    } else {
      panes.set(decoration.paneId, {
        id: decoration.paneId,
        title: "Indicator",
        params: "",
        overlays: [],
        decorations: [decoration],
      });
    }
  }
  return {
    price, priceDecorations, panes: labelDuplicateInstances([...panes.values()]),
  };
}

export function shiftedPlotTime(times: number[], index: number, offset: number): number | null {
  const direct = times[index + offset];
  if (direct !== undefined) return direct;
  const at = times[index];
  if (at === undefined || times.length < 2) return null;
  const step = times[1]! - times[0]!;
  if (!Number.isFinite(step) || step <= 0) return null;
  const shifted = at + offset * step;
  return Number.isFinite(shifted) && shifted > 0 ? shifted : null;
}

function samePoint(a: ChartPoint, b: ChartPoint): boolean {
  return a.time === b.time && a.value === b.value && a.color === b.color &&
    a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close &&
    a.wickColor === b.wickColor && a.borderColor === b.borderColor;
}

export type SeriesMutation = "none" | "update" | "replace";

/**
 * Decide whether lightweight-charts can receive one `update()` or needs a
 * full `setData()`, for any series whose points carry a time.
 *
 * ── What `update()` can honour ─────────────────────────────────────────────
 *
 * lightweight-charts' `update()` rewrites the LAST point in place or appends
 * a newer one; anything else needs `setData()`. So the plan is `update` when
 * everything the chart already holds is unchanged except possibly its last
 * point, and `next` either rewrites that point or adds one after it.
 *
 * ── Why the comparison is aligned by time, not by index ───────────────────
 *
 * A rolling 10,000-bar window is trimmed on the left at every bar close:
 * `next` is `previous` minus its oldest point, plus the new bar. Compared
 * from index 0 that looks like every point changed, and the chart repainted
 * all 10,000 candles, the volume and every overlay once a minute per pane.
 * Aligning `next[0]` to the point in `previous` with the same time turns the
 * trim into what it is — the same tail, one point shorter at the front —
 * which `update()` can honour: the chart simply keeps the trimmed point.
 *
 * Any point before the tail that differs still means `replace`. That is
 * the correctness rule; a left trim is the only extra case it admits.
 */
function planAlignedMutation<T>(
  previous: readonly T[], next: readonly T[],
  timeOf: (item: T) => number, same: (a: T, b: T) => boolean
): SeriesMutation {
  if (previous.length === 0 || next.length === 0) {
    return previous.length === next.length ? "none" : "replace";
  }
  // Where `next` starts inside `previous`: 0 normally, >0 after a left trim.
  // A trim is at most a few bars, so a bounded forward scan finds it.
  const firstTime = timeOf(next[0]!);
  let offset = -1;
  const maxTrim = Math.min(previous.length, MAX_ALIGNED_TRIM);
  for (let i = 0; i < maxTrim; i++) {
    if (timeOf(previous[i]!) === firstTime) { offset = i; break; }
  }
  if (offset < 0) return "replace";
  const shared = previous.length - offset;
  // `next` must reach the end of `previous`, and may extend it by one.
  if (next.length !== shared && next.length !== shared + 1) return "replace";
  for (let i = 0; i < next.length - 1; i++) {
    if (!same(previous[offset + i]!, next[i]!)) return "replace";
  }
  /*
   * ── TVP8, found by the owner on the production build ──────────────────────
   *
   * An identical prefix is not enough to earn an `update()`. That call can
   * express exactly two things — REWRITE the bar the series already ends on,
   * or APPEND one after it — and lightweight-charts refuses anything else at
   * the door:
   *
   *   Error: Cannot update oldest data, last time=…, new time=…
   *
   * which is thrown out of `DataLayer._updateSeriesData`, escapes the effect
   * that made the call, and replaces the entire chart page with the route's
   * error boundary. Zooming was enough to do it.
   *
   * The shape this used to mis-answer is a tail that moved BACKWARDS while
   * everything before it stayed identical. A native study's reference level is
   * exactly that: two points, `[first bar, last bar]` of the study's window, at
   * one constant value. The window is sized from the VIEWPORT, so a zoom that
   * shortens it leaves the first point and the value untouched and pulls the
   * last point back by hundreds of bars — same length, same prefix, tail in the
   * past. The planner said "update"; the library said no; the page died.
   *
   * A tail that moved backwards is a REPLACEMENT, and `setData` is the call
   * that expresses one. Saying so here rather than at each of the six call
   * sites is the point: every writer goes through a plan, so no writer can
   * promise `update()` something it cannot do.
   */
  const previousTail = timeOf(previous[previous.length - 1]!);
  const nextTail = timeOf(next[next.length - 1]!);
  if (next.length === shared) {
    // Index-aligned. The tail is being rewritten in place, and that is only
    // what it looks like while it is still the SAME bar.
    if (nextTail !== previousTail) return "replace";
    return same(previous[previous.length - 1]!, next[next.length - 1]!) ? "none" : "update";
  }
  // One point longer. The prefix check above already proved `next[length - 2]`
  // is the bar the series ends on, so the new point may rewrite that bar or
  // start the next one — but it may not predate either.
  return nextTail >= previousTail ? "update" : "replace";
}

/**
 * How far into `previous` the alignment scan looks. A live window is trimmed
 * by one bar per boundary; a reload that shifts the window by more than this
 * gets a full repaint, which is the right answer for a genuinely new window.
 */
const MAX_ALIGNED_TRIM = 8;

export function planSeriesMutation(
  previous: ChartPoint[], next: ChartPoint[]
): SeriesMutation {
  return planAlignedMutation(previous, next, (p) => p.time, samePoint);
}

/**
 * Whether a series that was last given `held` may be handed `time` through
 * `update()` at all.
 *
 * ── TVP8, owner-found P0 ──────────────────────────────────────────────────
 *
 * The planner above is the authority on WHAT to do, and it now refuses to
 * answer "update" for a tail that moved backwards. This is the second half of
 * the same rule, stated at the seam every series writer passes through, so the
 * rule is a property of the chart rather than of one function: `update()` can
 * rewrite the bar a series ends on or append one after it, and a call that is
 * neither throws
 *
 *   Error: Cannot update oldest data, last time=…, new time=…
 *
 * out of the effect that made it and into the route's error boundary — the
 * whole chart page replaced because one series was handed a row it was past.
 *
 * A caller told `false` here applies its points with `setData` instead, which
 * is the call that expresses a replacement. Nothing is dropped and nothing is
 * swallowed; the same bars are drawn through the API that can draw them.
 *
 * `held` is each writer's mirror of what its series was last given, and it is
 * exact: lightweight-charts keeps `_seriesLastTimePoint` by the same two rules
 * — `setData` sets it to the last row, `update` advances it.
 */
export function canUpdateTail(held: readonly ChartPoint[], time: number): boolean {
  const head = held.length > 0 ? held[held.length - 1]!.time : null;
  return head === null || time >= head;
}

function sameCandle(a: Candle, b: Candle): boolean {
  return a.openTime === b.openTime && a.open === b.open && a.high === b.high &&
    a.low === b.low && a.close === b.close && a.volume === b.volume;
}

export function planCandleMutation(
  previous: Candle[], next: Candle[]
): SeriesMutation {
  return planAlignedMutation(previous, next, (c) => c.openTime, sameCandle);
}

/** Candle mutation planning including derived barcolor presentation state. */
export function planColoredCandleMutation(
  previous: Candle[], next: Candle[],
  previousColors: ReadonlyMap<number, string>, nextColors: ReadonlyMap<number, string>
): "none" | "update" | "replace" {
  const canonical = planCandleMutation(previous, next);
  if (canonical === "replace") return "replace";
  for (let i = 0; i < next.length - 1; i++) {
    const time = next[i]!.openTime / 1000;
    if (previousColors.get(time) !== nextColors.get(time)) return "replace";
  }
  if (next.length === 0) return canonical;
  const lastTime = next[next.length - 1]!.openTime / 1000;
  return canonical === "none" && previousColors.get(lastTime) === nextColors.get(lastTime)
    ? "none" : "update";
}

/** Later calls and later indicator instances win; na never clears an earlier override. */
export function mergeBarColorLayers(layers: ChartBarColor[][]): ChartBarColor[] {
  const merged = new Map<number, string>();
  for (const layer of layers) {
    for (const point of layer) {
      if (point.color !== null) merged.set(point.time, point.color);
    }
  }
  return [...merged].map(([time, color]) => ({ time, color }));
}

/**
 * Exact crosshair value, or the newest finite value when the crosshair left —
 * or went PAST the last bar.
 *
 * E9: a crosshair in the empty space right of the newest bar carries a time no
 * point has, and the exact-match search returned null, so every study printed
 * `∅` while the pointer sat in that space. The reference holds the last value
 * there: nothing newer exists, so the newest reading IS the reading. A time
 * inside the series that matches a bar whose value is genuinely absent (an
 * SMA's warm-up) still answers null — that `∅` is true.
 */
export function plotValueAt(points: ChartPoint[], time: number | null): number | null {
  const last = points[points.length - 1];
  if (time === null || (last !== undefined && time > last.time)) {
    for (let i = points.length - 1; i >= 0; i--) {
      const value = points[i]!.value;
      if (value !== null && Number.isFinite(value)) return value;
    }
    return null;
  }
  let lo = 0, hi = points.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const point = points[mid]!;
    if (point.time === time) return point.value !== null && Number.isFinite(point.value)
      ? point.value : null;
    if (point.time < time) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

export function formatPlotValue(value: number | null, precision?: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const digits = precision ?? (Math.abs(value) >= 1000 ? 2 : Math.abs(value) >= 1 ? 4 : 6);
  const text = value.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: Math.max(0, Math.min(12, digits)),
  });
  // B-27: a tiny negative that rounds to zero printed "-0" (a MACD histogram
  // near its cross). Zero has no sign on a readout.
  return /^-0([.,]0*)?$/.test(text) ? text.slice(1) : text;
}

/**
 * W2D-16: a study's PRICE-AXIS text, at a fixed precision, with no signed zero.
 *
 * The library's `{ type: "price" }` formatter prints a tiny negative that
 * rounds to nothing as `−0.0000` — an ATR on XRPUSDT 15m put that on its own
 * axis while the legend beside it, through `formatPlotValue`, already said
 * `0`. Same rule here: zero has no sign. Everything else is what the library
 * would have printed — `toFixed` at the study's decimals, no grouping, and the
 * library's own U+2212 minus on a real negative.
 */
export function formatStudyAxisValue(value: number, precision: number): string {
  if (!Number.isFinite(value)) return "";
  const digits = Math.max(0, Math.min(12, Math.trunc(precision)));
  const text = Math.abs(value).toFixed(digits);
  return value < 0 && Number(text) !== 0 ? `−${text}` : text;
}

/**
 * The `priceFormat` a study series is given: the study's precision through
 * `formatStudyAxisValue`. `null`/`undefined` keeps the library's default of two
 * decimals, which is what an unset `priceFormat` already meant.
 */
export function studyPriceFormat(precision?: number | null): {
  type: "custom"; minMove: number; formatter: (price: number) => string;
} {
  const digits = precision === null || precision === undefined
    ? 2 : Math.max(0, Math.min(12, Math.trunc(precision)));
  return {
    type: "custom",
    // `1 / 10 ** digits`, not `10 ** -digits`: the latter is not the nearest
    // double to 10^-d for every d — `10 ** -4` is 0.00009999999999999999 — so
    // the step was a hair under the precision it claims. Division of two exact
    // values is correctly rounded, which makes this equal the literal 0.0001.
    minMove: 1 / 10 ** digits,
    formatter: (price: number) => formatStudyAxisValue(price, digits),
  };
}

/**
 * The same plan as `planCandleMutation`, for the bars a chart-only transform
 * produces.
 *
 * Transformed bars carry no volume and — for Renko — no relationship to the
 * canonical bar count, so neither candle planner can speak for them. The rule
 * is the one lightweight-charts can actually honour: everything before the
 * last drawn bar must be identical, and then the tail is either unchanged,
 * rewritten in place, or extended by one.
 *
 * Renko's awkward cases fall out correctly. A forming bar that completes two
 * bricks at once, or one that retraces and un-completes a brick it had already
 * produced, both fail the prefix check and get a full `setData` — which is the
 * honest answer, because `update()` cannot remove a bar.
 */
export function planOhlcMutation(
  previous: readonly TransformedBar[], next: readonly TransformedBar[]
): SeriesMutation {
  return planAlignedMutation(previous, next, (b) => b.openTime, sameTransformedBar);
}

/** The shape `planOhlcMutation` compares. Matches `OhlcBar` structurally. */
interface TransformedBar {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

function sameTransformedBar(a: TransformedBar, b: TransformedBar): boolean {
  return a.openTime === b.openTime && a.open === b.open && a.high === b.high &&
    a.low === b.low && a.close === b.close;
}

/** R20-01: an overlay the chart library refused, and why. */
export interface OverlayFailure {
  id: string;
  /** The study or pattern family that owns it (its legend row), else its own title. */
  owner: string;
  message: string;
}

export function overlayFailure(overlay: ChartOverlay, error: unknown): OverlayFailure {
  return {
    id: overlay.id,
    owner: overlay.instanceTitle ?? overlay.title ?? overlay.id,
    message: error instanceof Error ? error.message : String(error),
  };
}
