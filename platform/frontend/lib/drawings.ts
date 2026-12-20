/**
 * Chart drawing model — the data + geometry behind the TradingView-style
 * drawing toolbar. Rendering lives in components/tv/DrawingCanvas.tsx.
 *
 * Anchors are stored as {time, price} in chart units, never pixels, so a
 * drawing survives pan/zoom, timeframe reloads and history-depth changes.
 * Times may fall past the last bar (drawings extended into the future); the
 * canvas extrapolates coordinates for those using the interval length.
 */

import { recallJson, rememberJson } from "./browserStorage";
import { tryStoredSymbol } from "./instrument";
import type { EquityAdjustment } from "./equityAdjustment";
import { isResolution, NATIVE_RESOLUTIONS, resolutionMs, type Resolution } from "./resolution";

export type DrawingTool =
  // cursors / modes
  //
  // `arrowCursor` is the reference's second cursor: it selects and drags
  // exactly as `cursor` does and differs only in the pointer it paints, which
  // is why it is a MODE here and not a shape — see `isCursorMode`.
  | "cursor" | "dot" | "arrowCursor" | "eraser"
  /*
   * Zoom in — a gesture, not a drawing.
   *
   * It is in this union because the union is the only channel the rail has to
   * the canvas: the rail arms a tool, the canvas reads it. Dragging with it
   * armed selects a span of time and hands it to the chart's own
   * `setVisibleRange`; nothing is committed to the drawing list, which is why
   * `TOOL_POINTS.zoom` is two (a drag) and no renderer branch exists for it.
   */
  | "zoom"
  /*
   * A Unicode emoji placed at one anchor.
   *
   * The glyph itself travels on `style.glyph` rather than in the tool id,
   * because otherwise every emoji in the picker would be its own member of
   * this union and its own key in every record that is exhaustive over it.
   */
  | "icon"
  // lines
  | "trend" | "trendAngle" | "infoline" | "ray" | "extended" | "arrow" | "hline" | "hray" | "vline" | "crossline"
  | "parallel" | "disjointChannel" | "pitchfork"
  | "regression" | "flatTopBottom" | "schiffPitchfork" | "modifiedSchiffPitchfork" | "insidePitchfork"
  // fib
  | "fib" | "fibext" | "fibChannel" | "fibTimeZone" | "trendFibTime" | "fibSpeedResistanceFan" | "fibSpeedResistanceArcs" | "fibCircles" | "fibSpiral" | "fibWedge" | "pitchfan"
  // gann and manual pattern templates
  | "gannBox" | "gannSquareFixed" | "gannSquare" | "gannFan"
  | "xabcd" | "cypher" | "headAndShoulders" | "abcdPattern" | "trianglePattern" | "threeDrives"
  | "elliottImpulse" | "elliottCorrection" | "elliottTriangle" | "elliottDoubleCombo" | "elliottTripleCombo"
  | "cyclicLines" | "timeCycles" | "sineLine" | "positionForecast" | "barsPattern" | "sector" | "rotatedRectangle" | "table"
  // shapes
  | "rect" | "ellipse" | "circle" | "triangle" | "path" | "polyline" | "brush" | "highlighter"
  | "arrowMarker" | "arrowUp" | "arrowDown" | "arc" | "curve" | "doubleCurve"
  // annotations
  | "text" | "note" | "priceNote" | "pin" | "comment" | "callout" | "pricelabel" | "signpost" | "flagMark"
  // measurement
  | "ruler" | "pricerange" | "daterange" | "datePriceRange" | "long" | "short"
  /*
   * A drawing that COMPUTES.
   *
   * Anchored VWAP is here rather than in the study registry because its
   * defining input is a point on the chart: "from here", chosen by clicking a
   * bar and moved by dragging it. A study's inputs are numbers in a dialog.
   * Making it a drawing gives it the anchor, the drag, the selection, the
   * per-instrument scoping and the persistence drawings already have, rather
   * than a parallel mechanism for one indicator.
   */
  | "avwap"
  /*
   * The other drawing that computes.
   *
   * A Fixed Range Volume Profile's defining input is a SPAN of the chart —
   * "profile these bars" — dragged across the plot and moved by its handles.
   * Nothing in a settings dialog can express that, which is the same argument
   * that made Anchored VWAP a drawing. The visible-range profile is a study,
   * because its range is not a decision the user makes.
   */
  | "vprange" | "avprofile";

export interface Anchor {
  /** bar open time in seconds (chart time units) */
  time: number;
  price: number;
}

/** How far a two-anchor line is drawn past its own anchors. */
export type DrawingExtend = "none" | "left" | "right" | "both";

/** Where a line tool's statistics box sits relative to the line. */
export type DrawingStatsPosition = "left" | "center" | "right";

/** Vertical and horizontal placement of a drawing's own text. */
export type DrawingTextVAlign = "top" | "middle" | "bottom";
export type DrawingTextHAlign = "left" | "center" | "right";

