/**
 * The pattern library: what the two existing detectors can mark, in words a
 * reader can search, and the one set of rules for switching them on.
 *
 * ── What this is NOT ────────────────────────────────────────────────────────
 *
 * It is not a detector. Every mark on the chart still comes from the Screener
 * service (`screener/backend/app/indicators/candles.py` — 44 candlestick
 * patterns — and `classical.py` — 16 chart patterns) through the backend's
 * `/api/scanner/*` routes. This module holds only the NAMES, a one-line plain
 * description of each shape, and the search words people actually type
 * ("engulfing", "h&s", "double top"). `tests/patternLibrary.test.ts` reads both
 * Python catalogs and fails if an id or a name here drifts from them.
 *
 * ── Why the switches live here ──────────────────────────────────────────────
 *
 * The chart's right-click rows (`chart:toggle-candle-patterns`,
 * `chart:toggle-classical-patterns`), the docked "Patterns · N" / "Chart
 * patterns · N" panels, the Indicators dialog's Patterns tab and the command
 * palette all act on the SAME per-pane state (`usePaneCandleOverlays`,
 * `usePaneClassicalOverlays`): `enabled` plus `selectedIds`, where null means
 * the whole catalog and an empty list means none. The rules for turning one
 * pattern on or off are written once, below, so the four entry points cannot
 * disagree about what "on" means.
 */
import type { PatternDirection } from "./candleOverlay";
import type { ClassicalDirection, ClassicalFormation, ClassicalStatus } from "./classicalPatterns";
import { canonicalDisplayParts, displayVenue, legacyBinanceSpotTicker } from "./instrument";
import { isInterval, type Interval } from "./types";

export type PatternKind = "candles" | "classical";

export interface PatternEntry {
  kind: PatternKind;
  /** The detector's own stable id — the `selectedIds` key. */
  id: string;
  /** The detector's own display name. */
  name: string;
  direction: PatternDirection | ClassicalDirection;
  /** One plain sentence: what the candles looked like. Never a forecast. */
  description: string;
  /** Other words that should find it. */
  aliases: readonly string[];
}

type Row = readonly [id: string, name: string, direction: PatternEntry["direction"],
  description: string, aliases?: readonly string[]];

/*
 * Descriptions follow the detector's own rules (`_detect_at` in candles.py):
 * "downtrend"/"uptrend" there means the close is below/above its 50-bar
 * average, and a "long" or "small" body is measured against the last 14
 * bodies.
 */
