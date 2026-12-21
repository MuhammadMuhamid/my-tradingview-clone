"use client";
import { CHART_SERIES, withAlpha } from "@/lib/chartTheme";
/**
 * One chart, with everything a chart in this product can do.
 *
 * ── The point of this file ─────────────────────────────────────────────────
 *
 * There used to be two kinds of chart. The main one, wired inline into the
 * page, had drawings, its own applied studies, a presentation type, replay
 * clipping, trading overlays and click-to-place-a-level. The "split pane" had
 * a symbol it could not change, no drawings at all, no presentation type, and
 * studies that were re-runs of the *other* chart's list under a `mirror_` key
 * prefix. A second chart was a lesser object.
 *
 * There is one kind now. Whatever a pane can do, every pane can do, because
 * every pane is this component. The workspace decides where panes go and which
 * one is focused; it does not decide which of them is the real one.
 *
 * ── What a pane owns and what it is told ───────────────────────────────────
 *
 * Owns: its candles (through the shared history cache), its applied studies
 * (its own storage scope), its moving-average overlays, its drawing layer's
 * connection to the per-symbol store, and its own size-derived density.
 *
 * Told: which pane is active, what the replay horizon is, what the sync
 * settings resolved to for it, and which workspace decorations apply to its
 * instrument. It reports events upwards tagged with its own id; it never
 * reaches for another pane.
 */
import type { MagnetMode } from "@/components/tv/DrawingToolbar";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isCalendarResolution, resolutionMs, type Resolution } from "@/lib/resolution";
import { CandleChart, type ChartMarker, type ChartPriceLine } from "@/components/CandleChart";
import type { PaneAction } from "@/components/tv/IndicatorPane";
import { useIndicators, type IndicatorsApi } from "@/lib/useIndicators";
import { usePineIndicatorStart } from "@/lib/pineIndicatorStart";
import { mergeDrawings } from "@/lib/pineDrawings";
import { useNativeStudies, type NativeStudiesApi } from "@/lib/useNativeStudies";
import { viewportForWindow, type MeasuredViewport } from "@/lib/native/compute";
import type { PriceScaleState } from "@/lib/priceScale";
import type { AppliedIndicator } from "@/lib/indicators";
import type { ChartOverlay } from "@/lib/chartSeries";
import {
  buildMaOverlays, MA_INSTANCE_ID, MA_INSTANCE_TITLE, maId, maLabel, type MaType,
} from "@/lib/movingAverages";
import type { IndicatorKind } from "@/components/tv/IndicatorAlertModal";
import { alertSeedFromStudy, type IndicatorAlertSeed } from "@/lib/studyAlertSeed";

/**
 * The built-in studies whose family the alert engine evaluates, and which
 * family that is. Only these offer `Add alert on …` on their legend (A5): the
 * indicator alert dialog arms exactly these six, and a row for any other
 * study would open a dialog about something else.
 */
const NATIVE_ALERT_KIND: Readonly<Record<string, IndicatorKind>> = {
  rsi: "rsi", macd: "macd", bb: "bollinger", supertrend: "supertrend",
  stoch: "stochastic", adx: "adx",
};
import { drawingStore } from "@/lib/drawingStore";
import { drawingVisibleOnTimeframe, type Drawing, type DrawingTool } from "@/lib/drawings";
import { useCandleHistory } from "@/lib/useCandleHistory";
import { chartMarketClosed, useMarketSession } from "@/lib/useMarketSession";
import { useMarketTrades } from "@/lib/useMarketTrades";
import { datasetKey } from "@/lib/liveDataset";
import { describeRelayStatus, relayBadgeShown } from "@/lib/marketStream";
import { paneDensity, type PaneDensity } from "@/lib/layoutPresets";
import type { PaneState } from "@/lib/workspace";
import { drawingsAtReplayHorizon, replayCandles, type ReplaySession } from "@/lib/replay";
import { anchoredVwapOverlays } from "@/lib/anchoredVwap";
import { fixedRangeDecorations, fixedRangeOverlays } from "@/lib/volumeProfileDrawing";
import { compareOverlays, isCompareInstance, useCompareSeries } from "@/lib/compare";
import { alertEventMarkers, placeAlertEvents } from "@/lib/alertMarkers";
import { useAlertEvents } from "@/lib/useAlertEvents";
import { overlayNotice, patternMarker, placePatterns } from "@/lib/candleOverlay";
import {
  candlePatternsInView, chartPatternEventTime, chartPatternsInView, chartStatusRequest,
  groupPatternMarks, labelClearsHeader, measuredBarSpacing, PATTERN_KIND_TITLE, patternKindOfLegend,
  patternLegendId, patternLegendOverlays, recentFloorTime, tallyPatterns, type PatternKind,
  type PatternMark,
} from "@/lib/patternPresentation";
import { usePatternAnalysis, type CandleOverlayState } from "@/lib/useCandleOverlay";
import { PatternOverlayControls } from "@/components/tv/PatternOverlayControls";
import { useAxisInset, useDockClearance } from "@/lib/dockClearance";
import {
  classicalMarkers, classicalNotice, classicalOverlays,
} from "@/lib/classicalPatterns";
import {
  useClassicalAnalysis, type ClassicalOverlayState,
} from "@/lib/useClassicalPatterns";
import { ClassicalPatternControls } from "@/components/tv/ClassicalPatternControls";
import { Notice } from "@/components/ui";
import { PaneErrorBoundary } from "@/components/tv/PaneErrorBoundary";
import type { OverlayFailure } from "@/lib/chartSeries";
import { findPattern, patternSource, type PatternOccurrenceTarget } from "@/lib/patternLibrary";
import { patternProvenance } from "@/lib/scanner/api";
import { timeAnchoredVisualsTruthful } from "@/lib/chartType";
import type { MaAlert } from "@/lib/api";
import { tradesThroughHorizon } from "@/lib/tradeChartTransforms";

/** Stable empty list, so a pane with no fired alerts does not re-render. */
const NO_FIRED: ChartMarker[] = [];
/** The price axis and the time axis, out of the pane's measured box (CH-04 marker spacing). */
const PRICE_AXIS_ALLOWANCE_PX = 64;
const TIME_AXIS_ALLOWANCE_PX = 28;
const NO_CANDLES: Candle[] = [];
/*
 * The strategy marks a Replay hides, as ONE array.
 *
 * A fresh `[]` per render re-ran `CandleChart`'s marker effect on every render
 * of a replaying pane; its `setMarkers` re-positions the crosshair, the
 * crosshair is published to the workspace, and the workspace re-rendered the
 * pane — "Maximum update depth exceeded" whenever the pointer was on a chart
 * in Replay, which is exactly where it is after picking the start bar (B-03).
 */
const NO_TRADES: Trade[] = [];
import { PaneLegend } from "@/components/tv/PaneLegend";
import { CompareControl, CompareSettings } from "@/components/tv/CompareControl";
import type { ResolutionPreferences } from "@/components/tv/TimeframePicker";
import type { PaneCompare, PaneViewport } from "@/lib/workspace";
import type { SavedPaneLayout } from "@/lib/indicatorPaneLayout";
import { pricePrecision } from "@/lib/movingAverages";
import type { LegendStudyAlert } from "@/lib/menuPayloads";
import { type Candle, type Trade } from "@/lib/types";
import { useVolumeProfileRefinement } from "@/lib/useVolumeProfileRefinement";
import {
  canonicalDisplayParts, displaySymbol, displayTicker, isCanonicalInstrumentId, marketOpen,
} from "@/lib/instrument";
import { isTailStale, missingSlots } from "@/lib/historyFreshness";
import { createLivePriceChannel, previousDayClose } from "@/lib/documentTitle";
import { PaneTabTitle } from "@/components/tv/PaneTabTitle";
import { usePriceTick } from "@/lib/instrumentTick";
import { autoPriceDigits, fmtPriceAt } from "@/lib/format";
import { sessionProfileDecorations as sessionProfiles } from "@/lib/sessionProfiles";
import { DEFAULT_CHART_SETTINGS, userDefaultChartSettings } from "@/lib/chartSettings";
import { isVolumeInstance } from "@/lib/volumeIndicator";
import type { TradeSide } from "@/lib/chartQuote";
import {
  drawingSeriesMismatch, paneEquityAdjustment, requestAdjustment, stampDrawingSeries, type EquityAdjustment,
} from "@/lib/equityAdjustment";

export interface ChartPaneProps {
  pane: PaneState;
  active: boolean;
  /** True when this pane is currently maximised. */
  maximized: boolean;
  /** False in a one-pane workspace, where maximise would mean nothing. */
  canMaximize: boolean;
  /** Whether the pane may be closed — false when it is the only one. */
  canClose: boolean;
  /**
   * R22-02: the status line's Buy/Sell — open the existing order ticket for
   * this pane's instrument with that side chosen. Absent when the account
   * cannot trade or a replay is running; never submits.
   */
  onTradeSide?: (symbol: string, side: TradeSide) => void;
  /** The Execution Bot's mode in words, when read ("Dry run", "Testnet"). */
  botMode?: string | null;

  onActivate: (paneId: string) => void;
  onInterval: (paneId: string, interval: Resolution) => void;
  onOpenSymbolSearch: (paneId: string) => void;
  onToggleMaximize: (paneId: string) => void;
  onClose: (paneId: string) => void;

  /** The workspace replay session, or null when replay is off. */
  replay: ReplaySession | null;
  /** In-session replay drawings, which are workspace-wide and not persisted. */
  replayDrawings: Drawing[];
  /** `gesture` collapses a drag into one undo step, as on the live chart. */
  onReplayDrawingsChange: (next: Drawing[], gesture?: string | null) => void;

  // ── synchronisation, already resolved for this pane ──
  crosshairTime: number | null;
  /** R23 S5: the pushed mirror (see `CandleChart.crosshairSource`). */
  crosshairSource?: (listener: (time: number | null) => void) => () => void;
  visibleRange: { from: number; to: number } | null;
  followEdgeTime: number | null;
  onCrosshairMove?: (paneId: string, time: number | null) => void;
  onVisibleRangeChange?: (paneId: string, range: { from: number; to: number }) => void;

  // ── drawing tools, which are workspace-wide controls ──
  drawingTool: DrawingTool;
  onDrawingToolDone: () => void;
  magnet: MagnetMode;
  drawingsLocked: boolean;
  drawingsHidden: boolean;

  // ── decorations the workspace has already scoped to this pane's symbol ──
  markers: ChartMarker[];
  priceLines: ChartPriceLine[];
  strategyTrades: Trade[];
  /** R25 review: names the Strategy Tester strategy whose trades are drawn here (null: none drawn). */
  strategyLabel?: string | null;
  /** R26: the "Tester: …" legend item's eye — hide/show this pane's strategy trade marks (a chart setting). */
  onToggleTesterMarks?: (paneId: string) => void;
  /** R25: the tester's inspected trade, drawn entry → exit. */
  tradeSpan?: { from: number; to: number | null; entryPrice: number; exitPrice: number | null; win: boolean } | null;
  onAnnotationSelect?: (id: string) => void;
  /** Set only while the workspace is waiting for a price to be clicked. */
  onPriceSelect?: (price: number) => void;
  /** Set while the workspace is waiting for a replay bar to be clicked. */
  onBarSelect?: (closeTime: number) => void;
  /** Price-axis alert affordance, when alerts are supported for this symbol. */
  onAxisAlert?: (price: number) => void;
  /** Replay's chart-chrome strip, rendered between panes and the time ranges. */
  replayStrip?: ReactNode;
  /** This pane's drawing selection changed. */
  onDrawingSelection?: (paneId: string, id: string | null) => void;
  /** A right-click landed on this pane's plot. */
  onChartContextMenu?: (
    paneId: string,
    event: {
      x: number; y: number; drawingId: string | null; price: number | null;
      /** Which strip was clicked: the plot, or the price axis. */
      region: "plot" | "axis" | "time" | "series" | "legend";
    }
  ) => void;
  /** The active pane reports its viewport so evidence can be fetched for it. */
  onViewportChange?: (range: { from: number; to: number }) => void;

  /**
   * The price scale, owned by the workspace.
   *
   * Controlled rather than internal because the chart's own context menu both
   * reports it ("Auto ✓") and changes it, and the menu is built one level up.
   */
  priceScale?: PriceScaleState;
  onPriceScaleChange?: (paneId: string, next: PriceScaleState) => void;
  /** B-08: the window this pane was left on, kept by the workspace. */
  onViewportSettled?: (paneId: string, viewport: PaneViewport) => void;
  /** B-09/B-15: how this pane's study stack is arranged, kept by the workspace. */
  onStudyLayoutChange?: (paneId: string, layout: SavedPaneLayout) => void;
  /** Bumped by the workspace to refit this pane. */
  resetSignal?: number;
  goTo?: { time: number; signal: number } | null;
  scannerOccurrence?: PatternOccurrenceTarget | null;
  onLocateScannerOccurrence?: (paneId: string, time: number) => void;
  onDismissScannerOccurrence?: () => void;
  /** Open the go-to-date dialog — the range row's calendar button, one click. */
  onGoToDate?: () => void;
  /** Bumped to move focus into the selected drawing's style bar. */
  drawingStyleFocusSignal?: number;
  onDrawingSettings?: (id: string) => void;
  /** This pane's comparison changed. Never synced to other panes. */
  onCompareChange?: (paneId: string, next: PaneCompare | null) => void;
  /** OWNER17 CH-01: the legend's series control on a stock/ETF pane. */
  onEquityAdjustment?: (paneId: string, next: EquityAdjustment) => void;
  /** Which pane the workspace is asking to show its comparison dialog. */
  comparePaneId?: string | null;
  onComparePaneId?: (paneId: string | null) => void;