export interface DrawingStyle {
  color: string;
  width: number;
  dashed?: boolean;
  /**
   * R6b-28: the dash pattern, in the product's own three-value vocabulary.
   *
   * `dashed` is a boolean and the reference's line-style button offers solid,
   * DOTTED and dashed. The boolean is kept in step beside it — every renderer
   * in `DrawingCanvas` reads `dashed` and none of them has been asked to read
   * anything else — so an older drawing still draws exactly as it did and a
   * dotted one degrades to dashed rather than to solid on an older build.
   */
  lineStyle?: "solid" | "dotted" | "dashed";
  /**
   * R6b-28: the reference's `Extend` row, which this dialog did not have.
   *
   * `none` is the trendline the product has always drawn. The ray tools
   * already draw an extended line, so this is the same geometry reached from
   * the settings dialog rather than from a second tool.
   */
  extend?: DrawingExtend;
  /** R6b-28: a handle at the midpoint of a two-anchor line. */
  middlePoint?: boolean;
  /** R6b-28: the axis price tags the reference draws for both anchors. */
  priceLabels?: boolean;
  /**
   * R6b-28: the `INFO` block — bar count, price change and angle.
   *
   * The maths is already in the product: the `Info line` tool computes all
   * three. This is the same computation offered on the tools that have two
   * anchors to compute it from.
   */
  stats?: boolean;
  statsPosition?: DrawingStatsPosition;
  /** Stats drawn even when the drawing is not selected. */
  alwaysShowStats?: boolean;
  /** R6b-28 Text tab: the label's own colour, size and weight. */
  textColor?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  textVAlign?: DrawingTextVAlign;
  textHAlign?: DrawingTextHAlign;
  /** shapes: translucent interior */
  filled?: boolean;
  text?: string;
  /** `icon`: the Unicode emoji this drawing paints at its anchor. */
  glyph?: string;
  /**
   * Anchored VWAP: how many standard-deviation bands to draw either side.
   *
   * Declared here rather than read through a cast, because a property the
   * style type does not admit is a property nothing can WRITE: `applyStyle` is
   * `Partial<DrawingStyle>`, so the control could never have set it and the
   * bands were unreachable for every drawing a user could create.
   */
  bands?: 0 | 1 | 2;
  /**
   * Fixed Range Volume Profile: how the profile is cut and drawn.
   *
   * Nested rather than eight more flat keys, because these belong to exactly
   * one tool and a flat `rowSize` on a trendline's style would be a field
   * nothing reads. Every member is optional and every reader defaults it —
   * `lib/volumeProfile` normalises the lot — so a drawing written by an older
   * build, or by hand, is still a drawable profile.
   */
  profile?: {
    layout?: "rows" | "height";
    rowSize?: number;
    valueAreaPercent?: number;
    allocation?: "range" | "close";
    split?: "total" | "upDown";
    side?: "left" | "right";
    /** Share of the plot's width the widest row may take, in percent. */
    widthPercent?: number;
    showValueArea?: boolean;
    showPoc?: boolean;
  };
}

export interface Drawing {
  id: string;
  tool: DrawingTool;
  /**
   * R6b-28: the drawing's own name, editable in the settings dialog's header.
   *
   * The reference puts an editable `Trendline` field where a dialog title
   * usually goes, so two trendlines on one chart can be told apart. Absent, the
   * tool's own label is the name — which is what every drawing already reads
   * as, so nothing on disk changes.
   */
  name?: string;
  points: Anchor[];
  style: DrawingStyle;
  locked?: boolean;
  /**
   * Hidden on its own, independently of the workspace-wide "Hide drawings".
   *
   * A hidden drawing is not drawn and cannot be hit-tested, but it is still
   * stored, still counted, and still in the list — which is what separates
   * hiding from deleting, and why the context menu offers both.
   */
  hidden?: boolean;
  /** Optional timeframe allow-list. Missing/empty means every timeframe. */
  visibleOn?: Resolution[];
  /**
   * OWNER17 CH-01 review M2: the stock price series this drawing was placed
   * (or last moved) on. Absent means raw — every chart was raw before the
   * series became a choice, and a drawing written by another client says
   * nothing. Stored inside the drawing's own JSON, so no schema changes.
   * Anchors are NOT rescaled between series; the pane says when they differ.
   */
  priceSeries?: EquityAdjustment;
}

export function drawingVisibleOnTimeframe(drawing: Drawing, interval: Resolution): boolean {
  const visibleOn = drawing.visibleOn;
  return !visibleOn || visibleOn.length === 0 || visibleOn.includes(interval);
}

/**
 * The drawing menu's `Visibility on intervals ›`, as the reference words it.
 *
 * Four shortcuts over the same `visibleOn` allow-list the settings dialog's
 * Visibility tab edits — not a second model. "And above" is every native
 * resolution at least as long as this one, plus this one (which may be a
 * custom interval the native list does not hold). A choice that comes out as
 * every native resolution is spelled `undefined`, the model's "everywhere", so
 * it does not freeze a list a later interval would fall outside of.
 */
export type IntervalVisibility = "above" | "below" | "only" | "all";

