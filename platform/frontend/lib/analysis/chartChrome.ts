/**
 * R25 (owner addendum §2): the ONE place that decides which chart chrome an
 * instrument view keeps.
 *
 * The chart page holds a single piece of state — which view of the focused
 * pane's instrument is on screen — and every piece of chart chrome reads its
 * visibility from `chartChrome(view)` instead of each surface deciding for
 * itself. In an analysis view (Technicals, Financials, Derivatives,
 * Seasonality, …) the chart-only controls are gone: timeframe, chart type,
 * indicators, compare, alerts, replay, undo/redo, layout, sync, fullscreen,
 * snapshot, the More strip, the manual-order button, the drawing rail, the
 * date-range bar, the lower dock (Positions, Strategy Tester, Pine) and the
 * phone's chart-tool bar. What
 * stays is the instrument (the symbol pill and its view switcher), the
 * account entry, the right rail, the view's own controls and Back to chart.
 *
 * Hidden chrome is COVERED and made inert, not unmounted or collapsed: the
 * panes underneath keep their exact size, so returning to the chart restores
 * the same listing, timeframe, drawings, indicators, layout and visible range
 * without a resize or reload.
 */
import type { InstrumentViewId } from "./workspace";

export interface ChartChrome {
  /** True while an analysis view covers the chart area. */
  analysis: boolean;
  /** "chart": every toolbar control. "instrument": the symbol pill + view switcher only. */
  toolbar: "chart" | "instrument";
  drawingRail: boolean;
  /** The pane date-range rows and the shared range row under the panes. */
  dateRangeBar: boolean;
  /** Positions & Orders, Strategy Tester, Pine Editor. */
  bottomDock: boolean;
  /** The chart's keyboard layer (drawing tools, timeframe typing, replay keys, …). */
  chartShortcuts: boolean;
  /** The phone's bottom bar (Draw, Watchlist, MAs, Studies, Automate, More) — chart tools. */
  phoneChartNav: boolean;
  /**
   * The right rail's entries this view keeps. In an analysis view: the
   * watchlist (choosing the instrument) and Technicals (which switches the
   * view in place) — never Indicators, Moving averages, Object tree,
   * Correlation, Automations or Manual order.
   */
  railPanels: "all" | readonly ("watchlist" | "technicals")[];
}

const CHART: ChartChrome = {
  analysis: false, toolbar: "chart", drawingRail: true, dateRangeBar: true, bottomDock: true, chartShortcuts: true, phoneChartNav: true,
  railPanels: "all",
};

const ANALYSIS: ChartChrome = {
  analysis: true, toolbar: "instrument", drawingRail: false, dateRangeBar: false, bottomDock: false, chartShortcuts: false, phoneChartNav: false,
  railPanels: ["watchlist", "technicals"],
};

export function chartChrome(view: InstrumentViewId | null | undefined): ChartChrome {
  return !view || view === "chart" ? CHART : ANALYSIS;
}

/**
 * True while an instrument-analysis view covers the chart. For the chart's
 * own WINDOW-level key listeners (drawing Delete/Backspace/Escape, ⌘S layout
 * save), which `inert` cannot stop and which live outside the page's
 * shortcut layer: each returns early when this is true, so a key pressed in
 * Technicals never edits the hidden chart (R25 review G1-1).
 */
export function analysisViewCovers(): boolean {
  return typeof document !== "undefined" && document.querySelector("[data-instrument-view-host]") !== null;
}
