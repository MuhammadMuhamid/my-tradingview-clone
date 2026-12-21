"use client";
import { AxisTickClearancePrimitive } from "@/lib/axisTickClearance";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  calendarPeriod, isCalendarResolution, partialCalendarBarNote, parseResolution, resolutionMs, UTC_CALENDAR, type Resolution,
} from "@/lib/resolution";
import {
  BarCountdownPrimitive, barCloseCountdownMs, countdownShown, countdownText,
} from "@/lib/barCountdown";
import { PointFigurePrimitive } from "@/lib/pointFigurePrimitive";
import { VolumeCandlePrimitive } from "@/lib/volumeCandlePrimitive";
import { PriceTicksPrimitive } from "@/lib/priceAxisTicks";
import {
  VOLUME_INSTANCE_ID, opaqueOf, rgbaOf, volumeLegendNote, volumeLegendTitle, volumeSma,
} from "@/lib/volumeIndicator";
import type { PointFigureColumn } from "@/lib/chartTransforms";
import {
  createChart, IChartApi, ISeriesApi, Logical, Time, UTCTimestamp,
  SeriesMarker, MouseEventParams, ColorType, LineStyle, LineType, PriceScaleMode,
  CrosshairMode, type IPriceLine,
  type AreaData, type BarData, type CandlestickData, type HistogramData,
  type LineData, type WhitespaceData,
} from "lightweight-charts";
import { INTERVAL_MS, type Candle, type Trade } from "@/lib/types";
import { rangeChanged, snapToBarIndexBy } from "@/lib/paneSync";
import { marketFeed, WS_SILENCE_TIMEOUT_MS, type FeedState, type KlineTick } from "@/lib/marketFeed";
import { describeStreamState } from "@/lib/marketStream";
import {
  canonicalizeLegacySpotSymbol, displayDescription, displayName, displayTicker, markAsset,
  isCanonicalInstrumentId,
  marketOpen, volumeIsTickCount,
} from "@/lib/instrument";
import { useChartQuote } from "@/lib/useChartQuote";
import { QUOTE_STALE_MS, quoteRoute, quoteSupported } from "@/lib/chartQuote";
import { BidAskReadout, ChartTradeButtons, type ChartMarketContext } from "@/components/tv/ChartQuoteTrade";
import { AssetMark } from "@/components/tv/AssetMark";
import { useWatchlistTickers } from "@/lib/useWatchlistTickers";
import { datasetKey as datasetKeyOf, LiveTickGate, type DatasetIdentity } from "@/lib/liveDataset";
import {
  baseChartOptions, CHART_SERIES, CHART_CAUTION, CHART_DOWN, CHART_UP, chartGridColor, chartMuted,
  nearBlackCanvas, graphiteCanvas, chartGridLineStyle, baselineColors, areaFill,
  PRICE_AXIS_WIDTH, priceAxisWidthFor, chartInkMuted, CHART_FONT,
  chartWatermarkColor, subscribeChartTheme,
} from "@/lib/chartTheme";
import {
  createDisposalGuard, useChartMeasuring, useDetachChartObserver,
} from "@/lib/chartLifecycle";
import { autoPriceDigits, fmtPrice, fmtPriceAt, fmtPriceDelta } from "@/lib/format";
import { autoAxisDigits } from "@/lib/priceTick";
import { percentChange, previousDayClose } from "@/lib/changeMetric";
import { DrawingCanvas } from "@/components/tv/DrawingCanvas";
import type { MagnetMode } from "@/components/tv/DrawingToolbar";
import { PineDrawingLayer, PineTables } from "@/components/tv/PineDrawingLayer";
import { IndicatorLegend } from "@/components/tv/IndicatorLegend";
import type { LegendStudyAlert } from "@/lib/menuPayloads";
import { IndicatorPane, type PaneAction } from "@/components/tv/IndicatorPane";
import { PineVisualLayer } from "@/components/tv/PineVisualLayer";
import { VolumeProfileLayer } from "@/components/tv/VolumeProfileLayer";
import { FootprintLayer } from "@/components/tv/FootprintLayer";
import type { PineDrawings } from "@/lib/api";
import type { Drawing, DrawingTool } from "@/lib/drawings";
import {
  canUpdateTail, groupChartOverlays, planColoredCandleMutation, planOhlcMutation,
  planSeriesMutation,
  overlayFailure, type OverlayFailure,
  type ChartBarColor, type ChartDecoration, type ChartOverlay, type ChartPoint,
  type ChartProfileDecoration,
} from "@/lib/chartSeries";
import {
  chartTransform, isSyntheticTimeBase, legendSource, mainSeriesDatum, renderKind, transformParams,
  syntheticDisclosure, timeAnchoredVisualsTruthful,
  RENKO_ALIGNMENT_NOTE, SYNTHETIC_DISCLOSURE_HINT,
  type ChartRenderKind, type ChartType, type LegendSource, type MainSeriesDatum,
  type OhlcBar,
} from "@/lib/chartType";
import { hasLineMarkers, isVolumeCandle } from "@/lib/chartType";
import {
  canonicalOpenTime, isRenkoBrick, isPointFigureColumn, transformAll, transformStep,
  type TransformCursor, type TransformKind, type TransformParams,
} from "@/lib/chartTransforms";
import { rangeBarsAsOhlc, rangeBarSize, footprintBarsAsOhlc, footprintCoveredTimes, type AggregateTrade } from "@/lib/tradeChartTransforms";

/*
 * The body a footprint cell is read OVER.
 *
 * A cell is the direction colour at 0.62 alpha, so a solid candle underneath
 * muddies the pair of numerals the whole presentation exists to show. A
 * neutral ghost keeps the bar's geometry — and its wick, which reaches past
 * the traded levels — without competing with the cells. Neutral rather than a
 * theme token on purpose: it must not read as a direction on either theme.
 */
const FOOTPRINT_GHOST = "rgba(128,128,128,0.32)";

/**
 * Range's time axis is an ORDERING, and the dates on it are not market time.
 *
 * A range bar completes on a price crossing, so several can complete inside one
 * second — and the series key must be a distinct integer second for each, which
 * means the axis runs ahead of the clock whenever bars complete faster than one
 * per second. On a dense tape that is hours, printed as real dates.
 *
 * `syntheticDisclosure` is deliberately null for Range and should stay null:
 * that chip is about a synthetic PRICE, and every price on a range chart is a
 * real traded price. This is a different claim about a different axis, so it
 * gets its own sentence rather than overloading one that means something else.
 */
const RANGE_AXIS_HINT =
  "A range bar completes on a price move, not on a clock, so the time axis orders the bars "
  + "rather than dating them — several bars can complete in the same second, and the axis runs "
  + "ahead of market time when they do. Each bar's real time is on the crosshair.";

/**
 * The same caveat, for every chart type whose bars are not dated by a clock.
 *
 * Renko, Line break, Kagi and Point & figure all declare `timeBase:
 * "synthetic"` and all print a month/day axis, but only Range said so. A Renko
 * axis reading `Aug · Oct · Nov · Dec · 2026 · Thu 5` is a date label on a bar
 * that no date produced, and the reader has no way to know that from the
 * chart. `isSyntheticTimeBase` already knows which types these are.
 */
const SYNTHETIC_AXIS_HINT: Partial<Record<ChartType, string>> = {
  range: RANGE_AXIS_HINT,
  renko: "A Renko brick completes on a price move of one box, not on a clock, so the time axis "
    + "orders the bricks rather than dating them. Each brick's real time is on the crosshair.",
  lineBreak: "A line-break block completes when price passes the previous blocks, not on a clock, "
    + "so the time axis orders the blocks rather than dating them. Each block's real time is on "
    + "the crosshair.",
  kagi: "A Kagi line turns on a reversal, not on a clock, so the time axis orders the turns "
    + "rather than dating them. Each turn's real time is on the crosshair.",
  pointAndFigure: "A Point & figure column completes on a reversal, not on a clock, so the time "
    + "axis orders the columns rather than dating them. Each column's real time is on the "
    + "crosshair.",
};

/**
 * One axis chip (`A`, `L`, `%`): 20 wide × 22 tall on the control border, the
 * letter at weight 400 — Premium's chips, measured (F-11); ours were 20×20 at
 * 600, so the foot of the axis read heavier than anything around it. The ON
 * paint is declared by `aria-pressed` and drawn by `[data-axis-chip]` in
 * globals.css, never swapped in here.
 */
const AXIS_CHIP = "flex h-[22px] w-5 items-center justify-center rounded border border-control-border text-[12px] font-normal leading-none text-ink hover:bg-state-hover";

/** Said once, in full, where a reader can reach it from the chip. */
const FOOTPRINT_COVERAGE_HINT = "Bid/ask cells are drawn only from the public execution tape, which the provider serves for a recent window. The remaining bars are shown as ordinary exchange OHLC; no order flow is inferred for them.";
import {
  axisPlusButtonOffset, changedScaleOptions, DEFAULT_PRICE_SCALE, pointerOnPriceAxis, PRICE_SCALE_RECONCILE_EVENT, priceScaleLabel,
  priceScaleModeLabel, resetPriceScale,
  scaleShowsPrices, setPriceScaleAuto, togglePercentScale, togglePriceScaleAuto,
  togglePriceScaleMode, type PriceScaleState,
} from "@/lib/priceScale";
import {
  DEFAULT_CHART_SETTINGS, resolveBackgroundGradient, scaleMarginsFor, VOLUME_MA, type ChartSettings,
} from "@/lib/chartSettings";
import {
  loadedWindow, rangeShortcutChoices, resolveRangeShortcut, sameViewport,
  rangeInterval, rangeBarsNeeded, rangeShortfall, rangeShortcut,
  type LoadedWindow, type RangeShortcutId,
} from "@/lib/rangeShortcuts";
import { SEPARATOR } from "@/components/tv/toolbarChrome";
import {
  canMovePane, COLLAPSED_PANE_HEIGHT, EMPTY_PANE_LAYOUT, isPaneCollapsed,
  isPaneMaximized, movePane, orderedPanes, paneHeight, reconcilePaneLayout,
  setPaneHeight, togglePaneCollapsed, togglePaneMaximized,
  sameSavedPaneLayout, savedPaneLayout,
  type PaneLayoutState, type SavedPaneLayout,
} from "@/lib/indicatorPaneLayout";
import type { PaneViewport } from "@/lib/workspace";
import {
  axisShowsSeconds, axisTickFormatter, tickMarkCharacterBudget, chartTimeZoneLabel, crosshairTimeFormatter, fmtChartBarTime, fmtChartClock,
} from "@/lib/chartClock";

/** A resolution's bar length for the crosshair label, or undefined if unknown. */
function crosshairIntervalMs(interval: Resolution): number | undefined {
  try { return resolutionMs(interval); } catch { return undefined; }
}

export type { ChartOverlay, OverlayFailure } from "@/lib/chartSeries";

/** How long after a press, move or wheel a study pane still counts as being moved by a person. */
const PANE_GESTURE_GRACE_MS = 1_000;
/** A synthetic-time chart opens on its newest bars, not on all of them (B-22). */
const RECENT_SYNTHETIC_BARS = 150;
const SYNTHETIC_RIGHT_MARGIN = 3;
/** A restored window is never narrower than this many bars. */
const MIN_FRAMED_BARS = 10;
/** The window is reported this long after the reader stops moving it. */
const VIEWPORT_REPORT_DELAY_MS = 600;
/** A study-stack arrangement is reported this long after it last changed. */
const STUDY_LAYOUT_REPORT_DELAY_MS = 300;

/**
 * One instrument however it is spelled: a pane restored from storage carries
 * the canonical id where the session that saved its window may have held the
 * legacy ticker, and the two must not read as a change of instrument.
 */
function sameDatasetSymbol(a: string, b: string): boolean {
  const norm = (s: string): string => canonicalizeLegacySpotSymbol(s) ?? s.trim().toUpperCase();
  return norm(a) === norm(b);
}

/** What the time scale is showing, in the terms a `PaneViewport` keeps. */
interface ViewportReading {
  bars: number;
  rightOffset: number;
  toTime: number;
  toFraction?: number;
}

/**
 * The legend readout for whatever bar the crosshair is on.
 *
 * ── What `kind` decides ────────────────────────────────────────────────────
 *
 * The legend used to print the canonical candle whatever the chart drew, which
 * was wrong in two different ways at once. On Heikin Ashi the four numbers
 * labelled O/H/L/C did not describe the body under the pointer — they
 * described a bar that is not on screen. On sparse transforms they described
 * a time candle on a chart that has no time candles at all.
 *
 * So the readout says which bars it is reading, and the renderer says so on
 * screen too. `canonical` is the only kind whose numbers are exchange prices;
 * the synthetic kinds are display values and are labelled as such wherever they are
 * shown. NOTHING downstream of this component reads a `LegendBar`.
 */
interface LegendBar {
  kind: LegendSource;
  open: number;
  high: number;
  low: number;
  close: number;
  /**
   * Exchange traded volume for the canonical bar, or null when there is no
   * honest figure — a Renko brick is not a bar and has no volume of its own.
   * Heikin Ashi keeps the canonical figure: the transform reshapes price and
   * says nothing whatever about size.
   */
  volume: number | null;
  /** change vs the previous drawn bar's close (falls back to this bar's open) */
  chg: number;
  chgPct: number;
  /** Present only for `renkoBrick`: what the brick itself is. */
  brick?: { direction: 1 | -1; size: number; sourceOpenTime: number };
  /**
   * A finished calendar bar built from fewer daily bars than its period has
   * trading days ("Built from 3 of 5 trading days"; review F1), or absent.
   */
  partial?: string;
}

/**
 * The states the live feed can be in. `stale` and `unknown` exist so the chart
 * never presents a frozen price as current — which is precisely what FE-09
 * described.
 */
export type ChartFeedState = FeedState["status"];

const IDLE_FEED: FeedState = { status: "idle", origin: null, attempt: 0, everLive: false, refused: [] };

/**
 * Silence after which an open socket is treated as dead and rebuilt.
 *
 * The socket itself — and the reconnect ladder and watchdog that enforce this
 * — moved to `lib/marketFeed`, so sixteen panes on one instrument share one
 * connection instead of opening sixteen. Re-exported here because callers and
 * tests have always read this constant from the chart.
 */
export { WS_SILENCE_TIMEOUT_MS };

/** A horizontal level drawn across the chart (live stop / target / entry). */
export interface ChartPriceLine {
  id?: string;
  price: number;
  color: string;
  title: string;
  dashed?: boolean;
  /**
   * What KIND of level this is, so the two settings that hide levels can hide
   * the right ones (R6 T-1 / A-1).
   *
   * `Positions and orders` on the Trading tab and `Alert lines` on the Alerts
   * tab are two rows in two tabs, and both used to be one switch —
   * `showTrading` emptied the whole `priceLines` array, so turning off the
   * position lines also took away every armed alert level. Omitted means
   * `trading`, because every producer that predates this is one.
   */
  kind?: "trading" | "alert";
  /**
   * Unrealised profit and loss on this level, already formatted, or absent
   * when the contract behind it does not prove one (R6 T-2).
   *
   * Only the explicit `ManualPosition` snapshot carries a P&L; the deployment
   * and paper position contracts carry a price and a quantity and nothing
   * else. So this is present on a manual position's line and absent on the
   * others, and the `Profit and loss value` switch appends it where it exists
   * rather than printing a zero where it does not.
   */
  pnl?: string;
}

/** A bar marker plotted by a script (plotshape / plotchar). */
export interface ChartMarker {
  id?: string;
  /** bar open time in seconds */
  time: number;
  position: "aboveBar" | "belowBar";
  color: string;
  text: string;
  shape: "arrowUp" | "arrowDown" | "circle" | "square";
  category?: "alert" | "event";
}

export type OverlaySeriesEntry =
  | { kind: "Line"; api: ISeriesApi<"Line">; data: ChartPoint[] }
  | { kind: "Histogram"; api: ISeriesApi<"Histogram">; data: ChartPoint[] }
  | { kind: "Area"; api: ISeriesApi<"Area">; data: ChartPoint[] }
  | { kind: "Candlestick"; api: ISeriesApi<"Candlestick">; data: ChartPoint[] }
  | { kind: "Bar"; api: ISeriesApi<"Bar">; data: ChartPoint[] };

/**
 * Opening height for each indicator pane, given how many there are.
 *
 * The stack is capped at a share of the chart column, and a fixed per-pane
 * height meant a third oscillator overflowed that cap and was drawn cut in
 * half. Shrinking as panes are added keeps the common cases whole; the user's
 * own resize always wins over this.
 *
 * These were 160/144/124/106 against a 56% cap, which on a 1000px workspace
 * with an overlay study, an oscillator and MACD left the price chart 44% —
 * measured at 230px, shorter than the two oscillators under it put together.
 * The candles are the subject of this screen; the studies annotate them. The
 * cap is now 38% and the panes open smaller, so price keeps the majority of
 * the column in every case a user actually reaches.
 */
function defaultPaneHeight(paneCount: number): number {
  if (paneCount <= 1) return 132;
  if (paneCount === 2) return 118;
  if (paneCount === 3) return 104;
  return 94;
}

/**
 * This product's scale modes, in the library's own enum.
 *
 * A record rather than a chain of ternaries so the compiler requires an entry
 * for every mode: a fifth mode added to `lib/priceScale` fails the build here
 * rather than silently falling through to a linear axis at runtime.
 */
const LIBRARY_SCALE_MODE: Record<PriceScaleState["mode"], PriceScaleMode> = {
  normal: PriceScaleMode.Normal,
  logarithmic: PriceScaleMode.Logarithmic,
  percentage: PriceScaleMode.Percentage,
  indexedTo100: PriceScaleMode.IndexedTo100,
};

function overlaySeriesKind(overlay: ChartOverlay): OverlaySeriesEntry["kind"] {
  if (overlay.style === "histogram" || overlay.style === "columns") return "Histogram";
  if (overlay.style === "area") return "Area";
  if (overlay.style === "candles") return "Candlestick";
  if (overlay.style === "bars") return "Bar";
  return "Line";
}

function visiblePoint(point: ChartPoint): boolean {
  return point.value !== null && Number.isFinite(point.value) && point.color !== null;
}

function alphaColor(color: string, alpha: string): string {
  return /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color)
    ? `${color.slice(0, 7)}${alpha}` : color;
}

function lineDatum(point: ChartPoint): LineData<Time> | WhitespaceData<Time> {
  return visiblePoint(point)
    ? { time: point.time as UTCTimestamp, value: point.value!, ...(point.color ? { color: point.color } : {}) }
    : { time: point.time as UTCTimestamp };
}

function histogramDatum(point: ChartPoint): HistogramData<Time> | WhitespaceData<Time> {
  return visiblePoint(point)
    ? { time: point.time as UTCTimestamp, value: point.value!, ...(point.color ? { color: point.color } : {}) }
    : { time: point.time as UTCTimestamp };
}

function areaDatum(point: ChartPoint): AreaData<Time> | WhitespaceData<Time> {
  return visiblePoint(point)
    ? {
        time: point.time as UTCTimestamp, value: point.value!,
        ...(point.color ? {
          lineColor: point.color,
          topColor: alphaColor(point.color, "55"),
          bottomColor: alphaColor(point.color, "08"),
        } : {}),
      }
    : { time: point.time as UTCTimestamp };
}

function customCandleDatum(point: ChartPoint): CandlestickData<Time> | WhitespaceData<Time> {
  return visiblePoint(point) && [point.open, point.high, point.low, point.close].every(Number.isFinite)
    ? {
        time: point.time as UTCTimestamp,
        open: point.open!, high: point.high!, low: point.low!, close: point.close!,
        ...(point.color ? { color: point.color } : {}),
        ...(point.wickColor ? { wickColor: point.wickColor } : {}),
        ...(point.borderColor ? { borderColor: point.borderColor } : {}),
      }
    : { time: point.time as UTCTimestamp };
}

/**
 * The main price series, in whichever presentation is selected.
 *
 * lightweight-charts types `setData`/`update` per series kind, so the two
 * helpers below are the single place the datum shape is reconciled with the
 * series that receives it. Everything else — markers, price lines, the
 * crosshair, the drawing layers — uses only methods every series kind shares.
 *
 * They switch on the RENDER kind rather than the chart type, because Heikin
 * Ashi and Renko are both drawn by a candlestick series; what differs about
 * them is the bars they are handed, not the series that receives them.
 */
export type MainSeriesApi =
  | ISeriesApi<"Candlestick"> | ISeriesApi<"Bar"> | ISeriesApi<"Line">
  | ISeriesApi<"Area"> | ISeriesApi<"Baseline"> | ISeriesApi<"Histogram">;

/*
 * TVP8: a PRICE histogram cannot be based at zero.
 *
 * `base: 0` is what makes a histogram read as a column rather than a floating
 * block, and for volume — which starts at zero — it is simply right. Columns
 * plots price. The library folds the base into autoscale, so on anything that
 * does not trade near zero the axis ran 0 to 77,000 and every column collapsed
 * into a stripe across the top of the pane: the price axis was unreadable and
 * the columns had no shape at all.
 *
 * The reference scales its Columns chart to the prices in view like every
 * other type. So the base moves to just under the lowest value drawn, which
 * keeps the columns grounded AND the axis describing the price range. It is
 * applied where the data is, because it is a property of the data.
 */
function applyColumnBase(api: MainSeriesApi, rows: MainSeriesDatum[]): void {
  const values = rows
    .map((row) => (row as { value?: number }).value)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (values.length === 0) return;
  const low = Math.min(...values);
  const high = Math.max(...values);
  // A flat series would otherwise base exactly on its own value and draw
  // nothing; one percent of the price is a visible column with no axis cost.
  const span = high - low;
  const base = low - (span > 0 ? span * 0.08 : Math.abs(low) * 0.01 || 1);
  try {
    (api as ISeriesApi<"Histogram">).applyOptions({ base });
  } catch { /* the series went away between render and effect */ }
}

/**
 * The newest bar time a main series has actually been given.
 *
 * ── TVP8 round two, found live on the production build ─────────────────────
 *
 * lightweight-charts refuses an `update()` older than the series' last bar:
 *
 *   Error: Cannot update oldest data, last time=… new time=…
 *
 * The throw is not caught at the call and reaches the route's error boundary,
 * so the whole chart page becomes "This page stopped working".
 *
 * `planOhlcMutation` is sound and cannot produce that on its own — it only
 * answers "update" when the new bars match the old up to the last one. The
 * flaw is what it compares AGAINST: `displayRef`, this component's record of
 * what IT last drew. The series has two writers. The live-tick path advances
 * it to a new bar, and in the untransformed case does not touch `displayRef`;
 * the data effect then runs before the history has caught up, plans an
 * "update" against a record that is one bar behind, and replays a bar the
 * series has already moved past.
 *
 * So the guard lives at the one place every writer goes through, rather than
 * in each of the six call sites, and it is a REFUSAL rather than a repair: a
 * bar the series is already past has nothing to say that the bar after it will
 * not say a moment later.
 */
export type SeriesHead = { current: number | null };

export function setMainSeriesData(
  api: MainSeriesApi, type: ChartType, rows: MainSeriesDatum[], head?: SeriesHead,
): void {
  /*
   * ── The assertion the production bundle does not make ────────────────────
   *
   * `lightweight-charts` requires data ascending and unique by time, and its
   * DEVELOPMENT build says so — "data must be asc ordered by time". The
   * production build carries no such assertion. Given two rows at one time
   * point it accepts them, indexes all but one of them to 0, and the series'
   * plot list is then no longer sorted by index: its binary search returns
   * null for rows that are physically present, and `SeriesBarColorer` hands
   * that null to `ensureNotNull` on the next paint. That is `Value is null`,
   * thrown from an animation frame, which is why it repeats rather than
   * settling.
   *
   * Range produced exactly that and was repaired at the source. This is the
   * one seam every writer passes through, so the invariant is stated here too
   * — in development, where a violation is a defect to fix, and never as a
   * silent repair, because a chart quietly dropping bars is the failure this
   * whole file exists to avoid.
   */
  if (process.env.NODE_ENV !== "production") {
    for (let i = 1; i < rows.length; i += 1) {
      if ((rows[i]!.time as number) <= (rows[i - 1]!.time as number)) {
        throw new Error(
          `${type}: main series data must ascend strictly by time — row ${i} `
          + `(${String(rows[i]!.time)}) does not follow row ${i - 1} (${String(rows[i - 1]!.time)})`,
        );
      }
    }
  }
  const data = rows as unknown;
  const kind = renderKind(type);
  if (kind === "histogram" && type === "columns") applyColumnBase(api, rows);
  if (kind === "candles") (api as ISeriesApi<"Candlestick">).setData(data as CandlestickData<Time>[]);
  else if (kind === "bars") (api as ISeriesApi<"Bar">).setData(data as BarData<Time>[]);
  else if (kind === "area") (api as ISeriesApi<"Area">).setData(data as AreaData<Time>[]);
  else if (kind === "histogram") (api as ISeriesApi<"Histogram">).setData(data as HistogramData<Time>[]);
  else if (kind === "baseline") (api as ISeriesApi<"Baseline">).setData(data as LineData<Time>[]);
  else (api as ISeriesApi<"Line">).setData(data as LineData<Time>[]);
  // `setData` REPLACES, so the head is whatever was just written — including
  // backwards, which is the whole point of a repaint.
  if (head) head.current = rows.length > 0 ? rows[rows.length - 1]!.time : null;
}

/**
 * Write one row to the main series, repainting instead when it is behind.
 *
 * ── TVP8 round three ──────────────────────────────────────────────────────
 *
 * The refusal used to be a DROP: this returned `false` and every one of its
 * four callers ignored it. Two of them then set `displayRef.current = display`,
 * so the component's record claimed a bar the series had never been given — and
 * the next plan, computed from that record, could answer "update" for a bar
 * that was never drawn, leaving the series permanently one short.
 *
 * `repaint` is the caller's own full-replacement for the same content, and it
 * is a thunk rather than an array because building one is the ten-thousand-row
 * map the planner exists to avoid. So the cheap path stays cheap and the
 * refusal draws the bars rather than silently losing them.
 */
export function updateMainSeries(
  api: MainSeriesApi, type: ChartType, row: MainSeriesDatum, head?: SeriesHead,
  repaint?: () => void,
): boolean {
  if (head && head.current !== null && row.time < head.current) {
    repaint?.();
    return false;
  }
  const datum = row as unknown;
  const kind = renderKind(type);
  if (kind === "candles") (api as ISeriesApi<"Candlestick">).update(datum as CandlestickData<Time>);
  else if (kind === "bars") (api as ISeriesApi<"Bar">).update(datum as BarData<Time>);
  else if (kind === "area") (api as ISeriesApi<"Area">).update(datum as AreaData<Time>);
  else if (kind === "histogram") (api as ISeriesApi<"Histogram">).update(datum as HistogramData<Time>);
  else if (kind === "baseline") (api as ISeriesApi<"Baseline">).update(datum as LineData<Time>);
  else (api as ISeriesApi<"Line">).update(datum as LineData<Time>);
  if (head) head.current = head.current === null ? row.time : Math.max(head.current, row.time);
  return true;
}

/** One bar of the volume histogram. */
export type VolumeRow = HistogramData<Time>;

/**
 * Replace the volume histogram, moving its head to whatever was written.
 *
 * The histogram has the same two writers the price series has — the data
 * effect and the live-tick handler — and until TVP8 round three it had no head
 * at all, which is the one thing that makes a backwards `update()` detectable.
 * These two functions exist so that the rule is written once and so a test can
 * drive it; the writes used to be inline in two effects, where nothing could.
 */
export function setVolumeData(
  api: ISeriesApi<"Histogram">, rows: VolumeRow[], head: SeriesHead,
): void {
  api.setData(rows);
  head.current = rows.length > 0 ? (rows[rows.length - 1]!.time as number) : null;
}

/**
 * Extend the volume histogram, or refuse a bar it is already past.
 *
 * `repaint` is the data effect's full replacement, for the case where the
 * window itself moved back. The LIVE path passes none deliberately: a frame
 * behind the drawn bar has nothing to say that the next frame will not, which
 * is the rule `lib/liveDataset` states for the price series.
 *
 * ── Why this guard exists rather than trusting `LiveTickGate` ─────────────
 *
 * On the ordinary path the two watermarks are kept together only by ORDER:
 * `LiveTickGate.adopt` re-anchors its `newest` from the history in the same
 * effect run that `setVolumeData` re-anchors this one, so the gate refuses a
 * stale frame before it can reach here. Reorder those and the gap opens.
 *
 * But the gate could not stand in for this guard even then, because the two
 * do not move alike. On the SAME dataset `adopt` never moves `newest`
 * backwards — `Math.max(this.newest ?? lastOpenTime, lastOpenTime)` — while
 * `setVolumeData` moves this one backwards deliberately, which is the whole
 * point of a repaint. A same-dataset window that shrinks (Replay, a shorter
 * backfill) genuinely separates them. It happens to separate them in the safe
 * direction, but that is the direction's luck, not the ordering's.
 *
 * ── Why this one DROPS and the price series REPAINTS ──────────────────────
 *
 * Not two answers to the same fact. `applyTick` writes the bar into
 * `candlesRef.current` before the price write, so a drop there would leave a
 * RECORD claiming a bar the series does not have, and the next plan is
 * computed from that record. Volume keeps no record — only this watermark —
 * so dropping leaves it consistent with what is drawn.
 */
export function updateVolumeSeries(
  api: ISeriesApi<"Histogram">, row: VolumeRow, head: SeriesHead, repaint?: () => void,
): boolean {
  const time = row.time as number;
  if (head.current !== null && time < head.current) {
    repaint?.();
    return false;
  }
  api.update(row);
  head.current = head.current === null ? time : Math.max(head.current, time);
  return true;
}

/** Create the main series for a presentation, in the shared price palette. */
function addMainSeries(
  chart: IChartApi, type: ChartType, baselineValue = 0
): MainSeriesApi {
  const kind: ChartRenderKind = renderKind(type);
  if (kind === "candles") {
    /*
     * Hollow candles are the same series with a transparent up body.
     *
     * The border and the wick stay in the direction's own colour, so an up bar
     * still reads as up: the body being empty is the whole distinction, and
     * making the outline neutral would remove it.
     */
    const hollow = type === "hollowCandles";
    const highLow = type === "highLow";
    /*
     * Point & figure keeps the series and shows none of it.
     *
     * The X and O glyphs are drawn by `PointFigurePrimitive`; the series is
     * still what the price scale fits, what the crosshair reads and what the
     * legend and the last-price label come from. Drawing a body underneath the
     * marks would be a second, contradictory rendering of the same column.
     *
     * Volume candles take the same route (D-F6): their bodies are as wide as
     * their volume, which no candlestick option can say, so
     * `VolumeCandlePrimitive` draws them over a transparent series.
     */
    const invisible = type === "pointAndFigure" || type === "volumeCandles";
    const clear = "rgba(0,0,0,0)";
    if (invisible) {
      return chart.addCandlestickSeries({
        upColor: clear, downColor: clear,
        borderUpColor: clear, borderDownColor: clear,
        wickUpColor: clear, wickDownColor: clear,
      });
    }
    return chart.addCandlestickSeries({
      upColor: highLow ? clear : hollow ? clear : CHART_UP,
      downColor: highLow ? clear : CHART_DOWN,
      borderUpColor: highLow ? clear : CHART_UP,
      borderDownColor: highLow ? clear : CHART_DOWN,
      wickUpColor: highLow ? CHART_SERIES : CHART_UP,
      wickDownColor: highLow ? CHART_SERIES : CHART_DOWN,
    });
  }
  if (kind === "baseline") {
    /*
     * Filled above and below one reference price, in two colours.
     *
     * The reference is the first close in view, passed in rather than fixed,
     * so the chart reads as "up or down since the start of what I am looking
     * at" rather than as a second invisible input the user has to set.
     */
    return chart.addBaselineSeries({
      baseValue: { type: "price", price: baselineValue },
      // R25: derived from the up/down pair (`baselineColors`); the settings effect re-applies the user's.
      ...baselineColors(CHART_UP, CHART_DOWN),
      lineWidth: 2,
      priceLineVisible: false,
    });
  }
  if (kind === "bars") {
    /*
     * `thinBars` is applied by its own effect below, from the setting. It was
     * hard-coded `false` here, which is why the setting could not exist: the
     * creation path is the only place it was ever set.
     */
    return chart.addBarSeries({ upColor: CHART_UP, downColor: CHART_DOWN });
  }
  if (kind === "area") {
    return chart.addAreaSeries({
      lineColor: CHART_SERIES, lineWidth: 2,
      // R25: the fill is the line's own colour fading out — it was the retired accent rgb(79,140,255) under a #2962FF line.
      ...areaFill(CHART_SERIES),
      priceLineVisible: false,
    });
  }
  if (kind === "histogram") {
    return chart.addHistogramSeries({
      color: CHART_SERIES, base: 0, priceLineVisible: false,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    });
  }
  return chart.addLineSeries({
    color: CHART_SERIES, lineWidth: 2, priceLineVisible: false,
    /*
     * A step holds each close until the next one, which is what a close IS —
     * the price at one instant, not a path between two of them.
     *
     * Kagi takes the same step for a different reason, and needs it more: a
     * Kagi line is vertical price legs joined by horizontal shoulders, and
     * ours drew straight diagonals between the reversal points. That is not a
     * stylistic difference — a Kagi without right angles is a line chart of
     * turning points, and the right angles are the notation. The reversal
     * arithmetic in `foldKagi` was correct the whole time; only the path
     * between the points was wrong.
     */
    lineType: type === "stepLine" || type === "kagi"
      ? LineType.WithSteps : LineType.Simple,
  });
}

/** A style NAME from the settings model into the library's enum. */
function lineStyleOf(style: "solid" | "dotted" | "dashed"): LineStyle {
  return style === "solid" ? LineStyle.Solid
    : style === "dotted" ? LineStyle.Dotted : LineStyle.Dashed;
}

/**
 * A transform's position part-way through the canonical series.
 *
 * `cursor` has folded every bar EXCEPT the last one the chart holds, because
 * the last one is still forming: a tick rewrites it several times a second,
 * and Heikin Ashi and Renko are both recursive, so re-stepping just that bar
 * from a fixed cursor is the only way the drawn history stays identical to a
 * clean recomputation while the live bar keeps changing. `output` is what the
 * folded bars produced — one bar each for Heikin Ashi, zero or more bricks for
 * Renko.
 */
interface TransformHead {
  kind: TransformKind;
  params: TransformParams;
  /** Canonical bars already folded into `cursor`. */
  bars: number;
  cursor: TransformCursor;
  output: OhlcBar[];
}

/** The head's output plus whatever the forming bar currently produces. */
function withFormingBar(head: TransformHead, candles: readonly Candle[]): OhlcBar[] {
  const forming = candles[candles.length - 1];
  if (!forming || head.bars !== candles.length - 1) return [...head.output];
  return mergeSyntheticOutput(head.output, transformStep(head.cursor, forming).emitted);
}

/** P&F extensions update the active X/O column at its existing display time. */
function mergeSyntheticOutput(output: readonly OhlcBar[], emitted: readonly OhlcBar[]): OhlcBar[] {
  const next = [...output];
  for (const bar of emitted) {
    const last = next[next.length - 1];
    if (last && last.openTime === bar.openTime) next[next.length - 1] = bar;
    else next.push(bar);
  }
  return next;
}

/** Fold the whole canonical series from scratch. */
function rebuildTransform(
  kind: TransformKind, params: TransformParams, candles: readonly Candle[]
): { head: TransformHead; display: OhlcBar[] } {
  const closed = candles.length > 0 ? candles.slice(0, -1) : [];
  const { cursor, output } = transformAll(kind, closed, params);
  const head: TransformHead = { kind, params, bars: closed.length, cursor, output };
  return { head, display: withFormingBar(head, candles) };
}