export function visibleOnFor(choice: IntervalVisibility, interval: Resolution): Resolution[] | undefined {
  if (choice === "all") return undefined;
  if (choice === "only") return [interval];
  const here = resolutionMs(interval);
  const kept = NATIVE_RESOLUTIONS.filter((id) => (choice === "above"
    ? resolutionMs(id) >= here : resolutionMs(id) <= here));
  if (kept.length === NATIVE_RESOLUTIONS.length) return undefined;
  return kept.includes(interval) ? kept : [...kept, interval];
}

/** Which of the four a stored allow-list is, on this interval — or null for a hand-made list. */
export function intervalVisibilityOf(
  visibleOn: readonly Resolution[] | undefined, interval: Resolution,
): IntervalVisibility | null {
  if (!visibleOn || visibleOn.length === 0) return "all";
  const have = new Set(visibleOn);
  for (const choice of ["only", "above", "below"] as const) {
    const want = visibleOnFor(choice, interval);
    if (want && want.length === have.size && want.every((id) => have.has(id))) return choice;
  }
  return null;
}

/** How many anchors each tool takes. `0` = freeform (finish explicitly). */
/**
 * The tools that have an interior, and therefore a Fill.
 *
 * TVP8: the selected-drawing toolbar offered Fill on every one of the 87 tools
 * and five of them read it. Toggling it on a trend line, a Fibonacci
 * retracement or a piece of text did nothing at all, silently — and a control
 * that does nothing is worse than a missing one, because it costs the user the
 * time to find out. The reference shows a background control only on shapes
 * that have a background.
 *
 * `sector` is here because it drew a fill unconditionally, which was the same
 * bug from the other side: a shape whose fill could not be turned off.
 */
export const FILLABLE_TOOLS: ReadonlySet<DrawingTool> = new Set<DrawingTool>([
  "rect", "rotatedRectangle", "ellipse", "circle", "triangle", "sector",
]);

/**
 * The tools that SELECT rather than draw.
 *
 * TVP8: the canvas asked `tool === "cursor"` in four places to decide whether
 * a press selects a drawing or starts one. A second cursor mode would have
 * been a drawing tool with no anchors — a press that armed a freeform draft
 * nothing could finish — so the question is asked of this set instead, and
 * adding a third cursor is one line here rather than four there.
 */
export const CURSOR_TOOLS: ReadonlySet<DrawingTool> = new Set<DrawingTool>([
  "cursor", "arrowCursor",
]);

export const isCursorMode = (tool: DrawingTool): boolean => CURSOR_TOOLS.has(tool);

/**
 * The glyphs the Icons cell offers.
 *
 * Unicode characters, drawn by the platform's own emoji or text face: no
 * artwork is bundled and none is borrowed, which is also why the canvas can
 * paint one with a single `fillText`. They live here rather than in the rail
 * because they are a drawing's CONTENT — the same kind of value as a
 * trendline's colour — and because a pictograph inside a `.tsx` is a control
 * glyph as far as the product's icon rule is concerned, and it is right about
 * that.
 *
 * ── Why there are categories and two tabs (R2b-07) ─────────────────────────
 *
 * The picker was a flat 56-glyph grid, 292px tall, where the reference has a
 * 679px categorised picker that scrolls inside itself. Fifty-six is not a
 * picker, it is a favourites bar: the whole point of the control is that you
 * come to it looking for a particular mark and find it by category.
 *
 * The reference's bottom tab bar reads `Emojis · Stickers · Icons`. Stickers
 * are that product's own licensed artwork and have no counterpart here, so
 * this picker renders TWO tabs and says so rather than shipping an empty
 * third: `Emojis` (the platform's colour emoji) and `Icons` (a monochrome
 * outline set, also Unicode, so it paints through the same `fillText` path and
 * inherits the drawing's own colour instead of arriving pre-coloured).
 */
export interface GlyphCategory {
  id: string;
  /** The category cell's own accessible name. */
  label: string;
  /*
   * The category cell's mark, as a KEY into the rail's own `ICONS` set —
   * never a code point (R2c-11).
   *
   * These were colour emoji: the operating system's artwork, at the operating
   * system's size and hue, in the one row of a picker whose every other glyph
   * is this product's monochrome outline set. The reference draws outline
   * category marks and says which one is open with an accent bar under the
   * cell, not by tinting the emoji's chip.
   */
  icon: string;
  glyphs: readonly string[];
}