const CANDLE_ROWS: readonly Row[] = [
  ["abandoned_baby_bearish", "Abandoned Baby - Bearish", "bear",
    "In an uptrend: a long up candle, a doji entirely above it, then a down candle entirely below the doji."],
  ["abandoned_baby_bullish", "Abandoned Baby - Bullish", "bull",
    "In a downtrend: a long down candle, a doji entirely below it, then an up candle entirely above the doji."],
  ["dark_cloud_cover_bearish", "Dark Cloud Cover - Bearish", "bear",
    "In an uptrend, after a long up candle, a down candle opens above its high and closes below its midpoint."],
  ["doji", "Doji", "none",
    "Open and close are almost equal, so the candle has almost no body."],
  ["doji_star_bearish", "Doji Star - Bearish", "bear",
    "In an uptrend, a doji gaps above a long up candle's body."],
  ["doji_star_bullish", "Doji Star - Bullish", "bull",
    "In a downtrend, a doji gaps below a long down candle's body."],
  ["downside_tasuki_gap_bearish", "Downside Tasuki Gap - Bearish", "bear",
    "Two down candles with a gap between them, then an up candle that closes inside the gap."],
  ["dragonfly_doji_bullish", "Dragonfly Doji - Bullish", "bull",
    "A doji with its open and close at the top and a long lower shadow."],
  ["engulfing_bearish", "Engulfing - Bearish", "bear",
    "In an uptrend, a long down candle whose body covers the previous small up candle's body.",
    ["bearish engulfing"]],
  ["engulfing_bullish", "Engulfing - Bullish", "bull",
    "In a downtrend, a long up candle whose body covers the previous small down candle's body.",
    ["bullish engulfing"]],
  ["evening_doji_star_bearish", "Evening Doji Star - Bearish", "bear",
    "In an uptrend: a long up candle, a doji gapping above it, then a long down candle closing below the first one's midpoint."],
  ["evening_star_bearish", "Evening Star - Bearish", "bear",
    "In an uptrend: a long up candle, a small candle gapping above it, then a long down candle closing below the first one's midpoint."],
  ["falling_three_methods_bearish", "Falling Three Methods - Bearish", "bear",
    "In a downtrend: a long down candle, three small up candles inside its range, then a down candle closing below the first."],
  ["falling_window_bearish", "Falling Window - Bearish", "bear",
    "A gap down: this candle's high is below the previous candle's low.", ["gap down"]],
  ["gravestone_doji_bearish", "Gravestone Doji - Bearish", "bear",
    "A doji with its open and close at the bottom and a long upper shadow."],
  ["hammer_bullish", "Hammer - Bullish", "bull",
    "In a downtrend, a small body near the top with a lower shadow at least twice the body."],
  ["hanging_man_bearish", "Hanging Man - Bearish", "bear",
    "In an uptrend, a small body near the top with a lower shadow at least twice the body."],
  ["harami_bearish", "Harami - Bearish", "bear",
    "In an uptrend, a small down candle sits inside the previous long up candle.", ["inside bar"]],
  ["harami_bullish", "Harami - Bullish", "bull",
    "In a downtrend, a small up candle sits inside the previous long down candle.", ["inside bar"]],
  ["harami_cross_bearish", "Harami Cross - Bearish", "bear",
    "In an uptrend, a doji sits inside the previous long up candle."],
  ["harami_cross_bullish", "Harami Cross - Bullish", "bull",
    "In a downtrend, a doji sits inside the previous long down candle."],
  ["inverted_hammer_bullish", "Inverted Hammer - Bullish", "bull",
    "In a downtrend, a small body near the bottom with an upper shadow at least twice the body."],
  ["kicking_bearish", "Kicking - Bearish", "bear",
    "An up candle with almost no shadows, then a down one that opens with a gap below it."],
  ["kicking_bullish", "Kicking - Bullish", "bull",
    "A down candle with almost no shadows, then an up one that opens with a gap above it."],
  ["long_lower_shadow_bullish", "Long Lower Shadow - Bullish", "bull",
    "A small body with a lower shadow at least twice as long as the body.", ["pin bar"]],
  ["long_upper_shadow_bearish", "Long Upper Shadow - Bearish", "bear",
    "A small body with an upper shadow at least twice as long as the body.", ["pin bar"]],
  ["marubozu_black_bearish", "Marubozu Black - Bearish", "bear",
    "A long down candle with almost no shadows."],
  ["marubozu_white_bullish", "Marubozu White - Bullish", "bull",
    "A long up candle with almost no shadows."],
  ["morning_doji_star_bullish", "Morning Doji Star - Bullish", "bull",
    "In a downtrend: a long down candle, a doji gapping below it, then a long up candle closing above the first one's midpoint."],
  ["morning_star_bullish", "Morning Star - Bullish", "bull",
    "In a downtrend: a long down candle, a small candle gapping below it, then a long up candle closing above the first one's midpoint."],
  ["on_neck_bearish", "On Neck - Bearish", "bear",
    "In a downtrend, after a long down candle, an up candle opens below its low and closes right at that low."],
  ["piercing_bullish", "Piercing - Bullish", "bull",
    "In a downtrend, after a long down candle, an up candle opens below its low and closes above its midpoint.",
    ["piercing line"]],
  ["rising_three_methods_bullish", "Rising Three Methods - Bullish", "bull",
    "In an uptrend: a long up candle, three small down candles inside its range, then an up candle closing above the first."],
  ["rising_window_bullish", "Rising Window - Bullish", "bull",
    "A gap up: this candle's low is above the previous candle's high.", ["gap up"]],
  ["shooting_star_bearish", "Shooting Star - Bearish", "bear",
    "In an uptrend, a small body near the bottom with an upper shadow at least twice the body."],
  ["spinning_top_black", "Spinning Top Black", "none",
    "A small down body with both shadows at least as long as the body."],
  ["spinning_top_white", "Spinning Top White", "none",
    "A small up body with both shadows at least as long as the body."],
  ["three_black_crows_bearish", "Three Black Crows - Bearish", "bear",
    "After a rise, three long down candles in a row, each opening inside the previous body and closing lower."],
  ["three_white_soldiers_bullish", "Three White Soldiers - Bullish", "bull",
    "After a decline, three long up candles in a row, each opening inside the previous body and closing higher."],
  ["tri_star_bearish", "Tri-Star - Bearish", "bear",
    "Three dojis in an uptrend, the middle one gapping above the other two."],
  ["tri_star_bullish", "Tri-Star - Bullish", "bull",
    "Three dojis in a downtrend, the middle one gapping below the other two."],
  ["tweezer_bottom_bullish", "Tweezer Bottom - Bullish", "bull",
    "In a downtrend, a long down candle then an up candle with almost the same low."],
  ["tweezer_top_bearish", "Tweezer Top - Bearish", "bear",
    "In an uptrend, a long up candle then a down candle with almost the same high."],
  ["upside_tasuki_gap_bullish", "Upside Tasuki Gap - Bullish", "bull",
    "Two up candles with a gap between them, then a down candle that closes inside the gap."],
];