  /**
   * The alerts armed on this account, so a fired event can be attributed.
   *
   * The EVENTS are fetched by the pane itself, scoped to its own instrument
   * and timeframe — see `useAlertEvents` for why that scope has to be in SQL
   * rather than applied here. Placement also happens here, because it needs
   * this pane's own loaded window: an event outside it would be clamped onto
   * an edge bar and claim something happened there.
   */
  maAlerts?: readonly MaAlert[];

  /** This pane's candlestick-pattern study instance, off by default. */
  candleOverlay?: CandleOverlayState;
  /** This pane's causal classical-pattern study instance, off by default. */
  classicalOverlay?: ClassicalOverlayState;

  /** Pine run window, which follows the workspace replay horizon. */
  startTime: string;
  endTime: string;

  /** Registration for the workspace's Indicators panel and Pine editor. */
  onIndicatorsApi: (paneId: string, get: (() => IndicatorsApi) | null) => void;
  /** The same, for this pane's built-in studies. */
  onNativeStudiesApi?: (paneId: string, get: (() => NativeStudiesApi) | null) => void;
  /**
   * This pane's built-in list changed.
   *
   * The list lives inside the API object, whose identity does not change when
   * its contents do, so the workspace needs to be told rather than being able
   * to observe it — otherwise the Indicators dialog would show a stale count.
   */
  onNativeStudiesChanged?: (paneId: string) => void;
  /**
   * W2D-05: every study this pane draws, for the Data window.
   *
   * Passed only while the window can be read — the focused pane, with the
   * Objects / Data window panel open — because the overlays change on every
   * forming bar and reporting them is a workspace render each time.
   */
  onDataWindowPlots?: (paneId: string, overlays: readonly ChartOverlay[]) => void;
  onIndicatorList: (paneId: string, list: AppliedIndicator[]) => void;
  /** The pane opens the workspace Indicators panel on one instance. */
  onFocusIndicator: (paneId: string, key: string) => void;
  /** Open a built-in study's own settings dialog, by instance key. */
  onEditNative?: (key: string) => void;
  /**
   * Open a Pine study's settings dialog — the same dialog family the
   * built-ins open. With the pane, because the dialog has to edit the list
   * that owns the instance, not whichever pane is focused.
   */
  onEditPine?: (paneId: string, key: string) => void;
  /**
   * A1: the moving-average set's legend row, acted on. The set is the MA
   * panel's state, not a study, so the workspace that owns that state answers:
   * `hide` toggles the set (restoring exactly the lines that were on),
   * `settings` opens the panel, `remove` switches every line off.
   */
  onMaAction?: (paneId: string, action: "hide" | "settings" | "remove") => void;
  /** R24c: the Volume indicator's legend verbs — its state is this pane's chart settings, which the workspace owns. */
  onVolumeAction?: (paneId: string, action: "hide" | "settings" | "remove") => void;
  /** A5: `Add alert on …` from a study's legend menu, by alert family. */
  onStudyAlert?: (paneId: string, kind: IndicatorKind, seed: IndicatorAlertSeed | null) => void;
  /**
   * W2A-04: `Add alert on Moving averages ›` from the MA set's legend menu —
   * one line of the set, because an MA alert is armed per line
   * (`MaAlertModal`).
   */
  onMaAlert?: (paneId: string, line: { type: MaType; length: number }) => void;
  /** Open the objects panel — the legend menu's `Object tree` row. */
  onOpenObjectTree?: () => void;

  /** Force the smallest chrome regardless of measured size (phones). */
  compact?: boolean;
  /**
   * The workspace's single range row (C11): undefined when this pane draws its
   * own, the host element while this pane is the focused one of several, and
   * `null` while another pane holds it. See `CandleChart`'s `showBottomBar`.
   */
  rangeRowTarget?: HTMLElement | null;

  /**
   * The browser's favourite / recent / custom resolutions.
   *
   * Passed down rather than read here so every pane's legend picker and the
   * toolbar's picker share one set of lists — starring `45m` on a pane puts it
   * on the toolbar strip immediately, which is what makes them one control
   * rather than two that look alike.
   */
  resolutions: ResolutionPreferences;
}