/**
 * The live path: fold the bar that just closed, if one did, and re-step the
 * forming bar.
 *
 * Anything it cannot reconcile — a different transform, a head from another
 * dataset, more than one new closed bar — falls back to a full rebuild, so the
 * fast path can only ever be taken when it is exactly equal to the slow one.
 */
function advanceTransform(
  head: TransformHead | null, kind: TransformKind, params: TransformParams,
  candles: readonly Candle[]
): { head: TransformHead; display: OhlcBar[] } {
  const closedCount = candles.length - 1;
  // Percentage (LTP) Kagi/P&F sizing is defined by the latest close. When the
  // forming close changes, every earlier synthetic threshold changes with it,
  // so the documented repaint is a full deterministic rebuild.
  if (params.latestCloseSizing) return rebuildTransform(kind, params, candles);
  if (!head || head.kind !== kind || JSON.stringify(head.params) !== JSON.stringify(params)
    || head.bars > closedCount || closedCount - head.bars > 1) {
    return rebuildTransform(kind, params, candles);
  }
  let next = head;
  if (head.bars === closedCount - 1) {
    const stepped = transformStep(head.cursor, candles[head.bars]!);
    next = {
      ...head, bars: head.bars + 1, cursor: stepped.cursor,
      output: mergeSyntheticOutput(head.output, stepped.emitted),
    };
  }
  return { head: next, display: withFormingBar(next, candles) };
}

function customBarDatum(point: ChartPoint): BarData<Time> | WhitespaceData<Time> {
  return visiblePoint(point) && [point.open, point.high, point.low, point.close].every(Number.isFinite)
    ? {
        time: point.time as UTCTimestamp,
        open: point.open!, high: point.high!, low: point.low!, close: point.close!,
        ...(point.color ? { color: point.color } : {}),
      }
    : { time: point.time as UTCTimestamp };
}

/** The min/max of `points` inside the chart's visible time range, as auto-fit wants it. */
function visibleValueRange(
  chart: IChartApi, points: readonly ChartPoint[],
): { priceRange: { minValue: number; maxValue: number } } | null {
  const range = chart.timeScale().getVisibleRange();
  if (!range) return null;
  const from = Number(range.from);
  const to = Number(range.to);
  let low = Infinity;
  let high = -Infinity;
  for (const point of points) {
    if (point.time < from || point.time > to || !visiblePoint(point)) continue;
    const value = point.value as number;
    if (value < low) low = value;
    if (value > high) high = value;
  }
  return low <= high ? { priceRange: { minValue: low, maxValue: high } } : null;
}

export function replaceOverlayData(entry: OverlaySeriesEntry, points: ChartPoint[]): void {
  if (entry.kind === "Line") entry.api.setData(points.map(lineDatum));
  else if (entry.kind === "Histogram") entry.api.setData(points.map(histogramDatum));
  else if (entry.kind === "Area") entry.api.setData(points.map(areaDatum));
  else if (entry.kind === "Candlestick") entry.api.setData(points.map(customCandleDatum));
  else entry.api.setData(points.map(customBarDatum));
  entry.data = points;
}

/**
 * Extend or rewrite an overlay's tail — or repaint it, when that is what the
 * incoming points actually are.
 *
 * ── TVP8, owner-found P0 ──────────────────────────────────────────────────
 *
 * `planSeriesMutation` is the authority and now refuses to answer "update" for
 * a tail that moved backwards. This is the seam that makes the rule a property
 * of the CHART rather than of one planner: the last point the series was given
 * is compared with the point about to be written, and a point behind it is
 * applied as the replacement it is instead of being handed to `update()`,
 * which throws and takes the whole route down with it.
 *
 * `entry.data` is an exact mirror of the series' own head — `setData` sets it,
 * `update` advances it, and lightweight-charts keeps `_seriesLastTimePoint` by
 * the same two rules — so no separate watermark is needed here.
 */
/*
 * Exported for `tests/dom/studyWindowZoom.test.tsx`, which drives THIS function
 * against a real lightweight-charts series.
 *
 * The first version of that test re-implemented the seam instead of calling it,
 * and a review proved the point by deleting the guard from this file and
 * watching all 106 DOM tests stay green. A regression test that re-implements
 * the code it is protecting protects nothing.
 */
export function updateOverlayData(entry: OverlaySeriesEntry, points: ChartPoint[]): void {
  const point = points[points.length - 1]!;
  if (!canUpdateTail(entry.data, point.time)) { replaceOverlayData(entry, points); return; }
  if (entry.kind === "Line") entry.api.update(lineDatum(point));
  else if (entry.kind === "Histogram") entry.api.update(histogramDatum(point));
  else if (entry.kind === "Area") entry.api.update(areaDatum(point));
  else if (entry.kind === "Candlestick") entry.api.update(customCandleDatum(point));
  else entry.api.update(customBarDatum(point));
  entry.data = entry.data.length > 0 && entry.data[entry.data.length - 1]!.time === point.time
    ? [...entry.data.slice(0, -1), point]
    : [...entry.data, point];
}