/* Descriptions follow `classical.py`: pivots are confirmed 5 bars each side. */
const CHART_ROWS: readonly Row[] = [
  ["bullish_flag", "Bullish Flag", "bull",
    "A sharp rise, then a parallel channel drifting sideways or down against it."],
  ["bearish_flag", "Bearish Flag", "bear",
    "A sharp fall, then a parallel channel drifting sideways or up against it."],
  ["bullish_pennant", "Bullish Pennant", "bull",
    "A sharp rise, then a small triangle whose highs and lows converge."],
  ["bearish_pennant", "Bearish Pennant", "bear",
    "A sharp fall, then a small triangle whose highs and lows converge."],
  ["double_top", "Double Top", "bear",
    "Two highs at about the same price with a dip between them.", ["m pattern", "m top"]],
  ["double_bottom", "Double Bottom", "bull",
    "Two lows at about the same price with a rise between them.", ["w pattern", "w bottom"]],
  ["triple_top", "Triple Top", "bear",
    "Three highs at about the same price."],
  ["triple_bottom", "Triple Bottom", "bull",
    "Three lows at about the same price."],
  ["head_and_shoulders", "Head And Shoulders", "bear",
    "Three highs, the middle one highest, over a neckline drawn through the two lows between them.",
    ["h&s", "hs top"]],
  ["inverse_head_and_shoulders", "Inverse Head And Shoulders", "bull",
    "Three lows, the middle one lowest, under a neckline drawn through the two highs between them.",
    ["inverse h&s", "reverse head and shoulders", "hs bottom"]],
  ["rising_wedge", "Rising Wedge", "bear",
    "Highs and lows both rising and converging, the lows rising faster."],
  ["falling_wedge", "Falling Wedge", "bull",
    "Highs and lows both falling and converging, the highs falling faster."],
  ["triangle", "Triangle", "both",
    "Highs flat or falling and lows flat or rising, converging toward a point.", ["symmetrical", "ascending", "descending"]],
  ["rectangle", "Rectangle", "both",
    "Price moving sideways between level highs and level lows.", ["range", "channel", "box"]],
  ["cup_and_handle", "Cup and Handle", "bull",
    "A high, a dip, a recovery to about the same high, then a smaller pullback.", ["cup with handle"]],
  ["inverted_cup_and_handle", "Inverted Cup and Handle", "bear",
    "A low, a rise, a fall back to about the same low, then a smaller bounce."],
];

const entries = (kind: PatternKind, rows: readonly Row[]): readonly PatternEntry[] =>
  Object.freeze(rows.map(([id, name, direction, description, aliases = []]) => Object.freeze({
    kind, id, name, direction, description, aliases,
  })));

/** The 44 candlestick patterns `candles.py` detects, in its catalog order. */
export const CANDLESTICK_PATTERNS = entries("candles", CANDLE_ROWS);
/** The 16 chart patterns `classical.py` detects, in its catalog order. */
export const CHART_PATTERNS = entries("classical", CHART_ROWS);

const BY_ID: Record<PatternKind, Map<string, PatternEntry>> = {
  candles: new Map(CANDLESTICK_PATTERNS.map((p) => [p.id, p])),
  classical: new Map(CHART_PATTERNS.map((p) => [p.id, p])),
};

export function findPattern(kind: PatternKind, id: string): PatternEntry | null {
  return BY_ID[kind].get(id) ?? null;
}

/**
 * The list a view should show: the live catalog when the service answered —
 * its order and its names are the truth — with the descriptions merged in;
 * this module's own copy when it has not (so the names stay findable).
 */