function ChartPaneImpl(props: ChartPaneProps) {
  const { pane, active, replay } = props;
  const replayActive = replay !== null;
  /*
   * More than one chart is on screen. `canClose` is exactly that condition —
   * the only pane in a workspace cannot be closed — so this reads it rather
   * than adding a second prop that could disagree with it.
   */
  const multiPane = props.canClose;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>(
    { width: 900, height: 520 });

  // Density is measured, not inferred from the preset: a dominant pane in an
  // asymmetric layout is large even though the layout has four panes in it.
  useEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      setSize((current) =>
        Math.abs(current.width - box.width) < 4 && Math.abs(current.height - box.height) < 4
          ? current
          : { width: box.width, height: box.height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const density: PaneDensity = props.compact
    ? "small" : paneDensity(size.width, size.height);

  /*
   * Where the user is looking, in bars — position as well as size.
   *
   * Built-in studies compute their declared warmup plus the visible window, so
   * this must be the REAL viewport rather than a guess. SIZE alone is not
   * enough: a pan changes where the user is looking without changing how much
   * they can see, so a window derived from size alone stays anchored to the
   * newest bar and every study goes blank a swipe or two back into a pane's own
   * ten thousand loaded bars.
   *
   * It starts generous and unanchored — `null` means "the newest bars" — and is
   * corrected on the first range report, so the first paint is never short.
   */
  const [viewport, setViewport] = useState<MeasuredViewport | null>(null);
  /*
   * The same fact at full resolution, for the one kind of study whose answer
   * IS the range.
   *
   * `viewport` above is deliberately coarse. A visible-range volume profile
   * rounded to the nearest two hundred bars would profile bars that are not on
   * screen and miss ones that are, which is precisely the claim it makes. This
   * is snapped to the bar grid instead — so it changes exactly when the set of
   * visible bars changes, and not once per scroll frame.
   */
  const [visibleRange, setVisibleRange] =
    useState<{ fromMs: number; toMs: number } | null>(null);

  // ── candles, through the shared cache ──
  const occurrence = props.scannerOccurrence;
  // Temporarily read farther back when a saved shallow chart would cut off
  // the occurrence or detector warm-up. Never persist a new depth or ask for
  // an unbounded backfill from a link.
  const barsForOccurrence = useMemo(() => occurrence
    ? Math.min(10_000, Math.ceil((Date.now() - occurrence.at) / resolutionMs(pane.interval))
      + (occurrence.kind === "candles" ? 2_000 : 600))
    : 0, [occurrence, pane.interval]);
  /*
   * OWNER17 CH-01: a stock/ETF pane's series (raw or adjusted), carried by
   * every read of its bars; undefined on any other market, so their requests
   * and cache keys are what they were.
   */
  const adjustment = requestAdjustment(pane.symbol, paneEquityAdjustment(pane));
  // R22-02: the relayed stream's quote events re-render on every tick, so they are kept only when shown.
  const quoteSettings = pane.chartSettings ?? userDefaultChartSettings();
  /*
   * R24b: a range button that switches the interval may need more history than
   * the workspace's depth (3M at 1h is ~2,500 bars against a 2K setting). Read
   * that much for THAT interval only — never persisted, and dropped by the
   * next interval change.
   */
  const [rangeDepth, setRangeDepth] = useState<{ interval: string; bars: number } | null>(null);
  const barsForRange = rangeDepth && rangeDepth.interval === pane.interval
    ? Math.min(20_000, rangeDepth.bars) : 0;
  const history = useCandleHistory({
    symbol: pane.symbol, interval: pane.interval, bars: Math.max(pane.bars, barsForOccurrence, barsForRange),
    ...(adjustment ? { adjustment } : {}),
  }, { quote: quoteSettings.bidAskLines === "line" || (quoteSettings.showStatusLine && quoteSettings.statusBidAsk) });
  // CH-03b / F2: open or closed for every interval, not only the relay's.
  const marketSession = useMarketSession(pane.symbol);
  const tradeMode = pane.chartType === "range" || pane.chartType === "footprint";
  const marketTrades = useMarketTrades(
    pane.symbol,
    tradeMode,
    replay?.horizonCloseTime ?? null,
    `${pane.chartType}|${pane.interval}`,
    resolutionMs(pane.interval),
  );
  /*
   * The PREVIOUS instrument's tick is worse than none (Range sizes its bars
   * `tick * rangeTicks`): the store answers by symbol, so a switch reads null
   * until the new instrument's tick is known. R23 A4: canonical listings read
   * the venue's own published tick (Coinbase SOL/USDT 0.01), not the Binance
   * table only — the axis, legend, title and quote all print to it.
   */
  const priceTick = usePriceTick(pane.symbol);
  /** The instrument's decimals for this pane's price-scaled studies (null → each study's magnitude rule). */
  const instrumentDigits = priceTick !== null ? autoPriceDigits(priceTick) : null;
  /*
   * ── B-03: another instrument's bars are not this one's ───────────────────
   *
   * While a new window loads the previous one is held, which is right for an
   * interval change: the same instrument's prices stay under its own name. A
   * SYMBOL change is different. For seven to nine seconds after SOL → BTC the
   * chart titled Bitcoin showed SOL's candles, SOL's OHLC in its status line,
   * SOL's strategy values and SOL's level, and every layer derived from these
   * bars — studies, comparison, moving averages — said the same wrong thing.
   * So a held window of a different instrument is not drawn at all; the pane
   * says what it is loading instead, and every derived layer is empty with it.
   */
  /*
   * CH-01: a held window of the other adjustment is another series too. Raw
   * bars under a "Split-adjusted" legend (or the reverse) would be the same
   * mislabel B-03 removed for symbols, so it is not drawn either.
   */
  const heldForeign = history.dataset.symbol.toUpperCase() !== pane.symbol.toUpperCase()
    || history.dataset.adjustment !== adjustment
    /*
     * R20-01 (owner, 2026-12-18): the previous interval's bars are a labelled
     * preview only WHILE the new interval loads ("showing … 1d until it
     * arrives"). Once that load has failed they were left on screen under the
     * new interval's name — daily bars under a "1W" legend. Not drawn then:
     * the failure and its Try again are what the pane shows.
     */
    || (history.dataset.interval !== pane.interval && history.errorLevel === "error");
  const visibleCandles = useMemo(
    () => (heldForeign ? NO_CANDLES : replayCandles(history.candles, replay)),
    [heldForeign, history.candles, replay]);
  /*
   * While an uncached window loads, the previous window stays on screen and
   * `history.dataset` says so. The readouts below must not present its last
   * price under the new symbol's name, and the chart is told which bars it
   * is actually holding so the live tick path cannot cross the boundary.
   */
  const holdingRequested =
    datasetKey(history.dataset) === datasetKey({ symbol: pane.symbol, interval: pane.interval });
  const last = holdingRequested ? visibleCandles[visibleCandles.length - 1] : undefined;
  /*
   * R22-01: the interval the DRAWN bars are.
   *
   * While D→5m loads, the daily bars stay on screen as a labelled preview —
   * and the legend said `5m · loading…` over the daily OHLC, so the status
   * line named one series and read out another. The legend now names the
   * series it is reading (`1d`) and the pending one beside it (`loading
   * 5m…`); when the 5m bars land, title, bars, axis and OHLC change together.
   * A held window of another INSTRUMENT is never drawn (B-03), so there the
   * requested interval is the only honest name.
   */
  const shownInterval: Resolution = heldForeign ? pane.interval : history.dataset.interval;
  const pendingInterval: Resolution | null = shownInterval !== pane.interval ? pane.interval : null;
  /*
   * R22-01: a load that SUCCEEDED with no bars drew an empty plot and said
   * nothing — indistinguishable from a chart that failed to paint.
   */
  const emptyWindow = !history.loading && history.errorLevel !== "error" && holdingRequested
    && !replayActive && history.candles.length === 0;
  /*
   * R22-01: slots with NO bar inside a continuous (24/7 crypto) window. On an
   * index time axis they vanish without a trace, so a hole in the provider's
   * data looked like a quiet market; a zero-volume flat bar (the venue's own
   * "no trades") is a bar and is not counted. Session markets' closures are
   * not holes and are not asked about.
   */
  const symbolParts = canonicalDisplayParts(pane.symbol);
  const continuousMarket = ((parts) => !parts || parts.type === "spot" || parts.type === "perpetual")(symbolParts);
  /*
   * R25 empty-intervals-2: intervals a venue reported with no trades are left
   * out by the server and named on each following bar (`noTradeBefore`), so
   * `missingSlots` counts only real holes — a genuine provider gap is still
   * flagged, a quiet market is not.
   */
  const gapSlots = useMemo(() => (holdingRequested && continuousMarket && !isCalendarResolution(pane.interval)
    ? missingSlots(visibleCandles, pane.interval) : 0),
  [holdingRequested, continuousMarket, pane.interval, visibleCandles]);

  /*
   * R22-03: the browser tab names the ACTIVE pane — its instrument, the last
   * loaded bar's close (never a crosshair or replayed price) and the change
   * since the previous UTC day's close; `delayed` / `closed` when the price is
   * not current. Throttled in `useDocumentTitle`. See `lib/documentTitle`.
   */
  // A coarse clock, so a feed that stops quietly turns the title `delayed` without a new bar.
  const [titleClock, setTitleClock] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTitleClock((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);
  /*
   * R23 S2: the feed's state, read once for the tab title AND the status
   * line's market-status mark — closed (relay or session calendar), delayed
   * (a stream notice, a non-live relay, or a tail older than its interval),
   * or live. Null while nothing has loaded or during a Replay.
   */
  const feedState = useMemo((): "closed" | "delayed" | "live" | null => {
    if (replayActive || !holdingRequested || !last) return null;
    if (chartMarketClosed(history.liveStatus?.state, marketSession)) return "closed";
    const delayed = (history.error !== null && history.errorLevel === "notice")
      || (history.liveStatus ? relayBadgeShown(history.liveStatus) && history.liveStatus.state !== "market_closed" : false)
      || isTailStale(visibleCandles, pane.interval, Date.now());
    return delayed ? "delayed" : "live";
  }, [replayActive, holdingRequested, last, visibleCandles, pane.interval,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- titleClock IS the input (Date.now() above)
    history.liveStatus, history.error, history.errorLevel, marketSession, titleClock]);
  const marketStatus = feedState === "closed" ? "closed" as const
    : feedState === "delayed" ? "delayed" as const
      : feedState === "live" && (marketOpen(pane.symbol) === true || marketSession?.open === true
        || history.liveStatus?.state === "live") ? "open" as const : null;
  /*
   * R25 C5: one live-price channel per (symbol, interval) dataset. The chart
   * publishes every forming-bar tick it applies; only `PaneTabTitle` listens,
   * so the title follows the price scale without re-rendering this pane.
   */
  const livePrice = useMemo(() => createLivePriceChannel(), [pane.symbol, pane.interval]);
  const tabTitleProps = useMemo(() => ({
    active: Boolean(props.active),
    ticker: displayTicker(pane.symbol),
    symbol: pane.symbol,
    replayActive,
    feedState,
    last: last ? { openTime: last.openTime, close: last.close } : null,
    previousClose: last ? previousDayClose(visibleCandles, pane.interval) : null,
    priceDigits: priceTick !== null ? autoPriceDigits(priceTick) : null,
  }), [props.active, pane.symbol, pane.interval, replayActive, feedState, last, visibleCandles, priceTick]);

  /*
   * ── this pane's own BUILT-IN studies ──
   *
   * Computed in the browser from the bars above, by the canonical maths the
   * server alerts on. They update on the forming candle because they cost a
   * few hundred bars of arithmetic rather than a network round trip — see
   * `lib/native/compute` for the two bounds that make that true.
   */
  /*
   * ── W2D-01: a study is computed over the window it belongs to, or not ─────
   *
   * Two ways a study pane used to be fed bars that were not the chart's:
   *
   * - The VIEWPORT is an index into one particular array. It was kept across
   *   a symbol or interval switch, so a window measured on 1D's 2,252 bars
   *   (`firstVisibleIndex` 2000) was applied to 5m's 10,000 — the study was
   *   computed over bars two days back from what the price pane showed, and
   *   the pane, aligned to the price chart's range, drew the last two or three
   *   points of it stretched across its width: an ATR that is one diagonal,
   *   an RSI that is only its levels. It stayed that way until something
   *   happened to move the range. A viewport now names the window it was
   *   measured on, and a different window gets the default — the newest bars,
   *   which is where a switched chart opens.
   * - The INTERVAL was the requested one while the bars were still the held
   *   previous one. The held window's own resolution is what the bars are, so
   *   the study keeps exactly its previous output until the new window lands.
   *
   * While another instrument's window is held nothing is computed at all (the
   * chart draws nothing either, B-03), and every study keeps its row and its
   * pane with a loading status instead of vanishing — so the workspace does
   * not collapse to one empty canvas and rebuild itself when the bars arrive.
   */
  const studyDatasetKey = heldForeign ? null : datasetKey(history.dataset);
  const studyViewport = viewportForWindow(
    viewport, studyDatasetKey, visibleCandles[0]?.openTime ?? null);
  const nativeStudies = useNativeStudies({
    candles: visibleCandles,
    interval: heldForeign ? pane.interval : history.dataset.interval,
    adjustment,
    scope: pane.id,
    viewport: studyViewport,
    visibleRange: visibleRange ?? undefined,
    pending: heldForeign && history.loading,
    priceDigits: instrumentDigits,
  });

  // ── this pane's own applied studies ──
  // R26 (verify 2b): Pine indicators start at this pane's first loaded bar.
  const historyBars = Math.max(pane.bars, barsForOccurrence, barsForRange);
  const indicatorStartTime = usePineIndicatorStart(
    [pane.symbol, pane.interval, historyBars, adjustment ?? ""].join("|"), pane.interval, historyBars,
    heldForeign || history.dataset.interval !== pane.interval ? null : history.candles[0]?.openTime ?? null);
  const indicators = useIndicators({
    symbol: pane.symbol, timeframe: pane.interval,
    ...(adjustment ? { adjustment } : {}),
    startTime: props.startTime, endTime: props.endTime, indicatorStartTime,
    replay: replay !== null,
    scope: pane.id,
  });

  // The workspace panel acts on the focused pane's studies. A getter is
  // registered rather than the API object itself: the object is rebuilt on
  // every render, and registering it would re-run this effect every render.
  const indicatorsRef = useRef(indicators);
  indicatorsRef.current = indicators;
  const { onIndicatorsApi, onIndicatorList } = props;
  const paneId = pane.id;
  useEffect(() => {
    const get = (): IndicatorsApi => indicatorsRef.current;
    onIndicatorsApi(paneId, get);
    return () => onIndicatorsApi(paneId, null);
  }, [paneId, onIndicatorsApi]);
  useEffect(() => {
    onIndicatorList(paneId, indicators.list);
  }, [paneId, onIndicatorList, indicators.list]);

  const nativeRef = useRef(nativeStudies);
  nativeRef.current = nativeStudies;
  // R24 C: the pattern studies' owners, for the legend row's stable verbs.
  const candleOverlayRef = useRef(props.candleOverlay);
  candleOverlayRef.current = props.candleOverlay;
  const classicalOverlayRef = useRef(props.classicalOverlay);
  classicalOverlayRef.current = props.classicalOverlay;
  // The MA lines, read by the legend's stable callbacks (W2A-04).
  const maLinesRef = useRef(pane.maLines);
  maLinesRef.current = pane.maLines;
  const { onNativeStudiesApi, onNativeStudiesChanged } = props;
  useEffect(() => {
    if (!onNativeStudiesApi) return;
    onNativeStudiesApi(paneId, () => nativeRef.current);
    return () => onNativeStudiesApi(paneId, null);
  }, [paneId, onNativeStudiesApi]);
  useEffect(() => {
    onNativeStudiesChanged?.(paneId);
  }, [paneId, onNativeStudiesChanged, nativeStudies.list]);

  // ── drawings, shared with every other pane on this instrument ──
  const [drawings, setDrawings] = useState<Drawing[]>(() => drawingStore.get(pane.symbol));
  useEffect(() => drawingStore.subscribe(pane.symbol, setDrawings), [pane.symbol]);
  const updateDrawings = useCallback((next: Drawing[], gesture?: string | null) => {
    // Review M2: on a stock pane, a drawing placed or moved here records the series it was placed on.
    const stamped = adjustment ? stampDrawingSeries(drawingStore.get(pane.symbol), next, adjustment) : next;
    drawingStore.set(pane.symbol, stamped, gesture ?? null);
  }, [pane.symbol, adjustment]);
  /** Review M2: drawings on this stock pane that were placed on another series. */
  const drawingMismatch = useMemo(
    () => (adjustment ? drawingSeriesMismatch(drawings, adjustment) : null), [drawings, adjustment]);

  const maOverlays = useMemo(
    () => buildMaOverlays(visibleCandles, pane.maLines, instrumentDigits),
    [visibleCandles, pane.maLines, instrumentDigits]);
  /*
   * One chart, two engines, one series map.
   *
   * Built-in studies and Pine studies produce the identical `ChartOverlay`
   * shape, so the renderer has no branch that asks which engine drew a line.
   * Built-ins are laid down first so a Pine script applied afterwards paints
   * over them, which matches the order they appear in the panel.
   */
  /*
   * Anchored VWAP is a DRAWING that produces an overlay.
   *
   * Which means it is computed here, from the same replay-clipped bars the
   * chart is drawing, and rendered by the same renderer as every other series
   * — on the price scale, in the legend, at the right precision — rather than
   * painted by hand onto the drawing canvas. And because it accumulates over
   * exactly the bars it is given, it cannot see a bar a Replay has not reached:
   * that bar is not in the array.
   */
  const avwapOverlays = useMemo(
    () => anchoredVwapOverlays(
      drawingsAtReplayHorizon(replay, drawings, props.replayDrawings),
      visibleCandles,
      instrumentDigits ?? pricePrecision(visibleCandles[visibleCandles.length - 1]?.close ?? 0),
      pane.interval),
    [replay, drawings, props.replayDrawings, visibleCandles, pane.interval, instrumentDigits]);

  /*
   * The second instrument, loaded once for this pane.
   *
   * One boundary rather than one per comparison: a normalized overlay, a
   * rolling correlation and a beta all need the same aligned second series,
   * and three studies each loading their own would open three requests for the
   * same bars. It is HISTORY on the base chart's own cadence, not a second
   * live feed — which is what keeps a websocket-per-study explosion from
   * happening.
   */
  const compare = pane.compare ?? null;
  // Read by `paneAction`, which is memoised on stable props only.
  const compareRef = useRef(compare);
  compareRef.current = compare;
  const compareRequested = props.comparePaneId === pane.id;
  const [compareSettingsOpen, setCompareSettingsOpen] = useState(false);
  /*
   * R24 C: the pattern studies' details panel, opened on demand from the
   * legend row's settings — never a permanent chip on the plot — and which
   * kinds the legend's eye has hidden (detection keeps running; nothing of
   * that kind is drawn until the eye is opened again).
   */
  const [patternPanel, setPatternPanel] = useState<PatternKind | null>(null);
  const [patternHidden, setPatternHidden] = useState<ReadonlySet<PatternKind>>(() => new Set());
  const compareSeries = useCompareSeries(
    visibleCandles, compare?.symbol ?? "", pane.interval, pane.bars,
    { enabled: compare !== null, adjustment: paneEquityAdjustment(pane) });
  /*
   * The comparison this pane OPENED with is not an arrival (B-08).
   *
   * The chart frames itself when a comparison lands, and a comparison restored
   * from the saved workspace "landed" on every reload — throwing away the
   * window the reader had left the chart on, which is the one thing the
   * `undefined`-seeded ref in `CandleChart` was meant to protect. That ref
   * could not: the workspace is restored one render AFTER the pane mounts.
   * So whatever comparison the pane holds until its first bars land is the
   * restored one and passes its key straight through; only a comparison
   * chosen after that is arrival-gated and framed.
   */
  const compareKey = compare ? `${compare.symbol}:${compare.mode}` : null;
  const mountedCompareKey = useRef(compareKey);
  const compareSettled = useRef(false);
  if (!compareSettled.current) {
    mountedCompareKey.current = compareKey;
    if (history.candles.length > 0) compareSettled.current = true;
  } else if (mountedCompareKey.current !== compareKey) mountedCompareKey.current = null;
  const compareFitKey = compareKey !== null && compareKey === mountedCompareKey.current
    ? compareKey
    : compare && !compareSeries.loading && compareSeries.closes.length > 0 ? compareKey : null;

  const comparedAll = useMemo(
    () => (compare
      ? compareOverlays(
        visibleCandles, compareSeries, compare.mode, compare.length, pane.symbol)
      : { overlays: [], notice: null }),
    [compare, compareSeries, visibleCandles, pane.symbol]);
  /*
   * A hidden comparison draws nothing — no lines, so no pane — and is offered
   * back from the price legend by `hiddenStudies`, exactly as a hidden study.
   */
  const compareHidden = compare?.hidden === true;
  const compared = useMemo(
    () => (compareHidden ? { overlays: [], notice: comparedAll.notice } : comparedAll),
    [compareHidden, comparedAll]);

  /*
   * Fixed Range Volume Profile is a DRAWING that produces a profile.
   *
   * Same shape as Anchored VWAP above and for the same reason: its defining
   * input is a span of the chart, so it lives in the drawing store, and it is
   * computed here from the replay-clipped bars the chart is actually drawing.
   * The histogram is a decoration; its point of control and value-area edges
   * are overlays, so they land on the price scale and in the legend rather
   * than being painted by hand.
   */
  const fixedProfileDrawings = useMemo(
    () => drawingsAtReplayHorizon(replay, drawings, props.replayDrawings),
    [replay, drawings, props.replayDrawings]);
  const fixedProfileRange = useMemo(() => {
    const first = visibleCandles[0];
    const last = visibleCandles[visibleCandles.length - 1];
    if (!first || !last) return null;
    let fromMs = Number.POSITIVE_INFINITY;
    let toMs = Number.NEGATIVE_INFINITY;
    for (const drawing of fixedProfileDrawings) {
      if (drawing.tool !== "vprange" || drawing.hidden || !drawingVisibleOnTimeframe(drawing, pane.interval)) continue;
      const a = drawing.points[0]?.time;
      const b = drawing.points[1]?.time ?? a;
      if (a === undefined || b === undefined) continue;
      fromMs = Math.min(fromMs, a * 1000, b * 1000);
      toMs = Math.max(toMs, a * 1000, b * 1000);
    }
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
    const clippedFrom = Math.max(first.openTime, fromMs);
    const clippedTo = Math.min(
      last.closeTime,
      toMs + resolutionMs(pane.interval) - 1,
    );
    return clippedFrom <= clippedTo ? { fromMs: clippedFrom, toMs: clippedTo } : null;
  }, [fixedProfileDrawings, visibleCandles, pane.interval]);
  const fixedProfileRefinement = useVolumeProfileRefinement({
    enabled: fixedProfileRange !== null,
    symbol: pane.symbol,
    chartInterval: pane.interval,
    adjustment,
    fromMs: fixedProfileRange?.fromMs ?? null,
    toMs: fixedProfileRange?.toMs ?? null,
  });
  const fixedRefinementInput = useMemo(
    () => fixedProfileRefinement.candles.length > 0 && fixedProfileRefinement.plan
      ? {
          candles: fixedProfileRefinement.candles,
          interval: fixedProfileRefinement.plan.sourceInterval,
        }
      : undefined,
    [fixedProfileRefinement.candles, fixedProfileRefinement.plan],
  );
  const fixedProfileDecorations = useMemo(
    () => fixedRangeDecorations(
      fixedProfileDrawings, visibleCandles, pane.interval, fixedRefinementInput),
    [fixedProfileDrawings, visibleCandles, pane.interval, fixedRefinementInput]);
  const fixedProfileOverlays = useMemo(
    () => fixedRangeOverlays(
      fixedProfileDrawings, visibleCandles, pane.interval,
      instrumentDigits ?? pricePrecision(visibleCandles[visibleCandles.length - 1]?.close ?? 0),
      fixedRefinementInput),
    [fixedProfileDrawings, visibleCandles, pane.interval, fixedRefinementInput, instrumentDigits]);

  /*
   * R25 review #5: HLC area speaks the chart's own colours — High in the up
   * colour, Low in the down colour, the band between in the series colour at
   * 12% — instead of a fixed #a8a8a8 and the retired accent rgb(79,140,255).
   */
  const hlcUp = (pane.chartSettings ?? userDefaultChartSettings()).upColor;
  const hlcDown = (pane.chartSettings ?? userDefaultChartSettings()).downColor;
  const hlcOverlays = useMemo(() => pane.chartType === "hlcArea" ? [
    {
      id: `hlc:${paneId}:high`, title: "High", color: hlcUp, width: 1,
      dashed: true, style: "line" as const, paneId: "price",
      data: visibleCandles.map((c) => ({ time: c.openTime / 1000, value: c.high })),
    },
    {
      id: `hlc:${paneId}:low`, title: "Low", color: hlcDown, width: 1,
      dashed: true, style: "line" as const, paneId: "price",
      data: visibleCandles.map((c) => ({ time: c.openTime / 1000, value: c.low })),
    },
  ] : [], [pane.chartType, paneId, visibleCandles, hlcUp, hlcDown]);

  const hlcDecorations = useMemo(() => pane.chartType === "hlcArea" ? [{
    kind: "fill" as const, id: `hlc:${paneId}:range`, paneId: "price",
    firstId: `hlc:${paneId}:high`, secondId: `hlc:${paneId}:low`, fillgaps: false,
    data: visibleCandles.map((c) => ({
      time: c.openTime / 1000, color: withAlpha(CHART_SERIES, 0.12),
    })),
  }] : [], [pane.chartType, paneId, visibleCandles]);

  /*
   * Only the nine fields the two profile presentations read.
   *
   * Recomputing a session profile is not free, and depending on the whole
   * settings object would redo it whenever a grid line was toggled.
   */
  const cs = pane.chartSettings;
  const profileSettings = useMemo(() => ({
    profileRows: cs?.profileRows ?? DEFAULT_CHART_SETTINGS.profileRows,
    profileValueAreaPercent: cs?.profileValueAreaPercent ?? DEFAULT_CHART_SETTINGS.profileValueAreaPercent,
    profileAllocation: cs?.profileAllocation ?? DEFAULT_CHART_SETTINGS.profileAllocation,
    profileSide: cs?.profileSide ?? DEFAULT_CHART_SETTINGS.profileSide,
    profileSplit: cs?.profileSplit ?? DEFAULT_CHART_SETTINGS.profileSplit,
    profileShowPoc: cs?.profileShowPoc ?? DEFAULT_CHART_SETTINGS.profileShowPoc,
    profileShowValueArea: cs?.profileShowValueArea ?? DEFAULT_CHART_SETTINGS.profileShowValueArea,
    profileWidthPercent: cs?.profileWidthPercent ?? DEFAULT_CHART_SETTINGS.profileWidthPercent,
    tpoBlockMinutes: cs?.tpoBlockMinutes ?? DEFAULT_CHART_SETTINGS.tpoBlockMinutes,
  }), [cs?.profileRows, cs?.profileValueAreaPercent, cs?.profileAllocation, cs?.profileSide,
    cs?.profileSplit, cs?.profileShowPoc, cs?.profileShowValueArea, cs?.profileWidthPercent,
    cs?.tpoBlockMinutes]);

  /*
   * One profile per UTC-day session over the loaded bars, each inside its own
   * session's span — see `lib/sessionProfiles`. Both used to filter to the
   * latest day only, so scrolling back one session left its candles with no
   * profile at all.
   *
   * The pane's own settings, not `DEFAULT_PROFILE_SETTINGS`: the renderer was
   * fully parameterised long before there was a way to say what the
   * parameters should be.
   */
  const sessionProfileDecorations = useMemo(() => {
    if (pane.chartType !== "sessionVolumeProfile" || visibleCandles.length === 0) return [];
    return sessionProfiles("sessionVolumeProfile", visibleCandles, profileSettings, pane.interval, paneId);
  }, [pane.chartType, pane.interval, paneId, visibleCandles, profileSettings]);

  const tpoDecorations = useMemo(() => {
    if (pane.chartType !== "tpo" || visibleCandles.length === 0) return [];
    return sessionProfiles("tpo", visibleCandles, profileSettings, pane.interval, paneId);
  }, [pane.chartType, pane.interval, paneId, visibleCandles, profileSettings]);

  const baseOverlays = useMemo(
    () => [
      ...maOverlays, ...avwapOverlays, ...fixedProfileOverlays, ...hlcOverlays, ...compared.overlays,
      ...nativeStudies.overlays, ...indicators.overlays,
    ],
    [maOverlays, avwapOverlays, fixedProfileOverlays, hlcOverlays, compared.overlays,
      nativeStudies.overlays, indicators.overlays]);
  /*
   * W2D-05: the studies the Data window lists — everything above except the
   * HLC-area outline, whose High / Low are the bar's own OHLC and are already
   * the window's first rows.
   */
  const dataWindowOverlays = useMemo(
    () => [
      ...maOverlays, ...avwapOverlays, ...fixedProfileOverlays, ...compared.overlays,
      ...nativeStudies.overlays, ...indicators.overlays,
    ],
    [maOverlays, avwapOverlays, fixedProfileOverlays, compared.overlays,
      nativeStudies.overlays, indicators.overlays]);
  const { onDataWindowPlots } = props;
  useEffect(() => {
    onDataWindowPlots?.(paneId, dataWindowOverlays);
  }, [paneId, onDataWindowPlots, dataWindowOverlays]);
  const decorations = useMemo(
    () => [
      ...fixedProfileDecorations, ...sessionProfileDecorations, ...tpoDecorations, ...hlcDecorations,
      ...nativeStudies.decorations, ...indicators.decorations,
    ],
    [fixedProfileDecorations, sessionProfileDecorations, tpoDecorations, hlcDecorations,
      nativeStudies.decorations, indicators.decorations]);
  // Pine drawings and what drawing native studies (Pivot Points, S&R MTF) drew.
  const paneDrawings = useMemo(
    () => (nativeStudies.drawings ? mergeDrawings([indicators.drawings, nativeStudies.drawings])
      : indicators.drawings),
    [indicators.drawings, nativeStudies.drawings]);

  const markers = useMemo(
    () => [...indicators.markers, ...props.markers], [indicators.markers, props.markers]);

  const liveBarBoundary = useCallback((closed: Candle | null, current: Candle) => {
    history.mergeLiveBars(closed, current);
    // Custom Pine stays bar-close truthful without re-running 10k bars on
    // every one-second kline tick.
    indicators.rerunAll();
    // `history` and `indicators` are rebuilt each render; the two members used
    // here are stable callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history.mergeLiveBars, indicators.rerunAll]);

  /**
   * A study pane's own header controls.
   *
   * ── The defect this repairs ──────────────────────────────────────────────
   *
   * Built-in studies and Pine studies both name their pane `indicator:<key>`
   * (`lib/native/compute.ts` and `lib/indicators.ts`), so this handler stripped
   * the prefix and handed EVERY key to the Pine API. `useIndicators.remove`
   * filters a list that never contains a `nat_…` key and `toggleVisible` maps
   * with no match — so both returned quietly having done nothing.
   *
   * The result: the eye and the trash on the pane header of every separate-pane
   * built-in — RSI, MACD, Stochastic, ADX, all thirty-five of them — looked
   * live, responded to the pointer, and did not hide or remove anything. A
   * control that moves nothing is the one thing this campaign's own settings
   * rule forbids, and here it was on the most-used studies in the product.
   *
   * The key decides which API owns it. `nativeRef` was already in scope.
   */
  const paneAction = useCallback((subPaneId: string, action: PaneAction, target?: string) => {
    const key = subPaneId.replace(/^indicator:/, "");
    /* R24 C: a pattern study's legend row — details on demand, eye, remove. */
    const patternKind = patternKindOfLegend(key);
    if (patternKind) {
      const overlay = patternKind === "candle" ? candleOverlayRef.current : classicalOverlayRef.current;
      if (action === "settings") setPatternPanel((open) => (open === patternKind ? null : patternKind));
      else if (action === "hide") {
        setPatternHidden((hidden) => {
          const next = new Set(hidden);
          if (!next.delete(patternKind)) next.add(patternKind);
          return next;
        });
      } else if (action === "remove") { overlay?.setEnabled(false); setPatternPanel(null); }
      return;
    }
    /*
     * The comparison's pane carries the same Hide/Settings/Remove row as a
     * study's, but it is pane state, not a study: neither API below knows its
     * key, so all three verbs were silently dropped. It answers from the
     * pane's own compare record and the chip's settings menu.
     */
    if (isCompareInstance(key)) {
      const current = compareRef.current;
      if (!current) return;
      if (action === "remove") props.onCompareChange?.(paneId, null);
      else if (action === "hide") props.onCompareChange?.(paneId, { ...current, hidden: !current.hidden });
      else if (action === "settings") setCompareSettingsOpen(true);
      return;
    }
    /*
     * A1: the moving-average set is not a study, and none of the APIs below
     * owns it. Its legend row was a label with no verbs — hover offered
     * nothing and a click did nothing — while every other row on the same
     * legend could be hidden, tuned and removed. The workspace owns the MA
     * state, so it answers.
     *
     * W2A-04: and `alert` arms the line the menu named, through the same
     * dialog the MA panel's own rows open. A target that is no longer a
     * visible line (the set changed under an open menu) arms nothing.
     */
    if (isVolumeInstance(key)) {
      if (action !== "alert") props.onVolumeAction?.(paneId, action);
      return;
    }
    if (key === MA_INSTANCE_ID) {
      if (action !== "alert") { props.onMaAction?.(paneId, action); return; }
      const line = maLinesRef.current.find((l) => l.visible && maId(l.type, l.length) === target);
      if (line) props.onMaAlert?.(paneId, { type: line.type, length: line.length });
      return;
    }
    const isNative = nativeRef.current.list.some((study) => study.key === key);
    /*
     * A5: `Add alert on …`, for the built-ins whose family the alert engine
     * evaluates. `studyAlertFor` is what offered the row, so this cannot be
     * reached for a study it would not resolve.
     */
    if (action === "alert") {
      const study = nativeRef.current.list.find((s) => s.key === key);
      const kind = study ? NATIVE_ALERT_KIND[study.defId] : undefined;
      // C-04: with the study's own inputs, so the alert watches this line.
      if (kind && study) props.onStudyAlert?.(paneId, kind, alertSeedFromStudy(study.defId, study.params));
      return;
    }
    const api = isNative ? nativeRef.current : indicatorsRef.current;
    if (action === "hide") { api.toggleVisible(key); return; }
    if (action === "remove") { api.remove(key); return; }
    /*
     * Settings. Every study opens a DIALOG, as every study does on the
     * reference: a built-in its Inputs/Style/Visibility, a Pine study its
     * Inputs. The gear used to open the side panel for both, then for Pine
     * alone — so one gear meant two different surfaces depending on which
     * engine drew the line. The panel stays as the fallback for a caller that
     * wires no dialog, and as the panel's own secondary path.
     */
    if (isNative && props.onEditNative) { props.onEditNative(key); return; }
    if (!isNative && props.onEditPine) { props.onEditPine(paneId, key); return; }
    props.onFocusIndicator(paneId, key);
    // `props.onFocusIndicator`, `props.onEditNative`, `props.onEditPine`,
    // `props.onMaAction` and `props.onStudyAlert` are stable in the workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, props.onFocusIndicator, props.onEditNative, props.onEditPine,
    props.onMaAction, props.onStudyAlert, props.onMaAlert, props.onCompareChange, props.onVolumeAction]);

  /*
   * The other half of `paneAction`: whether a key names a study at all.
   *
   * `paneAction` assumes it has been handed one, which is safe for an
   * indicator PANE — a pane exists because a study made it. The price pane's
   * legend has no such guarantee, so it asks first. The MA set answers yes
   * only where the workspace has wired something to act with.
   */
  const hasMaAction = props.onMaAction !== undefined;
  const hasVolumeAction = props.onVolumeAction !== undefined;
  const studyActionable = useCallback((key: string) =>
    (patternKindOfLegend(key) === "candle" && candleOverlayRef.current !== undefined)
    || (patternKindOfLegend(key) === "chart" && classicalOverlayRef.current !== undefined)
    || (key === MA_INSTANCE_ID && hasMaAction)
    || (isVolumeInstance(key) && hasVolumeAction)
    || (isCompareInstance(key) && compareRef.current !== null)
    || nativeRef.current.list.some((study) => study.key === key)
    || indicatorsRef.current.list.some((study) => study.key === key), [hasMaAction, hasVolumeAction]);

  /** A5: whether a study's menu offers `Add alert on …`. */
  const studyAlertFor = useCallback((key: string): LegendStudyAlert | null => {
    /*
     * W2A-04: the MA set has alerts — `MaAlertModal`, armed per line from the
     * MA panel — and its legend menu offered none, while RSI's beside it did.
     * Its targets are the lines on the chart right now, in the panel's order.
     */
    if (key === MA_INSTANCE_ID) {
      if (!props.onMaAlert) return null;
      const targets = maLinesRef.current.filter((l) => l.visible)
        .map((l) => ({ id: maId(l.type, l.length), label: maLabel(l.type, l.length) }));
      return targets.length > 0 ? { replayActive, targets } : null;
    }
    if (!props.onStudyAlert) return null;
    const study = nativeRef.current.list.find((s) => s.key === key);
    return study && NATIVE_ALERT_KIND[study.defId] ? { replayActive } : null;
  }, [props.onStudyAlert, props.onMaAlert, replayActive]);

  /*
   * Everything applied to this pane that is currently switched off.
   *
   * Both kinds are included, and a hidden PANE study lands on the price
   * legend rather than in its own pane — because with no overlays there is no
   * pane. Putting it on the price legend is not where it was; it is where the
   * user can still reach it, which is the property that matters for a control
   * whose whole job is to be reversible.
   */
  const hiddenStudies = useMemo(() => [
    ...nativeStudies.rows.filter((row) => !row.study.visible)
      .map((row) => ({ id: row.study.key, title: row.name })),
    ...indicators.list.filter((instance) => !instance.visible)
      .map((instance) => ({ id: instance.key, title: instance.name })),
    /*
     * A1: the MA set, after the legend's eye switched it off — dimmed, with
     * its eye closed, exactly like a hidden study, so the eye is not a
     * one-way door. Not after `Remove` or the panel's `Hide all`: those leave
     * nothing remembered to bring back from here.
     */
    ...((pane.maHiddenSet?.length ?? 0) > 0 && hasMaAction
      && !pane.maLines.some((line) => line.visible)
      ? [{ id: MA_INSTANCE_ID, title: MA_INSTANCE_TITLE }] : []),
    ...(compareHidden && comparedAll.overlays[0]?.instanceId
      ? [{ id: comparedAll.overlays[0].instanceId,
        title: comparedAll.overlays[0].instanceTitle ?? comparedAll.overlays[0].title }] : []),
    ...(["candle", "chart"] as const).filter((kind) => patternHidden.has(kind)
      && (kind === "candle" ? props.candleOverlay?.enabled : props.classicalOverlay?.enabled))
      .map((kind) => ({ id: patternLegendId(kind), title: PATTERN_KIND_TITLE[kind] })),
  ], [nativeStudies.rows, indicators.list, pane.maHiddenSet, pane.maLines, hasMaAction,
    compareHidden, comparedAll.overlays, patternHidden, props.candleOverlay?.enabled,
    props.classicalOverlay?.enabled]);

  const { onCrosshairMove, onVisibleRangeChange, onViewportChange } = props;
  const emitCrosshair = useMemo(
    () => (onCrosshairMove ? (time: number | null) => onCrosshairMove(paneId, time) : undefined),
    [onCrosshairMove, paneId]);
  const barsRef = useRef(visibleCandles);
  barsRef.current = visibleCandles;
  /** Which window `barsRef` holds, so a measured viewport can say so (W2D-01). */
  const barsKeyRef = useRef<string | null>(null);
  barsKeyRef.current = heldForeign ? null : datasetKey(history.dataset);
  const emitRange = useMemo(() => {
    return (range: { from: number; to: number }) => {
      const bars = barsRef.current;
      const barsKey = barsKeyRef.current;
      // Measured in the held window's own bars: that is the array the index
      // below points into, whatever the pane has been asked to switch to.
      const held = bars[bars.length - 1]?.interval ?? pane.interval;
      const step = resolutionMs(held) / 1000;
      const span = Math.ceil((range.to - range.from) / step);
      if (Number.isFinite(span) && span > 0 && bars.length > 0 && barsKey !== null) {
        /*
         * Both halves are rounded to a coarse step so an ordinary pan does not
         * invalidate every study's memoised result on every frame — a drag
         * emits a range per frame, and a per-bar key would recompute
         * everything sixty times a second.
         */
        const fromMs = range.from * 1000;
        let first = bars.length - Math.max(200, Math.ceil(span / 200) * 200);
        for (let i = 0; i < bars.length; i++) {
          if (bars[i]!.openTime >= fromMs) { first = i; break; }
        }
        const anchored = Math.max(0, Math.floor(first / 200) * 200);
        /*
         * B-01: wide enough to reach the RIGHT edge from the rounded-DOWN
         * start. Sized from the span alone, a window starting up to 199 bars
         * early ended up to 199 bars short — the study line stopped part way
         * across a pane whose candles carried on to the edge.
         */
        const visibleBars = Math.max(200, Math.ceil((first - anchored + span) / 200) * 200);
        const firstOpenTime = bars[0]!.openTime;
        setViewport((current) => (
          current && current.viewport.visibleBars === visibleBars
            && current.viewport.firstVisibleIndex === anchored
            && current.datasetKey === barsKey && current.firstOpenTime === firstOpenTime
            ? current
            : { datasetKey: barsKey, firstOpenTime,
              viewport: { visibleBars, firstVisibleIndex: anchored } }));
      }
      /*
       * Snapped to the bar grid, so an identical set of visible bars produces
       * an identical range and nothing downstream recomputes. The chart's own
       * range is a continuous time, and a drag emits a slightly different one
       * sixty times a second.
       */
      const grid = resolutionMs(pane.interval);
      const fromMs = Math.floor((range.from * 1000) / grid) * grid;
      const toMs = Math.floor((range.to * 1000) / grid) * grid;
      if (Number.isFinite(fromMs) && Number.isFinite(toMs)) {
        setVisibleRange((current) => (
          current && current.fromMs === fromMs && current.toMs === toMs
            ? current : { fromMs, toMs }));
      }
      onVisibleRangeChange?.(paneId, range);
      onViewportChange?.(range);
    };
  }, [onVisibleRangeChange, onViewportChange, paneId, pane.interval]);


  /*
   * Both pattern engines are an explicit spot-provenance boundary: the route
   * accepts only allowlisted spot venues and validates `symbol` against
   * `/^[A-Z0-9]{3,30}$/` (`backend/src/api/routes/scanner.ts`). The pane holds
   * a canonical `instrument:v1:…` id, so handing it over verbatim failed that
   * gate on every symbol. `patternSource` is the reduction the boundary is
   * defined in terms of (`VENUE:PAIR`, or a bare Binance pair), and it answers
   * null for anything the engines cannot serve — perpetuals, stocks, FX, other
   * venues — so the overlay stays off rather than asking for the impossible.
   */
  // DATA-06 / R20-01: any compatible chart (`patternSource`), its venue and type carried with the bars.
  const patternTicker = useMemo(() => patternSource(pane.symbol), [pane.symbol]);
  const patternPair = patternTicker ? patternProvenance(patternTicker).symbol : null;
  const occurrenceThrough = occurrence?.through ?? occurrence?.at;
  const occurrenceBarsReady = useMemo(() => !occurrence || (holdingRequested
    && visibleCandles.some((bar) => bar.openTime === occurrence.at && bar.closeTime <= Date.now())
    && visibleCandles.some((bar) => bar.openTime === occurrenceThrough && bar.closeTime <= Date.now())),
  [occurrence, occurrenceThrough, holdingRequested, visibleCandles]);
  const patternAnalysis = usePatternAnalysis({
    enabled: !replayActive && props.candleOverlay?.enabled === true && holdingRequested
      && patternTicker !== null && (occurrence?.kind !== "candles" || occurrenceBarsReady),
    symbol: patternTicker ?? "", timeframe: pane.interval, candles: visibleCandles,
    direction: props.candleOverlay?.direction ?? "both",
    through: occurrence?.kind === "candles" ? occurrenceThrough : null,
  });
  const selectedPatternIds = useMemo(() => {
    const ids = props.candleOverlay?.selectedIds;
    return ids === null || ids === undefined ? null : new Set(ids);
  }, [props.candleOverlay?.selectedIds]);
  const classicalAnalysis = useClassicalAnalysis({
    enabled: !replayActive && props.classicalOverlay?.enabled === true && holdingRequested
      && patternTicker !== null && (occurrence?.kind !== "classical" || occurrenceBarsReady),
    symbol: patternTicker ?? "", timeframe: pane.interval, candles: visibleCandles,
    includeDeveloping: props.classicalOverlay?.includeDeveloping ?? false,
    // CH-04 review L2: Active asks the detector for exactly the awaiting set,
    // so its newest-100 cap can never drop an old awaiting pattern.
    status: chartStatusRequest(
      occurrence?.kind === "classical" ? "all" : props.classicalOverlay?.view ?? "active",
      props.classicalOverlay?.status ?? "all"),
    through: occurrence?.kind === "classical" ? occurrenceThrough : null,
  });
  const canLocateOccurrence = timeAnchoredVisualsTruthful(pane.chartType);
  const exactCandleAnalysis = useMemo(() => {
    if (occurrence?.kind !== "candles") return patternAnalysis.analysis;
    const analysis = patternAnalysis.analysis;
    if (!occurrenceBarsReady || !analysis || analysis.source.symbol !== patternPair
      || analysis.source.timeframe !== pane.interval || analysis.input_end_open_time !== occurrenceThrough) return null;
    return { ...analysis, patterns: analysis.patterns.filter((hit) =>
      hit.id === occurrence.patternId && hit.open_time === occurrence.at) };
  }, [occurrence, occurrenceBarsReady, patternAnalysis.analysis, patternPair, pane.interval, occurrenceThrough]);
  const exactClassicalAnalysis = useMemo(() => {
    if (occurrence?.kind !== "classical") return classicalAnalysis.analysis;
    const analysis = classicalAnalysis.analysis;
    if (!occurrenceBarsReady || !analysis || analysis.source.symbol !== patternPair
      || analysis.source.timeframe !== pane.interval || analysis.input_end_open_time !== occurrenceThrough) return null;
    return { ...analysis, patterns: analysis.patterns.filter((hit) => hit.id === occurrence.patternId
      && hit.occurrence_id === occurrence.occurrenceId
      && (hit.breakout?.open_time ?? hit.detected_open_time) === occurrence.at) };
  }, [occurrence, occurrenceBarsReady, classicalAnalysis.analysis, patternPair, pane.interval, occurrenceThrough]);
  const occurrenceResult = occurrence?.kind === "candles" ? exactCandleAnalysis : exactClassicalAnalysis;
  const occurrenceRequest = occurrence?.kind === "candles" ? patternAnalysis : classicalAnalysis;
  const occurrenceFound = !!occurrenceResult?.patterns.length;
  const locatedOccurrence = useRef<PatternOccurrenceTarget | null>(null);
  const plotBoxRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  /*
   * R24 C: the top-right dock exists only for something asked for — a
   * Screener occurrence being located, or a pattern panel opened from its
   * legend row (or the Indicators dialog). Nothing is parked there by default.
   */
  const panelKindOn = patternPanel === "candle" ? !!props.candleOverlay?.enabled
    : patternPanel === "chart" ? !!props.classicalOverlay?.enabled : false;
  const dockOpen = active && (occurrence !== null && occurrence !== undefined || panelKindOn);
  const closePatternPanel = useCallback(() => setPatternPanel(null), []);
  const dockRightPx = useAxisInset(plotBoxRef, !replayActive && dockOpen);
  const dockTopPx = useDockClearance(plotBoxRef, dockRef, !replayActive && dockOpen, dockRightPx);
  const onLocateOccurrence = props.onLocateScannerOccurrence;
  useEffect(() => {
    if (!occurrence) { locatedOccurrence.current = null; return; }
    if (!canLocateOccurrence || !occurrenceFound || locatedOccurrence.current === occurrence) return;
    locatedOccurrence.current = occurrence;
    onLocateOccurrence?.(paneId, occurrence.at);
  }, [occurrence, occurrenceFound, canLocateOccurrence, paneId, onLocateOccurrence]);
  const occurrenceMessage = !occurrence ? null
    : !canLocateOccurrence ? "Use a time-based chart to see the selected Screener occurrence."
      : history.loading && !occurrenceBarsReady ? "Loading chart history for the selected Screener occurrence…"
        : !occurrenceBarsReady ? "The selected Screener occurrence is outside the loaded completed bars."
          : occurrenceRequest.error ? "Could not check the selected Screener occurrence. Pattern analysis is unavailable."
            : occurrenceRequest.loading || !occurrenceResult ? "Checking the selected Screener occurrence…"
              : !occurrenceFound ? "The selected Screener occurrence was not found in this chart’s analysis."
                : `Screener selection: ${findPattern(occurrence.kind, occurrence.patternId)?.name ?? occurrence.patternId} · ${
                  new Date(occurrence.at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const selectedClassicalIds = useMemo(() => {
    const ids = props.classicalOverlay?.selectedIds;
    return ids === null || ids === undefined ? null : new Set(ids);
  }, [props.classicalOverlay?.selectedIds]);

  /*
   * ── CH-04: what each pattern study SHOWS ───────────────────────────────
   *
   * The detectors' answers are untouched; this is the presentation of them.
   * Each kind is cut by its view (Recent / Active / All — see
   * `lib/patternPresentation`) and then by the per-pattern choices. A
   * Screener occurrence being located is shown whatever the view: the
   * analysis is already narrowed to exactly that occurrence, and hiding it
   * because it is old would make the link look broken.
   */
  const candleView = occurrence?.kind === "candles" ? "all" : props.candleOverlay?.view ?? "recent";
  const chartView = occurrence?.kind === "classical" ? "all" : props.classicalOverlay?.view ?? "active";
  const candlesInView = useMemo(() => {
    if (replayActive || !props.candleOverlay?.enabled) return [];
    return candlePatternsInView(
      placePatterns(exactCandleAnalysis, visibleCandles), candleView,
      recentFloorTime(visibleCandles, exactCandleAnalysis?.input_end_open_time));
  }, [replayActive, props.candleOverlay?.enabled, exactCandleAnalysis, visibleCandles, candleView]);
  const candlesShown = useMemo(() => (selectedPatternIds
    ? candlesInView.filter((item) => selectedPatternIds.has(item.pattern.id)) : candlesInView),
  [candlesInView, selectedPatternIds]);
  const chartPatternsViewed = useMemo(() => {
    if (replayActive || !props.classicalOverlay?.enabled || !exactClassicalAnalysis) return [];
    return chartPatternsInView(exactClassicalAnalysis.patterns, chartView,
      recentFloorTime(visibleCandles, exactClassicalAnalysis.input_end_open_time));
  }, [replayActive, props.classicalOverlay?.enabled, exactClassicalAnalysis, chartView, visibleCandles]);
  const shownClassicalAnalysis = useMemo(() => (exactClassicalAnalysis ? {
    ...exactClassicalAnalysis,
    patterns: selectedClassicalIds
      ? chartPatternsViewed.filter((item) => selectedClassicalIds.has(item.id)) : chartPatternsViewed,
  } : null), [exactClassicalAnalysis, chartPatternsViewed, selectedClassicalIds]);
  /** Per-pattern counts in the view, BEFORE the per-pattern choice, for the controls. */
  const candleTallyInView = useMemo(() => tallyPatterns(candlesInView.map((item) => item.pattern)),
    [candlesInView]);
  const chartTallyInView = useMemo(() => tallyPatterns(chartPatternsViewed), [chartPatternsViewed]);

  /* R20-01: overlays the chart library refused on its last pass (see CandleChart). */
  const [overlayFailures, setOverlayFailures] = useState<OverlayFailure[]>([]);
  /* A new instrument or interval is a fresh attempt after a pane display error. */
  const paneErrorResetKey = [pane.symbol, pane.interval].join("|");
  const failedOwners = useMemo(
    () => [...new Set(overlayFailures.map((item) => item.owner))], [overlayFailures]);
  const classicalDrawingOverlays = useMemo(() => {
    if (replayActive || !props.classicalOverlay?.enabled) return [];
    return classicalOverlays(
      shownClassicalAnalysis, visibleCandles, null, props.classicalOverlay.showTargets,
    );
  }, [replayActive, props.classicalOverlay?.enabled, props.classicalOverlay?.showTargets,
    shownClassicalAnalysis, visibleCandles]);
  /*
   * One legend row per kind — `Candle patterns  Doji ×12 · …` and
   * `Chart patterns  Double Top ×1 · …` — instead of a truncated row for
   * every boundary, anchor path and target of every chart pattern.
   */
  /*
   * R24 C: one legend row per ENABLED kind — its title and its verbs (eye,
   * settings, remove), like any study. No counts, no "none in view", no
   * scanning/unavailable text on the plot: that state is the details panel's.
   * A hidden kind draws nothing and its row is the dimmed hidden-study row.
   */
  const candleDrawn = !replayActive && !!props.candleOverlay?.enabled && !patternHidden.has("candle");
  const chartDrawn = !replayActive && !!props.classicalOverlay?.enabled && !patternHidden.has("chart");
  const patternLegend = useMemo(() => [
    ...(candleDrawn ? patternLegendOverlays("candle") : []),
    ...(chartDrawn ? patternLegendOverlays("chart", classicalDrawingOverlays) : []),
  ], [candleDrawn, chartDrawn, classicalDrawingOverlays]);
  const overlays = useMemo(
    () => (patternLegend.length > 0 ? [...baseOverlays, ...patternLegend] : baseOverlays),
    [baseOverlays, patternLegend]);

  /*
   * Fired-alert marks.
   *
   * Only what the runner recorded. Nothing is derived by re-evaluating a
   * condition against history — that produces marks where an alert WOULD have
   * fired, which is a different and much weaker claim than "this fired", and
   * it puts fabricated history on a chart read to decide what happened.
   *
   * Off during a Replay: a Replay is a reconstruction, and marking a live
   * delivery on a simulated bar would say the two are the same kind of thing.
   */
  const alertEvents = useAlertEvents(pane.symbol, pane.interval, !replayActive);
  const firedMarkers = useMemo(() => {
    if (replayActive || !props.maAlerts || pane.chartSettings?.showAlerts === false) return NO_FIRED;
    return alertEventMarkers(placeAlertEvents(
      alertEvents, props.maAlerts, pane.symbol, pane.interval, visibleCandles));
  }, [replayActive, alertEvents, props.maAlerts, pane.symbol, pane.interval, pane.chartSettings?.showAlerts, visibleCandles]);

  /*
   * Candlestick patterns — the Screener's, not a second opinion.
   *
   * This pane contains no pattern logic at all. There must be exactly one
   * implementation of "is this a hammer" and it already exists in the
   * Screener; a port here would agree on the day it was written and drift
   * after, and the failure mode is the worst kind — the Screener says a bar is
   * a Bullish Engulfing, the chart does not mark it, and the user has to
   * decide which of their own tools to believe.
   */
  /*
   * CH-04: scale-aware. Markers that would overlap at the pane's measured bar
   * spacing are drawn as one counted marker (per kind, per side), and a name
   * is printed only where it has room and does not reach the header band.
   * Zooming in splits the groups and brings the names back.
   */
  const barSpacing = useMemo(() => measuredBarSpacing(
    Math.max(1, size.width - PRICE_AXIS_ALLOWANCE_PX), visibleCandles, visibleRange),
  [size.width, visibleCandles, visibleRange]);
  const marginTop = (pane.chartSettings?.marginTopPct ?? 10) / 100;
  const marginBottom = (pane.chartSettings?.marginBottomPct ?? 8) / 100;
  /* Review L9: keyed on the visible high/low, so a pan that does not change
     them does not rebuild the markers. */
  const visibleExtent = useMemo(() => {
    let high = -Infinity;
    let low = Infinity;
    for (const bar of visibleCandles) {
      if (visibleRange && (bar.openTime < visibleRange.fromMs || bar.openTime > visibleRange.toMs)) continue;
      if (bar.high > high) high = bar.high;
      if (bar.low < low) low = bar.low;
    }
    return { high, low };
  }, [visibleCandles, visibleRange]);
  const visibleHigh = visibleExtent.high;
  const visibleLow = visibleExtent.low;
  const labelAllowed = useMemo(() => {
    // An estimate (review L8): the pane box includes any indicator sub-panes,
    // and the scale is taken as linear auto-scale. Names only; a group's count
    // is always kept.
    const plotHeight = size.height - TIME_AXIS_ALLOWANCE_PX;
    return (mark: PatternMark, position: ChartMarker["position"]): boolean => {
      if (position !== "aboveBar") return true;
      const bar = visibleCandles[mark.index];
      return !bar || labelClearsHeader({
        high: bar.high, visibleHigh, visibleLow, plotHeight, marginTop, marginBottom,
      });
    };
  }, [visibleCandles, visibleHigh, visibleLow, size.height, marginTop, marginBottom]);
  const patternMarks = useMemo(() => {
    const marks: PatternMark[] = (patternHidden.has("candle") ? [] : candlesShown).map((item) => ({
      kind: "candle", index: item.index, name: item.pattern.name, marker: patternMarker(item),
    }));
    if (!patternHidden.has("chart") && shownClassicalAnalysis && shownClassicalAnalysis.patterns.length > 0) {
      const indexOf = new Map(visibleCandles.map((bar, index) => [bar.openTime, index]));
      const markers = classicalMarkers(shownClassicalAnalysis, null);
      shownClassicalAnalysis.patterns.forEach((pattern, i) => {
        const index = indexOf.get(chartPatternEventTime(pattern));
        if (index !== undefined && markers[i]) {
          marks.push({ kind: "chart", index, name: pattern.name, marker: markers[i]! });
        }
      });
    }
    if (marks.length === 0) return NO_FIRED;
    // R25: the plot's right edge in the marks' own coordinates (index × spacing).
    let lastVisible = visibleCandles.length - 1;
    if (visibleRange) {
      while (lastVisible > 0 && visibleCandles[lastVisible]!.openTime > visibleRange.toMs) lastVisible -= 1;
    }
    return groupPatternMarks(marks, barSpacing, labelAllowed, (lastVisible + 1) * barSpacing);
  }, [candlesShown, shownClassicalAnalysis, visibleCandles, visibleRange, barSpacing, labelAllowed, patternHidden]);

  /*
   * Everything drawn ON a bar, in one list.
   *
   * A Pine study's own markers, whatever the workspace scoped to this pane,
   * then the two annotations this pane computes for itself. Built from
   * `markers` rather than from `props.markers`, because dropping the Pine
   * half here would silently un-draw every marker a script plots.
   */
  const paneMarkers = useMemo(
    () => (firedMarkers.length > 0 || patternMarks.length > 0
      ? [...markers, ...firedMarkers, ...patternMarks]
      : markers),
    [markers, firedMarkers, patternMarks]);

  /*
   * A legend shows less as the pane gets smaller, and stops entirely at tiny.
   *
   * `showIdentityDetail` is the old `showIntervals` under an honest name: it no
   * longer gates a strip of six buttons, because there is no strip — it gates
   * the price and the loading note, which are the parts of the legend a
   * hundred-pixel-tall pane in a 4×4 has no room for. The symbol and the
   * timeframe are never dropped: they are what a pane IS.
   */
  const showIdentityDetail = density === "large" || density === "medium";
  const showReadout = density !== "tiny";

  /* priceLines={props.priceLines} — projected by CandleChart when hidden in Chart Settings. */
  return (
    <div
      ref={rootRef}
      data-pane-id={pane.id}
      data-active={active ? "true" : "false"}
      onFocusCapture={() => props.onActivate(pane.id)}
      onPointerDownCapture={() => props.onActivate(pane.id)}
      /*
        `flex-1` is load-bearing, not decoration.

        The workspace hands every pane a grid cell that is itself a flex row
        (`ChartWorkspace`). A flex item defaults to `flex: 0 1 auto`, so without
        this the pane took its width from its CONTENT — a ~128px sliver of
        unreadable candles at the far left of a 1044px cell, identical at 1024,
        1440, 1920 and 2560, and identical again at 2, 4, 8 and 16 panes. The
        collapse also hid every control that only renders once the pane is wide
        enough: the synthetic-transform banner, the range shortcuts, the scale
        controls, the UTC clock and the history-depth readout.

        No automated test caught it because none of them measure rendered
        width. `tests/chartWorkspace.test.ts` now asserts this pairing so the
        class cannot be dropped again.
      */
      /*
        The focus frame is only drawn when there is something to distinguish.

        With one pane on screen, "which pane is focused" has one answer and
        does not need asking, and the accent border was drawing a permanent
        blue rectangle around the whole chart — the single largest piece of
        chrome on the workspace, saying nothing. TradingView frames nothing at
        one chart either. From two panes up the frame is exactly as it was: it
        is the thing that says where an order ticket points.
      */
      className={`group/pane relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface ${
        multiPane
          // accent-is-meaning: a pane is a container, not a control — there is
          // no chip to give it, and which pane the toolbar acts on is a
          // high-stakes fact the reference also marks in colour.
          ? `rounded-sm border transition-colors ${active ? "border-accent/70" : "border-border"}`
          : ""
      }`}
    >
      <PaneTabTitle {...tabTitleProps} channel={livePrice} />
      {/*
        The focused pane is named as well as tinted. A border colour alone is
        exactly the kind of state that disappears for a user who cannot see it,
        and this one decides where an order ticket points.
      */}
      <span className="sr-only">
        {displaySymbol(pane.symbol)} {pane.interval}{multiPane && active ? " — focused pane" : ""}
      </span>
      {/*
        ── A degraded feed and a broken one are not the same event ────────────
        Both used to be one full-width red band above the chart, captioned with
        the provider's raw exception. A stream that has fallen back to polling
        is the chart still WORKING, on a slower path; painting it the same red
        as "this chart has no data" teaches a trader to ignore both, and taking
        a permanent row of height for it moves every candle down.

        A hard error keeps the band, because a chart you cannot trust should
        cost a row. The degraded case is a chip floating over the plot, which
        is where TradingView puts a transient chart notice.
      */}
      {history.error && history.errorLevel !== "notice" && (
        /*
          R25: `flex-wrap`, and the sentence takes a 12rem basis. In a grid
          pane (260px in a 4×4) the two actions kept their width and the
          sentence was squeezed to one word per line, filling the pane; now
          it keeps its own line and the actions wrap beneath it.
        */
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 border-b border-down/30 bg-down/10 px-2 py-1 text-[11px] text-down">
          <div title={history.errorDetail ?? undefined} className="flex min-w-0 flex-[1_1_12rem] items-center gap-1.5">
            <span>{history.error}</span>
            {history.errorDetail && <span aria-hidden="true" className="opacity-60">&#9432;</span>}
          </div>
          {/*
            R22-01: a failed load can be retried where it is reported. The
            R20-01 note above promised "the failure and its Try again"; only
            the way to another symbol existed, so a transient provider error
            left a blank plot until the page was reloaded.
          */}
          <button type="button" data-chart-failure-action="retry"
            onClick={history.reload}
            className="shrink-0 rounded px-1 font-medium text-ink underline underline-offset-2 hover:bg-state-hover">
            Try again
          </button>
          {/*
            JOURNEYS-A: a chart with no data says what to do next. A new
            account opens on a Binance pair; where Binance refuses this
            location the band was the whole page, and the way out (the symbol
            button, top left) was not connected to it.
          */}
          <button type="button" data-chart-failure-action="change-symbol"
            onClick={() => props.onOpenSymbolSearch(pane.id)}
            className="shrink-0 rounded px-1 font-medium text-ink underline underline-offset-2 hover:bg-state-hover">
            Choose another symbol
          </button>
        </div>
      )}

      <div ref={plotBoxRef} className="relative min-h-0 flex-1">
        {/*
          LIVE-01: a server-relayed feed's (stocks/ETFs, FX) own state, in the
          same top-right chip slot as the notice below. Plain streaming is not
          rendered (the FE-09 rule); every state where the price on screen is
          not current is, with the feed and last update in the tooltip.
        */}
        {history.liveStatus && relayBadgeShown(history.liveStatus)
          && !(history.error && history.errorLevel === "notice") && ((status) => {
          const words = describeRelayStatus(status);
          // R25 (P-12): in a small grid pane a plain "Market closed" chip sat
          // on the price scale's top labels; the legend's status dot already
          // says closed (its tooltip names it). Warnings and errors stay.
          if (multiPane && words.tone === "closed" && (density === "small" || density === "tiny")) return null;
          return (
            <div
              role="status"
              title={words.detail}
              data-pane-top-chip=""
              className={`pointer-events-auto absolute bottom-2 right-2 z-20 flex max-w-[calc(100%-1rem)] items-center
                gap-1.5 rounded border px-1.5 py-0.5 text-[11px] backdrop-blur-sm sm:bottom-auto sm:top-2 ${
                words.tone === "error" ? "border-down/30 bg-down/10 text-down"
                  : words.tone === "closed" ? "border-border bg-surface/90 text-ink-muted"
                    : "border-warn/40 bg-warn/15 text-warn"}`}
            >
              <span className="truncate">{words.label}</span>
            </div>
          );
        })(history.liveStatus)}
        {history.error && history.errorLevel === "notice" && (
          <div
            role="status"
            title={history.errorDetail
              ? `${history.error} ${history.errorDetail}`
              : history.error}
            /*
              ── TVP8 round two: a chip, not a banner ────────────────────────
              
              This was a centred pill across the top of the plot carrying the
              whole sentence, and it is NOT transient: whenever streaming is
              unavailable it stays for the session. A permanent banner over the
              price action is not what the reference does — it keeps feed state
              as a small marker beside the symbol and puts the sentence in the
              tooltip.
              
              So: top-right, out of the price action and out of the legend's
              column, two words and a dot. The sentence is the `title`, which
              is where it was already carrying its detail.
              
              Bottom-right below `sm`, for the reason the old comment gave: the
              legend is permanent and this is not, so this is the one that
              moves out of its way.
            */
            data-pane-top-chip=""
            className="pointer-events-auto absolute bottom-2 right-2 z-20 flex items-center gap-1.5
              rounded border border-warn/40 bg-warn/15 px-1.5 py-0.5 text-[11px] text-warn
              backdrop-blur-sm sm:bottom-auto sm:top-2"
          >
            <span aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full bg-warn" />
            <span>Delayed</span>
          </div>
        )}
        {overlayFailures.length > 0 && (
          /*
            R20-01: what the chart left out, named by its owner. The rest of
            the chart is drawn; a pattern family can be switched off here.
          */
          <div className="absolute bottom-10 left-2 z-20 w-80 max-w-[calc(100%-1rem)]">
            <Notice tone="warn" role="alert">
              <span className="block">
                {failedOwners.join(", ")}: {overlayFailures.length === 1 ? "one line" : `${overlayFailures.length} lines`} could
                not be drawn and {overlayFailures.length === 1 ? "was" : "were"} left out. The rest of the chart is shown.
              </span>
              {props.classicalOverlay?.enabled && overlayFailures.some((item) => item.id.startsWith("classical:")) && (
                <button type="button" onClick={() => props.classicalOverlay?.setEnabled(false)}
                  className="tvc-control mt-1 rounded border border-border px-2 py-0.5 text-xs text-ink">
                  Turn off chart patterns
                </button>
              )}
              <details className="mt-1 text-xs">
                <summary className="cursor-pointer">Details</summary>
                <span className="block whitespace-pre-wrap break-words">
                  {overlayFailures.map((item) => `${item.owner}: ${item.message}`).join("\n")}
                </span>
              </details>
            </Notice>
          </div>
        )}
        {!replayActive && dockOpen && (
          /*
            R20-10: the dock starts below whatever it would cover — the legend's
            OHLC readout, the relay chip — measured by `useDockClearance`; it is
            never shrunk or dropped to make room.
          */
          <div ref={dockRef} data-pattern-dock=""
            style={{ top: dockTopPx, right: dockRightPx, maxHeight: `calc(100% - ${dockTopPx + 8}px)`,
              maxWidth: `calc(100% - ${dockRightPx + 8}px)` }}
            className="absolute z-20 flex flex-col items-end gap-2 overflow-y-auto">
            {occurrenceMessage && (
              <div className="w-72 max-w-full">
                <Notice role="status" onDismiss={props.onDismissScannerOccurrence}>{occurrenceMessage}</Notice>
              </div>
            )}
            {props.candleOverlay?.enabled && patternPanel === "candle" && (
              <>
                <PatternOverlayControls overlay={props.candleOverlay} onClose={closePatternPanel}
                  result={occurrence?.kind === "candles"
                    ? { ...patternAnalysis, analysis: exactCandleAnalysis } : patternAnalysis}
                  tally={candleTallyInView} shown={candlesShown.length}
                  symbol={pane.symbol} timeframe={pane.interval} />
                <span className="sr-only" role="status" aria-live="polite">
                  {overlayNotice(patternAnalysis.analysis, patternAnalysis.loading,
                    patternAnalysis.error, pane.symbol)}
                </span>
              </>
            )}
            {props.classicalOverlay?.enabled && patternPanel === "chart" && (
              <>
                <ClassicalPatternControls overlay={props.classicalOverlay} onClose={closePatternPanel}
                  result={occurrence?.kind === "classical"
                    ? { ...classicalAnalysis, analysis: exactClassicalAnalysis } : classicalAnalysis}
                  tally={chartTallyInView} shown={shownClassicalAnalysis?.patterns.length ?? 0}
                  symbol={pane.symbol} timeframe={pane.interval} />
                <span className="sr-only" role="status" aria-live="polite">
                  {classicalNotice(classicalAnalysis.analysis, classicalAnalysis.loading,
                    classicalAnalysis.error, pane.symbol)}
                </span>
              </>
            )}
          </div>
        )}
        {history.loading && !holdingRequested && history.candles.length > 0 && (
          // The previous instrument's bars are still drawn underneath; say so
          // rather than let them pass for the new one for a few seconds.
          <div
            role="status"
            aria-live="polite"
            /*
              Not the top-left corner: that corner is the permanent legend's,
              and a notice laid over it hides the symbol, the venue and the
              OHLC the reader came for. R24b: not the foot either — that band
              is the range row's (`1D 5D … All`, see W2D-04 below), and a
              range press that switches the interval raised this notice right
              over the buttons just pressed. Centred, as the reference shows
              its loading state.
            */
            className="pointer-events-none absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-sm border border-border bg-surface/90 px-2 text-[11px] leading-[18px] text-ink-muted"
          >
            {heldForeign
              ? <>Loading {displayTicker(pane.symbol)} {pane.interval}…</>
              : <>Loading {displayTicker(pane.symbol)} {pane.interval}… showing {displayTicker(history.dataset.symbol)} {history.dataset.interval} until it arrives</>}
          </div>
        )}
        {/*
          W2D-04: a comparison's gap notice is NOT drawn here.

          It was a `role="status"` box at `bottom-2 left-2` of this plot — the
          band the range row (`1D 5D 1M … All`) occupies — so any comparison
          with a missing bar covered the shortcuts for as long as it stayed
          applied. It is said on the comparison's own legend row instead
          (`ChartOverlay.instanceNote`, set by `compareOverlays`): an info
          glyph whose tooltip and accessible name are the sentence.
        */}
        {emptyWindow && (
          <div role="status" data-chart-empty-window=""
            className="absolute left-1/2 top-1/2 z-10 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2
              rounded-sm border border-border bg-surface/90 px-2 py-1 text-[11px] text-ink-muted">
            <span>No {displayTicker(pane.symbol)} {pane.interval} bars were returned for this window.</span>
            <button type="button" data-chart-failure-action="retry" onClick={history.reload}
              className="shrink-0 rounded px-1 font-medium text-ink underline underline-offset-2 hover:bg-state-hover">
              Try again
            </button>
          </div>
        )}
        {history.loading && history.candles.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-ink-faint">
            Loading {displayTicker(pane.symbol)} {pane.interval}…
          </div>
        ) : (
          <>
          <PaneErrorBoundary
            resetKey={paneErrorResetKey}
            onDisablePatterns={props.candleOverlay?.enabled || props.classicalOverlay?.enabled
              ? () => { props.candleOverlay?.setEnabled(false); props.classicalOverlay?.setEnabled(false); }
              : undefined}>
          <CandleChart
            onOverlayFailures={setOverlayFailures}
            symbol={pane.symbol}
            interval={pane.interval}
            /* So the chart knows its shorter array is a Replay horizon. */
            replayAnchorTime={replay?.horizonCloseTime ?? null}
            /*
              And so it can frame itself when a comparison lands or leaves.
              Named by identity and by arrival: a comparison whose second
              instrument has not come back yet must not be framed, because
              framing a pane that holds two points is what collapsed the window
              in the first place. A restored comparison is not an arrival —
              see `compareFitKey` above.
            */
            compareFitKey={compareFitKey}
            savedViewport={pane.viewport ?? null}
            onViewportSettled={props.onViewportSettled
              ? (viewport) => props.onViewportSettled?.(paneId, viewport) : undefined}
            studyLayout={pane.studyLayout ?? null}
            onStudyLayoutChange={props.onStudyLayoutChange
              ? (layout) => props.onStudyLayoutChange?.(paneId, layout) : undefined}
            /*
              The pane's identity and its own controls, handed to the chart as a
              slot rather than drawn beside it.

              `CandleChart` stacks its overlays in ONE column at the plot's
              top-left and says in a comment why: a second overlay pinned to the
              same offset gets painted straight through the OHLC readout. This
              legend was that second overlay for one commit, and "SOLUSDT 15m"
              landed on top of "SOLUSDT · 15m O … H … L …". Passing it in puts
              it first in that column, and takes the symbol and the interval out
              of the row below, so they are named once.
            */
            identity={<>
              <PaneLegend
                paneId={paneId}
                symbol={pane.symbol}
                interval={shownInterval}
                pendingInterval={history.loading ? pendingInterval : null}
                missingBars={gapSlots}
                equityAdjustment={paneEquityAdjustment(pane)}
                onEquityAdjustment={props.onEquityAdjustment}
                drawingSeriesMismatch={drawingMismatch}
                lastClose={showReadout && last ? last.close : null}
                stale={history.stale}
                ohlcVisible={pane.chartSettings?.showStatusLine !== false && pane.chartSettings?.statusOhlc !== false}
                loading={density === "large" && history.loading}
                bars={visibleCandles.length}
                historyFrom={visibleCandles[0]?.openTime ?? null}
                compare={compare}
                dense={!showIdentityDetail}
                /* R6 SL-2: the Status-line tab's `Title` dropdown. */
                titleForm={pane.chartSettings?.statusTitle === "symbol" || pane.chartSettings?.statusTitle === "description"
                  ? pane.chartSettings.statusTitle : "ticker"}
                formatPrice={instrumentDigits !== null ? (price: number) => fmtPriceAt(price, instrumentDigits) : undefined}
                /* B-17: `Title` off hides the title, never the comparison chip. */
                titleVisible={(pane.chartSettings ?? userDefaultChartSettings()).statusSymbol !== false}
                onOpenSymbolSearch={props.onOpenSymbolSearch}
                onInterval={props.onInterval}
                onOpenCompareSettings={() => setCompareSettingsOpen(true)}
                onOpenSeriesMenu={props.onChartContextMenu
                  ? (at) => props.onChartContextMenu?.(paneId, {
                    ...at, drawingId: null, region: "series",
                    price: visibleCandles[visibleCandles.length - 1]?.close ?? null,
                  }) : undefined}
                resolutions={props.resolutions}
                canMaximize={props.canMaximize}
                canClose={props.canClose}
                maximized={props.maximized}
                onToggleMaximize={props.onToggleMaximize}
                onClose={props.onClose}
              />
              {props.strategyLabel && !replayActive && (() => {
                /*
                 * R25 re-review: sized to its content within the row (not a fixed 220 px), the hidden-study note its own chip.
                 * R26: says what the marks ARE (a backtest, not executions) and carries the eye that takes them off this
                 * pane — saved with the layout as the pane's "Strategy trade marks" chart setting.
                 */
                const marksShown = pane.chartSettings?.showExecutionMarks !== false;
                return (
                  <span className="pointer-events-none hidden min-w-0 max-w-[40%] shrink items-center gap-1 sm:inline-flex" data-tester-legend=""
                    data-marks-shown={marksShown ? "true" : "false"}
                    title={`Backtest trade marks on this chart: the Strategy Tester's run of ${props.strategyLabel}. Not executions — nothing was traded.${indicators.trades && indicators.trades.length > 0
                      ? " A strategy study on this chart has its own trade marks; they are hidden while the tester's run is drawn." : ""}`}>
                    <span className={`inline-flex min-w-0 items-center gap-1 rounded border border-border px-1.5 text-[11px] ${marksShown ? "text-ink-muted" : "text-ink-faint"}`}>
                      <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0"><path d="M5 1l3 4H2zM5 9L2 5h6z" fill="currentColor" /></svg>
                      <span className={`truncate ${marksShown ? "" : "line-through"}`}>Tester: {props.strategyLabel} · backtest</span>
                      {props.onToggleTesterMarks && (
                        <button type="button" className="pointer-events-auto -mr-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded hover:text-ink"
                          aria-label={marksShown ? "Hide Strategy Tester trades on this chart" : "Show Strategy Tester trades on this chart"}
                          aria-pressed={!marksShown}
                          onClick={(event) => { event.stopPropagation(); props.onToggleTesterMarks?.(paneId); }}>
                          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
                            <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" />
                            {!marksShown && <path d="M2.5 13.5l11-11" />}
                          </svg>
                        </button>
                      )}
                    </span>
                    {marksShown && indicators.trades && indicators.trades.length > 0 && (
                      <span className="shrink-0 rounded border border-border px-1 text-[10px] text-ink-faint" data-study-marks-hidden="">study marks hidden</span>
                    )}
                  </span>
                );
              })()}
            </>}
            candles={visibleCandles}
            dataset={history.dataset}
            /* CH-03: the relay's DATA-06 state, else the session calendar, stops the countdown. */
            marketClosed={chartMarketClosed(history.liveStatus?.state, marketSession)}
            marketStatus={marketStatus}
            chartType={pane.chartType}
            /*
             * R25 re-review: while the Strategy Tester draws its run here, the chart marks the TESTER's
             * trades (named in the status-line chip), not a strategy study's — the study's own marks
             * replaced the tester's and looked like them. Without a tester run, a study's trades show as before.
             */
            /*
             * R26: the tester's trades are drawn ONLY under their named legend item. The fallback that drew
             * `props.strategyTrades` with no label put a stored run's arrows on a chart with nothing added to it.
             */
            trades={!replayActive && props.strategyLabel && props.strategyTrades.length > 0 ? props.strategyTrades
              : indicators.trades ?? NO_TRADES}
            tradeSpan={replayActive ? null : props.tradeSpan ?? null}
            marketTrades={tradesThroughHorizon(marketTrades.trades, replay?.horizonCloseTime ?? null)}
            marketTradesError={marketTrades.error}
            priceTick={priceTick}
            overlays={overlays}
            decorations={decorations}
            barColors={indicators.barColors}
            markers={paneMarkers}
            pineDrawings={paneDrawings}
            priceLines={props.priceLines}
            live={!replayActive && !isCanonicalInstrumentId(pane.symbol)}
            /* R6 C-2: the `Replay mode` watermark needs the fact itself, not
               `live`, which is also false for a canonical instrument. */
            replaying={replayActive}
            fill
            compact={density !== "large"}
            /* Theme-3 review #1: only a CELL of a multi-chart grid sheds the
               quote row and the rest; a single chart on a 390px phone or a
               768px tablet keeps them, whatever its width. */
            paneSize={multiPane ? density : "large"}
            rangeRowTarget={props.rangeRowTarget}
            onLiveBarBoundary={replayActive ? undefined : liveBarBoundary}
            onLiveTick={replayActive ? undefined : livePrice.publish}
            /* R24b: range buttons switch this pane's interval (and any panes
               interval-synced to it), as the reference's do. Not under Replay,
               whose interval is the session's. */
            onRangeInterval={replayActive ? undefined : (interval, bars) => {
              setRangeDepth(bars !== null && bars > pane.bars ? { interval, bars } : null);
              props.onInterval(paneId, interval);
            }}
            onPriceSelect={props.onPriceSelect}
            onBarSelect={props.onBarSelect}
            onAxisAlert={props.onAxisAlert}
            replayStrip={props.replayStrip}
            onAnnotationSelect={props.onAnnotationSelect}
            onCrosshairMove={emitCrosshair}
            crosshairTime={props.crosshairTime}
            crosshairSource={props.crosshairSource}
            onVisibleRangeChange={emitRange}
            visibleRange={props.visibleRange}
            followEdgeTime={props.followEdgeTime}
            drawingTool={props.drawingTool}
            onDrawingToolDone={props.onDrawingToolDone}
            drawings={drawingsAtReplayHorizon(replay, drawings, props.replayDrawings)}
            onDrawingsChange={replayActive ? props.onReplayDrawingsChange : updateDrawings}
            onDrawingSelection={
              props.onDrawingSelection
                ? (id) => props.onDrawingSelection?.(paneId, id) : undefined}
            onChartContextMenu={
              props.onChartContextMenu
                ? (event) => props.onChartContextMenu?.(paneId, event) : undefined}
            magnet={props.magnet}
            drawingsLocked={props.drawingsLocked}
            drawingsHidden={props.drawingsHidden}
            priceScale={props.priceScale}
            onPriceScaleChange={
              props.onPriceScaleChange
                ? (next) => props.onPriceScaleChange?.(paneId, next) : undefined}
            resetSignal={props.resetSignal}
            goTo={props.goTo}
            onGoToDate={props.onGoToDate}
            drawingStyleFocusSignal={props.drawingStyleFocusSignal}
            onDrawingSettings={props.onDrawingSettings}
            paneActive={props.active}
            /*
             * TVP8 round two: the pane's settings, or the user's DEFAULT.
             *
             * This passed `pane.chartSettings` raw, and `CandleChart` falls
             * back to `DEFAULT_CHART_SETTINGS` when it is undefined — so a
             * pane with nothing stored ignored "Save as default" entirely
             * while the settings dialog, which reads `paneChartSettings`,
             * showed the saved values. Dialog and chart disagreed about the
             * same pane.
             */
            chartSettings={pane.chartSettings ?? userDefaultChartSettings()}
            onIndicatorPaneAction={paneAction}
            onOpenObjectTree={props.onOpenObjectTree}
            canIndicatorAction={studyActionable}
            indicatorAlertFor={studyAlertFor}
            hiddenStudies={hiddenStudies}
            market={{ relayQuote: history.relayQuote, relayStatus: history.liveStatus,
              onTradeSide: props.onTradeSide, botMode: props.botMode ?? null }}
          />
          </PaneErrorBoundary>
          {/*
            The picker and the settings menu belong to the pane, not to the visible status line.
            Mounting them inside PaneLegend made the toolbar route disappear
            when Status line → Title was off.

            F-09 / contract §7c-ii: the toolbar's Compare ＋ ALWAYS opens the
            Compare dialog — it is the way to choose an instrument, and with a
            comparison already on, picking a row replaces it. It used to open
            the mode menu instead whenever a comparison existed, so ＋ meant
            two different things depending on state. Which comparison, over
            what window, and Remove are the menu on the legend's own `vs …`
            chip, which B-17 keeps on the chart whatever Title says.
          */}
          <CompareControl
            open={compareRequested}
            current={compare}
            baseTicker={displayTicker(pane.symbol)}
            onClose={() => props.onComparePaneId?.(null)}
            onApply={(next) => props.onCompareChange?.(paneId, next)}
          />
          <CompareSettings
            open={compareSettingsOpen}
            current={compare}
            baseTicker={displayTicker(pane.symbol)}
            /*
              The menu hangs from the chip that opened it. Found by accessible
              name because the chip belongs to the legend, and a name is what
              it already promises to keep.
            */
            anchor={() =>
              rootRef.current?.querySelector<HTMLElement>('button[aria-label^="Comparing with "]')
              ?? document.querySelector<HTMLElement>('button[aria-label="Compare with another instrument"]')}
            onClose={() => setCompareSettingsOpen(false)}
            onChangeSymbol={() => {
              setCompareSettingsOpen(false);
              props.onComparePaneId?.(paneId);
            }}
            onApply={(next) => props.onCompareChange?.(paneId, next)}
          />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Memoised, because a workspace of sixteen panes re-renders on every mirrored
 * crosshair move. `lib/paneSync` returns `null` to the pane that produced the
 * signal, so the originating pane's props are unchanged and it skips the
 * render entirely — only the panes that must actually redraw do.
 */
export const ChartPane = memo(ChartPaneImpl);