export function CandleChart({
  symbol, interval, candles, dataset, trades, tradeSpan = null, marketTrades, marketTradesError, priceTick, priceLines, overlays, decorations, barColors,
  markers, pineDrawings,
  live = true, fill = false, replaying = false,
  chartType = "candles",
  drawingTool = "cursor", onDrawingToolDone, drawings, onDrawingsChange,
  onDrawingSelection, onChartContextMenu, onGoToDate,
  magnet = "off", drawingsLocked = false, drawingsHidden = false,
  onPriceSelect,
  onBarSelect,
  onAxisAlert,
  replayStrip,
  onAnnotationSelect,
  onOverlayFailures,
  compact = false,
  paneSize = "large",
  rangeRowTarget,
  onRangeInterval,
  identity,
  onLiveBarBoundary,
  onLiveTick,
  onCrosshairMove, crosshairTime, crosshairSource,
  onVisibleRangeChange, visibleRange, followEdgeTime,
  onIndicatorPaneAction,
  onOpenObjectTree,
  replayAnchorTime = null,
  compareFitKey = null,
  savedViewport, onViewportSettled, studyLayout, onStudyLayoutChange,
  canIndicatorAction, indicatorAlertFor,
  hiddenStudies,
  priceScale, onPriceScaleChange, resetSignal, goTo, drawingStyleFocusSignal, onDrawingSettings, paneActive,
  chartSettings,
  marketClosed = false,
  marketStatus,
  market,
}: {
  symbol: string;
  interval: Resolution;
  candles: Candle[];
  /**
   * CH-03: the instrument's session is closed (the relay's DATA-06
   * `market_closed`). The bar-close countdown then says `Market closed`
   * instead of counting down to a bar the market will not trade.
   */
  marketClosed?: boolean;
  /**
   * R23 S2: the status line's market mark, from the pane's real session and
   * feed — `open`, `closed`, `delayed` (stale tail / stream notice) — or null
   * when neither is known. Absent: the old instrument-type rule (24/7 crypto).
   */
  marketStatus?: "open" | "closed" | "delayed" | null;
  /**
   * What `candles` actually are, when that can differ from `symbol` and
   * `interval`: a pane keeps the previous window on screen while the next one
   * loads. Live ticks are applied only to bars of this identity, never to the
   * requested one — see `lib/liveDataset`. Omitted, the candles are taken to
   * be the requested instrument's.
   */
  dataset?: DatasetIdentity;
  trades?: Trade[];
  /**
   * R25: the Strategy Tester's inspected trade, drawn as a segment from its
   * entry fill to its exit fill (null: none). Times in ms, prices as filled.
   */
  tradeSpan?: { from: number; to: number | null; entryPrice: number; exitPrice: number | null; win: boolean } | null;
  /** Ordered public executions used by the range/footprint presentations. */
  marketTrades?: AggregateTrade[];
  marketTradesError?: string | null;
  /** Provider-reported minimum price increment for percentage sizing. */
  priceTick?: number | null;
  /** Live SL/TP/entry levels for a running position. */
  priceLines?: ChartPriceLine[];
  /** Line series plotted by a compiled Pine script. */
  overlays?: ChartOverlay[];
  decorations?: ChartDecoration[];
  barColors?: ChartBarColor[];
  /** Bar markers plotted by compiled scripts, merged with the trade markers. */
  markers?: ChartMarker[];
  /** line/box/label/table objects created by compiled Pine scripts */
  pineDrawings?: PineDrawings | null;
  live?: boolean;
  /**
   * This pane is showing a replay rather than the market (R6 C-2).
   *
   * The only thing it drives is the `replay` watermark mode: a screenshot
   * taken during a replay has to say that it is one, and nothing else on the
   * canvas knows the difference. `live` is not the same fact — it is also
   * false for a canonical instrument that has no browser socket.
   */
  replaying?: boolean;
  /** fill the parent container instead of the fixed 520px height */
  fill?: boolean;
  // ── drawing layer (omit to disable it entirely) ──
  drawingTool?: DrawingTool;
  onDrawingToolDone?: () => void;
  drawings?: Drawing[];
  onDrawingsChange?: (next: Drawing[], gesture?: string | null) => void;
  /** Reports the drawing selection so the workspace's keyboard can act on it. */
  onDrawingSelection?: (id: string | null) => void;
  /** A right-click landed on the plot, with what it hit and the price under it. */
  onChartContextMenu?: (
    event: {
      x: number; y: number; drawingId: string | null; price: number | null;
      /** Which strip was clicked: the plot, the price axis, the time axis — or a legend row (W2A-11). */
      region: "plot" | "axis" | "time" | "legend";
    }
  ) => void;
  magnet?: MagnetMode;
  drawingsLocked?: boolean;
  drawingsHidden?: boolean;
  /**
   * Pick a price by clicking the chart.
   *
   * Only subscribed while a handler is supplied, so the chart behaves exactly
   * as it always has unless the caller has deliberately entered a
   * pick-a-level mode. Arming a price alert is the one thing that needs this,
   * and it needs it to be the price under the pointer rather than a number
   * typed from memory.
   */
  onPriceSelect?: (price: number) => void;
  /**
   * Pick a BAR by clicking it — Bar Replay's own arming gesture (R8-02).
   *
   * ── Why this is a second selection prop and not `onPriceSelect` ──────────
   *
   * They are different questions with different answers and different marks.
   * `onPriceSelect` asks "which price?", is answered by a y coordinate, and
   * draws nothing; this asks "which bar?", is answered by that bar's close
   * time, and draws a vertical guide down the whole plot at the bar under the
   * pointer — which is the affordance the reference uses to say the chart is
   * waiting for a bar, and which this product had no equivalent of at all. A
   * replay armed from a calendar alone is a replay nobody can start by looking
   * at the chart.
   */
  onBarSelect?: ((closeTime: number) => void) | null;
  /**
   * Arm an alert from the PRICE AXIS's own `⊕` (R8-08).
   *
   * The reference draws a 22×22 plus at the inner edge of the price scale, at
   * the crosshair's price, whenever the pointer is on the plot: the axis route
   * to an alert, and the one a user looking at a level reaches for. Passing
   * null (or omitting it) leaves the axis bare, which is what Replay does —
   * the price under the pointer is not the market.
   */
  onAxisAlert?: ((price: number) => void) | null;
  /**
   * Chrome drawn BETWEEN the time axis and the range row (R8-01).
   *
   * Bar Replay's strip, and nothing else so far. It is a slot rather than a
   * component because the replay clock is one per WORKSPACE — `app/chart/page`
   * owns the session, the speed and the horizon — while the row it has to sit
   * in belongs to this chart, under its axis and above its ranges. Rendered as
   * a sibling of the pane stack (which is where it used to live) it landed
   * BELOW the range row and took its height out of the page rather than out of
   * the panes, which is the whole of R8-01.
   */
  replayStrip?: ReactNode;
  /** Select a read-only marker or price line by its stable evidence identity. */
  onAnnotationSelect?: (id: string) => void;
  /**
   * R20-01: the overlays the chart library refused to draw on the last pass
   * (empty when every overlay drew). Each failed overlay is left out alone.
   */
  onOverlayFailures?: (failures: OverlayFailure[]) => void;
  // ── pane synchronisation (split view) ──
  /** Bar time under this chart's crosshair, or null when the pointer leaves. */
  onCrosshairMove?: (time: number | null) => void;
  /**
   * Draw a crosshair at this bar time, sourced from the other pane. The panes
   * can be on different resolutions, so the time is snapped to the newest bar
   * at or before it rather than requiring an exact match.
   */
  crosshairTime?: number | null;
  /**
   * R23 S5: the same mirror, pushed rather than rendered — a subscription that
   * hands this chart the other pane's time on every move, applied without a
   * React render (`lib/paneSync` `crosshairBus`).
   */
  crosshairSource?: (listener: (time: number | null) => void) => () => void;
  /** Visible time span, emitted on scroll and zoom. */
  onVisibleRangeChange?: (range: { from: number; to: number }) => void;
  /** Adopt this exact visible span (date-range sync). */
  visibleRange?: { from: number; to: number } | null;
  /**
   * Align only the right edge to this time, keeping this pane's own zoom
   * (time sync). Ignored when `visibleRange` is driving the whole span.
   */
  followEdgeTime?: number | null;
  /**
   * Hide/settings/remove for the instance owning a non-overlay pane.
   *
   * Optional, so a chart rendered without an indicator list — the strategy
   * tester's, the split view's second pane — shows the panes with no controls
   * rather than controls that would act on somebody else's list.
   */
  onIndicatorPaneAction?: (paneId: string, action: PaneAction, target?: string) => void;
  /** The legend menu's `Object tree` row, resolved as the chart menu resolves it. */
  onOpenObjectTree?: () => void;
  /**
   * The close time of the bar Replay is stopped on, or null outside Replay.
   *
   * The chart is handed a SHORTER candle array during Replay and nothing else,
   * so it had no way to know the array had been truncated on purpose. It kept
   * whatever window it was already on, which is how stepping 72 bars forward
   * moved the clock and the legend three days while the plot, the volume, both
   * study panes and the time axis stayed identical — the bar being replayed was
   * simply off the right-hand edge, and the visible window ended four days
   * BEFORE the replay point.
   */
  replayAnchorTime?: number | null;
  /**
   * The comparison currently drawn, once its data has landed — or null.
   *
   * A comparison adds a PANE, and adding a pane while the second instrument is
   * still arriving left the shared time scale on a two-or-three-bar window: the
   * main plot showed three candles on a price range the instrument never
   * traded in, and every study legend read the crosshair outside its own data
   * and printed nothing. The data was never wrong — pressing reset restored it
   * whole — so this is a frame, not a repair.
   *
   * Keyed on identity AND arrival so it fires once when the comparison is
   * ready, and once more when it is taken away, which is the other half of the
   * same defect: removing a comparison used to leave the collapsed window
   * behind with no way back except changing the interval.
   */
  compareFitKey?: string | null;
  /**
   * B-08: the window this chart was last left on, applied when the same
   * symbol and interval are first drawn (see `frameDataset`), and the
   * callback that keeps it current once the reader stops moving.
   */
  savedViewport?: PaneViewport | null;
  onViewportSettled?: (viewport: PaneViewport) => void;
  /** B-09/B-15: the study stack's saved order and heights, and its writer. */
  studyLayout?: SavedPaneLayout | null;
  onStudyLayoutChange?: (layout: SavedPaneLayout) => void;
  /**
   * Whether a price-pane overlay is a study the action above can move.
   *
   * The price pane's legend also carries the moving-average panel, Anchored
   * VWAPs and volume-profile drawings, none of which is in a study list. The
   * owner of those lists answers this; without an answer the legend renders
   * no actions at all rather than three that do nothing.
   */
  canIndicatorAction?: (key: string) => boolean;
  /** Whether a study offers `Add alert on …` — see `IndicatorLegend`'s `alertFor`. */
  indicatorAlertFor?: (key: string) => LegendStudyAlert | null;
  /** Applied but switched off — see `IndicatorLegend`'s `hidden`. */
  hiddenStudies?: { id: string; title: string }[];
  /**
   * The price scale's mode, if a surface outside this chart owns it.
   *
   * Omitted, the chart keeps its own — which is the normal case, because the
   * scale is a per-pane reading choice and a sixteen-pane workspace has
   * sixteen of them. The pair exists as a seam: a settings popover elsewhere
   * can drive and observe the scale without this component learning anything
   * about that popover. See `lib/priceScale`.
   */
  priceScale?: PriceScaleState;
  onPriceScaleChange?: (next: PriceScaleState) => void;
  /**
   * Bumped to reset the view from outside — the chart's context menu.
   *
   * A signal rather than a callback prop because "reset" is not a state the
   * owner can hold: fitting the time scale to the loaded bars is something the
   * chart does once, and the owner has no handle on the library's time scale.
   * Any change of value performs one reset; the initial value never does.
   */
  resetSignal?: number;
  /**
   * Scroll the view so a moment is on screen, without changing the zoom.
   *
   * TVP8: the time axis's "Go to…". `signal` is a counter rather than the time
   * itself, so asking for the same date twice still moves the chart back to it
   * — which is exactly what a user who has since panned away expects.
   */
  goTo?: { time: number; signal: number } | null;
  /**
   * Open the go-to-date dialog directly. The reference's calendar button is
   * one click; without this the button falls back to the time-axis menu,
   * which is the same dialog two clicks away.
   */
  onGoToDate?: () => void;
  /** Bumped to move focus into the selected drawing's style bar. */
  drawingStyleFocusSignal?: number;
  onDrawingSettings?: (id: string) => void;
  /** Whether this pane has the workspace's focus; gates Delete and Escape. */
  paneActive?: boolean;
  /** Per-pane visibility switches from Chart Settings. */
  chartSettings?: ChartSettings;
  /**
   * R22-02: the workstation pane's market context — its relayed quote and
   * the Buy/Sell route to the existing ticket. Absent on every other chart
   * (a backtest's), which then shows no quote and no order actions.
   */
  market?: ChartMarketContext;
  /**
   * Phone layout: drop the per-series price-axis badges and shorten the
   * legend. Ten moving averages each stamp a label on the scale, which on a
   * 390px screen covers most of the price column.
   */
  compact?: boolean;
  /**
   * R25 (P-12): a pane of a five-to-sixteen chart grid. A 260×190 pane
   * carried the full-size quote row (two 60px boxes), so in a 4×4 the
   * SELL/BUY boxes, the OHLC run and the identity covered most of every plot.
   * `small` drops the quote row (trading stays one click away in a larger
   * pane or the order ticket); `tiny` also drops the OHLC run — the identity
   * and the price on the scale still say what the pane is.
   */
  paneSize?: "large" | "medium" | "small" | "tiny";
  /**
   * The workspace's ONE range row, when it has one (C11).
   *
   * Undefined: this chart is the only one on screen and draws its own row
   * under its plot, as it always has. Defined: the workspace draws a single
   * row under the whole layout, as the reference does, and this chart fills
   * it only while it is the focused pane — the element is the row's host, and
   * `null` means another pane holds it. See `showBottomBar`.
   */
  rangeRowTarget?: HTMLElement | null;
  /**
   * R24b: a range button switches the pane's INTERVAL to the one that range
   * is read at (see `RANGE_INTERVAL`), asking for `bars` of history when the
   * range needs more than the pane loads (null: whatever it loads). Absent —
   * a standalone chart such as a research report — the row only moves the
   * visible window on the interval it has.
   */
  onRangeInterval?: (interval: Resolution, bars: number | null) => void;
  /**
   * What this chart IS, rendered at the top of the chart's own legend column.
   *
   * A slot rather than more props because the pane owns both the state and the
   * controls — its symbol dialog, its timeframe picker, its comparison — and
   * this component owns only where they sit relative to the readouts it stacks
   * beneath them. Supplying it also suppresses the symbol and interval in the
   * OHLC row, so they are named once.
   */
  identity?: ReactNode;
  /** Completed + newly-forming bars, emitted once per live bar boundary. */
  onLiveBarBoundary?: (closed: Candle | null, current: Candle) => void;
  /**
   * R25 C5: every forming-bar tick the live path applies, so the tab title can
   * print the price the chart shows without re-rendering the pane per tick.
   */
  onLiveTick?: (tick: { symbol: string; interval: string; openTime: number; close: number }) => void;
  /**
   * How the main price series is drawn. Presentation only — the candles, the
   * indicators, the drawings and the alerts are untouched by it.
   */
  chartType?: ChartType;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<MainSeriesApi | null>(null);
  /** Which presentation `seriesRef` currently holds, for the typed writes. */
  const mainKindRef = useRef<ChartType>(chartType);
  /**
   * Set when the main series has just been recreated, so the data effect
   * repaints the whole history into it instead of taking the `update()` path
   * that assumes the previous series is still on screen.
   */
  const mainSeriesDirtyRef = useRef(true);
  /*
   * TVP8: which TRANSFORM the chart last drew, so a change of time base can
   * refit and a change of presentation cannot.
   *
   * Preserving the viewport across a presentation change is the right
   * behaviour and is why candles → bars → line does not jump: they are the
   * same bars drawn differently. Renko, Line break, Kagi and Point & figure
   * are not. Their series has a different length and a synthetic time base, so
   * the preserved range landed somewhere that series does not occupy — the
   * first thing a user saw on choosing Line break was four fifths of an empty
   * pane, with the chart perfectly correct off to the right. `reset` fixed it,
   * which is not an answer; the reference refits and so does this.
   *
   * Heikin Ashi keeps the canonical times, so it is deliberately NOT in this
   * set — switching to it holds the viewport, which is what makes it readable
   * as the same chart smoothed.
   */
  const drawnTypeRef = useRef<ChartType | null>(null);
  /**
   * How many Range bars were last drawn, so the first ones can be framed.
   *
   * Range bars come only from the execution tape, which is a network read. On
   * a switch INTO Range the tape has not arrived, so the series is set empty,
   * the type-change `fitContent` below fits that emptiness, and the viewport
   * is left on a degenerate price window — measured at $24 across the whole
   * plot. The bars then land and nothing refits, because neither the dataset
   * key nor the time base has changed since. The chart stays blank.
   *
   * Fitting once on the 0 -> non-empty transition frames them exactly when
   * they appear, and never again, so it cannot fight a reader who has panned.
   */
  const rangeDrawnRef = useRef(0);
  /**
   * Chart-only transform state. `headRef` is the fold over every closed bar;
   * `displayRef` is what is currently drawn, so the next update can be planned
   * against it. Both are null/empty whenever the canonical candles are being
   * drawn directly.
   */
  const transformHeadRef = useRef<TransformHead | null>(null);
  const displayRef = useRef<OhlcBar[]>([]);
  /**
   * Whether the volume histogram currently holds data. Renko has no time axis
   * of its own, so per-bar volume cannot be drawn under it truthfully and is
   * omitted; this remembers to put it back on the way out.
   */
  const volumeDrawnRef = useRef(false);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  /** R24c: the Volume indicator's optional `Volume MA` line, on the volume's own scale. */
  const volMaRef = useRef<ISeriesApi<"Line"> | null>(null);
  /** The MA's value per canonical bar time (seconds), for the legend. */
  /**
   * The newest bar time the VOLUME series has been given.
   *
   * The price series has had `mainHeadRef` since the first half of this crash
   * family was repaired; volume had nothing, and it has the same two writers —
   * the data effect and the live-tick path — so it has the same way of being
   * handed a bar it is already past. Tracked here rather than inferred, because
   * `setData` moves the head backwards on purpose and `update` may not.
   */
  const volHeadRef = useRef<number | null>(null);
  const overlayRefs = useRef<Map<string, OverlaySeriesEntry>>(new Map());
  /* R24: declared after the overlay registry — tooling that walks this component's refs takes the first Map as that registry. */
  const volMaValuesRef = useRef<Map<number, number>>(new Map());
  /* R20-01: refused overlays per source (price pane, each study pane). */
  const overlayFailuresRef = useRef(new Map<string, OverlayFailure[]>());
  const overlayFailureKey = useRef("");
  const onOverlayFailuresRef = useRef(onOverlayFailures);
  onOverlayFailuresRef.current = onOverlayFailures;
  const reportOverlayFailures = useCallback((source: string, failures: OverlayFailure[]) => {
    if (failures.length > 0) overlayFailuresRef.current.set(source, failures);
    else overlayFailuresRef.current.delete(source);
    const all = [...overlayFailuresRef.current.values()].flat();
    const key = all.map((item) => `${item.id}\u0000${item.message}`).join("\u0001");
    if (key === overlayFailureKey.current) return;
    overlayFailureKey.current = key;
    onOverlayFailuresRef.current?.(all);
  }, []);
  /*
   * Review: the failures live in the parent, so an unmounted chart (error
   * boundary reset, loading remount) withdraws them; a remounted chart reports
   * its own afresh.
   */
  useEffect(() => () => onOverlayFailuresRef.current?.([]), []);
  const paneChartRefs = useRef<Map<string, IChartApi>>(new Map());
  const datasetKeyRef = useRef<string | null>(null);
  const candlesRef = useRef<Candle[]>([]);
  /** Which dataset a tick may touch; holds a foreign tick until its data lands. */
  const tickGateRef = useRef(new LiveTickGate<KlineTick>());
  /** The live tick writer, so a held tick can be applied once its dataset lands. */
  const applyTickRef = useRef<((tick: KlineTick) => void) | null>(null);
  const heldSymbol = dataset?.symbol ?? symbol;
  const heldInterval = dataset?.interval ?? interval;
  const barColorRef = useRef<Map<number, string>>(new Map());
  const timeIndexRef = useRef<Map<number, number>>(new Map());
  const hoverTimeRef = useRef<number | null>(null);
  /**
   * B-04: end this pane's hover — crosshair, legend, study readouts and the
   * cross-pane broadcast — as the library's own pointer-leave does. Set by the
   * chart-creating effect, which owns the closures it needs.
   */
  const endHoverRef = useRef<() => void>(() => {});
  /** R25 re-review #2: the legend follows a MIRRORED crosshair too (null = back to the latest bar). */
  const mirrorLegendRef = useRef<(timeSec: number | null) => void>(() => {});
  /**
   * Callback refs. The chart is created once in an effect that must not
   * re-run when a parent re-renders with a new closure, so the subscriptions
   * read through these instead of capturing the props directly.
   */
  const onCrosshairRef = useRef(onCrosshairMove);
  onCrosshairRef.current = onCrosshairMove;
  const onRangeRef = useRef(onVisibleRangeChange);
  onRangeRef.current = onVisibleRangeChange;
  const onLiveBoundaryRef = useRef(onLiveBarBoundary);
  onLiveBoundaryRef.current = onLiveBarBoundary;
  const onLiveTickRef = useRef(onLiveTick);
  onLiveTickRef.current = onLiveTick;
  /** Set while applying a range from the other pane, to break the feedback loop. */
  const applyingRangeRef = useRef(false);
  /** Timers that clear `applyingRangeRef`, cancelled if the pane goes first. */
  const rangeReleaseRef = useRef<number[]>([]);
  /** The last span published upwards, so an unchanged one is not republished. */
  const publishedRangeRef = useRef<{ from: number; to: number } | null>(null);
  /** Live once the chart exists; false again the moment it is destroyed. */
  const disposalRef = useRef<{ disposed: boolean }>({ disposed: true });
  /** Internal price/indicator-pane range propagation, throttled to one frame. */
  const syncingPaneRangeRef = useRef(false);
  const syncPaneRangesRef = useRef<(source: string, range: { from: number; to: number }) => void>(() => {});
  /** The newest range that arrived while a sync was in flight: the trailing edge. */
  const pendingPaneRangeRef = useRef<{ source: string; range: { from: number; to: number } } | null>(null);
  /** Set while a study pane a person is moving drives the price chart. */
  const priceFollowingRef = useRef(false);
  /**
   * When a person last touched each study pane — see `indicatorPaneRange`.
   * Keyed by pane id; the listeners that write it are kept beside it so a
   * pane that re-registers on every data change attaches them once.
   */
  const paneGestureRef = useRef(new Map<string, number>());
  const paneGestureListenersRef = useRef(new Map<string, { el: HTMLElement; off: () => void }>());
  const gestureSettleRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (gestureSettleRef.current !== null) window.clearTimeout(gestureSettleRef.current);
  }, []);
  /*
   * R23 A5: the status line's values are stamped with the window they were
   * read from, and shown only under that window's own name. After D → 5m the
   * label switched to `5m` a moment before the data effect re-read the bars,
   * so for ~200 ms `5m` sat over the DAILY bar's O/H/L/C. A stale stamp now
   * shows no values for that moment instead of wrong ones.
   */
  const candlesKeyRef = useRef<string | null>(null);
  const [legendState, setLegendState] = useState<(LegendBar & { window: string | null }) | null>(null);
  const setLegend = useCallback((bar: LegendBar | null) => {
    setLegendState(bar && { ...bar, window: candlesKeyRef.current });
  }, []);
  const legend: LegendBar | null = legendState
    && (legendState.window === null || legendState.window === `${heldSymbol}|${heldInterval}`) ? legendState : null;
  /**
   * The price scale, when nothing outside owns it.
   *
   * An ordinary workspace passes a controlled value that is persisted per
   * pane. The internal value remains for standalone chart consumers such as
   * previews and test fixtures. In either case it survives candle updates and
   * series recreation because the applying effect re-runs on `chartReady`.
   */
  const [ownPriceScale, setOwnPriceScale] = useState<PriceScaleState>(DEFAULT_PRICE_SCALE);
  /** Which range shortcut produced the current viewport, if one did. */
  const [activeRange, setActiveRange] = useState<RangeShortcutId | null>(null);
  /** The window a shortcut asked for, so a pan away from it clears the badge. */
  const shortcutRangeRef = useRef<{ from: number; to: number } | null>(null);
  /** R24b: a range whose interval was just requested, applied when those bars are framed. */
  const pendingRangeRef = useRef<{ id: RangeShortcutId; interval: string } | null>(null);
  /** R24b: the honest note when the provider's history is shorter than the range asked for. */
  const [rangeNote, setRangeNote] = useState<string | null>(null);
  /** Fits a range on the bars given; set below, used by the framing effect. */
  const fitRangeRef = useRef<(id: RangeShortcutId, bars: readonly Candle[], deferred?: boolean) => void>(() => {});
  /** Layout of the indicator stack: order, collapse, heights, maximise. */
  const [paneLayout, setPaneLayout] = useState<PaneLayoutState>(EMPTY_PANE_LAYOUT);
  /** A live UTC clock beside the time axis; only mounted when it is shown. */
  /*
   * R25 review m9: no per-second STATE here. A 1 s `nowMs`/`clock` state
   * re-rendered this whole (very large) component every second on every pane,
   * a long task each time. The plate is refreshed by its own interval below,
   * and the two visible tickers are tiny self-ticking children (`Ticking`).
   */
  const [indicatorHoverTime, setIndicatorHoverTime] = useState<number | null>(null);
  /** FE-09: what the live feed is actually doing, so the UI can say so. */
  const [feedState, setFeedState] = useState<FeedState>(IDLE_FEED);
  /** bumped once the chart/series exist, so the drawing layer can attach */
  const [chartReady, setChartReady] = useState(0);
  /** bumped only when the chart itself is (re)created, so the series effect
   *  can depend on it without re-triggering itself through `chartReady`. */
  const [chartCreated, setChartCreated] = useState(0);
  /**
   * Bumped on a theme change, so the canvas can repaint what CSS cannot reach.
   *
   * `subscribeChartTheme` re-applies the chart-level options (grid, crosshair,
   * axis text), but a series' colours are baked into its data: the volume
   * histogram carries one colour PER BAR, and no amount of `applyOptions` will
   * change bars that are already drawn. So the theme also marks the main
   * series dirty, which makes the data effect below take its `replace` path
   * and hand the histogram a freshly coloured set.
   */
  /**
   * The newest bar time the MAIN SERIES holds — see `updateMainSeries`.
   *
   * A ref rather than state: it is written from an effect and from a websocket
   * frame, and nothing renders from it.
   */
  const mainHeadRef = useRef<number | null>(null);
  /** R25: the chart's up/down pair for the per-point series (Columns, Kagi); read by the live path too. */
  const directionRef = useRef<{ up: string; down: string }>({ up: CHART_UP, down: CHART_DOWN });
  const paletteKeyRef = useRef<string | null>(null);
  const [themeTick, setThemeTick] = useState(0);
  useEffect(() => {
    const onTheme = (): void => {
      mainSeriesDirtyRef.current = true;
      setThemeTick((tick) => tick + 1);
    };
    window.addEventListener("trading-scene-theme", onTheme);
    return () => window.removeEventListener("trading-scene-theme", onTheme);
  }, []);
  /*
   * CHART-01 — the dataset gate for script output.
   *
   * A pane switching 15m → 1h holds the 15m bars until the 1h ones land, but
   * starts the Pine run for 1h at once; when the run answered first, its 1h
   * values were drawn across the held 15m bars. A result tagged with another
   * dataset keeps its legend row and draws no points until its own bars are
   * the ones on screen.
   */
  const shownDataset = datasetKeyOf({ symbol: heldSymbol, interval: heldInterval });
  const groupedOverlays = useMemo(
    () => groupChartOverlays(
      (overlays ?? []).map((overlay) => overlay.dataset === undefined
        || overlay.dataset === shownDataset ? overlay : { ...overlay, data: [] }),
      decorations ?? []),
    [overlays, decorations, shownDataset]
  );
  const legendRowCount = useMemo(
    () => new Set(groupedOverlays.price.map((overlay) => overlay.instanceId ?? overlay.id)).size,
    [groupedOverlays.price]);

  // ── the price scale ──────────────────────────────────────────────────────

  /** Controlled if a caller supplied one; this chart's own otherwise. */
  const scale = priceScale ?? ownPriceScale;
  /*
   * R25 C3: in the Regular and Logarithmic modes the main price axis's labels
   * and the horizontal grid come from `PriceTicksPrimitive` (1-2-5 ticks,
   * round values emphasised); the percentage modes keep the library's.
   */
  const customTicks = scale.mode === "normal" || scale.mode === "logarithmic";
  /*
   * The fallback is the model's own default rather than an object literal
   * repeated here. The literal it replaces had already drifted once and would
   * have drifted again the moment a field was added.
   */
  const settings = chartSettings ?? DEFAULT_CHART_SETTINGS;
  directionRef.current = { up: settings.upColor, down: settings.downColor };
  /*
   * R24c: the bottom volume is TradingView's `Volume` indicator — drawn only
   * once the user has added it (`settings.volume`) and while its legend eye is
   * open. OANDA FX and metals carry a tick COUNT where other markets carry
   * traded volume (R20-10); added there, the row says `Tick vol`.
   */
  const tickCountVolume = volumeIsTickCount(heldSymbol);
  const volumeHidden = !settings.volume || !settings.volumeVisible;
  /*
   * R20-10: the canvas the user asked for. A pinned background or grid colour
   * wins; otherwise the near-black tone's (dark theme only), otherwise the
   * theme's. The grid is always stated so that leaving the near-black tone
   * puts the theme's grid back rather than keeping the last one drawn.
   * R22-03: near-black is the default dark canvas — every tone but the
   * explicit `graphite` draws it.
   */
  const canvas = useMemo(() => {
    /*
     * R25: one grid token for every tone but Graphite, which is its own
     * charcoal ground + solid grid pair (`graphiteCanvas`).
     */
    const tone = settings.canvasTone === "graphite" ? graphiteCanvas() : nearBlackCanvas();
    const themeGrid = chartGridColor();
    return {
      ground: settings.backgroundColor || tone?.ground || "",
      gridVert: settings.gridVertColor || tone?.grid || themeGrid,
      gridHorz: settings.gridHorzColor || tone?.grid || themeGrid,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- themeTick IS the input
  }, [settings.canvasTone, settings.backgroundColor, settings.gridVertColor, settings.gridHorzColor, themeTick]);
  /* Read out so the precision effect can depend on the value rather than on
     the whole settings object, which changes identity on every keystroke. */
  const precision = settings.precision;
  /*
   * R23 A4: the status line prints the instrument's price the way its axis
   * does — the published tick's decimals (SOL 59.76, not 59.7600), an explicit
   * Precision choice when pinned, else the magnitude rule. Display only.
   */
  const lastCloseForDigits = candles.length ? candles[candles.length - 1]!.close : null;
  const legendDigits = precision !== "auto" ? precision
    : priceTick !== null && priceTick !== undefined && priceTick > 0 ? autoPriceDigits(priceTick)
      : autoAxisDigits(null, lastCloseForDigits, heldSymbol);
  const priceText = useCallback((n: number | null | undefined) => fmtPriceAt(n, legendDigits), [legendDigits]);
  const deltaText = (delta: number, reference: number) => fmtPriceDelta(delta, reference, true, legendDigits);
  /*
   * ── TVP8 F-03-R, and A8 ───────────────────────────────────────────────────
   *
   * The last-price plate is drawn by ONE object — `BarCountdownPrimitive`,
   * which owns the price row and the countdown row — and the series' own chip
   * stands down. Two labels the library colours and sizes independently can
   * never be one plate: the chip took `priceLineColor`, the countdown took the
   * bar's direction, and each sized itself to its own text, so the countdown
   * overhung the price by 19px.
   *
   * In EVERY scale mode (F-03-R2). The price row's text is not the
   * primitive's to decide: it formats through `lib/priceAxisText`, which
   * derives what the axis itself would print — grouped through this chart's
   * `localization.priceFormatter` in Regular and Logarithmic, the percentage
   * of the first visible close in Percentage, the indexed value in
   * Indexed-to-100 — from the same public state the axis formats from.
   *
   * And whether the countdown is on or not (A8). With the countdown off the
   * library's chip used to come back, and it is a different label: on the last
   * VISIBLE bar rather than the last bar, and in the price line's slate rather
   * than the series' colour — so turning the countdown off moved the price tag
   * and recoloured it. The plate is the price tag in every state; with the
   * countdown off it is simply one row.
   */
  /*
   * The decimals the price AXIS labels with.
   *
   * A ref because the chart — and with it the `localization.priceFormatter`
   * closure below — is created once, while the precision behind it changes
   * with the setting and with the instrument's tick. The effect that applies
   * `priceFormat` to the series writes this at the same time, so the axis and
   * the series are formatted from one decision instead of two.
   */
  const axisDigitsRef = useRef(2);
  /*
   * Just the five numbers the display transforms read.
   *
   * The data effects must re-run when a Renko period changes and must NOT
   * re-run when a grid line is toggled — depending on the whole settings
   * object would rebuild every bar on any edit, and depending on nothing was
   * how these parameters stayed unreachable in the first place.
   */
  const transformSettings = useMemo(() => ({
    renkoAtrPeriod: settings.renkoAtrPeriod,
    lineBreakLines: settings.lineBreakLines,
    kagiReversalPercent: settings.kagiReversalPercent,
    pnfBoxPercent: settings.pnfBoxPercent,
    pnfReversalBoxes: settings.pnfReversalBoxes,
  }), [settings.renkoAtrPeriod, settings.lineBreakLines, settings.kagiReversalPercent,
    settings.pnfBoxPercent, settings.pnfReversalBoxes]);
  /*
   * TVP8: the live path reads these through a ref.
   *
   * `transformSettings` was in the market-feed effect's dependency array, so
   * nudging the Renko ATR period or the P&F box size tore down the websocket
   * and opened a new one — the exact churn the rule beside that array forbids,
   * and it survived because the guard in `tests/uiContract.test.ts` matched the
   * lowercase word `settings` against `transformSettings` and found nothing.
   *
   * The value is presentation: it changes how a tick is DRAWN, never which
   * stream it comes from.
   */
  const transformSettingsRef = useRef(transformSettings);
  useEffect(() => { transformSettingsRef.current = transformSettings; }, [transformSettings]);
  /**
   * Why this presentation is drawing nothing, or null when it is fine.
   *
   * One function rather than a condition per type, so a presentation added
   * later cannot quietly join the set that fails in silence.
   */
  const chartUnavailable = useMemo((): string | null => {
    const tickKnown = priceTick !== null && priceTick !== undefined && priceTick > 0;
    const trades = marketTrades?.length ?? 0;
    if (chartType === "footprint") {
      if (marketTradesError) return marketTradesError;
      if (!tickKnown) return "Volume footprint unavailable: provider tick size is not known.";
      if (trades === 0) return "Volume footprint has no executions in the requested window.";
      return null;
    }
    if (chartType === "range") {
      if (marketTradesError) return marketTradesError;
      if (!tickKnown) return "Range bars unavailable: provider tick size is not known.";
      if (trades === 0) return "Range bars have no executions in the requested window.";
      return null;
    }
    if (chartType === "kagi" && !tickKnown) {
      return "Kagi unavailable: provider tick size is not known.";
    }
    if (chartType === "pointAndFigure" && !tickKnown) {
      return "Point & Figure unavailable: provider tick size is not known.";
    }
    return null;
  }, [chartType, priceTick, marketTrades, marketTradesError]);

  /*
   * ── What a footprint chart owes the reader about its own coverage ────────
   *
   * The cells come from the public execution tape, which reaches back only as
   * far as the provider will page: about two hours of BTC at the 50,000-row
   * ceiling. The window asks for the newest eight bars (never under thirty
   * minutes) and narrows to what one page covers — `lib/useMarketTrades`. Older
   * bars are drawn as ordinary exchange OHLC — truthfully, and never with an
   * inferred cell — but a reader cannot tell a bar with no order flow from a
   * bar whose order flow is simply out of reach unless the pane says which.
   *
   * So it says which, in bars rather than in prose about windows, because the
   * bar count is what the reader is looking at. It is not routed through
   * `syntheticDisclosure`: nothing here is a synthetic PRICE, and that chip
   * means something else.
   */
  const footprintCoverage = useMemo((): { withTape: number; total: number } | null => {
    if (chartType !== "footprint" || chartUnavailable) return null;
    if (!(priceTick !== null && priceTick !== undefined && priceTick > 0)) return null;
    if (candles.length === 0) return null;
    const covered = footprintCoveredTimes(marketTrades ?? [], Math.max(60_000, resolutionMs(interval)));
    if (covered.size === 0) return null;
    const withTape = candles.reduce((n, c) => covered.has(c.openTime) ? n + 1 : n, 0);
    return withTape >= candles.length ? null : { withTape, total: candles.length };
  }, [chartType, chartUnavailable, priceTick, candles, marketTrades, interval]);

  /*
   * ── R6 T-1 / A-1: three things that were one switch ──────────────────────
   *
   * `showTrading` gated the position and order LINES, the execution ARROWS and
   * their labels together, and it also emptied the alert levels that travel in
   * the same array. They are three rows in two tabs of the reference, because
   * they are three different things on the chart: a level you are managing, a
   * mark saying a trade happened, and a level you are waiting for.
   */
  const visiblePriceLines = useMemo(() => (priceLines ?? []).filter((line) =>
    line.kind === "alert" ? settings.showAlertLines : settings.showTrading
  ), [settings.showTrading, settings.showAlertLines, priceLines]);
  const visibleTrades = useMemo(() => settings.showExecutionMarks ? (trades ?? []) : [],
    [settings.showExecutionMarks, trades]);
  const visibleMarkers = useMemo(() => (markers ?? []).filter((marker) =>
    marker.category === "alert" ? settings.showAlerts : settings.showEvents
  ), [settings.showAlerts, settings.showEvents, markers]);
  /*
   * R6 SC-4: the best bid and the best ask, as two levels on the plot.
   *
   * Every socket is shared through `lib/marketStream`'s registries (the
   * Binance ticket, the watchlist), so a pane showing the levels costs no
   * second connection. It is opened ONLY while a setting asks for it: a quote
   * feed nobody is looking at is a socket nobody asked for. A pane under
   * replay is not showing the market, so it does not subscribe.
   *
   * R20-10 / R22-02: the status line's readout, the Buy/Sell prices and the
   * lines read ONE quote, from this instrument's own authorised feed
   * (`lib/useChartQuote`: Binance book ticker, a crypto venue's ticker, or
   * the OANDA relay's quote events) — subscribed only while one of them is
   * on, never during replay, never on a chart outside the workstation.
   */
  const quoteFeed = market !== undefined && !replaying && quoteSupported(symbol);
  const showBidAsk = settings.showStatusLine && settings.statusBidAsk && quoteFeed;
  const tradeSide = !replaying && settings.showStatusLine && settings.statusBuySell ? market?.onTradeSide : undefined;
  /* R23 A3: Buy/Sell are quote controls — they carry the bid and ask whenever a current one exists. */
  const chartQuote = useChartQuote(symbol, {
    enabled: quoteFeed && (settings.bidAskLines === "line" || showBidAsk || tradeSide !== undefined),
    relay: { quote: market?.relayQuote ?? null, status: market?.relayStatus ?? null },
  });
  const bookQuote = chartQuote.quote;
  /*
   * R24 C: the quote ROW under the symbol/OHLC line — Sell (bid) · spread ·
   * Buy (ask). Present whenever the status line's Buy/Sell (with an order
   * route) or Bid and ask is on; its presence never depends on the quote
   * itself, so a stale feed or a symbol switch cannot shift the legend.
   */
  const quoteRow = settings.showStatusLine && !replaying && market !== undefined
    && (tradeSide !== undefined || settings.statusBidAsk)
    && paneSize !== "small" && paneSize !== "tiny";
  const quoteReason = chartQuote.reason ?? (quoteFeed ? null : (() => {
    const route = quoteRoute(symbol);
    return route.kind === "none" ? route.reason : null;
  })());
  /*
   * R6 SL-3: the instrument's 24h change, for the status line's last row.
   *
   * The same contract the watchlist reads — a seed through this app's own
   * server and then the mini-ticker stream — so the number beside the bar
   * change is the same number the watchlist row prints, not a second
   * derivation of it. Off by default, as the reference's `Last day change
   * values` is, and subscribed only when it is on: an empty symbol list makes
   * `useWatchlistTickers` open nothing and ask for nothing.
   */
  const dayChangeSymbols = useMemo(
    () => settings.showStatusLine && settings.statusDayChange ? [symbol] : [],
    [settings.showStatusLine, settings.statusDayChange, symbol]);
  const { tickers: dayTickers } = useWatchlistTickers(dayChangeSymbols);
  /**
   * The 24h figure, or null when this feed does not supply one.
   *
   * `changeKnown` is the contract's own flag for "a last price arrived but no
   * open did" — a provider snapshot without a 24h open. The legend renders
   * NOTHING in that case: a dash beside a real bar change reads as a change of
   * zero, which is a number the feed never said.
   */
  const dayChange = useMemo(() => {
    const row = dayTickers[symbol] ?? dayTickers[symbol.toUpperCase()];
    if (row && row.changeKnown !== false && Number.isFinite(row.chgPct)) {
      return { chg: row.chg, chgPct: row.chgPct, last: row.last, basis: "24h" as const };
    }
    /*
     * R23 S2: most feeds publish no 24h open (every venue but Binance here),
     * so the row printed nothing anywhere else. Its defined fallback is the
     * tab title's basis: the newest loaded close against the previous UTC
     * day's last close in the loaded bars — labelled `1D`, explained in its
     * tooltip, and absent on W/M bars or a window holding one day.
     */
    if (!settings.showStatusLine || !settings.statusDayChange) return null;
    const previous = previousDayClose(candles, interval);
    const last = candles.length ? candles[candles.length - 1]!.close : null;
    // The one definition of a change (lib/changeMetric): null on a zero or non-finite base.
    const chgPct = percentChange(last, previous);
    if (previous === null || last === null || chgPct === null) return null;
    return { chg: last - previous, chgPct, last, basis: "1D" as const };
  }, [dayTickers, symbol, settings.showStatusLine, settings.statusDayChange, candles, interval]);
  const applyScale = useCallback((next: PriceScaleState) => {
    setOwnPriceScale(next);
    onPriceScaleChange?.(next);
  }, [onPriceScaleChange]);
  /**
   * First close in view, for the baseline presentation.
   *
   * `baselineRef` seeds the series at creation; `baselineAppliedRef` records
   * what has actually been applied, so the data effect can re-anchor when the
   * dataset changes and skip the call when it has not.
   */
  /** R25 (3B): the share of a NARROW pane's height the status column covers, in percent (0 when wide). */
  const legendColumnRef = useRef<HTMLDivElement | null>(null);
  const [legendReservePct, setLegendReservePct] = useState(0);
  useEffect(() => {
    const column = legendColumnRef.current;
    const host = containerRef.current;
    if (!column || !host || typeof ResizeObserver === "undefined") return;
    const measure = (): void => {
      const height = host.clientHeight;
      const narrow = host.clientWidth > 0 && host.clientWidth < 640;
      const next = !narrow || height <= 0 ? 0
        : Math.min(40, Math.ceil(((column.offsetTop + column.offsetHeight + 8) / height) * 100));
      setLegendReservePct((prev) => (prev === next ? prev : next));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    observer.observe(host);
    measure();
    return () => observer.disconnect();
  }, [chartReady]);
  const baselineRef = useRef(0);
  baselineRef.current = candles[0]?.close ?? baselineRef.current;
  const baselineAppliedRef = useRef<number | null>(null);
  /*
   * R25 review #4: the baseline sits at the middle of the price range IN VIEW.
   *
   * It was the first loaded close — on a 10,000-bar load a price from weeks
   * before anything on screen, so the whole visible chart was one colour.
   * The reference's default puts the base at 50% of the price scale; the
   * midpoint of the visible bars' high/low is that, without depending on the
   * scale margins, and it follows a scroll or zoom (`visibleLogicalRange`).
   */
  const rebaseBaselineRef = useRef<() => void>(() => {});
  rebaseBaselineRef.current = () => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    const bars = candlesRef.current;
    if (!chart || !series || bars.length === 0 || renderKind(mainKindRef.current) !== "baseline") return;
    const range = chart.timeScale().getVisibleLogicalRange();
    const from = Math.max(0, Math.floor(range?.from ?? bars.length - 150));
    const to = Math.min(bars.length - 1, Math.ceil(range?.to ?? bars.length - 1));
    let low = Infinity, high = -Infinity;
    for (let i = from; i <= to; i++) { low = Math.min(low, bars[i]!.low); high = Math.max(high, bars[i]!.high); }
    if (!Number.isFinite(low) || !Number.isFinite(high)) return;
    const reference = (low + high) / 2;
    if (baselineAppliedRef.current !== null && Math.abs(baselineAppliedRef.current - reference) <= (high - low) * 0.002) return;
    baselineAppliedRef.current = reference;
    try {
      (series as ISeriesApi<"Baseline">).applyOptions({ baseValue: { type: "price", price: reference } });
    } catch { /* the series went away */ }
  };
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || renderKind(chartType) !== "baseline") return;
    const onRange = (): void => rebaseBaselineRef.current();
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);
    onRange();
    return () => {
      try { chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange); } catch { /* chart disposed */ }
    };
  }, [chartReady, chartType]);

  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const applyScaleRef = useRef(applyScale);
  applyScaleRef.current = applyScale;

  /**
   * Bring our record of the scale back into line with the library's.
   *
   * Dragging the price axis and double-clicking it are the library's own
   * behaviours — `handleScale.axisPressedMouseMove.price` and
   * `axisDoubleClickReset.price`, both on by default and both deliberately
   * left alone rather than reimplemented. Neither raises an event, and the
   * first of them switches `autoScale` off. Without this the badge would keep
   * claiming "Auto" over a scale the user had dragged, and the next time the
   * state was re-applied the drag would be silently thrown away.
   */
  /** Which axis the series is on, for the callbacks that run outside render. */
  const scalePlacementRef = useRef(settings.scalePlacement);
  scalePlacementRef.current = settings.scalePlacement;

  const reconcileScaleRef = useRef<() => void>(() => {});
  reconcileScaleRef.current = () => {
    const chart = chartRef.current;
    if (!chart) return;
    let auto: boolean;
    // The same axis the effect below writes to — see `scalePlacement` there.
    const side = scalePlacementRef.current === "left" ? "left" : "right";
    try { auto = chart.priceScale(side).options().autoScale; }
    catch { return; }
    if (auto !== scaleRef.current.autoScale) {
      applyScaleRef.current(setPriceScaleAuto(scaleRef.current, auto));
    }
  };
  /*
   * W2D-06: and on the gestures that END an axis drag or reset, wherever the
   * pointer is when they end. The crosshair subscription above only fires over
   * a PANE, so a drag released on the price axis — where every axis drag ends —
   * left the badge and the settings dialog saying `Auto` over a scale the
   * library had already switched to manual, until the pointer happened to
   * cross the plot. Listened for on the window in the capture phase so a drag
   * that ends outside this chart's box still counts, and nothing a child does
   * with the event can hide it. Reading one option is all this costs.
   */
  useEffect(() => {
    const reconcile = (): void => reconcileScaleRef.current();
    const events = ["pointerup", "mouseup", "touchend", "dblclick"] as const;
    for (const type of events) window.addEventListener(type, reconcile, true);
    window.addEventListener(PRICE_SCALE_RECONCILE_EVENT, reconcile);
    return () => {
      for (const type of events) window.removeEventListener(type, reconcile, true);
      window.removeEventListener(PRICE_SCALE_RECONCILE_EVENT, reconcile);
    };
  }, []);

  /*
   * Apply the scale to the chart.
   *
   * Keyed on `chartReady`, which is bumped when the chart is created AND when
   * the main series is swapped for a presentation change — the two moments a
   * price scale can lose what it was told. A candle arriving is neither, so a
   * live update cannot reset the scale; and nothing here recreates a chart to
   * change a mode.
   */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    /*
     * TVP8 round two: the axis the SERIES is bound to.
     *
     * This always wrote to `"right"`. With "Scales placement: left" the series
     * is bound to the left axis (see the effect below), so Logarithmic,
     * Percent, Auto scale and Invert were being applied to an axis nothing was
     * on: three switches in the settings dialog and four items in the axis
     * context menu, all silently inert, in one of the dialog's own modes.
     */
    const side = settings.scalePlacement === "left" ? "left" : "right";
    try {
      /*
       * B-07: only what differs. Re-sending an unchanged `mode` makes the
       * library recompute the range from the data, so recording a drag's
       * `autoScale: false` (W2D-06) used to undo the drag it recorded — see
       * `changedScaleOptions`.
       */
      const current = chart.priceScale(side).options();
      const delta = changedScaleOptions(
        { mode: current.mode, autoScale: current.autoScale, invertScale: current.invertScale },
        {
          mode: LIBRARY_SCALE_MODE[scale.mode],
          autoScale: scale.autoScale,
          invertScale: scale.invert === true,
        });
      if (Object.keys(delta).length > 0) chart.priceScale(side).applyOptions(delta);
    } catch { /* the chart went away between render and effect */ }
  }, [scale, settings.scalePlacement, chartReady]);

  /**
   * Chart-level settings, applied to the engine.
   *
   * TVP7 widened this from two switches to the set the reference's Canvas and
   * Scales tabs actually offer. Every option below is one lightweight-charts
   * already supports; the ones it does not — locking the price-to-bar ratio,
   * suppressing overlapping axis labels — are deliberately not in the model,
   * because a switch that moves nothing is worse than an absent one.
   */
  /*
   * B-08 / B-02: `rightOffset` is applied only when the SETTING changes.
   *
   * The library treats the option as an instruction — scroll so the newest
   * bar sits this many bars from the edge — not as a preference. This effect
   * re-runs on a symbol change, on Replay entry and exit, on every series
   * rebuild and on a theme flip, and each run sent it again: any window the
   * reader had scrolled back to, or a restored one, was thrown to the live
   * edge. Measured here as a saved window landing correctly and then moving.
   */
  const appliedRightOffsetRef = useRef<number | null>(null);
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const placement = settings.scalePlacement;
    const rightOffsetChanged = appliedRightOffsetRef.current !== settings.rightOffsetBars;
    appliedRightOffsetRef.current = settings.rightOffsetBars;
    chart.applyOptions({
      /*
       * R6 C-4: the axis's own type, as the reference's `Scales / Text` row
       * offers it. An empty colour is the theme's own, which is what every
       * chart had before the control existed — so the token keeps deciding
       * unless the user has said otherwise.
       */
      layout: {
        fontSize: settings.scaleFontSize,
        ...(settings.scaleTextColor ? { textColor: settings.scaleTextColor } : {}),
      },
      /*
       * TVP8: the grid and the crosshair had one on/off switch each and no
       * appearance at all, while the tab they live under is the one the
       * reference gives colour, width and style for. An empty colour means
       * "the theme's own", which is what every chart had before these existed
       * and what Reset returns them to — so the theme keeps deciding unless
       * the user has said otherwise.
       */
      /*
       * R6 C-1: one appearance for two directions was one too few.
       *
       * `gridColor` / `gridStyle` were applied to BOTH sets, so a chart could
       * not have a faint horizontal grid and no vertical one — which is the
       * ordinary way to read a price chart and what the reference's two
       * line-style buttons are for. The shared pair stays in the model as the
       * seed these four migrate from (`normalizeChartSettings`); nothing
       * writes it any more, and nothing reads it here.
       */
      grid: {
        vertLines: {
          visible: settings.gridVertical,
          color: canvas.gridVert,
          style: chartGridLineStyle(settings.gridVertStyle),
        },
        horzLines: {
          // R25 C3: drawn by `PriceTicksPrimitive` at its own ticks while it owns the labels.
          visible: settings.gridHorizontal && !customTicks,
          color: canvas.gridHorz,
          style: chartGridLineStyle(settings.gridHorzStyle),
        },
      },
      crosshair: {
        mode: settings.showCrosshair ? CrosshairMode.Normal : CrosshairMode.Hidden,
        /* R24c: the reference's dashed crosshair is 6 on / 6 off (measured at
           2048×1058), the library's LargeDashed — `Dashed` drew 2 / 2. */
        vertLine: {
          width: settings.crosshairWidth as 1 | 2 | 3 | 4,
          style: settings.crosshairStyle === "dashed" ? LineStyle.LargeDashed : lineStyleOf(settings.crosshairStyle),
          ...(settings.crosshairColor ? { color: settings.crosshairColor } : {}),
        },
        horzLine: {
          width: settings.crosshairWidth as 1 | 2 | 3 | 4,
          style: settings.crosshairStyle === "dashed" ? LineStyle.LargeDashed : lineStyleOf(settings.crosshairStyle),
          ...(settings.crosshairColor ? { color: settings.crosshairColor } : {}),
        },
      },
      /*
       * TVP8: the instrument's name behind the bars, as the reference draws
       * it. Off by default — it is the one canvas control that changes what a
       * screenshot of this chart SAYS it is, which is most of what it is for.
       */
      /*
       * R6 C-2: a MODE, not a switch.
       *
       * `replay` is the one the reference has and this product had no way to
       * express: the watermark appears only while the pane is replaying, so a
       * screenshot taken during a replay says that it is one and an ordinary
       * chart carries nothing. `hidden` and `symbol` are the old boolean's two
       * states, and `normalizeChartSettings` migrates it into them.
       */
      watermark: {
        visible: settings.watermarkMode === "replay" ? replaying : settings.watermark,
        text: displayTicker(symbol),
        color: settings.watermarkColor || chartWatermarkColor(),
        fontSize: 64,
        horzAlign: "center",
        vertAlign: "center",
      },
      /*
       * R6 C-4: the axis's own hairline. `borderColor` is per-scale, so the
       * one control writes the price scale on both sides and the time scale —
       * which is what the reference's single `Scales / Lines` swatch does.
       */
      rightPriceScale: {
        visible: placement === "right" || placement === "both",
        alignLabels: settings.noOverlappingLabels,
        borderVisible: Boolean(settings.scaleLineColor),
        ...(settings.scaleLineColor ? { borderColor: settings.scaleLineColor } : {}),
      },
      leftPriceScale: {
        visible: placement === "left" || placement === "both",
        alignLabels: settings.noOverlappingLabels,
        borderVisible: Boolean(settings.scaleLineColor),
        ...(settings.scaleLineColor ? { borderColor: settings.scaleLineColor } : {}),
      },
      // `both` shows the axis on both sides; which side the SERIES is bound to
      // is the effect below, because hiding an axis does not move anything.

      timeScale: {
        ...(rightOffsetChanged ? { rightOffset: settings.rightOffsetBars } : {}),
        timeVisible: true,
        borderVisible: Boolean(settings.scaleLineColor),
        ...(settings.scaleLineColor ? { borderColor: settings.scaleLineColor } : {}),
        /*
         * R6 SC-5(d): `Mon 29`, not `29`.
         *
         * Only the DAY-boundary tick is touched; every other weight — the
         * year, the month, the intraday times — returns `null`, which is the
         * library's own "you format it" and keeps `localization.dateFormat`
         * and the 12/24-hour choice above authoritative over the rest of the
         * axis.
         *
         * R6b-13: OFF is a FUNCTION, never `undefined`. The library merges
         * options with a spread, so `tickMarkFormatter: undefined` overwrote
         * nothing and the ON formatter stayed installed for ever — the row
         * was inert on every chart that had ever had it on, which (the
         * default being ON) is every chart.
         */
        tickMarkFormatter: axisTickFormatter(
          settings.dayOfWeekOnLabels, settings.timeFormat24h, settings.timeZone),
        // R25 §2: grid/label density sized to the labels this axis prints;
        // seconds only on a sub-minute interval (else every Second mark read `hh:mm`).
        secondsVisible: axisShowsSeconds(crosshairIntervalMs(heldInterval)),
        tickMarkMaxCharacterLength: tickMarkCharacterBudget(
          settings.dayOfWeekOnLabels, settings.timeFormat24h, settings.timeZone,
          axisShowsSeconds(crosshairIntervalMs(heldInterval))),
      },
      localization: {
        /*
         * TVP8 round two: the axis groups its thousands, like the legend does.
         *
         * The scale printed `80400.00` while the OHLC readout two inches away
         * printed `77,991.22` and every menu printed `76,845.50` — the same
         * number in two typographies on one screen, and the reference groups
         * its axis too. The library's default formatter is `toFixed`; this is
         * the product's own `fmtPrice`, so there is one answer to "how is a
         * price written here".
         *
         * TVP8 continuation: this formatter REPLACES the series `priceFormat`
         * on the axis rather than post-processing it, which the comment here
         * used to claim it did. `fmtPrice` reads the magnitude of each NUMBER
         * it is handed — `abs >= 100 ? 2 : abs >= 1 ? 4 : 6` — so a SOL scale
         * spanning 60 to 170 printed `170.00` four rows above `90.0000`: two
         * precisions on one axis, on one instrument, against a real feed.
         *
         * The decimals are a property of the INSTRUMENT, so the axis is told
         * them. `axisDigitsRef` is written by the effect that applies
         * `priceFormat` to the series, which is what keeps the two in step and
         * keeps the Symbol tab's control authoritative over both.
         */
        priceFormatter: (price: number) => fmtPriceAt(price, axisDigitsRef.current),
        /*
         * 12-hour labels are built here rather than left to the library: its
         * `timeVisible` formatter is 24-hour and takes no locale. The date
         * half is left alone so the axis keeps the library's own density
         * decisions about when to show a day, a month or a year.
         *
         * R6b-14: BOTH states are a function. `timeFormatter: undefined` was
         * ignored by the same option merge as the tick formatter above, so
         * going back to 24-hours left the 12-hour formatter installed — the
         * row moved once, in one direction, and never again. `lib/chartClock`
         * owns the pair, because the visible axis is not always this chart's.
         *
         * F-03: and it is the WHOLE crosshair label, not its time half — the
         * library prints what this returns and nothing else, so it carries
         * the weekday and the date too (`Sun 04 Oct '26 20:00`; date alone
         * at 1D and up). See `crosshairTimeFormatter`.
         */
        timeFormatter: crosshairTimeFormatter({
          twentyFourHour: settings.timeFormat24h, timeZone: settings.timeZone,
          dateFormat: settings.dateFormat, dayOfWeek: settings.dayOfWeekOnLabels,
          intervalMs: crosshairIntervalMs(heldInterval),
        }),
        // TVP8: the reference offers five, and a reader who writes dates
        // day-first should not have to read an axis that writes them
        // month-first. `dateFormat` is a library option, so this is one line.
        dateFormat: settings.dateFormat,
      },
    });
  }, [
    settings.gridVertical, settings.gridHorizontal, settings.showCrosshair, customTicks,
    settings.scaleFontSize, settings.scalePlacement, settings.rightOffsetBars,
    settings.timeFormat24h, canvas.gridVert, settings.gridVertStyle,
    canvas.gridHorz, settings.gridHorzStyle,
    settings.crosshairColor, settings.crosshairWidth, settings.crosshairStyle,
    settings.watermark, settings.watermarkMode, settings.watermarkColor, replaying,
    settings.scaleTextColor, settings.scaleLineColor, settings.dayOfWeekOnLabels,
    settings.noOverlappingLabels,
    settings.dateFormat, settings.timeZone, symbol, chartReady, heldInterval,
    /*
     * TVP8 round two: and on a theme change.
     *
     * `subscribeChartTheme` re-applies the whole of `baseChartOptions()` when
     * the root theme flips, which silently reverted seven of the controls
     * above — grid colour and style, all three crosshair fields, the axis font
     * size and the watermark — while the settings dialog went on showing the
     * user's values. Re-running here puts the user's choices back on top of
     * the theme's, which is the order they were always meant to be in.
     */
    themeTick,
  ]);

  /**
   * Which SIDE the price series is bound to.
   *
   * The effect above turns the axes on and off, and that is all it ever did:
   * `leftPriceScale.visible` draws an axis, it does not move anything onto it.
   * The main series never declared a `priceScaleId`, so it stayed on the
   * library's default `"right"` — and choosing Left therefore hid the only
   * scale the candles were attached to and revealed an empty one on the other
   * side. A control that does the opposite of its label is worse than one that
   * does nothing, and this dialog's own header forbids both.
   *
   * `priceScaleId` is in `SeriesOptionsCommon`, so it can be re-applied to a
   * live series; the library's own wording ("bind NEW series") describes the
   * default, not a restriction.
   *
   * `both` binds to the right and shows both axes. The left one then labels
   * the same visible range, which is what the reference shows; the engine
   * cannot attach one series to two scales, so it is the axis that is
   * duplicated rather than the data.
   */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const side = settings.scalePlacement === "left" ? "left" : "right";
    try { series.applyOptions({ priceScaleId: side }); }
    catch { /* the series went away between render and effect */ }
  }, [settings.scalePlacement, chartType, chartReady]);

  /**
   * Plot margins, in percent of pane height.
   *
   * Separate from the effect above because `scaleMargins` lives on the price
   * SCALE rather than on the chart, and because the scale this applies to
   * depends on which side the axis is currently drawn.
   */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    /*
     * IO-A8: clamped as a PAIR, because that is what the library requires.
     *
     * Each was clamped to 0.9 on its own here. The dialog allows 50 in each
     * box; fifty and fifty is 1.0; lightweight-charts refuses a sum of one or
     * more by throwing, and the `catch` below — which is there for a chart
     * that has gone away between render and effect — swallowed it. Both
     * `applyOptions` calls were skipped, so BOTH controls became inert with no
     * message, which is the one thing the settings contract forbids outright.
     */
    /*
     * R25 (3B, phone): on a narrow pane the status column (title, values,
     * quote row) covers a quarter of the plot, and the newest candles ran
     * under the Sell box. There the top margin grows to clear the column;
     * a wider pane keeps the user's own margin (the column is a small corner).
     */
    const margins = scaleMarginsFor(Math.max(settings.marginTopPct, legendReservePct), settings.marginBottomPct);
    try {
      // The margins belong to the axis the series is on, for the same reason.
      chart.priceScale(settings.scalePlacement === "left" ? "left" : "right")
        .applyOptions({ scaleMargins: margins });
      chart.priceScale("left").applyOptions({ scaleMargins: margins });
    } catch { /* the chart went away between render and effect */ }
  }, [settings.marginTopPct, settings.marginBottomPct, settings.scalePlacement, chartReady, legendReservePct]);

  /** Auto-fit both axes and return the scale to its default. */
  const resetView = useCallback(() => {
    applyScale(resetPriceScale());
    shortcutRangeRef.current = null;
    setActiveRange(null);
    try { chartRef.current?.timeScale().fitContent(); }
    catch { /* nothing loaded yet */ }
  }, [applyScale]);

  /*
   * The reset signal, honoured once per change.
   *
   * The first render is not a reset: a pane that has just been restored with a
   * saved range must keep it. `useRef` seeded from the prop is what makes the
   * initial value inert.
   */
  const goToSignalRef = useRef(goTo?.signal ?? 0);
  useEffect(() => {
    const signal = goTo?.signal ?? 0;
    if (signal === goToSignalRef.current || !goTo) return;
    goToSignalRef.current = signal;
    const chart = chartRef.current;
    if (!chart) return;
    try {
      // Keep the span the user is on and move it, rather than framing an
      // arbitrary window around the date: "go to" is a scroll, not a zoom.
      const current = chart.timeScale().getVisibleRange();
      const span = current ? Number(current.to) - Number(current.from) : 0;
      const centre = Math.floor(goTo.time / 1000);
      if (span > 0) {
        chart.timeScale().setVisibleRange({
          from: (centre - span / 2) as UTCTimestamp,
          to: (centre + span / 2) as UTCTimestamp,
        });
      }
    } catch { /* the range is not loaded; the view stays where it is */ }
  }, [goTo]);

  /*
   * Keep the replayed bar on screen.
   *
   * Deliberately a SCROLL and not a fit, for the same reason `goTo` above is:
   * Replay should not re-zoom a window the reader chose. Entering Replay moves
   * the window so the horizon bar sits at the right edge; stepping moves it
   * only when the new bar would otherwise fall off that edge, which is what
   * makes a step look like one bar being appended rather than the chart
   * jumping. Panning back to look at earlier history is left alone until the
   * horizon catches up with the edge again.
   */
  const replayAnchorRef = useRef<number | null>(null);
  /*
   * B-02: the window the reader was on when the session began.
   *
   * Every session scrolls the chart to keep its horizon on screen, and nothing
   * scrolled it back: Start → step 3 → Exit, twice, left the live chart on two
   * candles across 1,334px. So the window is snapshotted on the way in and
   * restored on the way out — as a LOGICAL range, which keeps the zoom and any
   * empty space past the last bar, anchored on the time of its last visible
   * bar so it lands on the same bars even if the array under it moved.
   */
  const replaySnapshotRef = useRef<{
    dataset: string | null;
    logical: { from: number; to: number };
    anchorTime: number;
    anchorIndex: number;
  } | null>(null);
  useEffect(() => {
    const previous = replayAnchorRef.current;
    replayAnchorRef.current = replayAnchorTime;
    if (replayAnchorTime === null) {
      const snapshot = replaySnapshotRef.current;
      replaySnapshotRef.current = null;
      if (previous === null || !snapshot) return;
      // After this commit's data pass, which is what puts the live bars back.
      requestAnimationFrame(() => {
        const chart = chartRef.current;
        if (!chart || disposalRef.current.disposed) return;
        if (datasetKeyRef.current !== snapshot.dataset) return;
        try {
          const scale = chart.timeScale();
          const x = scale.timeToCoordinate(snapshot.anchorTime as UTCTimestamp);
          const index = x === null ? null : scale.coordinateToLogical(x);
          const shift = index === null ? 0 : index - snapshot.anchorIndex;
          scale.setVisibleLogicalRange({
            from: snapshot.logical.from + shift, to: snapshot.logical.to + shift,
          });
        } catch { /* the live bars have not landed; the view stays where it is */ }
      });
      return;
    }
    const chart = chartRef.current;
    if (!chart) return;
    try {
      const scale = chart.timeScale();
      const current = scale.getVisibleRange();
      const anchor = Math.floor(replayAnchorTime / 1000);
      if (!current) { scale.fitContent(); return; }
      const span = Number(current.to) - Number(current.from);
      const entering = previous === null;
      if (entering) {
        const logical = scale.getVisibleLogicalRange();
        const x = scale.timeToCoordinate(current.to);
        const anchorIndex = x === null ? null : scale.coordinateToLogical(x);
        replaySnapshotRef.current = logical && anchorIndex !== null
          ? {
              dataset: datasetKeyRef.current,
              logical: { from: logical.from, to: logical.to },
              anchorTime: Number(current.to), anchorIndex,
            }
          : null;
      }
      if (!entering && anchor <= Number(current.to)) return;
      if (span > 0) {
        scale.setVisibleRange({
          from: (anchor - span) as UTCTimestamp,
          to: anchor as UTCTimestamp,
        });
      }
    } catch { /* the range is not loaded; the view stays where it is */ }
  }, [replayAnchorTime]);

  /*
   * Frame the chart when a comparison arrives or leaves.
   *
   * `undefined` on the ref means "first render": a pane restored from a saved
   * workspace already carries the comparison and its range, and re-framing it
   * would throw that range away — the same reasoning the `goTo` handler gives
   * for seeding its own ref from the prop.
   */
  const compareFitRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const key = compareFitKey ?? null;
    if (compareFitRef.current === undefined) { compareFitRef.current = key; return; }
    if (compareFitRef.current === key) return;
    compareFitRef.current = key;
    // Nothing drawn yet: the dataset's own framing (`frameDataset`) decides,
    // and a comparison restored with the workspace is not an arrival (B-08).
    if (framedKeyRef.current === null) return;
    try { chartRef.current?.timeScale().fitContent(); } catch { /* data is landing */ }
    shortcutRangeRef.current = null;
    setActiveRange(null);
  }, [compareFitKey]);

  const onChartContextMenuRef = useRef(onChartContextMenu);
  onChartContextMenuRef.current = onChartContextMenu;
  /** W2A-11: a right-click on any legend row — price pane or study pane — is the legend's menu. */
  const hasChartMenu = onChartContextMenu !== undefined;
  const openLegendMenu = useMemo(() => hasChartMenu
    ? (at: { x: number; y: number }) => onChartContextMenuRef.current?.({
      ...at, drawingId: null, price: null, region: "legend",
    }) : undefined, [hasChartMenu]);

  /*
   * ── TVP8: the lines the "Scales and lines" tab is named for ──────────────
   *
   * That tab had seven controls and every one of them was a SCALE. The
   * reference's equivalent is mostly about lines: the dashed last-price line
   * running back across the plot, the price tag on the scale, and the colour,
   * width and style of each. All three are series options here, so the
   * controls are real rather than decorative — which is the standard
   * `lib/chartSettings.ts` sets for adding one at all.
   *
   * Applied in an effect rather than at creation because a settings change
   * must not rebuild the series: rebuilding is a remount, and a remount is the
   * flicker this chart is built to avoid.
   */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    try {
      series.applyOptions({
        priceLineVisible: settings.lastValueLine,
        priceLineColor: settings.lastValueLineColor,
        priceLineWidth: settings.lastValueLineWidth as 1 | 2 | 3 | 4,
        priceLineStyle: lineStyleOf(settings.lastValueLineStyle),
        // F-03-R / A8: always off. `BarCountdownPrimitive` is the price tag,
        // and `settings.lastValueLabel` reaches it as `ownsPriceRow` — one
        // label, one colour, one anchor, whatever the countdown is doing.
        lastValueVisible: false,
      });
    } catch { /* the series went away between render and effect */ }
  }, [
    settings.lastValueLine, settings.lastValueLineColor, settings.lastValueLineWidth,
    settings.lastValueLineStyle, chartType, chartReady,
  ]);

  /*
   * TVP8: the canvas ground.
   *
   * Transparent by default, so the pane's own surface shows through and the
   * theme keeps deciding — that is what every chart had and it is the right
   * default. The gradient is the reference's, and it is the one canvas choice
   * that changes how a chart reads in a screenshot.
   */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    try {
      /*
       * R6 C-2: the ground has a colour of its own.
       *
       * `""` is transparent — the pane's own surface shows through and the
       * theme keeps deciding, which is what every chart had and is still the
       * default. A chosen colour is the solid ground, or the TOP of the
       * gradient with the pane showing through beneath it, so the two
       * controls in that row compose instead of one cancelling the other.
       */
      const ground = canvas.ground || "rgba(0,0,0,0)";
      /*
       * R6b-18: the gradient has two wells and both ends are real.
       *
       * It used to be 6% of accent blue over transparent — three points of
       * luminance across the whole plot, i.e. a dropdown option that moved
       * nothing a user could see. `resolveBackgroundGradient` derives the
       * theme pair from the surface and the ink instead, and the second well
       * is the reference's own second well.
       */
      const gradient = resolveBackgroundGradient(
        canvas.ground, settings.backgroundColor2);
      chart.applyOptions({
        layout: settings.backgroundGradient
          ? {
              background: {
                type: ColorType.VerticalGradient,
                topColor: gradient.top,
                bottomColor: gradient.bottom,
              },
            }
          : { background: { type: ColorType.Solid, color: ground } },
      });
    } catch { /* disposed */ }
    // The theme rewrites `layout.background`; the user's choice goes back on top.
  }, [
    settings.backgroundGradient, canvas.ground, settings.backgroundColor2,
    chartReady, themeTick,
  ]);

  const resetSignalRef = useRef(resetSignal);
  useEffect(() => {
    if (resetSignal === resetSignalRef.current) return;
    resetSignalRef.current = resetSignal;
    resetView();
  }, [resetSignal, resetView]);

  /*
   * ── One time axis for every pane ───────────────────────────────────────
   *
   * Two defects lived here, and together they let the price pane and its
   * study panes come apart after an ordinary pan:
   *
   * 1. The sync ran at most once a frame and DROPPED everything else. A drag
   *    emits several range changes per frame, so the last position of a drag
   *    was usually one that never reached the other panes — they stopped where
   *    the drag was a frame or two before it ended. A throttle needs a
   *    trailing edge; this one now keeps the latest range and applies it when
   *    the frame releases.
   * 2. It sent a TIME range. A time range can only name bars that exist, so a
   *    pan into the empty space right of the last bar was clamped by every
   *    target: the price pane showed whitespace, the RSI under it did not, and
   *    the crosshair line across the panes stopped being one line. So the
   *    LOGICAL range — bar offsets, including the empty slots past the end — is
   *    what is copied, anchored on a bar both panes hold: a study pane holds
   *    the window its study was computed over, not the whole history, so the
   *    same bar has a different index in each pane. The time range remains
   *    the fallback for a target that does not hold the anchor yet.
   *
   * ── B-01: the main chart drives, and only a person moves it from below ──
   *
   * After a reload with a comparison and two studies, the price pane drew
   * twenty-five days of candles while the time axis, both study panes and the
   * Data window described seven — the price under the cursor was another
   * bar's. Two holes, both on this path:
   *
   * - A study pane's range was broadcast whenever it changed. A pane changes
   *   range on its own every time its data lands — the library's default
   *   window for a new series, then the one its window recomputes to — and
   *   that accidental window was pushed onto the price chart, which zoomed to
   *   it. Which push won depended on which response landed last, so the same
   *   saved state opened three different ways. A study pane now moves the
   *   others only while a PERSON is moving it (`paneGestureRef`); otherwise it
   *   follows the price chart, and is re-aligned to it every time its data
   *   lands (`registerIndicatorPane`).
   * - The price chart's own changes were dropped, not queued, while any sync
   *   was in flight — so a fit that landed in that frame (a comparison
   *   arriving, a dataset landing) never reached the panes. The trailing edge
   *   above only ever caught what reached it; the price chart's events now
   *   always do, and are ignored only while the price chart is itself
   *   following a pane a person is dragging.
   */
  const alignChart = (
    from: IChartApi, target: IChartApi, range: { from: number; to: number },
  ): void => {
    const logical = from.timeScale().getVisibleLogicalRange();
    const anchor = range.to as UTCTimestamp;
    const indexOf = (chart: IChartApi): number | null => {
      const scale = chart.timeScale();
      const x = scale.timeToCoordinate(anchor);
      return x === null ? null : scale.coordinateToLogical(x);
    };
    const sourceIndex = logical ? indexOf(from) : null;
    try {
      const targetIndex = sourceIndex !== null ? indexOf(target) : null;
      if (logical && sourceIndex !== null && targetIndex !== null) {
        const shift = targetIndex - sourceIndex;
        target.timeScale().setVisibleLogicalRange({
          from: logical.from + shift, to: logical.to + shift,
        });
      } else {
        target.timeScale().setVisibleRange({
          from: range.from as UTCTimestamp, to: range.to as UTCTimestamp,
        });
      }
    } catch { /* the target has not loaded this range yet */ }
  };
  syncPaneRangesRef.current = (source, range) => {
    if (disposalRef.current.disposed) return;
    if (syncingPaneRangeRef.current) { pendingPaneRangeRef.current = { source, range }; return; }
    syncingPaneRangeRef.current = true;
    if (source !== "price") priceFollowingRef.current = true;
    const targets: Array<[string, IChartApi]> = [
      ...(chartRef.current ? [["price", chartRef.current] as [string, IChartApi]] : []),
      ...paneChartRefs.current,
    ];
    const from = targets.find(([id]) => id === source)?.[1];
    if (from) {
      for (const [id, chart] of targets) {
        if (id !== source) alignChart(from, chart, range);
      }
    }
    requestAnimationFrame(() => {
      syncingPaneRangeRef.current = false;
      priceFollowingRef.current = false;
      const pending = pendingPaneRangeRef.current;
      pendingPaneRangeRef.current = null;
      if (pending) syncPaneRangesRef.current(pending.source, pending.range);
    });
  };

  /** Publish a span upwards, unless it is the one already published. */
  const publishRange = useCallback((range: { from: number; to: number }) => {
    if (!rangeChanged(publishedRangeRef.current, range)) return;
    publishedRangeRef.current = range;
    onRangeRef.current?.(range);
  }, []);

  /**
   * Release `applyingRangeRef` after the library has emitted its own change
   * event, and remember the timer so a pane that closes first can cancel it.
   */
  const releaseAppliedRange = useCallback(() => {
    const timer = window.setTimeout(() => {
      applyingRangeRef.current = false;
      rangeReleaseRef.current = rangeReleaseRef.current.filter((t) => t !== timer);
    }, 0);
    rangeReleaseRef.current.push(timer);
  }, []);

  /** Whether a person has pressed, dragged or wheeled this study pane just now. */
  const paneGestureActive = (id: string): boolean => {
    const touched = paneGestureRef.current.get(id);
    return touched !== undefined && performance.now() - touched <= PANE_GESTURE_GRACE_MS;
  };

  /** Bring one study pane onto the price chart's window. */
  const alignPaneToPrice = (pane: IChartApi): void => {
    const price = chartRef.current;
    if (!price || disposalRef.current.disposed) return;
    const current = price.timeScale().getVisibleRange();
    if (!current || typeof current.from !== "number" || typeof current.to !== "number") return;
    alignChart(price, pane, { from: current.from, to: current.to });
  };
  const alignPaneToPriceRef = useRef(alignPaneToPrice);
  alignPaneToPriceRef.current = alignPaneToPrice;

  /*
   * Called on mount AND every time the pane's data lands (`IndicatorPane`
   * reports itself ready after each data pass), which is exactly when its
   * window has just been moved by something other than a person.
   *
   * Aligned twice: now, and once more on the next frame. The library applies
   * a requested range at its next draw, so a price chart with a fit still
   * pending reports its OLD window here; the second pass reads the window it
   * actually settled on. The price chart's own range event covers the same
   * case from the other side — either is enough, and they cannot disagree.
   */
  const registerIndicatorPane = useCallback((id: string, chart: IChartApi | null) => {
    const listeners = paneGestureListenersRef.current;
    if (!chart) {
      paneChartRefs.current.delete(id);
      listeners.get(id)?.off();
      listeners.delete(id);
      paneGestureRef.current.delete(id);
      return;
    }
    paneChartRefs.current.set(id, chart);
    let el: HTMLElement | null = null;
    try { el = chart.chartElement(); } catch { /* disposed */ }
    if (el && listeners.get(id)?.el !== el) {
      listeners.get(id)?.off();
      const host = el;
      const mark = (): void => {
        paneGestureRef.current.set(id, performance.now());
        /*
         * And when the person lets go, the price chart is the truth again:
         * every study pane is brought onto it once. Mid-gesture a pane's data
         * can land while the price chart is still applying the pane's last
         * range, and the two can come to rest a bar apart; this is the frame
         * that says which one wins.
         */
        if (gestureSettleRef.current !== null) window.clearTimeout(gestureSettleRef.current);
        gestureSettleRef.current = window.setTimeout(() => {
          gestureSettleRef.current = null;
          for (const pane of paneChartRefs.current.values()) alignPaneToPriceRef.current(pane);
        }, PANE_GESTURE_GRACE_MS + 50);
      };
      const markIfPressed = (event: MouseEvent): void => { if (event.buttons !== 0) mark(); };
      const presses = ["pointerdown", "mousedown", "touchstart", "touchmove", "wheel"] as const;
      for (const type of presses) host.addEventListener(type, mark, { capture: true, passive: true });
      host.addEventListener("pointermove", markIfPressed, { capture: true, passive: true });
      host.addEventListener("mousemove", markIfPressed, { capture: true, passive: true });
      listeners.set(id, {
        el: host,
        off: () => {
          for (const type of presses) host.removeEventListener(type, mark, { capture: true });
          host.removeEventListener("pointermove", markIfPressed, { capture: true });
          host.removeEventListener("mousemove", markIfPressed, { capture: true });
        },
      });
    }
    alignPaneToPriceRef.current(chart);
    requestAnimationFrame(() => {
      if (paneChartRefs.current.get(id) === chart) alignPaneToPriceRef.current(chart);
    });
  }, []);

  /*
   * A study pane moves the others only while a person is moving it.
   *
   * A grace period after the last press, move or wheel covers the library's
   * own easing at the end of a drag and a kinetic touch scroll; a pane whose
   * data lands outside it is following, not leading.
   */
  const indicatorPaneRange = useCallback((id: string, range: { from: number; to: number }) => {
    if (!paneGestureActive(id)) return;
    syncPaneRangesRef.current(id, range);
  }, []);

  /*
   * R25 (final-1 #4): a crosshair placed FROM ANOTHER PANE (a study pane, a
   * synced chart) shows only its vertical line here — the price it would
   * anchor at (the bar's close) is a price nobody pointed at. The horizontal
   * line and its label come back the moment the pointer is on this pane.
   */
  const syncedHorzHiddenRef = useRef(false);
  const showSyncedHorz = useCallback((show: boolean): void => {
    const chart = chartRef.current;
    if (!chart || syncedHorzHiddenRef.current === !show) return;
    syncedHorzHiddenRef.current = !show;
    try { chart.applyOptions({ crosshair: { horzLine: { visible: show, labelVisible: show } } }); }
    catch { /* the chart went away */ }
  }, []);
  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;
    const own = (): void => showSyncedHorz(true);
    host.addEventListener("pointermove", own);
    host.addEventListener("pointerenter", own);
    return () => { host.removeEventListener("pointermove", own); host.removeEventListener("pointerenter", own); };
  }, [chartReady, showSyncedHorz]);

  const indicatorPaneHover = useCallback((time: number | null) => {
    setIndicatorHoverTime((current) => current === time ? current : time);
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;
    if (time === null) {
      chart.clearCrosshairPosition();
      return;
    }
    const list = candlesRef.current;
    const index = snapToBarIndexBy(list, time, (bar) => bar.openTime / 1000);
    if (index < 0) {
      chart.clearCrosshairPosition();
      return;
    }
    const bar = list[index]!;
    showSyncedHorz(false);
    chart.setCrosshairPosition(bar.close, (bar.openTime / 1000) as UTCTimestamp, series);
  }, [showSyncedHorz]);

  /**
   * The readout for one bar, taken from whichever series is actually drawn.
   *
   * `canonicalIndex` indexes the exchange candles and `displayIndex` the
   * transform output; a caller supplies whichever it knows and this resolves
   * the rest. The two are the same number for Heikin Ashi, which emits one bar
   * per canonical bar, and unrelated for Renko, which emits bricks.
   */
  const buildLegend = useCallback(
    (canonicalIndex: number, displayIndex: number): LegendBar | null => {
      const kind = legendSource(mainKindRef.current);
      const list = candlesRef.current;
      if (kind === "tradeBar") {
        const trade = displayRef.current[displayIndex];
        if (!trade) return null;
        const prev = displayIndex > 0 ? displayRef.current[displayIndex - 1]!.close : trade.open;
        const chg = trade.close - prev;
        return { kind, open: trade.open, high: trade.high, low: trade.low, close: trade.close,
          volume: (trade as OhlcBar & { volume?: number }).volume ?? null, chg,
          chgPct: prev !== 0 ? chg / prev * 100 : 0 };
      }
      if (kind === "canonical") {
        const c = list[canonicalIndex];
        if (!c) return null;
        const prevClose = canonicalIndex > 0 ? list[canonicalIndex - 1]!.close : c.open;
        const chg = c.close - prevClose;
        const partial = partialCalendarBarNote(c, Date.now());
        return {
          kind, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume,
          chg, chgPct: prevClose !== 0 ? (chg / prevClose) * 100 : 0, ...(partial ? { partial } : {}),
        };
      }
      const display = displayRef.current;
      const bar = display[displayIndex];
      if (!bar) return null;
      const prevClose = displayIndex > 0 ? display[displayIndex - 1]!.close : bar.open;
      const chg = bar.close - prevClose;
      const chgPct = prevClose !== 0 ? (chg / prevClose) * 100 : 0;
      if (kind === "heikinAshi") {
        // The body on screen, described by its own numbers — and the canonical
        // traded volume, which the transform has not touched and must not
        // pretend to have.
        const canonical = list[canonicalIndex];
        const partial = canonical ? partialCalendarBarNote(canonical, Date.now()) : null;
        return {
          kind, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
          volume: canonical ? canonical.volume : null, chg, chgPct, ...(partial ? { partial } : {}),
        };
      }
      if (kind === "pointFigureColumn") {
        if (!isPointFigureColumn(bar)) return null;
        return {
          kind, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
          volume: null, chg, chgPct,
          brick: { direction: bar.direction, size: bar.boxSize, sourceOpenTime: bar.sourceOpenTime },
        };
      }
      if (kind === "kagiPoint" || kind === "lineBreakLine") {
        return {
          kind, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
          volume: null, chg, chgPct,
        };
      }
      // Renko. A brick has an open and a close and nothing else that a candle
      // readout would name: its "high" and "low" are the same two numbers, it
      // spans no period, and it has no volume. So the renderer is given the
      // brick itself and prints a brick, not a fabricated OHLC row.
      if (!isRenkoBrick(bar)) return null;
      return {
        kind, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
        volume: null, chg, chgPct,
        brick: { direction: bar.direction, size: bar.size, sourceOpenTime: bar.sourceOpenTime },
      };
    }, []);

  /** The drawn bar standing for a canonical bar, or -1 when there is none. */
  const displayIndexFor = useCallback((canonicalIndex: number): number => {
    const kind = legendSource(mainKindRef.current);
    if (kind === "canonical") return -1;
    if (kind === "tradeBar") {
      const candle = candlesRef.current[canonicalIndex];
      return candle ? snapToBarIndexBy(displayRef.current, Math.floor(candle.openTime / 1000),
        (bar) => Math.floor(bar.openTime / 1000)) : -1;
    }
    if (kind === "heikinAshi") return canonicalIndex;
    const candle = candlesRef.current[canonicalIndex];
    if (!candle) return -1;
    return snapToBarIndexBy(
      displayRef.current, Math.floor(candle.openTime / 1000),
      (bar) => Math.floor(canonicalOpenTime(bar) / 1000)
    );
  }, []);

  const legendAtCanonical = useCallback((i: number): LegendBar | null =>
    buildLegend(i, displayIndexFor(i)), [buildLegend, displayIndexFor]);

  /** The readout shown when the pointer is not on the plot: the newest bar. */
  const latestLegend = useCallback((): LegendBar | null => {
    const n = candlesRef.current.length;
    if (n === 0) return null;
    if (legendSource(mainKindRef.current) !== "canonical" && legendSource(mainKindRef.current) !== "heikinAshi") {
      const last = displayRef.current.length - 1;
      return last < 0 ? null : buildLegend(n - 1, last);
    }
    return legendAtCanonical(n - 1);
  }, [buildLegend, legendAtCanonical]);

  // Create the chart once.
  useEffect(() => {
    if (!containerRef.current) return;
    const overlayEntries = overlayRefs.current;
    const paneCharts = paneChartRefs.current;
    const guard = createDisposalGuard();
    disposalRef.current = guard;
    const chart = createChart(containerRef.current, baseChartOptions());
    // The margin is set while the chart is still empty, where it moves
    // nothing; afterwards only a CHANGE of the setting re-applies it.
    chart.timeScale().applyOptions({ rightOffset: settings.rightOffsetBars });
    appliedRightOffsetRef.current = settings.rightOffsetBars;
    const unsubscribeTheme = subscribeChartTheme(chart);
    const vol = chart.addHistogramSeries({
      priceFormat: { type: "volume" },
      priceScaleId: "vol",
      color: chartMuted(),
      // Volume has its own hidden scale, so its last-value badge landed in the
      // price column on top of whatever level sat nearest the low — "4.47K"
      // was printed over the S1 support label. The figure is in the legend.
      lastValueVisible: false,
      priceLineVisible: false,
    });
    const volMa = chart.addLineSeries({
      priceScaleId: "vol", lineWidth: 1, color: VOLUME_MA,
      lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
      priceFormat: { type: "volume" },
    });
    // R24c: the reference's Volume sits in the bottom fifth of the price pane.
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });

    /*
     * The crosshair, and the one place a synthetic time could escape.
     *
     * `param.time` is a position on the axis the chart is currently drawing.
     * For every presentation and for Heikin Ashi that axis is canonical
     * exchange time and the value can be published as-is. For Renko it is a
     * RENDERING time: bricks are anchored to the bar that completed them and
     * stepped forward a second at a time when one bar completes several, so
     * the number under the pointer is not a market timestamp and must never
     * reach another pane, an indicator pane, or anything else that will treat
     * it as one. What leaves here is `sourceOpenTime` — the canonical bar —
     * or nothing at all.
     */
    chart.subscribeCrosshairMove((param: MouseEventParams) => {
      if (guard.disposed) return;
      // The library's own axis drag turns auto-fit off without telling anyone.
      // Reading it back on pointer activity keeps the badge honest about what
      // the scale is actually doing, rather than about what was last asked for.
      reconcileScaleRef.current();
      const raw = param.time as number | undefined;
      const publish = (canonical: number | null): void => {
        hoverTimeRef.current = canonical;
        setIndicatorHoverTime((current) => current === canonical ? current : canonical);
        /*
         * R25 review M2: not an ECHO. A mirrored crosshair (set by
         * `applyMirror` from another pane) raises this same event with no
         * pointer behind it; broadcasting it sent the time back to the pane
         * the user is hovering, which re-mirrored and snapped that pane's own
         * horizontal line to the bar's close. Only a pointer-driven move, or
         * a programmatic one while this pane is not mirroring another, is published.
         */
        if (param.sourceEvent === undefined && canonical !== null && mirroredRef.current !== null) return;
        // A pointer on THIS pane makes it the source, not a mirror (theme-3 #8).
        if (param.sourceEvent !== undefined) mirroredRef.current = null;
        // Guarded by a ref so the subscription does not have to be torn down
        // when the callback changes.
        onCrosshairRef.current?.(canonical);
      };
      if (raw == null) {
        publish(null);
        setLegend(latestLegend());
        return;
      }
      /*
       * Keyed on the TYPE's time base, not on its transform.
       *
       * `transform !== null && transform !== "heikinAshi"` is what
       * `isSyntheticTimeBase` was extracted to replace, and Range — which
       * applies no candle transform but has a time base of its own — took the
       * canonical branch here and published its synthetic ordering key to
       * cross-pane crosshair sync. The comment above this block calls it "the
       * one place a synthetic time could escape".
       */
      if (isSyntheticTimeBase(mainKindRef.current)) {
        const display = displayRef.current;
        const brickIndex = snapToBarIndexBy(
          display, raw, (bar) => Math.floor(bar.openTime / 1000));
        const brick = brickIndex >= 0 ? display[brickIndex] : undefined;
        const canonical = brick ? Math.floor(canonicalOpenTime(brick) / 1000) : null;
        publish(canonical);
        setLegend(brickIndex < 0 ? latestLegend() : buildLegend(
          canonical === null ? -1
            : snapToBarIndexBy(candlesRef.current, canonical,
              (c) => Math.floor(c.openTime / 1000)),
          brickIndex
        ));
        return;
      }
      publish(raw);
      const i = timeIndexRef.current.get(raw);
      setLegend(i === undefined ? latestLegend() : legendAtCanonical(i));
    });

    mirrorLegendRef.current = (timeSec) => {
      if (guard.disposed) return;
      if (timeSec === null) { setLegend(latestLegend()); return; }
      const i = timeIndexRef.current.get(timeSec);
      setLegend(i === undefined ? latestLegend() : legendAtCanonical(i));
    };

    endHoverRef.current = () => {
      if (guard.disposed) return;
      chart.clearCrosshairPosition();
      hoverTimeRef.current = null;
      setIndicatorHoverTime((current) => current === null ? current : null);
      onCrosshairRef.current?.(null);
      setLegend(latestLegend());
    };

    chart.timeScale().subscribeVisibleTimeRangeChange((range) => {
      // A range we just applied ourselves would otherwise bounce back to the
      // pane that sent it, and the two would chase each other.
      if (guard.disposed) return;
      if (applyingRangeRef.current || !range) return;
      const from = range.from as number;
      const to = range.to as number;
      if (!Number.isFinite(from) || !Number.isFinite(to)) return;
      // The window on screen, readable from the page (acceptance checks of the
      // range row read it); a DOM write, not React state.
      const host = containerRef.current;
      if (host) { host.dataset.visibleFrom = String(from); host.dataset.visibleTo = String(to); }
      // A viewport the user has panned away from is no longer the shortcut's —
      // but the library's own snap-to-bars on the way in is not a pan.
      if (shortcutRangeRef.current !== null
        && !sameViewport(shortcutRangeRef.current, { from, to })) {
        shortcutRangeRef.current = null;
        setActiveRange((current) => current === null ? current : null);
      }
      publishRange({ from, to });
      reportViewportSoon();
      // Following a pane a person is dragging: that pane is the source, and
      // echoing its own range back at it is how two panes chase each other.
      if (priceFollowingRef.current) return;
      syncPaneRangesRef.current("price", { from, to });
    });

    chartRef.current = chart;
    volRef.current = vol;
    volMaRef.current = volMa;
    setChartCreated((n) => n + 1);
    return () => {
      // Nothing that was already in flight — a queued frame, a pending
      // release timer, a crosshair event mid-delivery — may run against the
      // chart after this line.
      guard.dispose();
      for (const timer of rangeReleaseRef.current) window.clearTimeout(timer);
      rangeReleaseRef.current = [];
      applyingRangeRef.current = false;
      publishedRangeRef.current = null;
      unsubscribeTheme();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      overlayEntries.clear();
      paneCharts.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The container is detached before the cleanup above runs; stop the library
  // measuring it in between. See `lib/chartLifecycle`.
  useDetachChartObserver(chartRef);

  /*
   * The main price series lives in its own effect so the presentation can be
   * changed without recreating the chart. Swapping the series keeps the time
   * scale — and therefore the viewport — exactly where the user left it; only
   * the series is torn down, and the data effect below repaints into the new
   * one. `chartReady` is bumped so the drawing layers, which hold a reference
   * to the series for price/coordinate conversion, remount against it.
   */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    /*
     * The baseline's reference: the first close the chart currently holds.
     *
     * Read from a ref rather than a dependency so a new candle does not
     * recreate the series — the reference is meant to be the start of what the
     * user is looking at, and re-anchoring it on every tick would make the
     * whole chart change colour as bars arrive.
     */
    const series = addMainSeries(chart, chartType, baselineRef.current);
    seriesRef.current = series;
    mainKindRef.current = chartType;
    mainSeriesDirtyRef.current = true;
    setChartReady((n) => n + 1);
    return () => {
      // When the whole chart went away the series went with it, and asking a
      // disposed chart to remove it throws.
      if (chartRef.current !== chart) return;
      chart.removeSeries(series);
      if (seriesRef.current === series) seriesRef.current = null;
    };
  }, [chartType, chartCreated]);

  /**
   * Series appearance, from the reference's "Symbol" tab.
   *
   * Body / borders / wicks and the two direction colours were fixed literals
   * in `addMainSeries`, so the one tab the reference gives the most controls to
   * gave this product none. They are applied here rather than at creation
   * because changing a colour must not rebuild the series and lose the view.
   *
   * Hollow candles and High-low already express themselves through those same
   * four colour slots (an empty up body, transparent bodies), so this leaves
   * them alone: a user's up colour is theirs to choose, but a hollow candle
   * that fills itself in is no longer a hollow candle.
   */
  const { upColor, downColor, candleBody, candleBorders, candleWicks } = settings;
  /*
   * R6 S-2: a border and a wick have their own pair.
   *
   * They were drawn in the BODY's colours, so `Borders` and `Wick` could be
   * switched off and never coloured, while the series has carried
   * `borderUpColor` / `borderDownColor` / `wickUpColor` / `wickDownColor`
   * since lightweight-charts 4. `normalizeChartSettings` seeds all four from
   * the body, so a workspace that predates the split draws exactly what it
   * drew before — and a user who sets one gets the one they set.
   */
  const {
    borderUpColor, borderDownColor, wickUpColor, wickDownColor,
  } = settings;

  /**
   * The volume histogram's colours, resolved once rather than once per bar.
   *
   * They follow the user's own candle colours toward the chart surface, so
   * recolouring the series recolours the volume under it, and a theme change
   * re-mixes against the new surface instead of leaving dark-theme literals on
   * a white chart. `themeTick` is the dependency that makes the second half of
   * that true — the tokens it reads live on the document, not in React.
   */
  /*
   * R24c: the Volume indicator's OWN colours (the reference's #26A69A /
   * #EF5350 at 50 %), not the candles' — composited as rgba over whatever the
   * plot is, which is what the reference measures as (19,83,77) / (120,42,40)
   * on black. `Color based on previous close` compares with the prior close.
   */
  const { volumeUpColor, volumeDownColor, volumePreviousClose } = settings;
  const volumeBarColor = useMemo(() => {
    const upBar = rgbaOf(volumeUpColor);
    const downBar = rgbaOf(volumeDownColor);
    return (open: number, close: number, previousClose?: number | null): string =>
      (volumePreviousClose && previousClose != null ? close >= previousClose : close >= open) ? upBar : downBar;
  }, [volumeUpColor, volumeDownColor, volumePreviousClose]);
  /*
   * The live tick path reads the palette through a ref, not a closure.
   *
   * Putting `volumeBarColor` in the market-feed effect's dependencies would
   * tear down and re-open the websocket subscription every time the user
   * changed a candle colour or flipped the theme. The feed's identity depends
   * on the symbol and the interval; the colour of the bar it paints does not.
   */
  const volumeBarColorRef = useRef(volumeBarColor);
  volumeBarColorRef.current = volumeBarColor;
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || renderKind(chartType) !== "candles") return;
    /*
     * Three presentations own their own body colour and must not be repainted
     * from the candle settings. Hollow and high-low were already here; Point &
     * figure joins them because its bodies are TRANSPARENT ON PURPOSE — the
     * column is drawn as X and O glyphs by `PointFigurePrimitive`, and a body
     * underneath them is a second, contradictory rendering of the same column.
     * Without this the settings effect painted them straight back in.
     */
    /*
     * R25: Hollow candles are the user's candles with the up body left open —
     * they used to keep the product's default pair whatever Chart settings
     * said, so recolouring the candles recoloured every type but this one.
     */
    if (chartType === "highLow"
      || chartType === "pointAndFigure" || chartType === "volumeCandles") return;
    const clear = "rgba(0,0,0,0)";
    const hollowUp = chartType === "hollowCandles";
    try {
      (series as ISeriesApi<"Candlestick">).applyOptions({
        upColor: candleBody && !hollowUp ? upColor : clear,
        downColor: candleBody ? downColor : clear,
        borderVisible: candleBorders,
        borderUpColor: candleBorders ? borderUpColor : clear,
        borderDownColor: candleBorders ? borderDownColor : clear,
        wickVisible: candleWicks,
        wickUpColor: candleWicks ? wickUpColor : clear,
        wickDownColor: candleWicks ? wickDownColor : clear,
      });
    } catch { /* the series went away between render and effect */ }
  }, [chartType, chartReady, upColor, downColor, candleBody, candleBorders, candleWicks,
    borderUpColor, borderDownColor, wickUpColor, wickDownColor]);

  /*
   * R25: Baseline's two halves are the chart's up/down pair — its lines and
   * its fills — not a literal copy of the default pair, so a recoloured chart
   * keeps one meaning of up and down across every type.
   */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || renderKind(chartType) !== "baseline") return;
    try {
      (series as ISeriesApi<"Baseline">).applyOptions(baselineColors(upColor, downColor));
    } catch { /* the series went away between render and effect */ }
  }, [chartType, chartReady, upColor, downColor]);

  /**
   * Bars: hairline, or as wide as the bar spacing allows.
   *
   * Separate from the candle effect above because it reaches a different
   * SERIES TYPE — `applyOptions({ thinBars })` on a candlestick series is an
   * option the series does not have, and lightweight-charts does not complain,
   * it simply ignores it. An effect that silently does nothing on 20 of the 21
   * chart types is worse than one that says which one it is for.
   */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || renderKind(chartType) !== "bars") return;
    try {
      (series as ISeriesApi<"Bar">).applyOptions({
        thinBars: settings.thinBars,
        upColor, downColor,
      });
    } catch { /* the series went away between render and effect */ }
  }, [chartType, chartReady, settings.thinBars, upColor, downColor]);

  /**
   * Price precision.
   *
   * `auto` leaves the series formatting the library derives from the data,
   * which is the right default and is what every chart had before. An explicit
   * choice pins the digits, the way the reference's Data-modification section
   * does, and `minMove` follows from it so the axis does not offer steps it
   * cannot label.
   */
  const fallbackDigits = autoAxisDigits(null, lastCloseForDigits, heldSymbol);
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    try {
      if (precision === "auto") {
        /*
         * TVP8: this used to `return` here, so Default was one-way. Pinning 5
         * digits and then choosing Default again left the series formatted to
         * 5 until something else happened to rebuild it — the control moved
         * back and the chart did not, which is the worst kind of setting.
         *
         * Default means the instrument's own tick, which is exactly what the
         * series would have derived for itself from the data.
         */
        const tick = priceTick && priceTick > 0 ? priceTick : null;
        // No published tick (a venue outside the symbols table): the legend's magnitude rule, not a flat 2.
        const digits = tick !== null ? autoAxisDigits(tick, null, heldSymbol) : fallbackDigits;
        axisDigitsRef.current = digits;
        series.applyOptions({
          priceFormat: { type: "price", precision: digits, minMove: tick ?? 1 / 10 ** digits },
        });
        return;
      }
      const digits = precision;
      axisDigitsRef.current = digits;
      series.applyOptions({
        priceFormat: { type: "price", precision: digits, minMove: 1 / 10 ** digits },
      });
    } catch { /* the series went away between render and effect */ }
  }, [precision, chartType, chartReady, priceTick, fallbackDigits]);

  /*
   * R25 C3: the axis is sized from the labels this chart can print — the
   * loaded range's extremes at the axis precision (or a percentage label in
   * the relative modes) — not a fixed 76px. Measured over the whole LOADED
   * range so scrolling never makes it jitter; every study pane takes the same
   * minimum so the plots stay aligned (`axisMinWidth`).
   */
  const [axisMinWidth, setAxisMinWidth] = useState<number>(PRICE_AXIS_WIDTH);
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || candles.length === 0) return;
    let high = -Infinity, low = Infinity;
    for (const c of candles) { if (c.high > high) high = c.high; if (c.low < low) low = c.low; }
    if (!Number.isFinite(high) || !Number.isFinite(low)) return;
    const digits = axisDigitsRef.current;
    const relative = scale.mode === "percentage" || scale.mode === "indexedTo100";
    const labels = relative
      ? ["-100.00%", `${fmtPriceAt(((high - low) / Math.max(Math.abs(low), 1e-9)) * 100, 2)}%`]
      : [fmtPriceAt(high, digits), fmtPriceAt(low, digits), fmtPriceAt(high * 1.1, digits)];
    const width = priceAxisWidthFor(labels, settings.scaleFontSize);
    setAxisMinWidth((current) => (current === width ? current : width));
    try {
      chart.priceScale("right").applyOptions({ minimumWidth: width });
      chart.priceScale("left").applyOptions({ minimumWidth: width });
    } catch { /* the chart went away between render and effect */ }
  }, [candles, precision, priceTick, fallbackDigits, scale.mode, settings.scaleFontSize, chartReady]);

  /*
   * ── B-08 / B-03 / B-22: how a newly drawn dataset is framed — ONE place ──
   *
   * Reloading the same saved state opened on about two days, then twenty-five,
   * then five: the opening fit raced every study pane's own window (B-01), and
   * nothing remembered where the reader had been. An interval change refitted
   * the whole history, which a racing pane could then drag anywhere — 15m was
   * left parked deep in history on two giant bars. And Renko fitted every
   * brick it had into one unreadable line.
   *
   * Every dataset change comes through here, and the answer is, in order:
   *   a synthetic time base   → the newest RECENT_SYNTHETIC_BARS bars;
   *   the window saved for this exact symbol and interval → that window;
   *   the same instrument on another interval → the same right edge by TIME,
   *     clamped to the bars that exist, the same number of bars wide;
   *   anything else (a new instrument, a first visit) → the whole history.
   * A window at the live edge stays pinned to the live edge, so a reload after
   * new bars have printed shows them rather than the moment it was saved.
   */
  const framedDatasetRef = useRef<{ symbol: string; interval: string } | null>(null);
  /** The dataset key last framed — distinct from `datasetKeyRef`, which is the one drawn. */
  const framedKeyRef = useRef<string | null>(null);
  const savedViewportRef = useRef(savedViewport ?? null);
  savedViewportRef.current = savedViewport ?? null;
  const savedViewportSpentRef = useRef(false);
  const readViewport = (): ViewportReading | null => {
    const chart = chartRef.current;
    if (!chart) return null;
    try {
      const scale = chart.timeScale();
      const logical = scale.getVisibleLogicalRange();
      const range = scale.getVisibleRange();
      if (!logical || !range) return null;
      const rightOffset = scale.scrollPosition();
      // The bar the right edge is in, and how far into it: restoring by that
      // bar's time plus the same fraction lands on the same pixel, where the
      // library's own time range (rounded outward) is a bar out.
      const lastIndex = Math.round(logical.to - rightOffset);
      const edgeIndex = Math.max(0, Math.min(lastIndex, Math.floor(logical.to)));
      const x = scale.logicalToCoordinate(edgeIndex as Logical);
      const edgeTime = x === null ? null : scale.coordinateToTime(x);
      return {
        bars: logical.to - logical.from,
        rightOffset,
        toTime: edgeTime === null ? Number(range.to) : Number(edgeTime),
        toFraction: logical.to - edgeIndex,
      };
    } catch { return null; }
  };
  const frameDataset = (input: {
    timeBaseChanged: boolean; candles: readonly Candle[]; leaving: ViewportReading | null;
  }): void => {
    const chart = chartRef.current;
    if (!chart) return;
    const scale = chart.timeScale();
    const synthetic = isSyntheticTimeBase(mainKindRef.current);
    const count = synthetic ? displayRef.current.length : input.candles.length;
    try {
      if (input.timeBaseChanged || synthetic) {
        // Back onto canonical time from a synthetic one: the whole history,
        // as it always was — the synthetic window says nothing about it.
        if (synthetic && count > RECENT_SYNTHETIC_BARS) {
          scale.setVisibleLogicalRange({
            from: count - RECENT_SYNTHETIC_BARS, to: count - 1 + SYNTHETIC_RIGHT_MARGIN,
          });
        } else scale.fitContent();
        return;
      }
      const framed = framedDatasetRef.current;
      // The saved window is the OPENING frame: the first framing that sees
      // one spends it, so a later return to that dataset follows the
      // interval and symbol rules rather than a window from the last session.
      const saved = savedViewportSpentRef.current ? null : savedViewportRef.current;
      if (saved) savedViewportSpentRef.current = true;
      const target = saved && framed && sameDatasetSymbol(saved.symbol, framed.symbol)
        && saved.interval === framed.interval ? saved : input.leaving;
      if (!target || count === 0) { scale.fitContent(); return; }
      // Never wider than the bars that exist: 1,200 bars of 15m are 300 of
      // 1h, and a window of 1,200 there would be three quarters empty.
      const bars = Math.max(MIN_FRAMED_BARS,
        Math.min(target.bars, count + Math.max(0, target.rightOffset)));
      let to: number;
      if (target.rightOffset >= -1) {
        to = count - 1 + Math.max(0, target.rightOffset);
      } else {
        // The last bar at or before the edge the reader was on.
        let index = -1;
        for (let i = input.candles.length - 1; i >= 0; i -= 1) {
          if (input.candles[i]!.openTime / 1000 <= target.toTime) { index = i; break; }
        }
        const fraction = Math.max(0, Math.min(1, target.toFraction ?? 0.5));
        to = index < 0 ? Math.min(count - 1, bars) + fraction : index + fraction;
      }
      scale.setVisibleLogicalRange({ from: to - bars, to });
    } catch {
      try { scale.fitContent(); } catch { /* the chart is disposing */ }
    }
  };
  const framingRef = useRef({ read: readViewport, frame: frameDataset });
  framingRef.current = { read: readViewport, frame: frameDataset };

  /*
   * The window, reported once the reader has stopped moving it, for the same
   * dataset that is on screen and never during Replay — whose window is the
   * session's, and is given back on exit (B-02).
   */
  const onViewportRef = useRef(onViewportSettled);
  onViewportRef.current = onViewportSettled;
  const viewportTimerRef = useRef<number | null>(null);
  const reportViewportSoon = useCallback(() => {
    if (!onViewportRef.current) return;
    if (viewportTimerRef.current !== null) window.clearTimeout(viewportTimerRef.current);
    viewportTimerRef.current = window.setTimeout(() => {
      viewportTimerRef.current = null;
      const framed = framedDatasetRef.current;
      if (!framed || replayAnchorRef.current !== null || disposalRef.current.disposed) return;
      if (isSyntheticTimeBase(mainKindRef.current)) return;
      const reading = framingRef.current.read();
      if (!reading || !Number.isFinite(reading.bars) || reading.bars <= 0) return;
      onViewportRef.current?.({
        symbol: framed.symbol, interval: framed.interval as Resolution, ...reading,
      });
    }, VIEWPORT_REPORT_DELAY_MS);
  }, []);
  useEffect(() => () => {
    if (viewportTimerRef.current !== null) window.clearTimeout(viewportTimerRef.current);
  }, []);

  // Load candles without rebuilding all 10,000 points for a last-bar update.
  useEffect(() => {
    const series = seriesRef.current;
    const vol = volRef.current;
    if (!series || !vol) return;
    // The identity of the bars on screen — not of the request. While a new
    // window loads these are still the previous window's bars, and every
    // decision below (refit, tick admission) is made about what is drawn.
    const datasetKey = datasetKeyOf({ symbol: heldSymbol, interval: heldInterval });
    const nextColors = new Map<number, string>();
    if (settings.colorBarsBasedOnPreviousClose && ["candles", "bars"].includes(renderKind(chartType))) {
      candles.forEach((candle, index) => {
        const previous = candles[index - 1];
        nextColors.set(candle.openTime / 1000,
          candle.close >= (previous?.close ?? candle.open) ? settings.upColor : settings.downColor);
      });
    }
    for (const point of barColors ?? []) {
      if (point.color !== null) nextColors.set(point.time, point.color);
    }
    // A freshly created series holds nothing, so it must be filled from
    // scratch — but that is not a reason to refit the time scale, which is
    // what makes a presentation change viewport-preserving.
    /* R25: a new up/down pair repaints the types that bake it into each point (Columns, Kagi). */
    const paletteKey = `${settings.upColor}|${settings.downColor}`;
    const paletteChanged = paletteKeyRef.current !== paletteKey;
    paletteKeyRef.current = paletteKey;
    const forced = mainSeriesDirtyRef.current || datasetKeyRef.current !== datasetKey
      || (paletteChanged && (mainKindRef.current === "columns" || mainKindRef.current === "kagi"));
    // B-03: where the reader was, read BEFORE these bars replace the old ones —
    // an interval change keeps this right edge (see `frameDataset`).
    const leaving = framedKeyRef.current !== null && framedKeyRef.current !== datasetKey
      ? framingRef.current.read() : null;

    /*
     * The baseline's reference price, re-anchored whenever the data changes.
     *
     * It is applied HERE rather than only at creation, because the series is
     * created before any bars exist: `useCandleHistory` is async, so on mount
     * `candles` is empty and the reference was 0 — every price above it, and
     * the whole chart rendered as a plain single-colour area with none of the
     * two-colour split the type exists for. The other half of the same bug was
     * a symbol change, which does not recreate the series: switching from an
     * instrument near 60,000 to one under a dollar left the reference at
     * 60,000 and painted everything below the line.
     *
     * `applyOptions` rather than a recreate, so re-anchoring costs nothing and
     * cannot disturb the viewport.
     */
    const canonicalPlan =
      planColoredCandleMutation(candlesRef.current, candles, barColorRef.current, nextColors);
    const mutation = forced ? "replace" : canonicalPlan;
    candlesRef.current = [...candles];
    candlesKeyRef.current = `${heldSymbol}|${heldInterval}`;
    barColorRef.current = nextColors;
    timeIndexRef.current = new Map(candles.map((c, i) => [c.openTime / 1000, i]));
    // R25 review #4: the baseline re-anchors on the NEW bars — the visible range's mid-price
    // (`rebaseBaselineRef`), not the first of 10,000 loaded closes.
    if (renderKind(mainKindRef.current) === "baseline" && candles.length > 0) rebaseBaselineRef.current();
    const kind = mainKindRef.current;
    const transform = chartTransform(kind);
    const tick = Number.isFinite(priceTick) && (priceTick ?? 0) > 0 ? priceTick! : null;
    // A volume candle's series body stays transparent: its colour, own or
    // Pine's, is painted by `VolumeCandlePrimitive` from `barColorRef`.
    const candleDatum = (c: Candle) =>
      mainSeriesDatum(kind, c, isVolumeCandle(kind) ? null : nextColors.get(c.openTime / 1000) ?? null, directionRef.current);
    const volumeDatum = (c: Candle, i: number) => ({
      time: (c.openTime / 1000) as UTCTimestamp,
      value: c.volume,
      color: volumeBarColor(c.open, c.close, i > 0 ? candles[i - 1]!.close : null),
    });
    /* R24c: the optional Volume MA, recomputed with the columns it averages. */
    const volMa = volMaRef.current;
    const drawVolumeMa = (): void => {
      if (!volMa) return;
      const values = new Map<number, number>();
      if (!settings.volumeMa || isSyntheticTimeBase(kind) || volumeHidden) {
        volMa.setData([]);
      } else {
        const sma = volumeSma(candles.map((c) => c.volume), settings.volumeMaLength);
        const rows: { time: UTCTimestamp; value: number }[] = [];
        candles.forEach((c, i) => {
          const v = sma[i]!;
          if (!Number.isFinite(v)) return;
          values.set(c.openTime / 1000, v);
          rows.push({ time: (c.openTime / 1000) as UTCTimestamp, value: v });
        });
        volMa.applyOptions({ color: opaqueOf(settings.volumeMaColor) });
        volMa.setData(rows);
      }
      volMaValuesRef.current = values;
    };

    /*
     * Volume is canonical and stays canonical: it is the exchange's own figure
     * at the exchange's own bar times, whatever the price series is drawing.
     * Renko is the one exception, and it is an omission rather than a
     * reinterpretation — a brick is not a time bar, so there is no honest
     * volume to put under it and none is drawn.
     *
     * Range is the same exception and was missing from it. Keyed on the
     * transform, Range took the canonical branch and drew the exchange's
     * volume at CANONICAL times under a series drawn at SYNTHETIC ones: the
     * bars did not line up, and the shared time scale spanned the union of two
     * unrelated ranges, which is the other half of the collapsed viewport F-1
     * set out to fix. A range bar is not a time bar either.
     */
    if (isSyntheticTimeBase(kind) || volumeHidden) {
      if (volumeDrawnRef.current) {
        vol.setData([]);
        volumeDrawnRef.current = false;
        volHeadRef.current = null;
      }
    } else if (mutation === "replace" || !volumeDrawnRef.current) {
      setVolumeData(vol, candles.map(volumeDatum), volHeadRef);
      volumeDrawnRef.current = true;
    } else if (mutation === "update" && candles.length > 0) {
      // A bar behind what volume already holds is a repaint of the window, not
      // an increment of it — the same rule the price series follows, applied to
      // the one series that had no head of its own.
      updateVolumeSeries(vol, volumeDatum(candles[candles.length - 1]!, candles.length - 1), volHeadRef,
        () => setVolumeData(vol, candles.map(volumeDatum), volHeadRef));
    }
    drawVolumeMa();

    if (transform === null && (kind === "range" || kind === "footprint")) {
      // These presentations have a stricter input contract than ordinary
      // candles: only ordered executions may produce their bars. Empty trade
      // data therefore means an empty price series, never an OHLC estimate.
      const source = marketTrades ?? [];
      const tradeDisplay = kind === "range"
        ? (tick ? rangeBarsAsOhlc(source, rangeBarSize(
            tick, settings.rangeTicks, settings.rangeAuto,
            candles[candles.length - 1]?.close ?? null,
          ), tick) : [])
        : (tick ? footprintBarsAsOhlc(source, Math.max(60_000, resolutionMs(interval)), tick) : []);
      transformHeadRef.current = null;
      /*
       * ── Footprint draws EVERY bar; only the cells are tape-bound ──────────
       *
       * This branch used to hand the series a transparent anchor built from
       * the tape alone, and store that same array for the legend. The tape is
       * a recent window — measured on this provider, 50,000 executions is
       * about two hours of BTC and the page walks FORWARD from the window
       * start, so deep backfill is not available at any limit. On a 1D chart
       * that anchor is one or two bars. Every other bar was therefore absent
       * from the series, not merely invisible: no body, no wick, nothing. The
       * price scale, shared with the MA overlay, then fitted the MA, and a
       * reader who chose Footprint saw an empty pane with two decorated bars.
       *
       * It was recorded once as an honest limitation. It was not honest: the
       * chart said nothing, and a chart that draws nothing while claiming a
       * presentation is the one outcome the disclosure work exists to prevent.
       *
       * So the series now holds the canonical candles — the exchange's own
       * OHLCV, already under the volume histogram on this very pane — and the
       * cells stay strictly tape-derived. Nothing is synthesised: no cell, no
       * delta, no bid/ask split is ever inferred from a candle. The bars the
       * tape does cover are drawn as a ghost body so the cells read over them
       * rather than fighting a solid candle at 0.62 alpha, and the pane says
       * how many bars those are.
       *
       * The legend follows the series: it reads the canonical candle, so
       * `legendSource("footprint")` is `"canonical"` and this array is the
       * range bars' alone.
       */
      displayRef.current = kind === "range" ? tradeDisplay : [];
      if (kind === "footprint") {
        const covered = tick
          ? footprintCoveredTimes(source, Math.max(60_000, resolutionMs(interval)))
          : new Set<number>();
        setMainSeriesData(series, kind, candles.map((c) => covered.has(c.openTime)
          ? {
              ...mainSeriesDatum(kind, c), color: FOOTPRINT_GHOST,
              wickColor: FOOTPRINT_GHOST, borderColor: FOOTPRINT_GHOST,
            }
          : candleDatum(c)), mainHeadRef);
      } else {
        const hadNone = rangeDrawnRef.current === 0;
        setMainSeriesData(series, kind, tradeDisplay.map((bar) => mainSeriesDatum(kind, bar)), mainHeadRef);
        rangeDrawnRef.current = tradeDisplay.length;
        if (hadNone && tradeDisplay.length > 0) {
          // The tape has landed for the first time. Frame it.
          try { chartRef.current?.timeScale().fitContent(); } catch { /* chart is disposing */ }
          shortcutRangeRef.current = null;
          setActiveRange(null);
        }
      }
      mainSeriesDirtyRef.current = false;
    } else if (transform === null) {
      transformHeadRef.current = null;
      displayRef.current = [];
      // R25 review #3: Columns go through `candleDatum` too, so each column carries its direction colour.
      if (mutation === "replace") {
        setMainSeriesData(series, kind, candles.map(candleDatum), mainHeadRef);
        mainSeriesDirtyRef.current = false;
      } else if (mutation === "update" && candles.length > 0) {
        const last = candles[candles.length - 1]!;
        updateMainSeries(series, kind, candleDatum(last), mainHeadRef,
          () => setMainSeriesData(series, kind, candles.map(candleDatum), mainHeadRef));
      }
    } else if ((transform === "kagi" || transform === "pointAndFigure") && !tick) {
      transformHeadRef.current = null;
      displayRef.current = [];
      setMainSeriesData(series, kind, [], mainHeadRef);
    } else {
      /*
       * A chart-only transform. The canonical candles above are untouched and
       * still drive the legend, the volume, the markers, the drawings and
       * everything downstream of this component; only the bars handed to the
       * price series are derived.
       */
      const params = transformParams(kind, tick ?? 0, transformSettings);
      const rebuilt = rebuildTransform(transform, params, candles);
      transformHeadRef.current = rebuilt.head;
      const display = rebuilt.display;
      // A `barcolor()` override describes one canonical bar. Heikin Ashi keeps
      // that bar's identity and its timestamp, so the override still applies;
      // a Renko brick is not a bar and does not inherit one.
      const transformedDatum = (b: OhlcBar) => mainSeriesDatum(
        kind, b, transform === "heikinAshi" ? nextColors.get(b.openTime / 1000) ?? null : null,
        directionRef.current,
      );
      const plan = forced ? "replace" : planOhlcMutation(displayRef.current, display);
      if (plan === "replace") {
        setMainSeriesData(series, kind, display.map(transformedDatum), mainHeadRef);
        mainSeriesDirtyRef.current = false;
      } else if (plan === "update" && display.length > 0) {
        updateMainSeries(series, kind, transformedDatum(display[display.length - 1]!), mainHeadRef,
          () => setMainSeriesData(series, kind, display.map(transformedDatum), mainHeadRef));
      }
      displayRef.current = display;
    }
    // Refreshed only now: a transform's legend reads the bars it just drew,
    // so it cannot be computed before `displayRef` has been brought up to date.
    //
    // And it refreshes the bar under the CROSSHAIR, not the newest one. This
    // effect re-runs on every data refresh — the trade tape and the live
    // candle land several times a second — and it used to reset the status
    // line to the newest bar each time, so `O H L C` never followed the
    // pointer for longer than a frame: the price pane was the one pane on the
    // chart whose legend ignored the crosshair while the studies under it
    // read the hovered bar.
    const hover = hoverTimeRef.current;
    const hovered = hover === null ? undefined : timeIndexRef.current.get(hover);
    setLegend(hovered === undefined ? latestLegend() : legendAtCanonical(hovered));
    // `mainKindRef` is the type the SERIES was built from, which is how the
    // rest of this effect reads it — the effect re-runs on `chartReady`, which
    // the series-creating effect bumps.
    /*
     * The refit is keyed on the TYPE's time base, not on its transform.
     *
     * Both `candles` and `range` have `transform === null`, so this compared
     * null with null across a total time-base swap and concluded nothing had
     * changed: no `fitContent` fired, and the viewport that framed nine months
     * of hourly candles was kept over a handful of trade-driven bars spanning
     * half an hour. That is the two-or-three-bars-wide window, and why ⌥R —
     * which fits unconditionally — was the only way back.
     */
    const drawnType = mainKindRef.current;
    // Re-arm the Range fit above, so returning to Range frames its tape again
    // rather than inheriting the count from the last visit.
    if (drawnType !== drawnTypeRef.current) rangeDrawnRef.current = 0;
    const timeBaseChanged = drawnType !== drawnTypeRef.current
      && (isSyntheticTimeBase(drawnType)
        || (drawnTypeRef.current !== null && isSyntheticTimeBase(drawnTypeRef.current)));
    drawnTypeRef.current = drawnType;
    datasetKeyRef.current = datasetKey;
    /*
     * Framed once there is something to frame. A dataset first arrives EMPTY
     * — the request is in flight — and a fit of nothing, applied by the
     * library at its next draw, raced the bars landing: sometimes it framed
     * them and sometimes the library's default window won.
     */
    const drawnCount = isSyntheticTimeBase(drawnType) ? displayRef.current.length : candles.length;
    if ((framedKeyRef.current !== datasetKey && drawnCount > 0) || timeBaseChanged) {
      const previous = framedDatasetRef.current;
      framedKeyRef.current = datasetKey;
      framedDatasetRef.current = { symbol: heldSymbol, interval: heldInterval };
      /*
       * R24b: the interval a range button asked for has landed — the range
       * IS this dataset's opening frame (the ordinary framing would move the
       * window first and its change event would then read as a pan off the
       * range). Any other arrival (a manual interval or symbol change) is
       * framed as before and leaves the range un-pressed, as the reference
       * does.
       */
      const pendingRange = pendingRangeRef.current;
      pendingRangeRef.current = null;
      shortcutRangeRef.current = null;
      setActiveRange(null);
      setRangeNote(null);
      if (pendingRange && pendingRange.interval === heldInterval && !timeBaseChanged) {
        fitRangeRef.current(pendingRange.id, candles, true);
      } else {
        framingRef.current.frame({
          timeBaseChanged,
          candles,
          // An interval change on the same instrument keeps the reader's edge.
          leaving: previous && sameDatasetSymbol(previous.symbol, heldSymbol) && previous.interval !== heldInterval
            ? leaving : null,
        });
      }
    }
    // The dataset on screen is settled. A tick that arrived for it before its
    // history did is applied now; one for any other dataset stays held.
    const last = candles[candles.length - 1];
    const pending = tickGateRef.current.adopt(
      { symbol: heldSymbol, interval: heldInterval }, last ? last.openTime : null);
    if (pending) applyTickRef.current?.(pending);
  }, [candles, heldSymbol, heldInterval, latestLegend, legendAtCanonical, barColors, chartReady,
    marketTrades, priceTick, interval, settings.rangeTicks, settings.rangeAuto, transformSettings,
    volumeBarColor, settings.colorBarsBasedOnPreviousClose, settings.upColor, settings.downColor,
    chartType, volumeHidden, settings.volumeMa, settings.volumeMaLength, settings.volumeMaColor]);


  /**
   * Whether anything anchored to a canonical timestamp can be drawn on this
   * presentation at all. False under sparse transforms — see `lib/chartType`.
   */
  const timeAnchored = timeAnchoredVisualsTruthful(chartType);

  /*
   * R24c: the Volume indicator's legend row — `Vol · BTC 1.64K` — read from
   * the SAME bar the status line reads (`legend`: the crosshair's bar, or the
   * forming one), so it follows the pointer and the live tick alike. Handed to
   * the study legend as one more instance, so it wears the same row, the same
   * hover box and the same eye / settings / remove / ⋯ as every study; its
   * key is answered by the pane, which owns the setting. The single point is
   * stamped at the time the legend asks about, so the legend's own lookup
   * always lands on it.
   */
  const volumeTitle = volumeLegendTitle(heldSymbol);
  const volumeLegendOverlays = useMemo<ChartOverlay[]>(() => {
    if (!settings.volume || !settings.volumeVisible || isSyntheticTimeBase(chartType)) return [];
    const at = indicatorHoverTime ?? 0;
    const value = legend?.volume ?? null;
    const up = legend
      ? (settings.volumePreviousClose ? legend.chg >= 0 : legend.close >= legend.open) : true;
    const colour = opaqueOf(up ? settings.volumeUpColor : settings.volumeDownColor);
    const base = {
      instanceId: VOLUME_INSTANCE_ID, instanceTitle: volumeTitle,
      instanceParams: settings.volumeMa ? String(settings.volumeMaLength) : "",
      instanceNote: tickCountVolume ? volumeLegendNote(heldSymbol) : undefined,
      paneId: "price", valueFormat: "volume" as const,
    };
    const rows: ChartOverlay[] = [{
      ...base, id: `${VOLUME_INSTANCE_ID}:volume`, title: tickCountVolume ? "Tick volume" : "Volume", color: colour,
      data: value === null ? [] : [{ time: at, value }],
    }];
    if (settings.volumeMa) {
      const lastTime = candles.length > 0 ? candles[candles.length - 1]!.openTime / 1000 : null;
      const ma = volMaValuesRef.current.get(indicatorHoverTime ?? lastTime ?? -1) ?? null;
      rows.push({
        ...base, id: `${VOLUME_INSTANCE_ID}:ma`, title: "Volume MA", color: opaqueOf(settings.volumeMaColor),
        data: ma === null ? [] : [{ time: at, value: ma }],
      });
    }
    return rows;
  }, [settings.volume, settings.volumeVisible, settings.volumePreviousClose, settings.volumeUpColor,
    settings.volumeDownColor, settings.volumeMa, settings.volumeMaLength, settings.volumeMaColor,
    chartType, indicatorHoverTime, legend, volumeTitle, tickCountVolume, heldSymbol, candles]);
  const legendOverlays = useMemo(
    () => (volumeLegendOverlays.length > 0 ? [...volumeLegendOverlays, ...groupedOverlays.price] : groupedOverlays.price),
    [volumeLegendOverlays, groupedOverlays.price]);
  const legendHidden = useMemo(
    () => (settings.volume && !settings.volumeVisible
      ? [{ id: VOLUME_INSTANCE_ID, title: volumeTitle }, ...(hiddenStudies ?? [])] : hiddenStudies),
    [settings.volume, settings.volumeVisible, volumeTitle, hiddenStudies]);

  // Markers update independently: adding an indicator must not reset zoom.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    /*
     * Sparse transforms draw no time-anchored markers at all.
     *
     * A marker is placed at a canonical bar time. A sparse-transform axis is
     * synthetic positions, so the library would pin every marker to whichever point
     * happens to sit nearest that number — a BUY arrow under a brick the trade
     * has no relationship with, which reads as evidence and is not. Nothing is
     * changed about the trades or the script output; they are simply not drawn
     * here. Every canonical presentation and Heikin Ashi keep them.
     */
    if (!timeAnchored) { series.setMarkers([]); return; }

    // Entry/exit markers only: BUY at the fill, and the exit reason (TP / SL /
    // whatever the strategy named it) at the close. Nothing else is marked.
    //
    // A backtest usually spans more history than the chart currently holds.
    // lightweight-charts pins a marker whose time predates the loaded bars to
    // the first bar, which stacks old trades on the left edge at prices that
    // never occurred there — so drop anything outside the loaded window.
    const firstT = candles[0] ? candles[0].openTime / 1000 : 0;
    const lastT = candles[candles.length - 1]
      ? candles[candles.length - 1]!.openTime / 1000 : 0;
    const inWindow = (t: number): boolean => t >= firstT && t <= lastT;

    if (candles.length > 0 && (hasLineMarkers(chartType)
      || (visibleTrades?.length ?? 0) > 0 || (visibleMarkers?.length ?? 0) > 0)) {
      const drawn: SeriesMarker<Time>[] = [];
      if (hasLineMarkers(chartType)) {
        for (const candle of candles) {
          drawn.push({
            time: (candle.openTime / 1000) as UTCTimestamp,
            position: "inBar",
            // R25: the chart's own up/down (Chart settings), as every other type draws.
            color: candle.close >= candle.open ? settings.upColor : settings.downColor,
            shape: "circle",
            text: "",
          });
        }
      }
      /*
       * Past a point, a label stops being a label.
       *
       * Every trade printed `BUY 100.35` / `TP 96.39` beside its arrow. On a
       * real 321-trade backtest that is 600+ text runs across one plot: a solid
       * overlapping block of red and green in which no individual price can be
       * read and the price action itself is hidden — on the panel whose stated
       * job is "inspect every trade it took".
       *
       * Above the limit the arrows stay (position, direction and win/loss
       * colour are what the eye actually uses at that density) and the text is
       * dropped. The prices were never only here: the Trades tab lists all of
       * them, and a handful of trades — the chart page's own strategy tester,
       * which is the case the labels were designed for — is still labelled.
       */
      // The public trade input remains `trades`; visibility is a chart-setting
      // projection so callers keep the same first-class pane contract.
      /*
       * R6 T-1: the setting AND the density rule, not one or the other.
       *
       * Off, no mark is labelled at any density. On, the limit below still
       * governs — a 321-trade backtest is an unreadable block of text with or
       * without a preference saying labels are wanted.
       */
      const labelled = settings.showExecutionLabels
        && tradeMarkerCount(visibleTrades, inWindow) <= TRADE_LABEL_LIMIT;
      // const labelled = tradeMarkerCount(trades, inWindow) <= TRADE_LABEL_LIMIT;
      for (const t of visibleTrades ?? []) {
        const open = t.exitTime === null;
        if (inWindow(t.entryTime / 1000)) {
          drawn.push({
            time: (t.entryTime / 1000) as UTCTimestamp,
            position: "belowBar",
            color: open ? CHART_CAUTION : CHART_UP,
            shape: "arrowUp",
            ...(labelled ? { text: `BUY ${fmtPrice(t.entryPrice)}${open ? " ●" : ""}` } : {}),
          });
        }
        if (t.exitTime !== null && inWindow(t.exitTime / 1000)) {
          const win = (t.pnl ?? 0) >= 0;
          const reason = (t.exitReason ?? "EXIT").toUpperCase();
          drawn.push({
            time: (t.exitTime / 1000) as UTCTimestamp,
            position: "aboveBar", color: win ? CHART_UP : CHART_DOWN, shape: "arrowDown",
            ...(labelled
              ? { text: t.exitPrice !== null ? `${reason} ${fmtPrice(t.exitPrice)}` : reason }
              : {}),
          });
        }
      }
      for (const m of visibleMarkers ?? []) {
        if (!inWindow(m.time)) continue;
        drawn.push({
          time: m.time as UTCTimestamp,
          position: m.position,
          color: m.color,
          shape: m.shape,
          text: m.text,
        });
      }
      drawn.sort((a, b) => (a.time as number) - (b.time as number));
      series.setMarkers(drawn);
    } else {
      series.setMarkers([]);
    }
  }, [candles, visibleTrades, visibleMarkers, chartReady, timeAnchored, chartType,
    settings.upColor, settings.downColor,
    settings.showExecutionLabels]);

  /*
   * R25: the inspected tester trade as an entry→exit segment on the price
   * scale — one series, created on first use, emptied when nothing is
   * inspected. An open trade draws from its entry to the last bar.
   */
  /* The series AND the chart it was added to: a chart rebuilt (dev StrictMode, a remount) needs its own series. */
  const tradeSpanRef = useRef<{ chart: IChartApi; line: ISeriesApi<"Line"> } | null>(null);
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    try {
      if (!tradeSpanRef.current || tradeSpanRef.current.chart !== chart) {
        tradeSpanRef.current = { chart, line: chart.addLineSeries({
          lineWidth: 2, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false,
          crosshairMarkerVisible: false, pointMarkersVisible: true,
        }) };
      }
      const line = tradeSpanRef.current.line;
      const lastBar = candles[candles.length - 1];
      if (!tradeSpan || !timeAnchored) { line.setData([]); return; }
      const endMs = tradeSpan.to ?? (lastBar ? lastBar.openTime : null);
      const endPrice = tradeSpan.exitPrice ?? (lastBar ? lastBar.close : null);
      if (endMs === null || endPrice === null || endMs <= tradeSpan.from) { line.setData([]); return; }
      line.applyOptions({ color: tradeSpan.win ? CHART_UP : CHART_DOWN });
      line.setData([
        { time: (tradeSpan.from / 1000) as UTCTimestamp, value: tradeSpan.entryPrice },
        { time: (endMs / 1000) as UTCTimestamp, value: endPrice },
      ]);
    } catch { /* the chart is being disposed */ }
  }, [tradeSpan, candles, chartReady, timeAnchored]);

  // Live stop / target / entry levels for a running position.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const drawn = (visiblePriceLines ?? [])
      .filter((l) => Number.isFinite(l.price))
      .map((l) => series.createPriceLine({
        price: l.price,
        color: l.color,
        lineWidth: 1,
        lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: true,
        // R6 T-2: the number goes on the line that is making it, when the
        // level's own contract proves one.
        title: settings.showPnlValue && l.pnl ? `${l.title} ${l.pnl}` : l.title,
      }));
    return () => { for (const line of drawn) series.removePriceLine(line); };
  }, [visiblePriceLines, settings.showPnlValue, chartReady]);

  /*
   * The quote itself, drawn where the price scale can label it.
   *
   * Dotted rather than dashed so a bid and an ask cannot be mistaken for the
   * dashed alert and protection levels above, and drawn only when the feed has
   * actually answered — a fabricated spread would be the one thing worse than
   * no spread at all (`lib/useBookQuote` says the same about its own null).
   */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || !bookQuote || settings.bidAskLines !== "line") return;
    const drawn = [
      { price: bookQuote.bid, color: settings.bidColor, title: "Bid" },
      { price: bookQuote.ask, color: settings.askColor, title: "Ask" },
    ].map((level) => series.createPriceLine({
      price: level.price,
      color: level.color,
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: true,
      title: level.title,
    }));
    // R22-02: a quote that has gone quiet is not the market; its levels leave the plot.
    let removed = false;
    const remove = () => { if (removed) return; removed = true; for (const line of drawn) series.removePriceLine(line); };
    const expiry = window.setTimeout(remove, Math.max(0, bookQuote.at + QUOTE_STALE_MS - Date.now()));
    return () => { window.clearTimeout(expiry); remove(); };
  }, [bookQuote, settings.bidColor, settings.askColor, settings.bidAskLines, chartReady]);

  /** Auxiliary levels backed by the loaded candles, never fabricated values. */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || candles.length === 0) return;
    const latest = candles[candles.length - 1]!;
    const currentDay = Math.floor(latest.openTime / 86_400_000);
    const previous = [...candles].reverse().find((bar) =>
      Math.floor(bar.openTime / 86_400_000) < currentDay);
    const levels: Array<{
      price: number; color: string; title: string; mode: ChartSettings["previousDayClose"];
    }> = [];
    if (previous && settings.previousDayClose !== "hidden") {
      levels.push({ price: previous.close, color: settings.previousDayCloseColor,
        title: "Previous day close", mode: settings.previousDayClose });
    }
    if (settings.highLow !== "hidden") {
      levels.push(
        { price: Math.max(...candles.map((bar) => bar.high)), color: settings.highLowColor,
          title: "High", mode: settings.highLow },
        { price: Math.min(...candles.map((bar) => bar.low)), color: settings.highLowColor,
          title: "Low", mode: settings.highLow },
      );
    }
    const drawn = levels.map((level) => series.createPriceLine({
      price: level.price,
      color: level.color,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      lineVisible: level.mode === "line",
      axisLabelVisible: true,
      title: level.title,
    }));
    return () => { for (const line of drawn) series.removePriceLine(line); };
  }, [candles, settings.previousDayClose, settings.previousDayCloseColor,
    settings.highLow, settings.highLowColor, chartReady]);

  // Pick a price level by clicking the chart. Subscribed only while a handler
  // exists — see `onPriceSelect`.
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series || !onPriceSelect) return;
    const onClick = (param: MouseEventParams): void => {
      if (!param.point) return;
      const price = series.coordinateToPrice(param.point.y);
      // A click outside the price range returns null rather than throwing, and
      // reporting a null level would silently arm an alert at zero.
      if (price === null || !Number.isFinite(price)) return;
      onPriceSelect(Number(price));
    };
    chart.subscribeClick(onClick);
    return () => chart.unsubscribeClick(onClick);
  }, [onPriceSelect, chartReady]);

  /*
   * ── R8-02: arming a Replay by clicking a bar ──────────────────────────────
   *
   * While `onBarSelect` is set the chart is asking "which bar?". Two things
   * follow, and both are this component's because both are about the plot's
   * own coordinate system: a 1px vertical guide at the bar under the pointer,
   * so the chart LOOKS like it is waiting, and a left-click that answers with
   * that bar's close time.
   *
   * The guide is a DOM line rather than a series: lightweight-charts 4.2 draws
   * horizontal price lines and nothing vertical, and a one-bar series would be
   * a fake candle in the data the study layer reads.
   */
  const [barPickX, setBarPickX] = useState<number | null>(null);
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !onBarSelect) { setBarPickX(null); return; }
    const barAt = (time: unknown): Candle | undefined => {
      if (typeof time !== "number") return undefined;
      return candles.find((bar) => Math.floor(canonicalOpenTime(bar) / 1000) === time);
    };
    const onMove = (param: MouseEventParams): void => {
      setBarPickX(param.point && barAt(param.time) ? param.point.x : null);
    };
    const onClick = (param: MouseEventParams): void => {
      const bar = barAt(param.time);
      // A click in the margin past the newest bar has no bar to stand on, and
      // starting a session "at nothing" is what the calendar route already
      // guards against with `min`/`max`.
      if (bar) onBarSelect(bar.closeTime);
    };
    chart.subscribeCrosshairMove(onMove);
    chart.subscribeClick(onClick);
    return () => {
      try {
        chart.unsubscribeCrosshairMove(onMove);
        chart.unsubscribeClick(onClick);
      } catch { /* the chart was disposed with its handlers */ }
      setBarPickX(null);
    };
  }, [onBarSelect, candles, chartReady]);

  /*
   * ── R8-08: the price axis's own `⊕` ──────────────────────────────────────
   *
   * The reference draws it at the crosshair's price, at the inner edge of the
   * scale, whenever the pointer is on the plot. It is the axis route to an
   * alert, and this product had none: the only way in from the chart was a
   * right-click, which is a gesture a user has to already know about.
   */
  const [axisAlert, setAxisAlert] = useState<{ y: number; price: number } | null>(null);
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series || !onAxisAlert) { setAxisAlert(null); return; }
    const onMove = (param: MouseEventParams): void => {
      if (!param.point) { setAxisAlert(null); return; }
      const price = series.coordinateToPrice(param.point.y);
      if (price === null || !Number.isFinite(price)) { setAxisAlert(null); return; }
      setAxisAlert({ y: Math.round(param.point.y), price: Number(price) });
    };
    chart.subscribeCrosshairMove(onMove);
    return () => {
      try { chart.unsubscribeCrosshairMove(onMove); }
      catch { /* the chart was disposed with its handlers */ }
      setAxisAlert(null);
    };
  }, [onAxisAlert, chartReady]);

  // lightweight-charts v4 does not expose a marker identity in click events.
  // Resolve only exact marker bar times, or a price line within an 8px hit
  // target; no nearest-bar shifting is used for trading evidence.
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series || !onAnnotationSelect || onPriceSelect) return;
    const onClick = (param: MouseEventParams): void => {
      const time = typeof param.time === "number" ? param.time : null;
      const marker = time === null ? undefined : (visibleMarkers ?? []).find((item) =>
        item.id && item.time === time);
      if (marker?.id) { onAnnotationSelect(marker.id); return; }
      if (!param.point) return;
      const line = (visiblePriceLines ?? []).find((item) => {
        if (!item.id) return false;
        const coordinate = series.priceToCoordinate(item.price);
        return coordinate !== null && Math.abs(coordinate - param.point!.y) <= 8;
      });
      if (line?.id) onAnnotationSelect(line.id);
    };
    chart.subscribeClick(onClick);
    return () => chart.unsubscribeClick(onClick);
  }, [visibleMarkers, visiblePriceLines, onAnnotationSelect, onPriceSelect, chartReady]);

  // Pine/MA series are stable by plot id. Gaps stay as whitespace and a
  // last-point change uses update() instead of replaying the full history.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    /*
     * Script plots are time series and Renko has no time axis, so under Renko
     * the price overlays are removed rather than redrawn at brick positions.
     * The scripts still run and their output is untouched; this is a decision
     * about what may be drawn on top of bricks.
     */
    if (!timeAnchored) {
      for (const [id, entry] of overlayRefs.current) {
        chart.removeSeries(entry.api);
        overlayRefs.current.delete(id);
      }
      // Nothing is drawn under Renko, so nothing has failed to draw.
      reportOverlayFailures("price", []);
      return;
    }
    // Clip to the loaded candle window, so a script run over more history than
    // the chart holds doesn't stretch the time scale past the candles.
    const first = candles[0] ? candles[0].openTime / 1000 : -Infinity;
    const lastBar = candles[candles.length - 1];
    const lastTime = lastBar ? lastBar.openTime / 1000 : Infinity;
    const want = new Map(groupedOverlays.price.map((overlay) => [overlay.id, overlay]));
    /*
     * CHART-01: every overlay lives on the candles' own price scale.
     *
     * The scale-side effect rebinds the MAIN series to "left" and nothing else,
     * so with the axis on the left every study line stayed on the hidden right
     * scale — fitted on its own, at a y that described no price on the axis.
     */
    const side = settings.scalePlacement === "left" ? "left" : "right";
    /*
     * The library rebases EACH series on its own first visible value in
     * Percent and Indexed-to-100, so a constant level is always "0 %": every
     * fib line collapsed onto the first visible close. A level is therefore
     * drawn there as a price line of the main series — the candles' own
     * coordinates in every mode — and its series is hidden.
     */
    const relative = scale.mode === "percentage" || scale.mode === "indexedTo100";
    for (const [id, entry] of overlayRefs.current) {
      const overlay = want.get(id);
      if (!overlay || overlaySeriesKind(overlay) !== entry.kind) {
        chart.removeSeries(entry.api);
        overlayRefs.current.delete(id);
      }
    }
    const failures: OverlayFailure[] = [];
    for (const overlay of want.values()) {
      /*
       * R20-01: one study, pattern or drawing overlay the chart library
       * refuses (it asserts on data it cannot draw) is left out and REPORTED,
       * instead of unmounting the whole route. The candles, the other
       * overlays and the navigation stay; the owner of the failed overlay is
       * named by the pane with a way to switch it off.
       */
      try {
      const kind = overlaySeriesKind(overlay);
      let entry = overlayRefs.current.get(overlay.id);
      const precision = overlay.precision;
      const priceFormat = precision === null || precision === undefined ? undefined : {
        // `1 / 10 ** n`, not `10 ** -n` — see `studyPriceFormat`.
        type: "price" as const, precision, minMove: 1 / 10 ** precision,
      };
      /*
       * R6 SC-3: the study's price tag on the scale, as a setting.
       *
       * ANDed rather than substituted: the density rule above it stays in
       * force, so switching the setting ON cannot put ten moving-average
       * badges back on a crowded axis, and switching it OFF is absolute.
       */
      const lastValueVisible = settings.indicatorLastValue
        && overlay.priceScaleLabelVisible !== false
        && !compact && overlay.instanceId !== "moving-averages";
      /*
       * The price scale carries values, never names.
       *
       * lightweight-charts draws the series `title` as its own badge on the
       * axis, beside the value badge — so every level plotted two labels, "R1"
       * and "843.49", down a column already crowded by the last price, the
       * open orders and each moving average. Ten moving averages stamped ten
       * name-only badges and buried the price ticks under them, which is why
       * they were suppressed here first; the same argument applies to all of
       * them. Every series is still named, with its colour, in the legend.
       */
      const axisTitle = "";
      /*
       * CHART-01 / E1: a LEVEL never joins auto-fit.
       *
       * Auto Fib draws each level as a series reaching the newest bar, and
       * every series on the scale is fitted. With the last swing taller than
       * the bars in view the scale fitted the swing: zoomed onto bars spanning
       * 174.5–175.5 it spanned 172–204, and on Line / Area / Baseline (closes
       * only) the price became a flat stroke. `null` from the provider is the
       * library's "contributes nothing"; the level is still drawn where it is,
       * and is simply off screen when it is off screen.
       */
      const level = overlay.autoscale === "exclude" || overlay.constantValue !== undefined;
      if (!entry) {
        if (kind === "Histogram") {
          entry = { kind, api: chart.addHistogramSeries({
            color: overlay.color, base: 0, priceLineVisible: false, lastValueVisible,
            ...(priceFormat ? { priceFormat } : {}),
          }), data: [] };
        } else if (kind === "Area") {
          entry = { kind, api: chart.addAreaSeries({
            lineColor: overlay.color,
            topColor: alphaColor(overlay.color, "55"),
            bottomColor: alphaColor(overlay.color, "08"),
            priceLineVisible: false, lastValueVisible,
            ...(priceFormat ? { priceFormat } : {}),
          }), data: [] };
        } else if (kind === "Candlestick") {
          entry = { kind, api: chart.addCandlestickSeries({
            upColor: overlay.color, downColor: overlay.color,
            borderUpColor: overlay.color, borderDownColor: overlay.color,
            wickUpColor: overlay.color, wickDownColor: overlay.color,
            priceLineVisible: false, lastValueVisible,
            ...(priceFormat ? { priceFormat } : {}),
          }), data: [] };
        } else if (kind === "Bar") {
          entry = { kind, api: chart.addBarSeries({
            upColor: overlay.color, downColor: overlay.color,
            priceLineVisible: false, lastValueVisible,
            ...(priceFormat ? { priceFormat } : {}),
          }), data: [] };
        } else {
          entry = { kind, api: chart.addLineSeries({
            color: overlay.color, priceLineVisible: false, lastValueVisible,
            ...(priceFormat ? { priceFormat } : {}),
          }), data: [] };
        }
        overlayRefs.current.set(overlay.id, entry);
      }
      /*
       * A histogram on the PRICE pane is fitted to its values on screen, not
       * to its `base: 0` — the library folds the base into auto-fit, and a
       * Pine `plot(close, style=plot.style_histogram)` overlay ran the axis
       * from below zero to the price (the Columns chart type's fix, TVP8, for
       * overlays). The columns still rise from the pane's foot.
       */
      const held = entry;
      const fit = level ? () => null
        : held.kind === "Histogram" ? () => visibleValueRange(chart, held.data) : null;
      entry.api.applyOptions({
        priceScaleId: side,
        visible: !(level && relative),
        ...(fit ? { autoscaleInfoProvider: fit } : {}),
      });
      if (entry.kind === "Line") entry.api.applyOptions({
        color: overlay.color,
        lineWidth: Math.max(1, Math.min(4, overlay.width ?? 2)) as 1 | 2 | 3 | 4,
        lineStyle: overlay.lineStyle === "dotted" ? LineStyle.Dotted
          : overlay.dashed || overlay.lineStyle === "dashed" ? LineStyle.Dashed : LineStyle.Solid,
        lineType: overlay.style === "stepline" ? LineType.WithSteps : LineType.Simple,
        lineVisible: overlay.style !== "circles" && overlay.style !== "cross",
        pointMarkersVisible: overlay.style === "circles",
        lastValueVisible,
        title: axisTitle,
        ...(priceFormat ? { priceFormat } : {}),
      });
      else if (entry.kind === "Histogram") entry.api.applyOptions({
        color: overlay.color, lastValueVisible, title: axisTitle,
        ...(priceFormat ? { priceFormat } : {}),
      });
      /*
       * TVP8 round two: Width reaches the plots that HAVE a line.
       *
       * `lineWidth` was applied in the `Line` branch only, so a study's Width
       * control was inert on every Area plot — an Elder Force Index or a
       * Bollinger fill could be recoloured and not rewidened. A histogram,
       * candlestick or bar plot has no line at all, which is why those
       * branches still do not take it.
       */
      else if (entry.kind === "Area") entry.api.applyOptions({
        lineColor: overlay.color,
        lineWidth: Math.max(1, Math.min(4, overlay.width ?? 2)) as 1 | 2 | 3 | 4,
        lastValueVisible, title: axisTitle,
        ...(priceFormat ? { priceFormat } : {}),
      });
      else if (entry.kind === "Candlestick") entry.api.applyOptions({
        upColor: overlay.color, downColor: overlay.color,
        borderUpColor: overlay.color, borderDownColor: overlay.color,
        wickUpColor: overlay.color, wickDownColor: overlay.color,
        lastValueVisible, title: axisTitle,
        ...(priceFormat ? { priceFormat } : {}),
      });
      else entry.api.applyOptions({
        upColor: overlay.color, downColor: overlay.color,
        lastValueVisible, title: axisTitle,
        ...(priceFormat ? { priceFormat } : {}),
      });
      const points = overlay.data.filter((point) =>
        Number.isFinite(point.time) && point.time >= first && point.time <= lastTime);
      const plan = planSeriesMutation(entry.data, points);
      if (plan === "replace") replaceOverlayData(entry, points);
      else if (plan === "update") updateOverlayData(entry, points);
      } catch (error) {
        const failed = overlayRefs.current.get(overlay.id);
        if (failed) {
          try { chart.removeSeries(failed.api); } catch { /* already gone */ }
          overlayRefs.current.delete(overlay.id);
        }
        failures.push(overlayFailure(overlay, error));
      }
    }
    reportOverlayFailures("price", failures);
  }, [groupedOverlays.price, chartReady, candles, compact, timeAnchored,
    settings.indicatorLastValue, settings.scalePlacement, scale.mode]);

  /*
   * CHART-01: the levels on a Percent / Indexed scale, as the candles' own
   * price lines (see `relative` above). Only constant levels are drawn this
   * way — one price is the whole of a fib level or an hline — so the line is
   * exactly where the level is; it spans the plot rather than starting at the
   * swing. Rebuilt with the main series, which a chart-type change replaces.
   */
  const levelLinesRef = useRef<Map<string, IPriceLine>>(new Map());
  useEffect(() => {
    const series = seriesRef.current;
    const relative = scale.mode === "percentage" || scale.mode === "indexedTo100";
    if (!series || !timeAnchored || !relative) return;
    const lines = levelLinesRef.current;
    for (const overlay of groupedOverlays.price) {
      if (overlay.autoscale !== "exclude" && overlay.constantValue === undefined) continue;
      const values = overlay.data.flatMap((point) =>
        point.value !== null && Number.isFinite(point.value) ? [point.value] : []);
      const price = overlay.constantValue ?? values[values.length - 1];
      if (price === undefined || values.some((v) => v !== price)) continue;
      lines.set(overlay.id, series.createPriceLine({
        price,
        color: overlay.color,
        lineWidth: Math.max(1, Math.min(4, overlay.width ?? 1)) as 1 | 2 | 3 | 4,
        lineStyle: overlay.lineStyle === "dotted" ? LineStyle.Dotted
          : overlay.dashed || overlay.lineStyle === "dashed" ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: settings.indicatorLastValue && overlay.priceScaleLabelVisible !== false
          && !compact,
        title: "",
      }));
    }
    return () => {
      for (const line of lines.values()) {
        try { series.removePriceLine(line); } catch { /* the series went with the chart */ }
      }
      lines.clear();
    };
  }, [groupedOverlays.price, chartReady, chartType, timeAnchored, scale.mode, compact,
    settings.indicatorLastValue]);

  /*
   * The profiles on the price pane, separated from the decorations the Pine
   * layer draws.
   *
   * They travel with the other decorations because that is the seam a pane
   * already has for "something on this chart that is not a series" — but they
   * are painted by a different layer, against price rather than against time,
   * so they are split out here rather than branched on inside a loop.
   */
  const priceProfiles = useMemo(
    () => groupedOverlays.priceDecorations.filter(
      (d): d is ChartProfileDecoration => d.kind === "profile"),
    [groupedOverlays.priceDecorations]);
  const profileNotices = useMemo(() => {
    const seen = new Set<string>();
    return priceProfiles.flatMap((profile) => {
      const key = `${profile.title}|${profile.basisNotice}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [profile];
    });
  }, [priceProfiles]);

  const pinePriceToCoordinate = useCallback((overlayId: string, value: number): number | null => {
    const entry = overlayRefs.current.get(overlayId);
    return entry ? entry.api.priceToCoordinate(value) as number | null : null;
  }, []);

  /*
   * Live: update the forming candle from the shared Binance kline feed.
   *
   * FE-09 gave this an exponential-backoff reconnect, a silence watchdog and a
   * reportable feed state, because the original had `onmessage` and nothing
   * else: a dropped or half-open socket simply froze the last price on screen
   * and kept presenting it as current. All of that behaviour is unchanged — it
   * moved to `lib/marketFeed`, where it runs once per distinct feed instead of
   * once per chart, and `onStatus` still delivers the same honest answers.
   */
  useEffect(() => {
    if (!live) { setFeedState(IDLE_FEED); return; }
    // Canonical instruments are updated by useCandleHistory's provider-aware
    // stream. Opening this legacy Binance-only feed as well can both waste a
    // socket and report/apply Binance data on a different venue's chart.
    if (isCanonicalInstrumentId(symbol)) { setFeedState(IDLE_FEED); return; }
    // A calendar bar (`1W`, `1M`…) has no kline stream; `useCandleHistory`
    // refreshes it from the server's calendar fold of the daily bars.
    if (isCalendarResolution(interval)) { setFeedState(IDLE_FEED); return; }

    // One tick handler per pane, attached to a feed that is shared by every
    // pane on this instrument and resolution. The parse, the reconnect ladder
    // and the watchdog all happen once upstream, in `lib/marketFeed`.
    let previousStreamBar: Candle | null = null;

    const applyTick = (tick: KlineTick): void => {
      // Read through the refs: the main series is replaced when the user
      // changes presentation, and capturing it here would leave the feed
      // writing into a series that is no longer on the chart.
      const series = seriesRef.current;
      const vol = volRef.current;
      if (!series || !vol) return;
      const timeSec = tick.openTime / 1000;
      const time = timeSec as UTCTimestamp;
      const override = barColorRef.current.get(timeSec) ?? null;

      // Mirror the forming candle into the legend source so the readout stays
      // live; only refresh the display when the user isn't pointing at an
      // older candle.
      //
      // This happens BEFORE the series is written, because a transform draws
      // from the canonical series rather than from the tick: Heikin Ashi and
      // Renko both need the forming bar in its place among the closed ones
      // before they can say what it looks like.
      const list = candlesRef.current;
      const liveBar: Candle = {
        symbol: tick.symbol, interval: tick.interval,
        openTime: tick.openTime, closeTime: tick.closeTime,
        open: tick.open, high: tick.high, low: tick.low, close: tick.close,
        volume: tick.volume,
      };
      const idx = timeIndexRef.current.get(timeSec);
      if (idx !== undefined) list[idx] = liveBar;
      else if (list.length === 0 || tick.openTime > list[list.length - 1]!.openTime) {
        list.push(liveBar);
        timeIndexRef.current.set(timeSec, list.length - 1);
        onLiveBoundaryRef.current?.(previousStreamBar, liveBar);
      }
      previousStreamBar = liveBar;
      onLiveTickRef.current?.({ symbol: tick.symbol, interval: tick.interval, openTime: tick.openTime, close: tick.close });

      const kind = mainKindRef.current;
      const transform = chartTransform(kind);
      /*
       * Footprint joins the live path now that its series holds canonical
       * candles: the forming bar is an ordinary candle like any other, and it
       * always has tape — it is the bar the stream is filling — so it takes
       * the ghost body the replace path gives its covered bars. Range stays
       * out: its bars are built from executions, not from this tick.
       */
      if (transform === null && kind !== "range") {
        const liveOhlc = {
          openTime: tick.openTime, open: tick.open, high: tick.high,
          low: tick.low, close: tick.close,
        };
        const liveDatum = (c: Candle) => kind === "columns"
          ? mainSeriesDatum(kind, c, barColorRef.current.get(c.openTime / 1000) ?? null, directionRef.current)
          : kind === "footprint"
            ? {
                ...mainSeriesDatum(kind, c), color: FOOTPRINT_GHOST,
                wickColor: FOOTPRINT_GHOST, borderColor: FOOTPRINT_GHOST,
              }
            : mainSeriesDatum(kind, c, isVolumeCandle(kind)
              ? null : barColorRef.current.get(c.openTime / 1000) ?? null);
        /*
         * The repaint is not optional here either.
         *
         * `applyTick` has ALREADY written this bar into `candlesRef.current`,
         * above, so a refusal that only dropped the row would leave the
         * canonical record claiming a bar the series was never given — the
         * exact defect the transform branch below was repaired for. The two
         * live branches therefore take the same answer, and `list` is the
         * record that was just updated, so the repaint draws what the chart
         * believes it holds.
         */
        updateMainSeries(series, kind, kind === "columns"
          ? mainSeriesDatum(kind, liveOhlc, override, directionRef.current)
          : mainSeriesDatum(kind, liveOhlc, isVolumeCandle(kind) ? null : override), mainHeadRef,
          () => setMainSeriesData(series, kind, list.map(liveDatum), mainHeadRef));
      } else if (transform !== null) {
        if ((transform === "kagi" || transform === "pointAndFigure")
          && !(priceTick && priceTick > 0)) return;
        const params = transformParams(kind, priceTick ?? undefined, transformSettingsRef.current);
        const advanced = advanceTransform(
          transformHeadRef.current, transform, params, list
        );
        transformHeadRef.current = advanced.head;
        const display = advanced.display;
        const transformedDatum = (b: OhlcBar) => mainSeriesDatum(
          kind, b,
          transform === "heikinAshi" ? barColorRef.current.get(b.openTime / 1000) ?? null : null,
          directionRef.current,
        );
        // A retrace that un-completes a Renko brick, or a bar that completes
        // two at once, cannot be expressed as one `update()`; both fail the
        // prefix test and get a full repaint instead of a wrong one.
        const plan = planOhlcMutation(displayRef.current, display);
        if (plan === "replace") {
          setMainSeriesData(series, kind, display.map(transformedDatum), mainHeadRef);
        } else if (plan === "update" && display.length > 0) {
          updateMainSeries(series, kind, transformedDatum(display[display.length - 1]!), mainHeadRef,
            () => setMainSeriesData(series, kind, display.map(transformedDatum), mainHeadRef));
        }
        displayRef.current = display;
      }
      /*
       * Volume, under the same two rules.
       *
       * DROPPED when the frame is behind the histogram's own head — and dropped
       * rather than repainted, because this is the live path: a frame for a bar
       * the chart is already past has nothing to say that the current bar will
       * not say a moment later, which is the rule `lib/liveDataset` states for
       * the price series. Handing it to `update()` throws out of this handler
       * into the route's error boundary.
       *
       * SKIPPED entirely when the histogram is deliberately empty. Kagi, Point
       * & Figure and Line Break are not drawn on a time axis, so the data
       * effect clears volume under them (`vol.setData([])`); writing a tick
       * into it here put one stray bar back on a chart that is showing none.
       * Renko is the same omission and was the only one this branch knew about.
       */
      if (transform !== "renko" && volumeDrawnRef.current) {
        const held = candlesRef.current;
        const at = timeIndexRef.current.get(timeSec);
        const previousClose = at !== undefined ? held[at - 1]?.close ?? null : held[held.length - 1]?.close ?? null;
        updateVolumeSeries(vol, {
          time, value: tick.volume,
          color: volumeBarColorRef.current(tick.open, tick.close, previousClose),
        }, volHeadRef);
      }

      const hover = hoverTimeRef.current;
      if (hover === null) setLegend(latestLegend());
      else if (hover === timeSec) {
        const i = timeIndexRef.current.get(timeSec);
        if (i !== undefined) setLegend(legendAtCanonical(i));
      }
    };
    applyTickRef.current = applyTick;

    /*
     * The one rule of the live path: a tick touches only the dataset on
     * screen. After a symbol change the new feed's first frame arrives before
     * the new history; it is held here — not drawn on the old bars — and
     * applied by the data effect the moment that history lands.
     */
    const onTick = (tick: KlineTick): void => {
      /*
       * `hold` and `stale` are both "do not draw this", for opposite reasons:
       * one is waiting for its dataset, the other is behind the bar already
       * drawn. Applying the second throws inside lightweight-charts and the
       * throw escapes to the route's error boundary — one out-of-order frame
       * replaced the whole chart page with "This page stopped working".
       */
      if (tickGateRef.current.decide(tick) !== "apply") return;
      applyTick(tick);
    };

    const release = marketFeed.subscribe(symbol, interval, {
      onTick,
      onStatus: (_status, state) => setFeedState(state),
    });
    return () => {
      release();
      if (applyTickRef.current === applyTick) applyTickRef.current = null;
      setFeedState(IDLE_FEED);
    };
  }, [symbol, interval, live, latestLegend, legendAtCanonical, priceTick]);

  /**
   * Mirror another pane's crosshair.
   *
   * Panes are usually on different resolutions, so an exact time match is the
   * exception: 14:07 on a 15m chart has to land on the 14:00 bar of a 1h one.
   * We take the newest bar at or before the incoming time, which is the bar
   * that was actually forming at that moment. When this pane has no such bar —
   * a different instrument, or history that starts later — the crosshair is
   * cleared rather than clamped to a bar the moment does not belong to.
   */
  /** The mirrored time on screen now, or null; see `crosshairSource`. */
  const mirroredRef = useRef<number | null>(null);
  const showSyncedHorzRef = useRef<(show: boolean) => void>(() => {});
  showSyncedHorzRef.current = showSyncedHorz;
  const chartTypeForMirror = useRef(chartType);
  chartTypeForMirror.current = chartType;
  const applyMirror = useCallback((crosshairTime: number | null): void => {
    const chartType = chartTypeForMirror.current;
    const chart = chartRef.current;
    const series = seriesRef.current;
    mirroredRef.current = crosshairTime;
    if (!chart || !series) return;

    if (crosshairTime == null) {
      chart.clearCrosshairPosition();
      /*
       * Theme-3 review #8: and the hover the mirror put on this pane's study
       * panes. `clearCrosshairPosition` raises no event, so the indicator
       * panes kept the mirrored time and its label after the pointer left
       * the grid — a stale crosshair in every pane.
       */
      hoverTimeRef.current = null;
      setIndicatorHoverTime((current) => current === null ? current : null);
      mirrorLegendRef.current(null);
      return;
    }
    // Same rule, same reason as the publish above: the TYPE's time base.
    if (isSyntheticTimeBase(chartType)) {
      /*
       * Synthetic columns/lines carry their source bar timestamp separately
       * from the strictly increasing display timestamp. Mapping through that
       * source keeps replay and cross-pane interaction on canonical market time.
       */
      const display = displayRef.current;
      const brickIndex = snapToBarIndexBy(
        display, crosshairTime, (bar) => Math.floor(canonicalOpenTime(bar) / 1000));
      if (brickIndex < 0) { chart.clearCrosshairPosition(); return; }
      const brick = display[brickIndex]!;
      showSyncedHorzRef.current(false);
      chart.setCrosshairPosition(
        brick.close, Math.floor(brick.openTime / 1000) as UTCTimestamp, series);
      return;
    }
    const list = candlesRef.current;
    if (list.length === 0) return;

    const found = snapToBarIndexBy(list, crosshairTime, (c) => Math.floor(c.openTime / 1000));
    if (found < 0) { chart.clearCrosshairPosition(); mirrorLegendRef.current(null); return; }

    const bar = list[found]!;
    // Heikin Ashi keeps one bar per canonical timestamp, so the time is the
    // canonical one; the PRICE the crosshair is anchored at is the drawn bar's,
    // so the readout describes the body on screen rather than one that is not.
    const drawn = chartTransform(chartType) === "heikinAshi"
      ? displayRef.current[found] : undefined;
    showSyncedHorzRef.current(false);
    chart.setCrosshairPosition(
      drawn ? drawn.close : bar.close,
      Math.floor(bar.openTime / 1000) as UTCTimestamp,
      series
    );
    // R25 re-review #2: the readout names the bar the mirrored crosshair is on.
    mirrorLegendRef.current(Math.floor(bar.openTime / 1000));
  }, []);
  useEffect(() => {
    if (crosshairSource === undefined) applyMirror(crosshairTime ?? null);
  }, [crosshairTime, crosshairSource, chartReady, chartType, applyMirror]);
  useEffect(() => {
    if (!crosshairSource) return undefined;
    const stop = crosshairSource((time) => {
      if (time === mirroredRef.current) return;
      applyMirror(time);
    });
    // A new source (sync switched, pane re-keyed) starts from no mirror.
    return () => { stop(); applyMirror(null); };
  }, [crosshairSource, chartReady, chartType, applyMirror]);

  /*
   * ── TVP8 R1c-20 / R1b-08: no time label without a crosshair ──────────────
   *
   * `25 Aug '26 09:00` was parked on the time axis at x 87–198 on EVERY fresh
   * load, with no pointer on the chart and no crosshair drawn — and it stayed
   * there through the replay and compare captures. A time-axis label is the
   * chart saying "this is the moment you are pointing at"; one that is there
   * when the user is pointing at nothing is a reading of a bar they never
   * asked about, and on arrival it names a bar in the middle of history.
   *
   * It comes from a PROGRAMMATIC `setCrosshairPosition` — the initial fit and
   * the cross-pane mirror both call it, and lightweight-charts keeps the
   * label until something clears it. Nothing did: the mirror clears only when
   * the incoming time is null, and on a first load it never arrives at all.
   *
   * So two things clear it, and between them they cover every way the pointer
   * can end up off the plot: this effect, once the chart exists and nothing is
   * being hovered, and `pointerleave` on the host below.
   */
  useEffect(() => {
    if (chartReady === 0) return;
    if (crosshairTime != null || mirroredRef.current != null || indicatorHoverTime !== null) return;
    chartRef.current?.clearCrosshairPosition();
  }, [chartReady, crosshairTime, indicatorHoverTime, candles]);

  /*
   * And the pointer leaving the plot (R1c-20).
   *
   * `subscribeCrosshairMove` fires with `param.time === undefined` on the way
   * out, which clears the LEGEND but not a crosshair that was positioned
   * programmatically. Attached to the host element rather than to the library
   * so it fires even when the pointer leaves across the axis.
   */
  /*
   * B-04: and the HOVER with it, wherever the pointer ends up.
   *
   * After a drag-pan the library does not always deliver its own leave:
   * released and moved off the chart, the crosshair stayed on the bar the drag
   * began at and the legend kept that bar's values until the pointer came back
   * in and left again. The reference clears on the way out. So leaving the
   * host — by `pointerleave` or `mouseleave` — ends the hover in full, not just
   * the drawn crosshair (`clearCrosshairPosition` raises no event, so on its
   * own it left the legend and the cross-pane broadcast on the old bar).
   *
   * A press that began here and is RELEASED outside the host ends it too, and
   * so does the pointer leaving the window while it was over this chart. Both
   * are scoped to this pane, so a click in a neighbouring pane never clears a
   * crosshair that pane is mirroring from it.
   */
  useEffect(() => {
    const host = containerRef.current;
    if (!host || chartReady === 0) return;
    let inside = false;
    let pressedHere = false;
    const end = (): void => { endHoverRef.current(); };
    const enter = (): void => { inside = true; };
    const leave = (): void => { inside = false; end(); };
    const press = (): void => { pressedHere = true; };
    const release = (event: MouseEvent): void => {
      if (!pressedHere) return;
      pressedHere = false;
      const box = host.getBoundingClientRect();
      const outside = event.clientX < box.left || event.clientX >= box.right
        || event.clientY < box.top || event.clientY >= box.bottom;
      if (outside) { inside = false; end(); }
    };
    const leaveWindow = (): void => { if (inside) { inside = false; end(); } };
    const root = host.ownerDocument.documentElement;
    host.addEventListener("pointerenter", enter);
    host.addEventListener("mouseenter", enter);
    host.addEventListener("pointerleave", leave);
    host.addEventListener("mouseleave", leave);
    host.addEventListener("pointerdown", press, true);
    host.addEventListener("mousedown", press, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("mouseup", release, true);
    root.addEventListener("mouseleave", leaveWindow);
    window.addEventListener("blur", leaveWindow);
    return () => {
      host.removeEventListener("pointerenter", enter);
      host.removeEventListener("mouseenter", enter);
      host.removeEventListener("pointerleave", leave);
      host.removeEventListener("mouseleave", leave);
      host.removeEventListener("pointerdown", press, true);
      host.removeEventListener("mousedown", press, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("mouseup", release, true);
      root.removeEventListener("mouseleave", leaveWindow);
      window.removeEventListener("blur", leaveWindow);
    };
  }, [chartReady]);

  /** Adopt the other pane's exact visible span (date-range sync). */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !visibleRange) return;
    applyingRangeRef.current = true;
    try {
      chart.timeScale().setVisibleRange({
        from: visibleRange.from as UTCTimestamp,
        to: visibleRange.to as UTCTimestamp,
      });
    } catch {
      // Outside this pane's loaded history — leave the range where it is.
    } finally {
      // Cleared after the library has emitted its own change event.
      releaseAppliedRange();
    }
  }, [visibleRange, chartReady, releaseAppliedRange]);

  /**
   * Time sync: keep this pane's right edge at the other's latest visible bar
   * while preserving its own zoom, so a 15m and a 1h chart stay on the same
   * moment without being forced to show the same number of bars.
   */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || followEdgeTime == null || visibleRange) return;
    const ts = chart.timeScale();
    const cur = ts.getVisibleRange();
    if (!cur) return;
    const span = (cur.to as number) - (cur.from as number);
    if (!Number.isFinite(span) || span <= 0) return;
    applyingRangeRef.current = true;
    try {
      ts.setVisibleRange({
        from: (followEdgeTime - span) as UTCTimestamp,
        to: followEdgeTime as UTCTimestamp,
      });
    } catch {
      // Ignore ranges this pane cannot show.
    } finally {
      releaseAppliedRange();
    }
  }, [followEdgeTime, visibleRange, chartReady, releaseAppliedRange]);

  /*
   * The panes are horizontally locked to the price chart, so only the bottom
   * one needs an axis. Repeating it under every pane cost a row of pixels each
   * and drew the same numbers three times; TradingView draws it once.
   */
  // ── the indicator pane stack ─────────────────────────────────────────────

  /*
   * Renko takes the stack down with the rest of the time-anchored layers.
   *
   * An oscillator pane is a second chart on canonical time, locked to this
   * one's viewport. Under a brick axis the two are not the same axis, and a
   * stack of studies drawn beneath bricks they were not computed from is the
   * clearest possible statement of an alignment that does not exist. The
   * studies are untouched and return on any other presentation.
   */
  const stackAvailable = timeAnchored;
  const paneIds = useMemo(
    () => groupedOverlays.panes.map((pane) => pane.id), [groupedOverlays.panes]);
  /*
   * B-09 / B-15: the arrangement survives a reload.
   *
   * Panes arrive in whatever order their data is assembled — a comparison's
   * before the studies' — so without a saved order the comparison added last
   * came back first, and every dragged height was gone. Arriving panes take
   * their saved places and heights; any change is written back, merged with
   * what was saved so a pane whose data has not landed yet keeps its place.
   */
  const studyLayoutRef = useRef(studyLayout ?? null);
  studyLayoutRef.current = studyLayout ?? null;
  const onStudyLayoutRef = useRef(onStudyLayoutChange);
  onStudyLayoutRef.current = onStudyLayoutChange;
  useEffect(() => {
    // Returns the same object when nothing moved, so this cannot loop.
    setPaneLayout((current) => reconcilePaneLayout(current, paneIds, studyLayoutRef.current));
  }, [paneIds]);
  useEffect(() => {
    if (!onStudyLayoutRef.current || paneLayout.order.length === 0) return;
    const timer = window.setTimeout(() => {
      const next = savedPaneLayout(paneLayout, studyLayoutRef.current);
      if (!sameSavedPaneLayout(next, studyLayoutRef.current)) onStudyLayoutRef.current?.(next);
    }, STUDY_LAYOUT_REPORT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [paneLayout]);
  const stackPanes = useMemo(
    () => orderedPanes(paneLayout, groupedOverlays.panes),
    [paneLayout, groupedOverlays.panes]);
  const maximizedPaneId = stackAvailable ? paneLayout.maximizedId : null;
  const hasPanes = stackAvailable && stackPanes.length > 0;
  /** The price chart gives up the column while a study is maximised. */
  const priceHidden = hasPanes && maximizedPaneId !== null;
  /** Collapsed here means "showing only its header", for whichever reason. */
  const paneCollapsed = useCallback((paneId: string): boolean =>
    isPaneCollapsed(paneLayout, paneId)
    || (maximizedPaneId !== null && paneId !== maximizedPaneId),
    [paneLayout, maximizedPaneId]);
  /*
   * The time axis is drawn exactly once, under the lowest pane that is
   * actually showing a plot. A collapsed pane cannot carry it — the axis would
   * be behind the header — and when every pane is collapsed the axis goes back
   * to the price chart, which is the only thing left with a plot.
   */
  const axisPaneId = hasPanes
    ? (maximizedPaneId
      ?? [...stackPanes].reverse().find((pane) => !paneCollapsed(pane.id))?.id
      ?? null)
    : null;

  const togglePaneCollapse = useCallback((paneId: string) => {
    setPaneLayout((current) => togglePaneCollapsed(current, paneId));
  }, []);
  const togglePaneMaximize = useCallback((paneId: string) => {
    setPaneLayout((current) => togglePaneMaximized(current, paneId));
  }, []);
  const moveIndicatorPane = useCallback((paneId: string, direction: -1 | 1) => {
    setPaneLayout((current) => movePane(current, paneId, direction));
  }, []);
  const resizeIndicatorPane = useCallback((paneId: string, height: number) => {
    setPaneLayout((current) => setPaneHeight(current, paneId, height));
  }, []);

  /*
   * A hidden container measures 0 x 0, and a live chart that is told so throws
   * inside the library's own resize path. Measurement is switched off in the
   * same commit that hides the price chart, which is strictly before the
   * browser delivers the resize — see `lib/chartLifecycle`.
   */
  useChartMeasuring(chartRef, !priceHidden);

  useEffect(() => {
    chartRef.current?.timeScale().applyOptions({ visible: axisPaneId === null });
  }, [axisPaneId, chartCreated]);

  // ── the price axis's own controls ────────────────────────────────────────

  /**
   * Where the price axis actually is, so its controls can sit at its foot.
   *
   * Both numbers belong to the library and neither can be a constant here: the
   * scale's width grows with the number of digits in the price (a 7-figure
   * instrument and a 5-decimal one differ by ~30px) and the time axis's height
   * follows the font size in chart settings — and is zero on a pane that is not
   * the one drawing the axis. A guessed offset would put the buttons over the
   * prices on one chart and under the time labels on another.
   */
  const [axisFoot, setAxisFoot] = useState<{ width: number; bottom: number }>(
    { width: 0, bottom: 0 });
  const axisSide = settings.scalePlacement === "left" ? "left" : "right";
  /*
   * W2A-02: whether the pointer is on the price axis — ANY of it.
   *
   * The strip used to light only under `group-hover` of its own 42×66 box at
   * the axis foot, so a reader moving onto the scale saw nothing until they
   * happened onto that corner. Premium reveals its chips for the whole axis.
   * CSS cannot say "hovering a canvas cell the library owns", so this reads
   * the pointer against the same measured geometry the strip is placed by.
   * Captured, because the drawing layer stops pointer events it consumes.
   */
  const [axisHover, setAxisHover] = useState(false);
  const trackAxisHover = useCallback((e: ReactMouseEvent<HTMLElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    setAxisHover(pointerOnPriceAxis(
      { x: e.clientX - rect.left, y: e.clientY - rect.top },
      { width: rect.width, height: rect.height },
      axisFoot, axisSide,
    ));
  }, [axisFoot, axisSide]);
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || priceHidden) return;
    const measure = (): void => {
      try {
        const next = {
          width: Math.round(chart.priceScale(axisSide).width()),
          bottom: Math.round(chart.timeScale().height()),
        };
        setAxisFoot((current) =>
          current.width === next.width && current.bottom === next.bottom ? current : next);
      } catch { /* the chart went away between render and effect */ }
    };
    measure();
    try { chart.timeScale().subscribeSizeChange(measure); }
    catch { return undefined; }
    return () => {
      try { chart.timeScale().unsubscribeSizeChange(measure); }
      catch { /* the chart is already disposed; the handler went with it */ }
    };
  }, [chartReady, priceHidden, axisSide, axisPaneId, candles, scale, settings.scaleFontSize]);

  // ── the bottom range bar ─────────────────────────────────────────────────

  /**
   * The window this pane actually holds — under replay, already clipped to the
   * horizon, because `candles` is what the pane is drawing and nothing here
   * consults a clock.
   */
  const window_: LoadedWindow | null = useMemo(
    () => loadedWindow(candles, resolutionMs(heldInterval)), [candles, heldInterval]);
  /*
   * All nine, every time — the ones this pane cannot fill come back
   * `enabled: false` and are rendered disabled rather than dropped, so the row
   * does not change width or lose a target as the timeframe changes. See
   * `rangeShortcutChoices`.
   */
  const shortcuts = useMemo(() => rangeShortcutChoices(window_), [window_]);
  /*
   * Ranges are a statement about a time axis, and Renko does not have one, so
   * the shortcuts go with the rest of the time-anchored layers. The price
   * scale is a different question — it is about price, which every
   * presentation has — so it stays, on the axis it acts on.
   */
  const showRanges = timeAnchored;
  /*
   * Below `large` density there is no room: a pane at 480x250 in a 4x4
   * workspace would spend a tenth of its height on chrome. The library's own
   * axis drag and double-click-to-reset still work on those panes, and
   * maximising one brings the bar back.
   *
   * C11: with more than one pane on screen the row is the WORKSPACE's, not
   * every large pane's. A 2×2 used to draw four range rows and four clocks,
   * where the reference draws one row and one clock under the whole layout,
   * acting on the focused chart. So the focused pane renders its row into the
   * workspace's host through a portal — its own chips, its own pressed state,
   * its own loaded window, acting on its own chart, which is exactly "the
   * focused chart" — and every other pane draws none. Range sync is
   * untouched: a shortcut moves the focused chart, and the existing
   * visible-range sync carries that to the synced panes. The row is drawn
   * whatever the focused pane's density, because it no longer costs that
   * pane any height.
   */
  const showBottomBar = rangeRowTarget === undefined ? !compact : rangeRowTarget !== null;
  /** In a multi-pane workspace the row lives in the workspace's host. */
  const portalled = (row: ReactNode): ReactNode =>
    rangeRowTarget ? createPortal(row, rangeRowTarget) : row;

  /**
   * Fit range `id` on `bars` (the pane's interval): the range's own window
   * when the history covers it, else every bar there is plus the honest note
   * saying how far back the provider's history goes — never a padded window.
   */
  const fitRange = (id: RangeShortcutId, bars: readonly Candle[], deferred = false): void => {
    const chart = chartRef.current;
    if (!chart) return;
    const loaded = loadedWindow(bars, resolutionMs(heldInterval));
    const resolved = loaded ? resolveRangeShortcut(id, loaded) : null;
    const short = rangeShortfall(id, loaded);
    setActiveRange(id);
    setRangeNote(short ? `${rangeShortcut(id)?.label ?? id}: ${displayTicker(heldSymbol)} ${heldInterval} history `
      + `starts ${new Date(short.fromSec * 1000).toISOString().slice(0, 10)} — showing all of it` : null);
    shortcutRangeRef.current = null;
    const apply = (): void => {
      if (chartRef.current !== chart) return;
      try {
        if (resolved && !short) {
          // Armed only now, so a change event from the bars landing is not
          // read as the reader panning away from the range.
          // What the library will actually show starts at the first bar in
          // the range — after a weekend or a session break that is hours past
          // `resolved.from`, which must not read as a pan off the range.
          const firstIn = bars.find((bar) => bar.openTime / 1000 >= resolved.from);
          shortcutRangeRef.current = firstIn
            ? { from: Math.max(resolved.from, Math.floor(firstIn.openTime / 1000)), to: resolved.to } : resolved;
          /*
           * 3M at 1h and 6M at 2h are ~2,200 bars; at the library's default
           * 0.5px minimum spacing a 950px plot holds ~1,900, so the range came
           * back ten days short. Let the spacing go as fine as the range needs
           * (the reference zooms that far out too).
           */
          const inRange = bars.reduce((n, bar) => (bar.openTime / 1000 >= resolved.from ? n + 1 : n), 0);
          const width = chart.timeScale().width();
          if (inRange > 0 && width > 0 && width / inRange < 0.5) {
            chart.timeScale().applyOptions({ minBarSpacing: Math.max(0.05, (width / inRange) * 0.9) });
          }
          chart.timeScale().setVisibleRange({
            from: resolved.from as UTCTimestamp, to: resolved.to as UTCTimestamp,
          });
        } else {
          chart.timeScale().fitContent();
        }
      } catch {
        // The pane cannot show this window after all; leave the viewport alone.
        shortcutRangeRef.current = null;
        setActiveRange(null);
      }
    };
    /*
     * Deferred to the next frame when the bars arrived in this same commit:
     * a time range set before the library has indexed them resolved to the
     * last bar alone (a 1D press on a fresh 1m dataset showed one minute).
     * By time, not bar index, because a calendar interval (1W, 1M) is drawn
     * from bars folded inside this chart.
     */
    if (deferred) window.requestAnimationFrame(apply); else apply();
  };
  fitRangeRef.current = fitRange;

  /**
   * A range button (R24b): switch to the interval the range is read at and
   * fit the range once those bars are framed; when the pane is already on
   * it, fit at once. Without an interval owner, only the window moves.
   */
  const applyRangeShortcut = (id: RangeShortcutId): void => {
    const target = onRangeInterval ? rangeInterval(id, resolutionMs) : heldInterval;
    if (onRangeInterval && target !== heldInterval) {
      pendingRangeRef.current = { id, interval: target };
      setActiveRange(id);
      setRangeNote(null);
      onRangeInterval(target, rangeBarsNeeded(id, resolutionMs(target), Math.floor(Date.now() / 1000)));
      return;
    }
    pendingRangeRef.current = null;
    fitRange(id, candles);
  };

  /*
   * A clock, only while there is somewhere to put it. UTC, because that is
   * what the chart's own axis has always been — see `lib/chartClock`.
   */

  /*
   * ── TVP8 F-03: the countdown is drawn ON THE PRICE AXIS ───────────────────
   *
   * It was a DOM span placed from a `priceToCoordinate` read taken during
   * React's render, which is a second, slower answer to the question the
   * library answers when it paints the chip — and after a pane insert shrank
   * the container the two disagreed by about 18px and stayed that way, so the
   * countdown's own plate covered the price.
   *
   * Attached once per series and updated in place. The primitive draws the
   * price and the countdown as ONE plate, inside the library's own paint, off
   * one reading of the coordinate — so there is no second copy of the geometry
   * to fall behind, and no second label to disagree about a colour or a width.
   * See `lib/barCountdown` for why one plate and not two labels.
   */
  /*
   * ── Point & figure draws X and O, not bodies ─────────────────────────────
   *
   * The columns' arithmetic has always been right — direction, box size and
   * box count are all on each column — and the chart fed it into a candlestick
   * series, which drew solid rectangles with nothing delimiting a box.
   * Counting boxes is the whole act of reading a P&F chart, so a column drawn
   * as one body withholds the only thing the chart is for.
   *
   * The series stays and turns transparent below: it keeps the price scale,
   * the crosshair, the legend and the last-price label reading from real data,
   * and leaves this primitive with nothing to own but the painting.
   */
  /*
   * D-F6: volume candles, drawn with volume as body WIDTH — see
   * `lib/volumeCandlePrimitive`. The bars and the per-bar colours are read at
   * paint time from the chart's own record, so a live tick repaints them in
   * the same frame as the transparent series it rides on.
   */
  const volumeCandleRef = useRef<VolumeCandlePrimitive | null>(null);
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || chartType !== "volumeCandles") return;
    const primitive = new VolumeCandlePrimitive(
      () => candlesRef.current, (time) => barColorRef.current.get(time));
    volumeCandleRef.current = primitive;
    try { series.attachPrimitive(primitive); }
    catch { volumeCandleRef.current = null; return; }
    return () => {
      volumeCandleRef.current = null;
      try { series.detachPrimitive(primitive); }
      catch { /* the series went away first; the primitive went with it */ }
    };
  }, [chartReady, chartType]);
  useEffect(() => {
    volumeCandleRef.current?.update({
      up: upColor, down: downColor, wickUp: wickUpColor, wickDown: wickDownColor,
      body: candleBody, wicks: candleWicks,
    });
  }, [chartReady, chartType, upColor, downColor, wickUpColor, wickDownColor, candleBody, candleWicks]);

  /* R25 C3: the main axis's own tick labels + horizontal grid (`lib/priceAxisTicks`). */
  const ticksRef = useRef<PriceTicksPrimitive | null>(null);
  /** R25 owner C2/C3: the plate has its countdown row now — the tick labels clear it. */
  const countdownVisibleRef = useRef(false);
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const primitive = new PriceTicksPrimitive();
    ticksRef.current = primitive;
    try { series.attachPrimitive(primitive); }
    catch { ticksRef.current = null; return; }
    return () => {
      ticksRef.current = null;
      try { series.detachPrimitive(primitive); }
      catch { /* the series went away first; the primitive went with it */ }
    };
  }, [chartReady, chartType]);
  useEffect(() => {
    const chart = chartRef.current;
    const primitive = ticksRef.current;
    if (!chart) return;
    const text = settings.scaleTextColor || chartInkMuted();
    try {
      // The library's own labels stand down (transparent) while the primitive draws them.
      chart.priceScale("right").applyOptions({ textColor: customTicks ? "rgba(0,0,0,0)" : text });
      chart.priceScale("left").applyOptions({ textColor: customTicks ? "rgba(0,0,0,0)" : text });
    } catch { /* the chart went away between render and effect */ }
    if (!primitive) return;
    primitive.setStyle(customTicks ? {
      text, fontSize: settings.scaleFontSize, fontFamily: CHART_FONT,
      grid: { visible: settings.gridHorizontal, color: canvas.gridHorz, style: settings.gridHorzStyle },
      format: (price: number) => fmtPriceAt(price, axisDigitsRef.current),
      mode: scale.mode === "logarithmic" ? "log" : "linear",
      lastPrice: () => {
        const last = candlesRef.current[candlesRef.current.length - 1];
        return settings.lastValueLabel && last ? last.close : null;
      },
      plateRows: () => (countdownVisibleRef.current ? 2 : 1),
    } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- themeTick re-reads the scale text token
  }, [chartReady, chartType, customTicks, scale.mode, settings.scaleTextColor, settings.scaleFontSize,
    settings.gridHorizontal, settings.gridHorzStyle, settings.lastValueLabel, canvas.gridHorz, themeTick]);

  const pnfRef = useRef<PointFigurePrimitive | null>(null);
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || chartType !== "pointAndFigure") return;
    const primitive = new PointFigurePrimitive();
    pnfRef.current = primitive;
    try { series.attachPrimitive(primitive); }
    catch { pnfRef.current = null; return; }
    return () => {
      pnfRef.current = null;
      try { series.detachPrimitive(primitive); }
      catch { /* the series went away first; the primitive went with it */ }
    };
  }, [chartReady, chartType]);

  useEffect(() => {
    const primitive = pnfRef.current;
    if (!primitive) return;
    /*
     * Filtered, not cast. `displayRef` holds whatever the current transform
     * emitted, and a cast would quietly hand this a Renko brick the day the
     * two effects disagree about which transform is live. A column without a
     * box count is not a column, and is not drawn.
     */
    const columns = displayRef.current.filter(
      (bar): bar is PointFigureColumn =>
        typeof (bar as PointFigureColumn).boxes === "number"
        && typeof (bar as PointFigureColumn).boxSize === "number",
    );
    primitive.update(columns, settings.upColor, settings.downColor);
  }, [chartReady, chartType, candles, transformSettings, settings.upColor, settings.downColor]);

  const countdownRef = useRef<BarCountdownPrimitive | null>(null);
  /*
   * W2D-01: clock-derived — the interval's grid and now, not the last bar's
   * own close, which has often already passed when a window lands. A Replay
   * horizon is history, so its bar is not rolled onto the live clock.
   */
  const countdownIntervalMs = useMemo(() => {
    try { return resolutionMs(heldInterval); } catch { return 0; }
  }, [heldInterval]);
  /** The pane's market mark, resolved once: the prop, else the instrument-type rule (24/7 crypto). */
  const resolvedMarketStatus: "open" | "closed" | "delayed" | null =
    marketStatus !== undefined ? marketStatus : marketOpen(symbol) === true ? "open" : null;
  const countdownCalendar = useMemo(() => {
    const plan = parseResolution(heldInterval);
    return plan?.calendar ? plan : null;
  }, [heldInterval]);
  const countdownUntilClose = useCallback((closeTime: number, nowMs: number): number => {
    if (replaying || (countdownCalendar && closeTime > nowMs)) return closeTime - nowMs;
    // A calendar period's length varies, so a passed close is not rolled by a
    // fixed step: the period the clock is in now closes where the calendar says.
    if (countdownCalendar) return calendarPeriod(nowMs, countdownCalendar, UTC_CALENDAR).closeTime - nowMs;
    return barCloseCountdownMs(closeTime, countdownIntervalMs, nowMs);
  }, [replaying, countdownIntervalMs, countdownCalendar]);
  /*
   * CH-03: with the session closed there is no bar to count down to — the
   * owner saw a countdown running over a closed U.S. stock. The words are the
   * DATA-06 badge's own ("Market closed"); Replay is history and keeps its count.
   */
  const countdownLabel = useCallback((closeTime: number, nowMs: number = Date.now()): string =>
    (marketClosed && !replaying ? "Market closed" : countdownText(countdownUntilClose(closeTime, nowMs))),
  [marketClosed, replaying, countdownUntilClose]);
  /*
   * The plate, then E2's tick clearance, attached in ONE effect so their order
   * is stated rather than inherited from where two effects happen to sit.
   *
   * Both draw from the price axis's top pass, and the library runs a series'
   * primitives in the order they were attached. The plate paints onto the
   * axis's main canvas there (A8, `lib/barCountdown`); the clearance then reads
   * that canvas and removes any tick run a label box touched
   * (`lib/axisTickClearance`). The other way round, the clearance would look
   * at an axis the plate had not been drawn on yet, and a tick half under the
   * plate would survive.
   */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const primitive = new BarCountdownPrimitive();
    countdownRef.current = primitive;
    try { series.attachPrimitive(primitive); }
    catch { countdownRef.current = null; }
    const clearance = new AxisTickClearancePrimitive();
    let clearing = true;
    try { series.attachPrimitive(clearance); } catch { clearing = false; }
    return () => {
      countdownRef.current = null;
      try { series.detachPrimitive(primitive); }
      catch { /* the series went away first; the primitive went with it */ }
      if (clearing) {
        try { series.detachPrimitive(clearance); }
        catch { /* likewise */ }
      }
    };
  }, [chartReady, chartType]);
  useEffect(() => {
    const primitive = countdownRef.current;
    if (!primitive) return;
    const last = candles[candles.length - 1];
    const shown = !priceHidden && last !== undefined;
    // R25 (P-12): a small grid pane's plate is the price alone — the second
    // row ("Market closed" / the countdown) doubled a plate that already
    // covered a fifth of a 190px-tall plot.
    // R25 owner C3: Auto / On / Off, decided by ONE rule (`countdownShown`).
    const eligible = shown && settings.countdownMode !== "off" && paneSize !== "small" && paneSize !== "tiny";
    const visibleAt = (nowMs: number): boolean => eligible && countdownShown(settings.countdownMode, {
      replaying, marketClosed, marketStatus: resolvedMarketStatus,
      syntheticTime: isSyntheticTimeBase(chartType), closeTime: last?.closeTime,
      intervalMs: countdownIntervalMs, calendar: countdownCalendar !== null, nowMs,
    });
    const paint = (): void => {
      const now = Date.now();
      const visible = visibleAt(now);
      countdownVisibleRef.current = visible;
      primitive.update({
      /*
       * The last CANDLE's close, the anchor the primitive falls back to when
       * it cannot read the series — one price, one coordinate, so the two
       * rows cannot describe different rows of the axis. While the series can
       * be read, the primitive takes the price from its last bar at draw
       * time, so a live tick moves the plate in the frame it is drawn in.
       */
      price: shown ? last.close : null,
      text: visible ? countdownLabel(last.closeTime, now) : null,
      /*
       * A8: the SERIES' colours, from which the primitive picks the last
       * bar's at draw time — up or down for a bar with an open, the line's
       * for a line. Not `lastValueLineColor`: that is the dashed line's
       * setting, and taking it first is what made every plate slate.
       */
      palette: { up: upColor, down: downColor, line: CHART_SERIES },
      ownsPriceRow: shown && settings.lastValueLabel,
      });
    };
    paint();
    // The countdown moves every second; only the plate repaints for it (and an
    // Auto countdown appears/disappears on the second its rule changes).
    if (!eligible) return undefined;
    const timer = window.setInterval(paint, 1000);
    return () => window.clearInterval(timer);
  }, [
    candles, settings.countdownMode, countdownLabel, paneSize, replaying, marketClosed,
    resolvedMarketStatus, countdownIntervalMs, countdownCalendar,
    settings.lastValueLabel, priceHidden, upColor, downColor,
    // Re-stated after a re-attach: a rebuilt primitive starts empty, and
    // waiting for the next second to fill it is a second with no plate.
    chartReady, chartType,
  ]);

  const up = legend ? legend.close >= legend.open : true;
  const chgUp = legend ? legend.chg >= 0 : true;
  const px = up ? "text-up" : "text-down";
  /*
   * R3b-25: the status line's own plate.
   *
   * The reference's `Background` row paints the chart's ground behind the
   * legend's TEXT RUNS at about 60 %, which is what keeps `O H L C` legible
   * over a dense candle. Behind the runs, never around the column: the box
   * around the whole legend is the chrome R3-10 removed and this must not
   * quietly bring back. `--ts-surface-rgb` is the plot's own ground in
   * whichever theme is running.
   */
  const legendPlate = settings.statusLegendBackground
    && settings.statusLegendBackgroundOpacity > 0
    ? `rgb(var(--ts-surface-rgb) / ${settings.statusLegendBackgroundOpacity / 100})`
    : undefined;
  const legendLabel = legend?.kind === "heikinAshi" ? "HA"
    : legend?.kind === "renkoBrick" ? "Brick"
      : legend?.kind === "pointFigureColumn" ? "P&F"
        : legend?.kind === "kagiPoint" ? "Kagi"
          : legend?.kind === "lineBreakLine" ? "Line break" : null;

  return (
    /* R26: how many strategy trades this chart draws — read by the DOM suite and the E2E probes. */
    <div data-trade-marks={visibleTrades.length}
      className={`flex ${fill ? "h-full" : "h-[520px]"} w-full flex-col overflow-hidden`}>
      <div
        className={`relative bg-surface ${priceHidden ? "hidden" : "min-h-0 flex-1"}`}
        {...(priceHidden ? { "aria-hidden": true } : {})}
        onMouseMoveCapture={trackAxisHover}
        onMouseLeave={() => setAxisHover(false)}
      >
      <div
        ref={containerRef}
        className="absolute inset-0 z-[1]"
        /*
         * TVP8: the chart's own right-click menu, wherever the drawing layer
         * is not.
         *
         * The ONLY `onContextMenu` on this chart used to be `DrawingCanvas`'s,
         * and that layer mounts inside `timeAnchored && !priceHidden &&
         * drawings && onDrawingsChange`. So on Renko, Line break, Kagi and
         * Point & figure — every transform, because none of them is
         * time-anchored — right-clicking the chart opened Chrome's menu:
         * Back, Reload, Save as, Inspect, over a trading chart. Four of the
         * twenty-one chart types had no product menu at all.
         *
         * This handler sits on the plot itself and runs only when nothing
         * above it claimed the event — `DrawingCanvas` listens in the capture
         * phase and stops propagation, so on an ordinary candle chart the
         * drawing-aware menu still wins and this never fires.
         */
        onContextMenu={(e) => {
          const handler = onChartContextMenuRef.current;
          if (!handler) return;
          e.preventDefault();
          const host = containerRef.current;
          if (!host) return;
          const rect = host.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;
          const chart = chartRef.current;
          const scaleWidth = chart?.priceScale("right").width() ?? 0;
          const timeHeight = chart?.timeScale().height() ?? 0;
          const region = x > host.clientWidth - scaleWidth ? "axis"
            : y > host.clientHeight - timeHeight ? "time" : "plot";
          const price = region === "plot" && seriesRef.current
            ? seriesRef.current.coordinateToPrice(y) ?? null
            : null;
          handler({ x: e.clientX, y: e.clientY, drawingId: null, price, region });
        }}
      />
      {/*
        F-03: the countdown's TEXT, for a reader who cannot see the axis.

        The label itself is painted onto the price axis by the library (see
        `lib/barCountdown`), and a canvas says nothing to assistive technology.
        This carries the same string, is never positioned, and therefore cannot
        be the thing that overlaps the price chip — which is exactly what the
        element it replaces did.
      */}
      {settings.countdownMode !== "off" && candles.length > 0 && !priceHidden && countdownShown(settings.countdownMode, {
        replaying, marketClosed, marketStatus: resolvedMarketStatus,
        syntheticTime: isSyntheticTimeBase(chartType), closeTime: candles[candles.length - 1]!.closeTime,
        intervalMs: countdownIntervalMs, calendar: countdownCalendar !== null, nowMs: Date.now(),
      }) && (
        <span data-bar-close-countdown className="sr-only">
          <Ticking render={(now) => countdownLabel(candles[candles.length - 1]!.closeTime, now)} />
        </span>
      )}
      {barPickX !== null && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 z-10 w-px bg-accent"
          style={{ left: barPickX, bottom: axisFoot.bottom }}
        />
      )}
      {/*
        W2A-01: OUTSIDE the axis, never over its text.

        This was anchored at the host's outer edge and pulled half its width
        inward, which put a 20px box 10–30px inside a 76px axis — squarely on
        the crosshair label's last digits, so `115.74` read as `115.7⊕`. Live
        Premium draws it on the plot side of the chart/axis boundary, the label
        whole beside it. `axisPlusButtonOffset` is that boundary: the scale's
        own measured width plus a hairline of clearance, from whichever side
        the scale is on.
      */}
      {settings.plusButton && axisAlert !== null && onAxisAlert && (
        <button
          type="button"
          aria-label={`Create price alert at ${fmtPrice(axisAlert.price)}`}
          title="Create price alert at this price"
          onClick={() => onAxisAlert(axisAlert.price)}
          data-axis-plus=""
          className="absolute z-30 flex h-5 w-5 items-center justify-center rounded-sm bg-surface text-ink shadow-sm hover:bg-state-hover"
          style={{
            top: Math.max(0, axisAlert.y - 10),
            [axisSide]: axisPlusButtonOffset(axisFoot.width),
          }}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor"
            strokeWidth="1.5" aria-hidden="true">
            <circle cx="7" cy="7" r="5.5" />
            <path d="M7 4v6M4 7h6" />
          </svg>
        </button>
      )}
      {/*
        Everything below is anchored to a canonical bar time, and under sparse
        transforms none of it is drawn — synthetic points are not those bars. See
        `timeAnchoredVisualsTruthful` in `lib/chartType`. Nothing is deleted or
        recomputed: the drawings stay in their per-symbol store, the scripts
        keep their output, and all of it returns on any other chart type.
      */}
      {timeAnchored && !priceHidden && (
        <>
          <PineVisualLayer
            container={containerRef.current}
            chart={chartRef.current}
            overlays={groupedOverlays.price}
            decorations={groupedOverlays.priceDecorations}
            priceToCoordinate={pinePriceToCoordinate}
          />
          {/*
            Volume profiles, over the candles rather than under them.

            Translucent, so the bars they annotate stay readable, and above the
            price series because a profile is read AGAINST the candles — a
            histogram hidden behind them would be a decoration nobody could
            use. It sits below the drawing layer, which keeps the pointer.
          */}
          <VolumeProfileLayer
            container={containerRef.current}
            chart={chartRef.current}
            series={seriesRef.current}
            profiles={priceProfiles}
          />
          {chartType === "footprint" && (
            <FootprintLayer
              container={containerRef.current}
              chart={chartRef.current}
              series={seriesRef.current}
              trades={marketTrades ?? []}
              intervalMs={Math.max(60_000, resolutionMs(interval))}
              tickSize={priceTick && priceTick > 0 ? priceTick : null}
              unavailable={marketTradesError || (priceTick && priceTick > 0 ? null : "Footprint unavailable: provider tick size is not known")}
            />
          )}
          {/* Script drawings sit under the user's own drawing layer, so the
              user's tools keep priority for clicks and hit-testing. */}
          <PineDrawingLayer
            /*
             * Namespaced, because both this layer and the user's drawing
             * canvas remount when the chart is rebuilt and both used the bare
             * `chartReady` counter. Two siblings with the same key is
             * explicitly unsupported by React, which warned about it on every
             * render and reserved the right to duplicate or omit either one.
             */
            key={`pine-${chartReady}`}
            container={containerRef.current}
            chart={chartRef.current}
            series={seriesRef.current}
            candles={candles}
            drawings={pineDrawings ?? null}
          />
          <PineTables drawings={pineDrawings ?? null} />
          {drawings && onDrawingsChange && (
            <DrawingCanvas
              key={`draw-${chartReady}`}
              container={containerRef.current}
              chart={chartRef.current}
              series={seriesRef.current}
              candles={candles}
              interval={heldInterval}
              tool={drawingTool}
              onToolDone={onDrawingToolDone ?? (() => {})}
              drawings={drawings}
              onChange={onDrawingsChange}
              onSelectionChange={onDrawingSelection}
              onContextMenu={onChartContextMenu}
              onOpenSettings={onDrawingSettings}
              magnet={magnet}
              locked={drawingsLocked}
              hidden={drawingsHidden}
              styleFocusSignal={drawingStyleFocusSignal}
              active={paneActive}
              picking={Boolean(onBarSelect)}
            />
          )}
        </>
      )}
      {/*
        One stacked column, not two independently positioned overlays: a second
        overlay pinned to a fixed offset would be drawn straight through the
        readout the moment it wraps.

        E8: the column is capped only to clear the price scale. It was capped at
        68% so it could not run under a feed-state badge OPPOSITE it — but that
        badge has since moved to the foot of this column (see below), and the
        stale cap was what broke the status line onto two lines at 1440 with the
        side panel open, in a 1034px pane where the reference keeps one. The
        reference does wrap its values under the title in a genuinely narrow
        pane, as a group; the row below does the same.
      */}
      <div ref={legendColumnRef} data-legend-column="" className="pointer-events-none absolute left-2 top-1 z-20 flex max-w-[calc(100%-96px)] flex-col items-start gap-0.5">
      {/*
        The pane's identity and its own controls, when a pane supplied them.

        First in the column, above the disclosure and the readout, because it is
        what the chart IS rather than something about how it is drawn. A pane
        that supplies it also takes the symbol and the interval OUT of the OHLC
        row below — see `identity` in the props.
      */}
      {/*
        ── R3-14: the identity and the readout are ONE line ──────────────────

        The reference's status line is a single row — name, interval, venue,
        then `O H L C` and the change, all at the same baseline. This product
        stacked them: the identity on line one, the OHLC readout on line two,
        each inside its own `bg-surface/75` box, so the top-left of the chart
        was two filled bars where the reference has one line of type.

        They are a row now, and neither paints a surface. It still wraps — the
        column is width-capped so it cannot run under the feed badge opposite
        — which at a narrow pane puts the readout back on its own line, which
        is the right answer there and was never the defect.
      */}
      <div className="flex max-w-full flex-wrap items-baseline gap-x-2">
        {/*
          ── R3b-24: the logo, the identity and the market dot, in one run ────

          The reference's status line opens with a 24px instrument logo at
          x=65 and closes the identity with a market-status dot after the
          venue. Both are drawn HERE rather than inside `PaneLegend` because
          this is the component that holds the chart's settings — the `Logo`
          and `Open market status` rows have to reach something, and a pane
          legend that had to be told about them would be a third place that
          decides what the status line says.

          The disc is the product's own (`instrumentMark`), not a licensed
          mark: OV-K, and the same disc the symbol dialog and the watchlist
          already draw for this instrument. The dot is absent — not grey —
          for an instrument whose session calendar this build does not hold.
        */}
        {/*
          The three are SIBLINGS in this row, not a wrapper around the
          identity: the legend's column is read by depth in several places —
          `[data-pane-legend]`'s parent chain is how the chart's own tests
          reach the study rows — and a decorative box around it would move
          every one of them.
        */}
        {settings.showStatusLine && settings.statusSymbol && settings.statusLogo && (
          <InstrumentLogo symbol={symbol} />
        )}
        {/*
          B-17: the identity slot is mounted whatever `Title` says, because it
          carries more than the title — the `vs TICKER` chip that changes or
          removes a comparison lives in it, and hiding the slot with the title
          left the toolbar as the only route to it. The slot's owner hides its
          own title (`PaneLegend`'s `titleVisible`).
        */}
        {settings.showStatusLine ? <>{identity}</> : null}
        {settings.showStatusLine && settings.statusSymbol && settings.statusMarketStatus && (() => {
          /* R23 S2: open / closed / delayed from the pane's session and feed; nothing when unknown. */
          const status = resolvedMarketStatus;
          if (status === null || replaying) return null;
          const text = status === "open" ? "Market open" : status === "closed" ? "Market closed"
            : "Data delayed — the newest bar is older than this interval or the stream is not live";
          const tone = status === "open" ? "bg-[var(--ts-positive-strong)]"
            : status === "closed" ? "bg-ink-faint" : "bg-warn";
          return (
            <span data-market-status={status} title={text}
              className="flex h-4 w-4 shrink-0 items-center justify-center self-center">
              <span aria-hidden="true" className={`h-2 w-2 rounded-full ${tone}`} />
              <span className="sr-only">{text}</span>
            </span>
          );
        })()}
        {settings.showStatusLine && legend && paneSize !== "tiny" && (
          <div
            style={legendPlate ? { backgroundColor: legendPlate } : undefined}
            /*
              E8: the values are ONE unit. When the pane is too narrow for the
              identity and the values together, the row above wraps this whole
              group under the title, as the reference does; the group itself
              never breaks between `H` and `L`, and clips if even its own line
              is too short (contract §9).
            */
            className="flex max-w-full flex-nowrap items-baseline gap-x-2 overflow-hidden whitespace-nowrap text-[13px] leading-[20px] tabular text-ink-muted">
            {/*
              Named here only when nothing above named them. A pane passes an
              `identity` slot whose whole job is to say which instrument and
              which resolution this is — and to let them be changed — so
              repeating them one line below is the duplication, in miniature,
              that the workspace shell was just rebuilt to remove.
            */}
            {identity === undefined && settings.statusSymbol && (
              <>
                {/* R6 SL-2: the Status-line tab's `Title` dropdown, for a
                    chart rendered without a pane legend of its own. `Name` is
                    R3-14's headline; `Full symbol` is the qualified identity. */}
                {/* R6 SL-2 / R3b-25: `Name`, `Ticker` or `Description` —
                    never the qualified `BINANCE:BTC/USDT · SPOT` form, which
                    the reference does not offer and §5 keeps out of primary
                    copy. R3b-16: one ink for the whole line. */}
                <span className="text-[length:var(--ts-chart-title-size)] text-ink">{
                  settings.statusTitle === "symbol" ? displayTicker(symbol)
                    : settings.statusTitle === "description" ? displayDescription(symbol)
                      : displayName(symbol)
                }</span>
                <span className="text-[length:var(--ts-chart-title-size)] text-ink">· {heldInterval} ·</span>
              </>
            )}
            {/*
              The readout names its own source whenever it is not the exchange's
              candles. Without it "O 843.11" beside a Heikin-Ashi body is a
              price the instrument never traded, presented in the place a user
              reads traded prices from.
            */}
            {legendLabel && (
              <span
                className="rounded border border-warn/40 px-1 text-warn"
                title={SYNTHETIC_DISCLOSURE_HINT}
              >
                {legendLabel}
                <span className="sr-only"> — displayed values, not exchange prices</span>
              </span>
            )}
            {(legend.kind === "renkoBrick" || legend.kind === "pointFigureColumn") && legend.brick ? (
              <>
                {/*
                  A brick, described as a brick. It has an open and a close and a
                  size, it spans no period, and it has neither a high and a low
                  that differ from those two nor a volume — so no O/H/L/C row is
                  printed. The time shown is the CANONICAL bar whose close
                  completed it, which is the only timestamp a brick has that
                  means anything off this chart.
                */}
                <span className={legend.brick.direction > 0 ? "text-up" : "text-down"}>
                  {legend.brick.direction > 0 ? "▲" : "▼"} {priceText(legend.open)} → {priceText(legend.close)}
                </span>
                <span className="hidden sm:inline">
                  {legend.kind === "pointFigureColumn" ? "box" : "size"} <span className="text-ink">{priceText(legend.brick.size)}</span>
                </span>
                <span className="hidden lg:inline">
                  from <span className="text-ink">
                    {fmtChartBarTime(legend.brick.sourceOpenTime, resolutionMs(heldInterval), settings.timeZone)}
                  </span> {chartTimeZoneLabel(settings.timeZone)}
                </span>
              </>
            ) : (
              <>
                {/* O/H/L and volume are the first things to go on a phone: the close
                    and the change are what the eye actually reads at a glance.
                    Each group is also a Status-line switch of its own. */}
                {/*
                  ── R3b-17: the LETTERS are ink, the values are the bar ──────

                  `O`, `H`, `L` and `C` inherited `text-ink-muted` from the
                  readout row, so the four labels sat a step below the numbers
                  they name; the reference draws them at the same rgb(219) as
                  the headline and spends colour only on the values. The
                  letters are the row's only labels — making them the faintest
                  thing in it is the one place this line could afford to lose
                  contrast and did.
                */}
                {settings.statusOhlc && (
                  <>
                    <span className="hidden sm:inline text-ink">O<span className={px}>{priceText(legend.open)}</span></span>
                    <span className="hidden sm:inline text-ink">H<span className={px}>{priceText(legend.high)}</span></span>
                    <span className="hidden sm:inline text-ink">L<span className={px}>{priceText(legend.low)}</span></span>
                    <span className="text-ink">C<span className={px}>{priceText(legend.close)}</span></span>
                  </>
                )}
                {settings.statusBarChange && (
                  <span className={chgUp ? "text-up" : "text-down"}>
                    {deltaText(legend.chg, legend.close)} ({chgUp ? "+" : ""}{legend.chgPct.toFixed(2)}%)
                  </span>
                )}
                {/*
                  R6 SL-3: the day's change, after the BAR's change.

                  Labelled `24h` because the two are side by side and a second
                  unlabelled pair of numbers in the same colours would be read
                  as one. Absent entirely when the feed has no 24h open for
                  this instrument — see `dayChange`.
                */}
                {settings.statusDayChange && dayChange !== null && (
                  <span
                    data-day-change={dayChange.basis}
                    className={`hidden sm:inline ${dayChange.chgPct >= 0 ? "text-up" : "text-down"}`}
                    title={dayChange.basis === "24h" ? "Change over the last 24 hours, from the venue's 24h ticker"
                      : "Change since the previous UTC day's last close in the loaded bars (the tab title's basis)"}
                  >
                    {dayChange.basis} {deltaText(dayChange.chg, dayChange.last)}
                    {" "}({dayChange.chgPct >= 0 ? "+" : ""}{dayChange.chgPct.toFixed(2)}%)
                  </span>
                )}
                {legend.volume !== null && settings.statusVolume && (
                  <span className="hidden xl:inline">{tickCountVolume ? "Tick vol" : "Vol"} <span className="text-ink">{legend.volume.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span></span>
                )}
                {/* Review F1: a finished calendar bar short of trading days says so. */}
                {legend.partial && (
                  <span data-partial-bar className="text-warn"
                    title={`${legend.partial}: the provider returned no daily bar for the other trading days of this period, so its open, high, low, close and volume cover only the days present.`}>
                    {legend.partial}
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {/*
        R24 C: the quote row, on its own line directly under the symbol/OHLC
        line and above the indicator legends — out of the OHLC text run, where
        it used to wrap and push the values about. A fixed-height slot, so a
        missing, stale or arriving quote never moves what is below it.
      */}
      {quoteRow && (
        /* R25 (3B): a second row with its own air — 6px under the identity
           line — at a fixed height, so a quote arriving, going stale or
           missing never moves the legends below. */
        <div data-quote-row="" className="mt-0.5 flex h-[30px] max-w-full items-center max-sm:h-10">
          <ChartTradeButtons symbol={symbol} onSide={tradeSide} botMode={market?.botMode ?? null}
            quote={bookQuote} reason={quoteReason} showQuote format={priceText} />
        </div>
      )}
      {/*
        FC2-M4: one line per series, with the explanation behind it.

        This used to render the whole basis sentence — "Built from 1m bars
        loaded for this range, each bar's volume spread across the rows its
        high-low covers" — as a 624 x 38px block laid over the candles at the
        top-left of the canvas, growing to three lines at 390px. That is the
        most-read corner of a chart and it was being spent on prose the reader
        needs once. TradingView's legend is one compact line per series with
        the explanation on hover, and that is what this is now: the series
        name, a marker saying whether the basis is refined or approximate, and
        the sentence itself in the tooltip and for a screen reader.

        The information is not lost and is not hidden behind a click. What
        changed is that it stops covering price by default. A `caution` basis
        still gets the amber treatment, because "these numbers are approximate"
        is a warning and a warning may take the room it needs.
      */}
      {profileNotices.map((profile) => (
        <div
          key={`${profile.title}:${profile.basisNotice}`}
          data-volume-profile-basis={profile.basis}
          role="status"
          title={profile.basisNotice}
          className={`flex max-w-full items-center gap-1 rounded-sm border bg-surface/90 px-1.5 text-[11px] leading-[18px] ${
            profile.basis === "refined"
              ? "border-border/70 text-ink-muted"
              : "border-warn/40 text-warn"
          }`}
        >
          <span className="truncate">{profile.title.replace("Volume Profile", "VP")}</span>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" className="shrink-0 opacity-70" aria-hidden="true">
            <circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 7.6h.01" />
          </svg>
          <span className="sr-only"> — {profile.basisNotice}</span>
        </div>
      ))}
      {/*
        The synthetic disclosure, on the chart itself rather than only in the
        toolbar. The toolbar describes the ACTIVE pane; in a sixteen-pane
        workspace fifteen charts would otherwise be drawing derived bars with
        nothing on them to say so. Absent for every canonical presentation —
        a label that appears on ordinary candles stops carrying a warning.
      */}
      {syntheticDisclosure(chartType, settings) && !chartUnavailable && (
        <div
          title={SYNTHETIC_DISCLOSURE_HINT}
          className="rounded-sm border border-warn/40 bg-surface/90 px-1.5 text-[11px] leading-[18px] text-warn"
        >
          <span aria-hidden="true">◆ </span>
          {syntheticDisclosure(chartType, settings)}
          <span className="sr-only"> — {SYNTHETIC_DISCLOSURE_HINT}</span>
        </div>
      )}
      {/*
        ── Why a chart type that draws nothing has to SAY so ──────────────────
        Four of the five trade- and profile-driven presentations cleared their
        series and returned when their input was missing: Range and Kagi and
        Point & Figure when the instrument's tick size is unknown, Range again
        when the execution feed returns nothing. Only Volume footprint said
        anything. The rest rendered an empty plot under an amber chip reading
        "Kagi · 1% reversal" — a label asserting a presentation that is not
        there, which is worse than silence.

        The data behaviour was already right and is untouched: none of these
        manufactures a tick or a trade it does not have. What was missing was
        the sentence.
      */}
      {chartUnavailable && (
        <div role="status" className="rounded-sm border border-warn/40 bg-surface/90 px-1.5 text-[11px] leading-[18px] text-warn">
          {chartUnavailable}
        </div>
      )}
      {isSyntheticTimeBase(chartType) && !chartUnavailable && (
        <div
          role="status"
          data-range-axis-notice="ordering"
          title={SYNTHETIC_AXIS_HINT[chartType] ?? RANGE_AXIS_HINT}
          className="rounded-sm border border-border/70 bg-surface/90 px-1.5 text-[11px] leading-[18px] text-ink-muted"
        >
          Time axis orders bars, not dates them
          <span className="sr-only"> — {SYNTHETIC_AXIS_HINT[chartType] ?? RANGE_AXIS_HINT}</span>
        </div>
      )}
      {footprintCoverage && (
        <div
          role="status"
          data-footprint-coverage={footprintCoverage.withTape}
          title={FOOTPRINT_COVERAGE_HINT}
          className="rounded-sm border border-border/70 bg-surface/90 px-1.5 text-[11px] leading-[18px] text-ink-muted"
        >
          {/*
            No denominator. It used to read "3 of 9999 bars", counting the whole
            LOADED series — true, and useless to someone looking at a hundred
            bars on screen, whose question is which of THOSE have order flow.
            The tape is a recent contiguous window, so the count plus "recent"
            is the whole answer, and a number that invites the wrong comparison
            is worse than no number.
          */}
          Footprint cells on {footprintCoverage.withTape} recent{" "}
          {footprintCoverage.withTape === 1 ? "bar" : "bars"}
          <span className="sr-only"> — {FOOTPRINT_COVERAGE_HINT}</span>
        </div>
      )}
      {/*
        Ten moving averages, an overlay study and its levels expand to four
        wrapped rows of numbers laid opaquely across the candles they describe.
        Past a handful of plots the legend opens collapsed — the names and
        their colours, which is what identifies what is on the chart — and the
        chevron brings the values back. The moving-average panel carries the
        same numbers in a form built to be read.
      */}
      {timeAnchored ? (
        /*
          R6 SL-1: three switches, because the legend draws three things.

          One switch used to mount or unmount the whole legend. It is rendered
          now whenever ANY of the three is on, and each of them hides its own
          part; with all three off there is nothing left to draw, which is the
          state the single switch used to be the only way to reach.
        */
        (settings.statusIndicatorTitles || settings.statusIndicatorValues) && <IndicatorLegend
          showTitles={settings.statusIndicatorTitles}
          showInputs={settings.statusIndicatorInputs}
          showValues={settings.statusIndicatorValues}
          /* R3b-25: the reference's `Background` plate, behind the text runs. */
          background={settings.statusLegendBackground}
          backgroundOpacity={settings.statusLegendBackgroundOpacity}
          overlays={legendOverlays}
          time={indicatorHoverTime}
          /* Counted in legend ROWS (instances), not plots: one chart-pattern
             row carries four plots per pattern and must not collapse the
             legend on its own (CH-04). */
          startCollapsed={compact || legendRowCount + (volumeLegendOverlays.length > 0 ? 1 : 0) > 6}
          /* R3-10: no fill. The study rows are type on the plot, like the
             reference's — the `bg-surface/75` box made them a second bar. */
          className="max-w-full"
          /* The same key and the same resolver the indicator panes use. */
          onAction={onIndicatorPaneAction
            && ((key, action, target) => onIndicatorPaneAction(`indicator:${key}`, action, target))}
          onOpenObjectTree={onOpenObjectTree}
          canAction={canIndicatorAction}
          onDisplayMenu={openLegendMenu}
          alertFor={indicatorAlertFor}
          hidden={legendHidden}
        />
      ) : (groupedOverlays.price.length > 0 || groupedOverlays.panes.length > 0
        || (visibleMarkers?.length ?? 0) > 0 || (visibleTrades?.length ?? 0) > 0
        || (drawings?.length ?? 0) > 0) && (
        /*
          Said out loud, not silently done. A user who has applied three
          studies and then switched to Renko must be able to see that the
          studies are still applied and are deliberately not drawn, rather
          than conclude the chart lost them.
        */
        <div className="max-w-full rounded-sm border border-warn/30 bg-surface/90 px-1.5 text-[11px] leading-[18px] text-ink-muted">
          Time-anchored layers hidden
          <span className="hidden md:inline"> — {RENKO_ALIGNMENT_NOTE}</span>
          <span className="sr-only md:hidden"> — {RENKO_ALIGNMENT_NOTE}</span>
        </div>
      )}
      {/*
        FE-09: the feed's real state, next to the price it is supposed to be
        updating. A frozen price used to look exactly like a live one.
        `live` is not rendered — a green dot beside every chart is noise, and
        the states worth interrupting for are the ones where the number on
        screen is NOT current.

        It sits at the FOOT of this column rather than opposite it. Pinned to
        `right-2` it was drawn on top of the price scale — the one strip of the
        chart whose whole job is to say what the numbers are — and at four- and
        eight-pane widths a 60%-capped badge covered the scale outright. Last in
        the column keeps the symbol/OHLC readout where it was (no jitter when a
        socket drops) while putting the badge somewhere it can never obscure a
        price.
      */}
      {live && feedState.status !== "live" && (
        <div
          role="status"
          aria-live="polite"
          title={describeStreamState(feedState).detail}
          className={`flex max-w-full items-center gap-1.5 rounded-sm px-2 text-[11px] leading-[18px] ${FEED_BADGE[feedState.status].className}`}
        >
          <span aria-hidden="true">●</span>
          {describeStreamState(feedState).label}
        </div>
      )}
      </div>
      {/*
        The price axis's own controls, at the foot of the axis they act on.

        TVP8 R1-11. These four were a permanent `log % auto reset` group in the
        bottom row, where the reference has nothing at all: they are statements
        about PRICE sitting on a row that is otherwise entirely about time, and
        they were on screen at full strength on every chart whether or not the
        scale was in a state anyone needed to change. TradingView keeps them on
        the axis and reveals them when the pointer is on it, which is also the
        only place a user looking for them would think to look.

        What is NOT hover-revealed is the mode badge. A logarithmic or percent
        axis that does not say so is a chart whose shape is lying about the
        moves on it, and a disclosure you have to hover to find is not a
        disclosure — so the badge stays lit whenever the axis is not showing
        prices, and only the controls fade.
      */}
      {!priceHidden && (
        <div
          /*
            `pointer-events-none` on the box, `-auto` on the strip: the box's
            own padding sat over the axis and swallowed a press meant for the
            axis's scale drag. Only the chips themselves take the pointer.
          */
          className={`group/axis pointer-events-none absolute z-20 flex flex-col items-center justify-end ${
            axisSide === "left" ? "left-0" : "right-0"
          }`}
          style={{ bottom: axisFoot.bottom, width: axisFoot.width > 0 ? axisFoot.width : undefined }}
        >
          <span
            role="group"
            aria-label={`Price scale — ${priceScaleLabel(scale)}`}
            /*
             * Under percent or indexed-to-100 the axis stops reading in the
             * instrument's currency, and a reader who did not switch it — a
             * second person at the same screen, or the same person an hour
             * later — has no other way to know that "−1.24" beside the last
             * candle is not a price. The drawings, the alerts and the studies
             * are all still on real prices; only the axis changed.
             */
            title={scaleShowsPrices(scale) ? undefined
              : `${priceScaleModeLabel(scale.mode)} axis — these numbers are movement `
                + "since the first bar in view, not prices"}
            className="flex flex-col items-center gap-px pb-1"
          >
            {!scaleShowsPrices(scale) && (
              /* R25 (final-1 #5): beside the axis foot, on the plot's edge — on the axis it sat on the lowest label. */
              <span className={`absolute bottom-1 rounded bg-surface-2 px-1 text-[13px] font-semibold leading-[18px] text-ink ${
                axisSide === "left" ? "left-full ml-1" : "right-full mr-1"}`}>
                {priceScaleModeLabel(scale.mode)}
              </span>
            )}
            {/*
              R6 SC-2: WHEN the four are on screen is the setting.

              `hover` is the reference's own default and what R1-11 left this
              strip at; `always` is for a reader who wants them lit; `hidden`
              takes them off a chart that is only ever read. The mode badge
              above is never any of the three — an axis that is not showing
              prices has to say so whatever this is set to.
            */}
            {/*
              B-13: on the chart's own ground, not on the axis's ticks.

              The strip was transparent, so on hover `auto log %` was drawn
              straight across whichever tick labels sat at the foot of the
              axis, and the two sets of text read as one. The reference's
              buttons carry an opaque backdrop; this is the chart surface the
              axis is painted on, so the strip reads as lifted off it rather
              than as a coloured box.
            */}
            {/*
              W2A-02: the reference's chips — `A` and `L` as square toggles
              side by side, the ON one the inverted chip (`data-axis-chip` in
              globals.css) — with `%` beside them, because this product keeps a
              percent axis one click away where the reference files it in a
              menu. Each keeps its full name for assistive technology and in
              its tooltip; only the face is a letter.

              The strip lights while the pointer is ANYWHERE on the axis
              (`axisHover`), not only over its own box: on live Premium the
              chips appear the moment the pointer crosses onto the scale, which
              is where a reader reaching for them already is.
            */}
            {settings.scaleButtons !== "hidden" && (
            <span
              data-axis-buttons={settings.scaleButtons}
              className={`pointer-events-auto flex flex-col items-center gap-1 rounded-md bg-surface p-0.5 transition-opacity duration-75 ${
                settings.scaleButtons === "always" || axisHover
                  ? "opacity-100"
                  : "opacity-0 focus-within:opacity-100 group-hover/axis:opacity-100"
              }`}
              data-axis-hover={axisHover ? "" : undefined}
            >
              {/*
                Only while there is something to undo. `reset` on an axis that
                is already linear and auto-fitting is a button whose whole
                effect is to refit a view that is already fitted.
              */}
              {!scale.autoScale && (
                <button
                  type="button"
                  onClick={resetView}
                  title="Reset — fit every loaded bar and return the price scale to linear auto"
                  className="flex h-5 items-center rounded px-1 text-[11px] leading-none text-ink-muted hover:bg-state-hover hover:text-ink"
                >
                  reset
                </button>
              )}
              <span className="flex flex-wrap items-center justify-center gap-1">
                <button
                  type="button"
                  data-axis-chip=""
                  onClick={() => applyScale(togglePriceScaleAuto(scale))}
                  aria-pressed={scale.autoScale}
                  aria-label="Auto scale"
                  title="Auto (fits data to screen)"
                  className={AXIS_CHIP}
                >
                  A
                </button>
                <button
                  type="button"
                  data-axis-chip=""
                  onClick={() => applyScale(togglePriceScaleMode(scale))}
                  aria-pressed={scale.mode === "logarithmic"}
                  aria-label="Log scale"
                  title="Logarithmic price scale — equal percentage moves take equal vertical space"
                  className={AXIS_CHIP}
                >
                  L
                </button>
                {/*
                  Percent, beside log rather than inside a cycle through four.
                  Linear-or-log and currency-or-percent are two independent
                  questions, and a single stepping button would make answering
                  one of them mean passing through the other.
                */}
                <button
                  type="button"
                  data-axis-chip=""
                  onClick={() => applyScale(togglePercentScale(scale))}
                  aria-pressed={scale.mode === "percentage"}
                  aria-label="Percent scale"
                  title="Percent price scale — movement since the first bar in view"
                  className={AXIS_CHIP}
                >
                  %
                </button>
              </span>
            </span>
            )}
          </span>
        </div>
      )}
      </div>
      {hasPanes && (
        /*
          Normally a capped strip under the chart; while one study is maximised
          it takes the column, and the panes that are not maximised drop to
          their header. Nothing is unmounted either way, so every study keeps
          its configuration, its series and its place in the stack, and
          restoring is one field back.
        */
        <div className={`shrink-0 bg-surface ${
          maximizedPaneId === null
            /*
              FG-02/FG-03: a COLUMN that clips, not a box that scrolls.
              
              This was `max-h-[38%] overflow-y-auto`, and the panes inside it
              were `shrink-0`, so four studies asked for 376px of a 314px box
              and the extra 62 went into a scroll region nobody scrolls. The
              fourth pane was sliced mid-histogram and the time axis — drawn
              once, under the lowest pane showing a plot — went with it.
              
              A scrollbar is the wrong answer here in a way it is not elsewhere:
              the thing at the bottom of this stack is the chart's own axis, and
              an axis you have to scroll to is an axis the chart does not have.
            */
            ? "flex max-h-[38%] flex-col overflow-hidden"
            : "flex min-h-0 flex-1 flex-col overflow-hidden"
        }`}>
          {stackPanes.map((pane) => {
            const maximized = isPaneMaximized(paneLayout, pane.id);
            // While a study is maximised, the rest of the stack is its header
            // row: still there, still ordered, still one click from coming back.
            const collapsed = paneCollapsed(pane.id);
            return (
              <IndicatorPane
                key={pane.id}
                id={pane.id}
                /* R25 (final-1 #3): the main axis's MEASURED width (the library may round the estimate up), so the plots align to the pixel. */
                axisMinWidth={Math.max(axisMinWidth, axisFoot.width)}
                onOverlayFailures={reportOverlayFailures}
                title={pane.title}
                params={pane.params}
                overlays={pane.overlays}
                decorations={pane.decorations}
                hoverTime={indicatorHoverTime}
                onHover={indicatorPaneHover}
                onReady={registerIndicatorPane}
                onRangeChange={indicatorPaneRange}
                onAction={onIndicatorPaneAction}
                onOpenObjectTree={onOpenObjectTree}
                onLegendMenu={openLegendMenu}
                studyAlert={indicatorAlertFor?.(pane.id.replace(/^indicator:/, "")) ?? null}
                /* R6 SC-3: one answer for every study on this chart. */
                lastValue={settings.indicatorLastValue}
                /* R6 SC-5(d): and the axis under the lowest pane is THE axis. */
                dayOfWeekOnLabels={settings.dayOfWeekOnLabels}
                /*
                  R6b-H: the Status-line tab's three indicator rows move a
                  study in its OWN pane too. They were threaded into the price
                  pane's overlay legend below and stopped there, so `Inputs`
                  off dropped `Length 14 · Source close` from a moving average
                  and left the RSI pane's legend untouched — one switch, two
                  answers, on one chart.
                */
                showTitles={settings.statusIndicatorTitles}
                showInputs={settings.statusIndicatorInputs}
                showValues={settings.statusIndicatorValues}
                legendBackground={settings.statusLegendBackground}
                legendBackgroundOpacity={settings.statusLegendBackgroundOpacity}
                /*
                  R6b-14/19: the Canvas and Time-scale rows reach EVERY pane.
                  
                  The reference's oscillator pane carries the chart's grid, its
                  ground, its crosshair and its axis colours; ours carried none
                  of them, so `Background colour` moved 470,512 pixels of the
                  price pane and 27 of the RSI pane — and the date and hour
                  formats moved nothing at all for anybody with a study open,
                  because the visible time axis is drawn by the LOWEST pane.
                */
                dateFormat={settings.dateFormat}
                timeFormat24h={settings.timeFormat24h}
                timeZone={settings.timeZone}
                intervalMs={crosshairIntervalMs(heldInterval)}
                backgroundColor={canvas.ground}
                backgroundColor2={settings.backgroundColor2}
                backgroundGradient={settings.backgroundGradient}
                gridVertical={settings.gridVertical}
                gridVertColor={canvas.gridVert}
                gridVertStyle={settings.gridVertStyle}
                gridHorizontal={settings.gridHorizontal}
                gridHorzColor={canvas.gridHorz}
                gridHorzStyle={settings.gridHorzStyle}
                showCrosshair={settings.showCrosshair}
                crosshairColor={settings.crosshairColor}
                crosshairWidth={settings.crosshairWidth}
                crosshairStyle={settings.crosshairStyle}
                scaleTextColor={settings.scaleTextColor}
                scaleLineColor={settings.scaleLineColor}
                scaleFontSize={settings.scaleFontSize}
                noOverlappingLabels={settings.noOverlappingLabels}
                paneSeparatorColor={settings.paneSeparatorColor}
                paneButtons={settings.paneButtons}
                collapsed={collapsed}
                onToggleCollapsed={togglePaneCollapse}
                maximized={maximized}
                canMaximize
                onToggleMaximized={togglePaneMaximize}
                canMoveUp={canMovePane(paneLayout, pane.id, -1)}
                canMoveDown={canMovePane(paneLayout, pane.id, 1)}
                onMove={moveIndicatorPane}
                height={collapsed
                  ? COLLAPSED_PANE_HEIGHT
                  : paneHeight(paneLayout, pane.id, defaultPaneHeight(stackPanes.length))}
                fill={maximized}
                onHeightChange={resizeIndicatorPane}
                defaultHeight={defaultPaneHeight(stackPanes.length)}
                showTimeAxis={pane.id === axisPaneId}
                /*
                  R8: the study panes had no product menu at all — right-click
                  opened Chrome's. The payload is this chart's own, so it lands
                  in the same `openChartMenu` the price pane's does.
                */
                onContextMenu={onChartContextMenu}
                compact={compact}
              />
            );
          })}
        </div>
      )}
      {replayStrip}
      {showBottomBar && (
        /*
          The range bar, on the pane it acts on.

          Each shortcut is a VIEWPORT, never a timeframe — `1D` on a 5-minute
          chart shows one day of five-minute bars. All nine are always here;
          the ones this pane's loaded history cannot fill are DISABLED rather
          than absent, so a button never scrolls to an empty window and
          presents it as a quiet market, and the row never changes width under
          the pointer. The window always ends at the newest bar the pane holds,
          which under Bar Replay is the horizon, so no shortcut can reveal a
          hidden bar.

          TVP8 R1-11: `log / % / auto / reset` no longer live here. They are
          about PRICE, not time, and the reference puts them at the foot of the
          price axis, revealed on hover of that axis — which is where they now
          are, below the plot.
        */
        /*
          ── TVP8 R1c-07: the row is 38px, and the chips have no gaps ────────

          Measured on the reference at 1440x900: the hairline is at y=861 and
          the row runs 862–899 — 38px, the same height as the toolbar at the
          top of the window. Ours was 33px with a 1px frame under it, so the
          bottom of the screen was five pixels shorter than the reference's and
          the chart above it five pixels taller.

          The chips are `px-[7px]` with NOTHING between them: the reference's
          pitch is the label's own width plus 14, and ours was width plus 16
          (`px-1.5` plus a 2px gap). Two pixels per chip over nine chips put
          `All` fifteen pixels right of where the reference has it, which is
          what moved the separator and the go-to-date button off their marks.

          C-05: `relative`, and nothing else about the row changes. Its clock
          carries an `sr-only` label, and `sr-only` is `position: absolute`;
          on /research/[id] no ancestor was positioned, so the label's
          containing block was the viewport's and, sitting far down inside
          the scrolling <main>, it extended the DOCUMENT — a wheel over the
          top nav or End scrolled the page 1,091px into blank grey. A
          positioned row keeps it, and anything absolute added here later,
          inside the row.
        */
        portalled(
        <div className="relative flex h-[38px] shrink-0 items-center border-t border-border bg-surface pl-[9px] pr-1.5">
          {showRanges && (
          <div role="group" aria-label="Visible range" className="flex items-center">
            {shortcuts.map(({ shortcut, enabled }) => (
              <button
                key={shortcut.id}
                type="button"
                /*
                 * R1b-08: never dimmed. The reference paints every range chip at
                 * full ink whatever the pane holds; a range the loaded history
                 * cannot fill shows everything the pane has instead, which is
                 * what the reference does when it runs out of bars. The chip
                 * always moves the chart, so it is never disabled.
                 */
                onClick={() => applyRangeShortcut(shortcut.id)}
                aria-pressed={activeRange === shortcut.id}
                title={onRangeInterval
                  ? `${shortcut.hint} — switches the chart to ${rangeInterval(shortcut.id, resolutionMs)} bars`
                  : enabled
                    ? `${shortcut.hint} — the visible range only; the timeframe stays ${heldInterval}`
                    : `${shortcut.hint} — shows all the ${heldInterval} history this pane has loaded`}
                /* R1c-07/R1c-19: pitch = label + 14, and the 18px line box
                   the toolbar's own chips use — ours inked a pixel high. */
                /* R24c: measured on the reference at 2048×1058 the range chips
                   and the clock are its secondary grey (~183), not the 226 of
                   the status line — the muted ink, full ink on hover. */
                className={`tvc-control flex h-[28px] items-center px-[7px] text-[13px] leading-[18px] text-ink-muted hover:text-ink ${
                  activeRange === shortcut.id ? "font-semibold" : ""
                }`}
              >
                {shortcut.label}
              </button>
            ))}
          </div>
          )}
          {/*
            Go to a date, from the row rather than only from a right-click.

            It raises the pane's OWN time-axis menu — the one that already
            carries `time:go-to`, which opens `GoToDateModal`, which sets the
            `goTo` signal this chart already honours. There is deliberately no
            second path to the same dialog: the workstation owns the modal, and
            a chart that opened its own copy would be a second mechanism to
            keep in step with the first.
          */}
          {showRanges && (onGoToDate || onChartContextMenu) && (
            <>
              {/*
                R1c-07: the rule lands at x=355 and the go-to-date cell starts
                8px after it, which is what puts that button's 19px glyph at
                x=369. `mx-2` either side would push the rule eight pixels past
                the last chip and take the button with it.
              */}
              <span className={`${SEPARATOR} !ml-px !mr-2`} aria-hidden="true" />
              <button
                type="button"
                aria-label="Go to date"
                title="Go to a date — scroll the chart to a moment in its loaded history"
                onClick={(e) => {
                  if (onGoToDate) { onGoToDate(); return; }
                  const box = e.currentTarget.getBoundingClientRect();
                  onChartContextMenu?.({
                    x: box.left, y: box.top, drawingId: null, price: null, region: "time",
                  });
                }}
                className="tvc-control flex h-[28px] w-[28px] items-center justify-center text-ink"
              >
                {/*
                  R1c-07/R1c-02: a 19×19 ink box at 1px, one unit to one pixel
                  — a 17×15 calendar with an arrow running into it. Ours drew
                  the same silhouette three pixels small at 1.5px of stroke, on
                  a 24-unit box scaled to 22px, so every edge was two half-lit
                  columns rather than one lit one.
                */}
                <svg width="19" height="19" viewBox="0 0 19 19" fill="none" stroke="currentColor"
                  strokeWidth="1" strokeLinecap="round" strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke" aria-hidden="true">
                  <path d="M8.5 3.5h9a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-2.5" />
                  <path d="M10.5 1.5v3M16.5 1.5v3M7.5 7.5h11" />
                  <path d="M0.5 10.5h6M4 8l2.5 2.5L4 13" />
                </svg>
              </button>
            </>
          )}
          {rangeNote && (
            <span role="status" data-range-note=""
              className="ml-3 min-w-0 truncate text-[12px] leading-[18px] text-ink-muted" title={rangeNote}>
              {rangeNote}
            </span>
          )}
          {/*
            The clock names the zone the axis beside it is already in. It is a
            label on an existing authority, not a new one: lightweight-charts
            formats from the UTC fields of the timestamp and Binance stamps its
            klines in UTC. See `lib/chartClock`.
          */}
          {showBottomBar ? (
            <span
              className="ml-auto hidden pr-1 text-[13px] leading-[18px] tabular text-ink-muted lg:inline"
              title={`Chart times are displayed in ${chartTimeZoneLabel(settings.timeZone)}; candle timestamps stay unchanged.`}
            >
              <Ticking render={(now) => fmtChartClock(now, settings.timeZone)} /> {chartTimeZoneLabel(settings.timeZone)}
              <span className="sr-only"> — chart display timezone</span>
            </span>
          ) : null}
        </div>
        )
      )}
    </div>
  );
}

/**
 * How each non-live feed state is presented.
 *
 * `stale` is the loudest: the socket is open and the price on screen is not
 * moving, which is the state a user is most likely to misread as calm.
 */
/**
 * The tint per state. The words come from `describeStreamState`, which also
 * names the cause — a refused host, a silent socket — so the chip and its
 * tooltip say why prices are not moving, not merely that they are not.
 */
const FEED_BADGE: Record<ChartFeedState, { className: string }> = {
  idle: { className: "bg-surface/75 text-ink-muted" },
  connecting: { className: "bg-surface/75 text-ink-muted" },
  open: { className: "bg-surface/75 text-ink-muted" },
  live: { className: "bg-surface/75 text-up" },
  /*
    The two loud states keep an opaque plate under the tint. They are read
    against whatever candle happens to be behind them, and a translucent
    coloured wash alone is not reliably legible over a bright green bar.
  */
  reconnecting: { className: "border border-warn/40 bg-surface/90 text-warn" },
  stale: { className: "border border-down/40 bg-surface/90 text-down" },
};

/**
 * How many trade arrows may still carry a price label.
 *
 * Counted in MARKERS, not trades: a closed trade draws two. Forty is roughly
 * where lightweight-charts stops being able to place the text without
 * collisions on a typical desktop plot.
 */
export const TRADE_LABEL_LIMIT = 40;

/** Entry and exit markers a trade list will actually draw on the loaded bars. */
export function tradeMarkerCount(
  trades: readonly Trade[] | undefined, inWindow: (t: number) => boolean
): number {
  let n = 0;
  for (const t of trades ?? []) {
    if (inWindow(t.entryTime / 1000)) n += 1;
    if (t.exitTime !== null && inWindow(t.exitTime / 1000)) n += 1;
  }
  return n;
}

/**
 * The instrument's own mark, before the status line's name (R3b-24).
 *
 * 24px, because that is what the reference's logo measures at 1440×900, and a
 * disc rather than a licensed logo because this installation ships none — see
 * `instrumentMark`, which is also what the symbol dialog and the watchlist
 * row draw. `aria-hidden`: the name it stands for is the very next thing in
 * the row, and a screen reader reading "B" before "Bitcoin / TetherUS" would
 * be reading the decoration twice.
 */
/** R25 owner C1: equals `--ts-chart-mark-size` in globals.css (AssetMark sizes in px, not CSS). */
const CHART_MARK_PX = 19;
function InstrumentLogo({ symbol }: { symbol: string }) {
  /* R25 owner C1: the shared disc at `--ts-chart-mark-size` (19px) beside the 16px title. */
  return (
    <span data-status-logo="" className="flex shrink-0 self-center">
      <AssetMark asset={markAsset(symbol)} size={CHART_MARK_PX} title={displayName(symbol)} identity={symbol} />
    </span>
  );
}

export { INTERVAL_MS };

/** R20-10: the status line's readout, now in `components/tv/ChartQuoteTrade` (R22-02). */
export { BidAskReadout };

/**
 * R25 review m9: text that changes every second, re-rendering only itself.
 * `render` is read through a ref so a new closure from the parent does not
 * restart the interval.
 */
function Ticking({ render }: { render: (nowMs: number) => string }) {
  const renderRef = useRef(render);
  renderRef.current = render;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{renderRef.current(now)}</>;
}