export function patternEntries(
  kind: PatternKind,
  catalog: readonly { id: string; name: string; direction: string }[] | null | undefined,
): readonly PatternEntry[] {
  if (!catalog || catalog.length === 0) return kind === "candles" ? CANDLESTICK_PATTERNS : CHART_PATTERNS;
  return catalog.map((item) => {
    const known = BY_ID[kind].get(item.id);
    return {
      kind, id: item.id, name: item.name,
      direction: item.direction as PatternEntry["direction"],
      description: known?.description ?? "",
      aliases: known?.aliases ?? [],
    };
  });
}

/** Lowercase words; `&` reads as "and", punctuation as a space. */
function words(text: string): string[] {
  return text.toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter(Boolean);
}

const DIRECTION_WORDS: Record<PatternEntry["direction"], string> = {
  bull: "bullish", bear: "bearish", none: "neutral", both: "bullish bearish",
};

/**
 * The patterns a query finds, best first.
 *
 * Every word of the query must start a word of the name, of an alias, or of
 * the direction — so "bullish engulfing" finds "Engulfing - Bullish", "head
 * and shoulders" finds both head-and-shoulders shapes and "h&s" finds them too.
 * A name containing the whole query ranks above an alias or word-order hit.
 */
export function searchPatterns(list: readonly PatternEntry[], query: string): PatternEntry[] {
  const needle = words(query);
  if (needle.length === 0) return [];
  const phrase = needle.join(" ");
  const scored: { entry: PatternEntry; score: number; order: number }[] = [];
  list.forEach((entry, order) => {
    const hay = [
      ...words(entry.name), ...entry.aliases.flatMap(words), ...words(DIRECTION_WORDS[entry.direction]),
      ...words(entry.kind === "candles" ? "candlestick candle pattern" : "chart pattern"),
    ];
    if (!needle.every((w) => hay.some((h) => h.startsWith(w)))) return;
    const name = words(entry.name).join(" ");
    const score = name.startsWith(phrase) ? 3 : name.includes(phrase) ? 2
      : entry.aliases.some((a) => words(a).join(" ").includes(phrase)) ? 1 : 0;
    scored.push({ entry, score, order });
  });
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).map((s) => s.entry);
}

/* ── Where patterns can run ─────────────────────────────────────────────── */

/**
 * R20-01 (owner, 2026-12-18): the detectors are venue-neutral over valid OHLC
 * time bars, so patterns run on every chart type whose bars they can read —
 * crypto spot and perpetuals on any venue, stocks, ETFs, FX and metals. They
 * used to be refused outside Binance/Coinbase/Kraken spot ("this chart is on
 * Nasdaq").
 *
 * The one real difference is continuity. Crypto spot and perpetual bars form
 * one 24x7 grid, and a missing bar there is a data hole the service refuses.
 * Session markets have nights, weekends and holidays: their bars are
 * analyzed in charted order, nothing is filled in, and the service reports how
 * many session gaps the window spans. Must equal PATTERN_MARKET_TYPES in
 * backend/src/api/routes/scanner.ts and screener/backend/app/api.py.
 */
export const PATTERN_MARKET_TYPES: readonly string[] = ["spot", "perpetual", "stock", "etf", "fx_pair", "commodity"];

/**
 * What the pattern detectors are told this chart is: `VENUE:PAIR` for a
 * canonical spot instrument (the bare pair for Binance Spot and a legacy
 * Binance ticker, as before), `VENUE:SYMBOL:type` for any other compatible
 * type, or null when patterns cannot run on it. The venue and type travel with
 * the bars, so Coinbase bars are never analyzed as Binance and a perpetual is
 * never cached as its spot pair.
 */
export function patternSource(symbol: string): string | null {
  const parts = canonicalDisplayParts(symbol);
  if (parts) {
    if (!PATTERN_MARKET_TYPES.includes(parts.type)) return null;
    if (parts.type === "spot") {
      const pair = `${parts.base}${parts.quote}`;
      return parts.venue === "BINANCE" ? pair : `${parts.venue}:${pair}`;
    }
    const name = parts.type === "stock" || parts.type === "etf" ? parts.base : `${parts.base}${parts.quote}`;
    return `${parts.venue}:${name}:${parts.type}`;
  }
  return legacyBinanceSpotTicker(symbol);
}

/**
 * Why patterns cannot be shown on this chart, or null when they can.
 *
 * Both reasons are the ones `ChartPane` already enforces: analysis runs only
 * for a compatible instrument type (`patternSource`) and never during a Replay.
 */