export const EMOJI_CATEGORIES: readonly GlyphCategory[] = [
  {
    id: "smileys", label: "Smileys", icon: "catSmileys",
    glyphs: [
      "\u{1F600}", "\u{1F603}", "\u{1F604}", "\u{1F609}", "\u{1F60A}", "\u{1F60E}", "\u{1F929}", "\u{1F914}",
      "\u{1F610}", "\u{1F611}", "\u{1F636}", "\u{1F62E}", "\u{1F632}", "\u{1F631}", "\u{1F628}", "\u{1F625}",
      "\u{1F622}", "\u{1F62D}", "\u{1F621}", "\u{1F620}", "\u{1F92F}", "\u{1F975}", "\u{1F976}", "\u{1F634}",
      "\u{1F644}", "\u{1F612}", "\u{1F60F}", "\u{1F92B}", "\u{1F910}", "\u{1F971}", "\u{1F92A}", "\u{1F973}",
    ],
  },
  {
    id: "gestures", label: "Gestures", icon: "catGestures",
    glyphs: [
      "\u{1F44D}", "\u{1F44E}", "\u{1F44C}", "\u{270C}\uFE0F", "\u{1F918}", "\u{1F44F}", "\u{1F64C}", "\u{1F64F}",
      "\u{1F4AA}", "\u{270B}", "\u{1F44A}", "\u{1F91D}", "\u{1F446}", "\u{1F447}", "\u{1F448}", "\u{1F449}",
      "\u{1F440}", "\u{1F441}\uFE0F", "\u{1F9E0}", "\u{1F444}", "\u{1F9BE}", "\u{270D}\uFE0F", "\u{1F590}\uFE0F", "\u{1F595}",
    ],
  },
  {
    id: "marks", label: "Marks", icon: "catMarks",
    glyphs: [
      "\u2757", "\u2753", "\u2705", "\u274C", "\u2B55", "\u26A0\uFE0F", "\u26D4", "\u{1F6D1}",
      "\u{1F534}", "\u{1F7E0}", "\u{1F7E1}", "\u{1F7E2}", "\u{1F535}", "\u{1F7E3}", "\u26AB", "\u26AA",
      "\u{1F53A}", "\u{1F53B}", "\u{1F536}", "\u{1F537}", "\u2B50", "\u2728", "\u{1F4AF}", "\u{1F4A2}",
    ],
  },
  {
    id: "weather", label: "Weather", icon: "catWeather",
    glyphs: [
      "\u{1F525}", "\u{1F4A5}", "\u26A1", "\u2600\uFE0F", "\u{1F319}", "\u2601\uFE0F", "\u{1F30A}", "\u2744\uFE0F",
      "\u{1F32A}\uFE0F", "\u{1F308}", "\u{1F327}\uFE0F", "\u{1F326}\uFE0F", "\u{1F32B}\uFE0F", "\u{1F30D}", "\u{1F311}", "\u{1F31E}",
    ],
  },
  {
    id: "markets", label: "Markets", icon: "catMarkets",
    glyphs: [
      "\u{1F4C8}", "\u{1F4C9}", "\u{1F4CA}", "\u{1F4B0}", "\u{1F48E}", "\u{1F4B5}", "\u{1F4B3}", "\u{1F3E6}",
      "\u{1F4B9}", "\u{1FA99}", "\u2696\uFE0F", "\u{1F9EE}", "\u{1F4CB}", "\u{1F4C5}", "\u{1F4DD}", "\u{1F4CC}",
    ],
  },
  {
    id: "animals", label: "Animals", icon: "catAnimals",
    glyphs: [
      "\u{1F402}", "\u{1F43B}", "\u{1F988}", "\u{1F40B}", "\u{1F419}", "\u{1F985}", "\u{1F98A}", "\u{1F981}",
      "\u{1F42E}", "\u{1F418}", "\u{1F40E}", "\u{1F422}", "\u{1F40C}", "\u{1F41D}", "\u{1F98B}", "\u{1F41E}",
    ],
  },
  {
    id: "travel", label: "Travel", icon: "catTravel",
    glyphs: [
      "\u{1F680}", "\u{1F3C1}", "\u{1F6A6}", "\u{1F6A7}", "\u26F5", "\u2708\uFE0F", "\u{1F697}", "\u{1F6F0}\uFE0F",
      "\u{1F5FA}\uFE0F", "\u{1F9ED}", "\u23F0", "\u23F3", "\u{1F514}", "\u{1F50D}", "\u{1F9F2}", "\u{1F4A1}",
    ],
  },
  {
    id: "objects", label: "Objects", icon: "catObjects",
    glyphs: [
      "\u{1F4CE}", "\u{1F510}", "\u{1F512}", "\u{1F513}", "\u{1F511}", "\u{1F5DD}\uFE0F", "\u{1F528}", "\u{1F527}",
      "\u2699\uFE0F", "\u{1F9F0}", "\u{1F4E6}", "\u{1F4C1}", "\u{1F4C4}", "\u{1F4D0}", "\u{1F4CF}", "\u{1F58D}\uFE0F",
    ],
  },
];