/**
 * R20-01 review: what bars a session market's analysis actually read. Stocks,
 * ETFs, FX and metals have breaks between bars (closures, or hours with no
 * trades); the detectors read the bars in order across them, as a chart does.
 * Says so instead of leaving a gap count only in the API response.
 */
export function patternBarsNote(source: { bars?: "contiguous" | "session"; session_gaps?: number } | undefined): string | null {
  if (source?.bars !== "session") return null;
  const gaps = source.session_gaps ?? 0;
  if (gaps === 0) return "Session market: these bars have no breaks.";
  return `Session market: ${gaps.toLocaleString()} ${gaps === 1 ? "break" : "breaks"} between bars `
    + "(market closures, or hours with no trades). Patterns read the bars in order across them.";
}

export function patternBlockReason(symbol: string, replayActive: boolean): string | null {
  if (patternSource(symbol) === null) {
    const parts = canonicalDisplayParts(symbol);
    if (parts && (parts.type === "index" || parts.type === "future" || parts.type === "continuous_future")) {
      return `Patterns are not yet available on ${parts.type === "index" ? "index" : "futures"} charts. They run on crypto, stock, ETF, FX and metals charts.`;
    }
    return "Patterns are not available on this chart. They run on crypto, stock, ETF, FX and metals charts.";
  }
  if (replayActive) return "Patterns are not shown during Bar Replay.";
  return null;
}

/* ── The one set of switching rules ─────────────────────────────────────── */

/** The part of a pane's overlay state every entry point switches. */
export interface PatternSwitchState {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  /** Null is the whole catalog; an empty list is none. */
  selectedIds: readonly string[] | null;
  setSelectedIds: (next: readonly string[] | null) => void;
}

/** The candlestick state also filters by direction. */
export interface CandleSwitchState extends PatternSwitchState {
  direction: "both" | "bull" | "bear";
  setDirection: (next: "both" | "bull" | "bear") => void;
}

export function isPatternOn(state: PatternSwitchState | null | undefined, id: string): boolean {
  if (!state?.enabled) return false;
  return state.selectedIds === null || state.selectedIds.includes(id);
}

/** "Show all" is on exactly when the overlay shows the whole catalog. */
export function isGroupOn(state: PatternSwitchState | null | undefined): boolean {
  return state?.enabled === true && state.selectedIds === null;
}

export function setGroupOn(state: PatternSwitchState, on: boolean): void {
  if (on) { state.setSelectedIds(null); state.setEnabled(true); }
  else state.setEnabled(false);
}

/**
 * Turn one pattern on or off.
 *
 * On, from off: the overlay switches on showing ONLY that pattern — asking for
 * "Bullish engulfing" and getting all 44 would be a surprise. On, while others
 * are shown: it joins them. Off: it leaves the selection; when it was the last
 * one, the overlay switches off and the selection resets to "all", which is
 * what the right-click row has always switched on.
 */
export function setPatternOn(
  state: PatternSwitchState, allIds: readonly string[], id: string, on: boolean,
): void {
  if (on) {
    if (!state.enabled) state.setSelectedIds([id]);
    else if (state.selectedIds !== null && !state.selectedIds.includes(id)) {
      state.setSelectedIds([...state.selectedIds, id]);
    }
    state.setEnabled(true);
    return;
  }
  if (!state.enabled) return;
  const base = state.selectedIds ?? allIds;
  const next = base.filter((item) => item !== id);
  if (next.length === 0) { state.setEnabled(false); state.setSelectedIds(null); }
  else state.setSelectedIds(next);
}

/**
 * The candlestick version: a pattern switched on is also let through the
 * panel's direction filter, or the switch would be on and the chart empty.
 */
export function setCandlePatternOn(
  state: CandleSwitchState, allIds: readonly string[], entry: PatternEntry, on: boolean,
): void {
  setPatternOn(state, allIds, entry.id, on);
  if (on && state.direction !== "both" && state.direction !== entry.direction) {
    state.setDirection("both");
  }
}

/* ── Plain words for the classical lifecycle ────────────────────────────── */

export const CLASSICAL_STATUS_LABEL: Record<"all" | ClassicalStatus | ClassicalFormation, string> = {
  all: "every status",
  formed: "confirmed shapes",
  emerging: "forming shapes",
  awaiting: "confirmed shapes still awaiting their target",
  reached: "shapes whose target was reached",
  failed: "shapes that failed",
  indefinable: "shapes where target and failure fell on the same bar",
};

/* ── Screener → chart ───────────────────────────────────────────────────── */

const PATTERN_ID = /^[a-z0-9_]{1,64}$/;
// The classical detector hashes the pattern id and exact anchor open times.
const OCCURRENCE_ID = /^[a-f0-9]{20}$/;

const validOpenTime = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const parseOpenTime = (value: string | null): number | null =>
  value && /^\d+$/.test(value) && validOpenTime(Number(value)) ? Number(value) : null;

/**
 * The extra query a Screener link adds to the plain `/chart?source=scanner&
 * symbol=…` prefill: the timeframe the Screener computed on, and — for a
 * pattern row — which overlay to switch on, the exact occurrence, and the
 * snapshot's last input bar so a later chart load scans the same moment.
 * Only stored chart intervals are carried; a `3d` or
 * `1w` Screener timeframe has no identical chart resolution, so neither the
 * timeframe nor a pattern on it is carried (a mark on another timeframe would
 * be a different claim).
 */
export function patternChartQuery(input: {
  timeframe: string | null | undefined;
  kind?: PatternKind;
  patternId?: string | null;
  at?: number | null;
  occurrenceId?: string | null;
  through?: number | null;
}): string {
  if (!input.timeframe || !isInterval(input.timeframe)) return "";
  let query = `&interval=${encodeURIComponent(input.timeframe)}`;
  if (input.kind) {
    if (!input.patternId || !findPattern(input.kind, input.patternId) || !validOpenTime(input.at)) return "";
    query += `&patterns=${input.kind}&pattern=${encodeURIComponent(input.patternId)}&at=${input.at}`;
    if (input.kind === "classical") {
      if (!input.occurrenceId || !OCCURRENCE_ID.test(input.occurrenceId)) return "";
      query += `&occurrence=${input.occurrenceId}`;
    }
    if (validOpenTime(input.through) && input.through >= input.at) query += `&through=${input.through}`;
  }
  return query;
}

export interface PatternChartLink {
  interval: Interval;
  kind: PatternKind | null;
  patternId: string | null;
  /** The marked bar's open time in ms, for the chart's existing "Go to". */
  at: number | null;
  occurrenceId: string | null;
  /** Screener detector input end (open time in ms), not the occurrence bar. */
  through: number | null;
}

export type PatternOccurrenceTarget = Omit<PatternChartLink, "kind" | "patternId" | "at"> & {
  kind: PatternKind;
  patternId: string;
  at: number;
};

/** Don't select a classical lookalike by type or event time on older links. */
export function hasPatternOccurrence(link: PatternChartLink): link is PatternOccurrenceTarget {
  return link.patternId !== null && link.at !== null
    && (link.kind === "candles" || (link.kind === "classical" && link.occurrenceId !== null));
}

/** Read what `patternChartQuery` wrote. Anything malformed is ignored. */
export function parsePatternChartLink(search: string): PatternChartLink | null {
  const params = new URLSearchParams(search);
  if (params.get("source") !== "scanner") return null;
  const interval = params.get("interval");
  if (!isInterval(interval)) return null;
  const rawKind = params.get("patterns");
  const kind = rawKind === "candles" || rawKind === "classical" ? rawKind : null;
  const rawId = params.get("pattern");
  const patternId = kind && rawId && PATTERN_ID.test(rawId) && findPattern(kind, rawId) ? rawId : null;
  const at = patternId ? parseOpenTime(params.get("at")) : null;
  const rawOccurrence = params.get("occurrence");
  const occurrenceId = at !== null && kind === "classical" && rawOccurrence && OCCURRENCE_ID.test(rawOccurrence)
    ? rawOccurrence : null;
  const rawThrough = parseOpenTime(params.get("through"));
  const through = at !== null && rawThrough !== null && rawThrough >= at ? rawThrough : null;
  return { interval, kind, patternId, at, occurrenceId, through };
}

/* ── "Manage in Indicators" ─────────────────────────────────────────────── */

/**
 * The docked panels' "Manage in Indicators" link. The panels are rendered by
 * the pane and the dialog by the page, so the link raises one window event —
 * the same shape `trading-scene-theme` already uses — and the page opens the
 * dialog on its Patterns tab.
 */
export const OPEN_PATTERN_MANAGER_EVENT = "trading-scene-open-patterns";

export function requestPatternManager(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new window.Event(OPEN_PATTERN_MANAGER_EVENT));
}