export const OUTLINE_CATEGORIES: readonly GlyphCategory[] = [
  {
    id: "arrows", label: "Arrows", icon: "catArrows",
    glyphs: [
      "\u2190", "\u2191", "\u2192", "\u2193", "\u2194", "\u2195", "\u2196", "\u2197",
      "\u2198", "\u2199", "\u21B0", "\u21B1", "\u21BA", "\u21BB", "\u21C4", "\u21C5",
      "\u21D0", "\u21D1", "\u21D2", "\u21D3", "\u21E6", "\u21E7", "\u21E8", "\u21E9",
      "\u27A4", "\u27F5", "\u27F6", "\u27F7", "\u2937", "\u2936", "\u2934", "\u2935",
    ],
  },
  {
    id: "shapes", label: "Shapes", icon: "catShapes",
    glyphs: [
      "\u25A0", "\u25A1", "\u25B2", "\u25B3", "\u25BC", "\u25BD", "\u25C6", "\u25C7",
      "\u25CF", "\u25CB", "\u25D0", "\u25D1", "\u25E6", "\u2B1B", "\u2B1C", "\u2B22",
      "\u25B6", "\u25B7", "\u25C0", "\u25C1", "\u25AA", "\u25AB", "\u2B24", "\u2B21",
    ],
  },
  {
    id: "signs", label: "Signs", icon: "catSigns",
    glyphs: [
      "\u2713", "\u2714", "\u2717", "\u2718", "\u2795", "\u2796", "\u00D7", "\u00F7",
      "\u00B1", "\u2260", "\u2248", "\u221E", "\u2211", "\u220F", "\u221A", "\u2206",
      "\u00A7", "\u00B6", "\u2020", "\u2021", "\u2022", "\u203B", "\u203C", "\u2049",
    ],
  },
  {
    id: "stars", label: "Stars", icon: "catStars",
    glyphs: [
      "\u2605", "\u2606", "\u272A", "\u272B", "\u272C", "\u2739", "\u273F", "\u2740",
      "\u2660", "\u2661", "\u2662", "\u2663", "\u2664", "\u2665", "\u2666", "\u2667",
      "\u266A", "\u266B", "\u2691", "\u2690", "\u2693", "\u2694", "\u2696", "\u2692",
    ],
  },
];

/** Every glyph the picker can arm, in picker order. */
export const ICON_GLYPHS: readonly string[] = [
  ...EMOJI_CATEGORIES.flatMap((c) => c.glyphs),
  ...OUTLINE_CATEGORIES.flatMap((c) => c.glyphs),
];

/**
 * The emoji the next `icon` drawing will carry.
 *
 * The rail arms a tool through one `(tool) => void` callback that the whole
 * page, the command palette and the keyboard layer share; widening it to
 * carry a payload for one tool would touch every caller. This is the payload,
 * written by the icon picker and read once by the canvas at the moment it
 * commits — a default so that arming `icon` from the palette, where no glyph
 * was chosen, still places something.
 */
let pendingIconGlyph = "😀";

export function armIconGlyph(glyph: string): void {
  if (glyph) pendingIconGlyph = glyph;
}

export function currentIconGlyph(): string {
  return pendingIconGlyph;
}

export const TOOL_POINTS: Record<DrawingTool, number> = {
  cursor: 0, arrowCursor: 0, eraser: 0,
  // Two anchors, because the gesture is a drag across a span of time. Nothing
  // is committed: `DrawingCanvas` reads the span and moves the viewport.
  zoom: 2,
  dot: 1, icon: 1,
  trend: 2, trendAngle: 2, infoline: 2, ray: 2, extended: 2, arrow: 2,
  hline: 1, hray: 1, vline: 1, crossline: 1,
  parallel: 3, disjointChannel: 3, pitchfork: 3,
  regression: 2, flatTopBottom: 2, schiffPitchfork: 3, modifiedSchiffPitchfork: 3, insidePitchfork: 3,
  fib: 2, fibext: 3,
  fibChannel: 3, fibTimeZone: 2, trendFibTime: 3, fibSpeedResistanceFan: 2, fibSpeedResistanceArcs: 2,
  fibCircles: 2, fibSpiral: 2, fibWedge: 3, pitchfan: 3,
  gannBox: 2, gannSquareFixed: 2, gannSquare: 2, gannFan: 2,
  xabcd: 5, cypher: 5, headAndShoulders: 5, abcdPattern: 4, trianglePattern: 3, threeDrives: 7,
  elliottImpulse: 6, elliottCorrection: 5, elliottTriangle: 5, elliottDoubleCombo: 7, elliottTripleCombo: 9,
  cyclicLines: 2, timeCycles: 2, sineLine: 2, positionForecast: 3, barsPattern: 2, sector: 3, rotatedRectangle: 3, table: 2,
  rect: 2, ellipse: 2, circle: 2, triangle: 3, path: 0, polyline: 0, brush: 0, highlighter: 0,
  arrowMarker: 1, arrowUp: 1, arrowDown: 1, arc: 3, curve: 3, doubleCurve: 4,
  text: 1, note: 1, priceNote: 1, pin: 1, comment: 1, callout: 1, pricelabel: 1, signpost: 1, flagMark: 1,
  ruler: 2, pricerange: 2, daterange: 2, datePriceRange: 2, long: 2, short: 2,
  // One anchor: the bar the accumulation starts from.
  avwap: 1,
  // Two: the range's edges. Only their TIMES are read — a volume profile
  // covers every price its bars traded at, so dragging one higher or lower
  // would suggest a vertical bound it does not have.
  vprange: 2,
  avprofile: 1,
};

/**
 * Tools that carry a caption, typed into the inline editor at the click
 * (M1 / F-01) — and re-opened there by a double-click.
 */
export const TEXT_TOOLS: ReadonlySet<DrawingTool> = new Set<DrawingTool>([
  "text", "note", "priceNote", "comment", "callout", "signpost", "flagMark",
]);

/**
 * The font sizes the reference offers for a drawing's text — the floating
 * toolbar's size widget and the settings dialog's Text tab use this one list.
 */
export const TEXT_SIZES: readonly number[] = [10, 11, 12, 14, 16, 20, 24, 28, 32, 40];

/** The size a NEW text drawing is placed at: the reference's `14`. */
export const NEW_TEXT_SIZE = 14;

/** Tools that are transient measurements — cleared when the tool is switched. */
export const EPHEMERAL_TOOLS: ReadonlySet<DrawingTool> = new Set<DrawingTool>(["ruler"]);

export const DEFAULT_STYLE: DrawingStyle = { color: "#4f8cff", width: 2 };

export const PALETTE = [
  "#4f8cff", "#2ebd85", "#f6465d", "#f0b90b", "#a855f7",
  "#dbdbdb", "#a8a8a8", "#22d3ee", "#fb923c",
];

/** Standard TradingView retracement levels. */
export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
/** Trend-based extension levels. */
export const FIB_EXT_LEVELS = [0, 0.618, 1, 1.618, 2.618, 4.236];

export const newId = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `d-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// ── R22-03: a freehand stroke is edited as an object, not point by point ───

/**
 * Tools whose stored points are a SAMPLED STROKE (one per pointer move while
 * the button is held), not vertices a user placed. A selected brush used to
 * wear one handle per sample — dozens of rings along a short curve — and each
 * of them dragged a single sample into a spike. Path and polyline keep a
 * handle per vertex: their points were placed one click at a time.
 */
export const STROKE_TOOLS: ReadonlySet<DrawingTool> = new Set<DrawingTool>(["brush", "highlighter"]);

/** Which of a drawing's points carry an edit handle while it is selected. */
export function drawingHandleIndices(drawing: Pick<Drawing, "tool" | "points">): number[] {
  const n = drawing.points.length;
  if (!STROKE_TOOLS.has(drawing.tool) || n <= 2) return drawing.points.map((_, i) => i);
  return [0, n - 1];
}

/**
 * A stroke reshaped by dragging one END to `to`, with the other end fixed.
 *
 * Every sample is kept (same count, same order) and moved by the same rule:
 * along an axis the stroke's two ends span widely, the stroke is stretched
 * about the fixed end; along an axis where the ends nearly coincide (an arc's
 * price, a vertical stroke's time) a stretch would amplify without bound, so
 * each sample is shifted by its share of the stroke instead — the fixed end
 * not at all, the dragged end all the way. Nothing is resampled or dropped.
 */
export function stretchStroke(points: readonly Anchor[], handle: number, to: Anchor): Anchor[] {
  const n = points.length;
  if (n < 2 || (handle !== 0 && handle !== n - 1)) {
    return points.map((a, i) => (i === handle ? { ...to } : { ...a }));
  }
  const fixed = points[handle === 0 ? n - 1 : 0]!;
  const from = points[handle]!;
  const axis = (key: "time" | "price"): ((value: number, index: number) => number) => {
    const values = points.map((a) => a[key]);
    const extent = Math.max(...values) - Math.min(...values);
    const span = from[key] - fixed[key];
    if (extent > 0 && Math.abs(span) >= extent * 0.5) {
      const k = (to[key] - fixed[key]) / span;
      return (value) => fixed[key] + (value - fixed[key]) * k;
    }
    const delta = to[key] - from[key];
    return (value, index) => value + delta * (handle === 0 ? (n - 1 - index) / (n - 1) : index / (n - 1));
  };
  const time = axis("time"), price = axis("price");
  return points.map((a, i) => (i === handle ? { ...to }
    : { time: Math.round(time(a.time, i)), price: price(a.price, i) }));
}

// ── geometry helpers (pixel space) ──────────────────────────────────────────

export interface Pt { x: number; y: number }

/** Shortest distance from p to the segment ab. */
export function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Distance to an infinite line through a and b (for extended lines). */
export function distToLine(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs(dy * (p.x - a.x) - dx * (p.y - a.y)) / len;
}

/** Distance to a ray starting at a, through b, extending forward only. */
export function distToRay(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Distance to a rectangle's outline (0 when inside a filled one). */
export function distToRect(p: Pt, a: Pt, b: Pt, filled: boolean): number {
  const x1 = Math.min(a.x, b.x), x2 = Math.max(a.x, b.x);
  const y1 = Math.min(a.y, b.y), y2 = Math.max(a.y, b.y);
  const inside = p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2;
  if (inside && filled) return 0;
  const corners: [Pt, Pt][] = [
    [{ x: x1, y: y1 }, { x: x2, y: y1 }],
    [{ x: x2, y: y1 }, { x: x2, y: y2 }],
    [{ x: x2, y: y2 }, { x: x1, y: y2 }],
    [{ x: x1, y: y2 }, { x: x1, y: y1 }],
  ];
  return Math.min(...corners.map(([s, e]) => distToSegment(p, s, e)));
}

/** Distance to an ellipse inscribed in the a–b bounding box. */
export function distToEllipse(p: Pt, a: Pt, b: Pt, filled: boolean): number {
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
  const rx = Math.abs(b.x - a.x) / 2, ry = Math.abs(b.y - a.y) / 2;
  if (rx < 1 || ry < 1) return Math.hypot(p.x - cx, p.y - cy);
  const norm = Math.hypot((p.x - cx) / rx, (p.y - cy) / ry);
  if (filled && norm <= 1) return 0;
  // Approximate: radial distance scaled back to pixels.
  return Math.abs(norm - 1) * Math.min(rx, ry);
}

// ── persistence (per symbol, like TradingView's per-instrument drawings) ────

const KEY = "srtrend.drawings.v2";

interface Store { [symbol: string]: Drawing[] }

/**
 * The whole store, or an empty one.
 *
 * ── Why the shape is checked and the CONTENTS are not ──────────────────────
 *
 * This was `JSON.parse(...) as Store` — an unchecked cast on a value that
 * comes from the user's own disk. `saveDrawings` then reads the result,
 * assigns one symbol's list into it and writes the whole thing back, so
 * anything that is not a plain object destroys every OTHER symbol's drawings:
 * a stored `null` throws on `delete store[key]`, and a stored `5` swallows the
 * assignment silently and writes `5` back over the lot. Neither needs a
 * malicious actor — a truncated write during a crash produces the first.
 *
 * What is deliberately NOT done here is filtering the drawings themselves.
 * `isValidDrawing` rejects any tool this build does not know, so filtering on
 * the way THROUGH `saveDrawings` would mean an older build permanently deletes
 * a drawing made by a newer one, simply by the user saving something else on
 * another symbol. Validation belongs where the drawings are RENDERED —
 * `loadDrawings` — where rejecting one costs a frame, not the drawing.
 */
function readStore(): Store {
  const raw = recallJson<unknown>(KEY, {});
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const store: Store = {};
  for (const [symbol, list] of Object.entries(raw as Record<string, unknown>)) {
    // A symbol whose value is not a list is dropped rather than carried
    // forward: nothing can read it, and keeping it would write it back.
    if (Array.isArray(list)) store[symbol] = list as Drawing[];
  }
  return store;
}

/**
 * Stored drawings are validated on the way in: a truncated or hand-edited
 * localStorage entry would otherwise reach the canvas renderer and throw on
 * every frame, taking the whole chart page down with it.
 */
function isValidDrawing(d: unknown): d is Drawing {
  if (!d || typeof d !== "object") return false;
  const x = d as Partial<Drawing>;
  return (
    typeof x.id === "string" &&
    typeof x.tool === "string" &&
    x.tool in TOOL_POINTS &&
    Array.isArray(x.points) &&
    x.points.length > 0 &&
    x.points.every((p) => p && Number.isFinite(p.time) && Number.isFinite(p.price)) &&
    !!x.style &&
    typeof x.style.color === "string" &&
    Number.isFinite(x.style.width) &&
    (x.visibleOn === undefined || (
      Array.isArray(x.visibleOn) && x.visibleOn.every((resolution) => isResolution(resolution))
    ))
  );
}

/**
 * The key one instrument's drawings are stored under.
 *
 * Canonical, because the SERVER is: it keys the same list by `(venue,
 * ticker)`, so `BTCUSDT`, `btcusdt` and `BINANCE:BTCUSDT` are one row there.
 * Keyed by the raw string here, they would be three localStorage entries and
 * three undo stacks feeding that one row, with the losing spelling silently
 * overwritten on the next adopt.
 *
 * Every caller today passes a bare upper-case ticker, so this changes nothing
 * now. It is here so that the day one does not, the two sides still agree.
 */
function drawingKey(symbol: string): string {
  return tryStoredSymbol(symbol) ?? symbol.trim().toUpperCase();
}

/**
 * The drawings in a list the canvas can render. Server lists (another device,
 * the REST API, an MCP client) reach the chart without passing `loadDrawings`,
 * so they are filtered here too: one drawing without a style used to throw in
 * the axis-tag pass and take the whole chart page down. The list itself is
 * stored unfiltered (see `readStore`): a newer build's drawing survives.
 */
export function renderableDrawings(list: readonly unknown[]): Drawing[] {
  return list.filter(isValidDrawing);
}

export function loadDrawings(symbol: string): Drawing[] {
  const all = readStore()[drawingKey(symbol)];
  return Array.isArray(all) ? all.filter(isValidDrawing) : [];
}

export function saveDrawings(symbol: string, drawings: Drawing[]): void {
  if (typeof window === "undefined") return;
  const store = readStore();
  const key = drawingKey(symbol);
  if (drawings.length === 0) delete store[key];
  else store[key] = drawings;
  // Quota, or a browser that refuses to store: the drawings stay in memory for
  // this session rather than taking the page down. See `lib/browserStorage`.
  rememberJson(KEY, store);
}

/* ── R6b-28: drawing style templates ──────────────────────────────────────── */

/**
 * The reference's drawing templates: `Save Drawing Template As…`, `Apply
 * Default Drawing Template`, then the saved ones — on the floating toolbar, on
 * the drawing menu's `Template ›` row and in the settings dialog's footer.
 *
 * A template is a STYLE, not a drawing: applying one to a trendline must not
 * move its anchors or change which timeframes it appears on. That is the whole
 * reason this stores `DrawingStyle` rather than `Drawing`.
 *
 * ── Per tool, as the reference keeps them ──────────────────────────────────
 *
 * W2A-03: templates were one global list, so a Fib retracement's template sat
 * in a trendline's menu offering a style tuned for something else entirely. A
 * template now carries the tool it was saved from and is offered only on that
 * tool. One written before this has no `tool`; it is offered everywhere, which
 * is what it always was, rather than silently vanishing.
 *
 * ── Content is not style ───────────────────────────────────────────────────
 *
 * `text` and `glyph` are what a drawing SAYS, not how it looks. A template
 * saved from a labelled trendline carried its label, and applying it
 * relabelled every line it touched. They are stripped when a template is
 * saved, and kept from the target when one is applied.
 *
 * ── Per device ─────────────────────────────────────────────────────────────
 *
 * In this browser's storage, as chart-settings and indicator templates are.
 * The server keeps drawings, not preferences about how to draw them.
 */
export const DRAWING_TEMPLATES_KEY = "tv.drawingTemplates.v1";

export interface DrawingTemplate {
  name: string;
  /** The tool it was saved from; absent on a template from before W2A-03. */
  tool?: DrawingTool;
  style: DrawingStyle;
}

/** A drawing's style without what it says — what a template may carry. */
export function templateStyle(style: DrawingStyle): DrawingStyle {
  const look: DrawingStyle = { ...style };
  delete look.text;
  delete look.glyph;
  return look;
}

/**
 * `current` restyled by `template`, keeping what `current` says.
 *
 * REPLACES rather than merges: a template saved from a solid, unfilled line
 * must make a dashed, filled one solid and unfilled, and a merge would leave
 * every key the template does not mention exactly where it was.
 */
export function applyDrawingTemplate(current: DrawingStyle, template: DrawingStyle): DrawingStyle {
  const next = templateStyle(template);
  if (current.text !== undefined) next.text = current.text;
  if (current.glyph !== undefined) next.glyph = current.glyph;
  return next;
}

/** What `Apply Default Drawing Template` restores: the style a new drawing starts with. */
export function defaultDrawingTemplate(): DrawingStyle {
  return { ...DEFAULT_STYLE };
}

/** The templates offered on a drawing of `tool`. */
export function templatesForTool(
  templates: readonly DrawingTemplate[], tool: DrawingTool,
): DrawingTemplate[] {
  return templates.filter((t) => t.tool === undefined || t.tool === tool);
}

export function loadDrawingTemplates(): DrawingTemplate[] {
  const raw = recallJson<unknown>(DRAWING_TEMPLATES_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is DrawingTemplate => {
    if (!item || typeof item !== "object") return false;
    const row = item as Partial<DrawingTemplate>;
    return typeof row.name === "string"
      && !!row.style && typeof row.style.color === "string"
      // A tool this build does not know would be a template no drawing can use.
      && (row.tool === undefined || (typeof row.tool === "string" && row.tool in TOOL_POINTS));
  });
}

/** One template is one NAME on one TOOL; a trendline's "Thin" is not a ray's. */
function sameTemplate(
  a: { name: string; tool?: DrawingTool }, b: { name: string; tool?: DrawingTool },
): boolean {
  return a.name === b.name && a.tool === b.tool;
}

/** Save `style` as `name` on `tool`, replacing that tool's template of the same name. */
export function saveDrawingTemplate(
  templates: readonly DrawingTemplate[], name: string, style: DrawingStyle, tool?: DrawingTool,
): DrawingTemplate[] {
  const entry: DrawingTemplate = tool === undefined
    ? { name, style: templateStyle(style) }
    : { name, tool, style: templateStyle(style) };
  const next = [...templates.filter((t) => !sameTemplate(t, entry)), entry]
    .sort((a, b) => a.name.localeCompare(b.name));
  rememberJson(DRAWING_TEMPLATES_KEY, next);
  return next;
}

/** Delete exactly `target` — its name on its tool — and no other tool's namesake. */
export function deleteDrawingTemplate(
  templates: readonly DrawingTemplate[], target: { name: string; tool?: DrawingTool },
): DrawingTemplate[] {
  const next = templates.filter((t) => !sameTemplate(t, target));
  rememberJson(DRAWING_TEMPLATES_KEY, next);
  return next;
}
