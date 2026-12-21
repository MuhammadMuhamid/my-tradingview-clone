"use client";
/**
 * R20-03A — the strategy report, shared by the chart's Strategy Tester and the
 * Research run page (R24: one composition, `StrategyReportView`, for both).
 *
 * Every figure comes from `lib/strategyReport.ts` (the one derivation module)
 * over a STORED run: its trade rows, its stored equity curve and its headline
 * metrics. Opening, switching tabs or changing the chart never re-runs
 * anything; a run is shown as the historical record it is. The only fetch made
 * here is the buy-and-hold benchmark's candles, and only when asked for.
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { EquityCurve, curveValue, drawdownAmount, drawdownHasAmounts, type CurveMark, type CurveUnit, type EquityView } from "@/components/EquityCurve";
import { TradeInspectorLine, TradeWorkbench } from "@/components/report/TradeWorkbench";
import { InfoTip, Notice, Segmented } from "@/components/ui";
import { fmtNum, fmtPct, fmtPrice, signClass } from "@/lib/format";
import {
  LOW_SAMPLE_RUN, LOW_SAMPLE_WINDOW, drawdownText, profitFactorText, profitFactorTone, runSettings, tradeFigures, unitOf, winRateText,
} from "@/lib/backtestFigures";
import {
  annualizedReturnPct, breakevensAmongLosses, buyAndHold, declinePeriods, defaultPeriod, durationText, entriesOf,
  entryKeysOf, excursionAllowanceOf, excursionSummary, exposure, unreliableExcursionLegs, markedDrawdown, MIN_ANNUALIZE_DAYS,
  MAX_PERIOD_ROWS, openAtEnd, periodCount, periodic, PERIODS, pnlByExitReason, pnlBySide, realizedDrawdown, realizedSeries,
  reconcile, reportWindow, returnHistogram, headlineSummary, runCurrency, streakRuns, streaks, timeBuckets, tradeStats,
  type Benchmark, type DeclineSummary, type Exposure, type GroupRow, type MarkedDrawdown, type OpenAtEnd, type Period,
  type ReconcileCheck, type ReportEntry, type StreakRun,
  type SeriesPoint, type TimeBucket, type TradeStats,
} from "@/lib/strategyReport";
import type { Backtest, BacktestMetrics, Candle, SegmentWindow, Strategy, Trade } from "@/lib/types";

/** Everything the report derives from one stored run, computed once per run. */
export interface ReportModel {
  currency: string | null;
  entries: ReportEntry[];
  stats: TradeStats;
  realized: SeriesPoint[];
  realizedDrawdown: ReturnType<typeof realizedDrawdown>;
  marked: MarkedDrawdown | null;
  /** R22-06: a position open at the end that the curve marks but the run did not record (Pine). */
  openAtEnd: OpenAtEnd | null;
  checks: ReconcileCheck[];
  startMs: number;
  endMs: number;
  /** R23 D6: periods below a previous high, from the stored curve (null without one). */
  declines: DeclineSummary | null;
  /** R23 D6: time in the market and capital committed (null without trades). */
  exposure: Exposure | null;
  /** Review HIGH / recheck M: legs (trade numbers) whose stored excursions are impossible, and their entries. */
  unreliableLegs: Set<number>;
  unreliableEntries: Set<string>;
  /** Trades the run recorded, to tell "none" from "rows not loaded yet". */
  recordedTrades: number;
}

export function useReportModel(bt: Backtest | null, trades: readonly Trade[]): ReportModel | null {
  return useMemo(() => {
    if (!bt || !bt.metrics) return null;
    // What ran, not what was asked for (review M1); the requested dates stay a label.
    const { startMs, endMs } = reportWindow(bt);
    const entries = entriesOf(trades, Number.isFinite(bt.commissionPct) ? bt.commissionPct : null);
    const realized = realizedSeries(trades, startMs);
    return {
      currency: runCurrency(bt),
      entries,
      stats: tradeStats(entries),
      realized,
      realizedDrawdown: realizedDrawdown(realized, bt.initialCapital),
      marked: markedDrawdown(bt.equityCurve, bt.metrics.maxDrawdownPct),
      // Null until a run with closed trades has its rows (it needs the last exit).
      openAtEnd: openAtEnd({ ...bt, metrics: bt.metrics }, trades),
      // A run whose trades have not loaded (or that has none) is not reconciled against nothing.
      checks: trades.length > 0 ? reconcile({ ...bt, metrics: bt.metrics }, trades) : [],
      startMs,
      endMs,
      declines: declinePeriods(bt.equityCurve),
      exposure: exposure(trades, entries, bt.equityCurve, startMs, endMs),
      ...(() => {
        const legs = unreliableExcursionLegs(trades, excursionAllowanceOf(bt));
        return { unreliableLegs: legs, unreliableEntries: entryKeysOf(trades, legs) };
      })(),
      recordedTrades: bt.metrics.totalTrades,
    };
  }, [bt, trades]);
}

const money = (n: number | null | undefined, currency: string | null): string =>
  n === null || n === undefined || !Number.isFinite(n) ? "—" : `${fmtNum(n)}${currency ? ` ${currency}` : ""}`;
const day = (ms: number | null): string => (ms === null ? "—" : new Date(ms).toISOString().slice(0, 10));
/** R22-06: an exact zero (a run with no trades) is neither a gain nor a loss — drawn in ink, not green. */
const tone = (n: number | null | undefined): string => (n === 0 ? "text-ink" : signClass(n));

/**
 * The position a run still held at its end, as recorded. One strip for the
 * dock and the Research page (R23 D6: they printed different subsets).
 */
export function OpenPositionStrip({ bt, currency }: { bt: Backtest & { metrics: BacktestMetrics }; currency: string | null }) {
  const ot = bt.metrics.openTrade;
  if (!ot) return null;
  return (
    <div data-open-position className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-xs">
      <span className="rounded bg-warn/20 px-1.5 py-0.5 font-semibold text-warn">OPEN TRADE</span>
      <span className="text-ink-muted">Entry <span className="text-ink">{fmtPrice(ot.entryPrice)}</span></span>
      <span className="text-ink-muted">Last <span className="text-ink">{fmtPrice(ot.lastPrice)}</span></span>
      <span className="text-ink-muted">SL <span className="text-down">{ot.stop === null ? "—" : fmtPrice(ot.stop)}</span></span>
      <span className="text-ink-muted">TP <span className="text-up">{ot.target === null ? "—" : fmtPrice(ot.target)}</span></span>
      <span className="text-ink-muted">Unrealized{" "}
        <span className={signClass(ot.unrealizedPnlPct)}>
          {fmtPct(ot.unrealizedPnlPct)} ({fmtNum(ot.unrealizedPnl)}{currency ? ` ${currency}` : ""})
        </span>
      </span>
      {Number.isFinite(ot.barsHeld) && <span className="text-ink-faint">{fmtNum(ot.barsHeld, 0)} bars held</span>}
      <span className="text-ink-faint">not in the net P&L</span>
    </div>
  );
}

/**
 * R25: entries the engine could not take — skipped as unaffordable, or below
 * one whole unit, or a strategy that could take none — said at the top of the
 * report, not only in the Properties windows table: an all-skipped run read
 * as "Completed · no trades".
 */
export function ExecutionNotice({ bt }: { bt: Backtest }) {
  const x = bt.executionTruth;
  if (!x) return null;
  const n = (v: number): string => v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const lines: string[] = [];
  if (x.noEntryReason) lines.push(x.noEntryReason);
  else if (x.skippedEntries && x.skippedEntries.count > 0) {
    const s = x.skippedEntries;
    lines.push(`${s.count} ${s.count === 1 ? "entry was" : "entries were"} skipped: each would have spent ${n(s.cash)} while the account held ${n(s.equity)}. Lower the order size (or raise the capital) in the strategy settings.`);
  }
  if (x.belowOneUnit && x.belowOneUnit.count > 0) {
    const b = x.belowOneUnit;
    lines.push(`${b.count} ${b.count === 1 ? "entry was" : "entries were"} skipped: ${n(b.orderCash)} buys less than one ${b.unit} (one costs ${n(b.unitCost)} with fees).`);
  }
  if (lines.length === 0) return null;
  return <Notice tone="warn"><span data-execution-notice="">{lines.join(" ")}</span></Notice>;
}

/** Figures that do not add up are said on the report, not smoothed over. */
export function ReconcileNotice({ checks }: { checks: readonly ReconcileCheck[] }) {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length === 0) return null;
  return (
    <Notice tone="warn">
      <span data-reconcile-failed>
        These figures do not fully reconcile with the stored run: {failed.map((c) => `${c.label} — ${c.detail}`).join("; ")}.
      </span>
    </Notice>
  );
}

// ── R24: the report's building blocks ──────────────────────────────────────

/*
 * R24 (owner round 2: "why does it look like this"). The report is ONE
 * vertically scrolling page, composed as the reference's strategy report is:
 * a bordered curve card, four headline cards, "All metrics", then the
 * Performance analysis and Trades analysis sections, each a bordered card
 * with a filled segmented switch. Every figure still comes from
 * `lib/strategyReport.ts` / `lib/backtestFigures.ts` over the stored run;
 * this is layout and presentation only. The chart's dock and the Research
 * page render the same `StrategyReportView`.
 */

/** A bordered report card: the plot ground, a hairline border. */
function ReportCard({ children, className = "", ...rest }: { children: ReactNode; className?: string } & Record<`data-${string}`, string | undefined>) {
  return <div className={`relative rounded-md border border-border bg-plot ${className}`} {...rest}>{children}</div>;
}

/** A section heading with its one-line subtitle, as the reference titles its two analysis sections. */
function SectionTitle({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="space-y-0.5 pt-2">
      <h3 className="text-base font-semibold text-ink">{title}</h3>
      <p className="text-sm text-ink-muted">{subtitle}</p>
    </div>
  );
}

/**
 * A section's view switch: tab semantics (it swaps the panel below) on the
 * filled segmented track (`data-seg="filled"`, globals.css).
 */
function SegTabs<T extends string>({ label, tabs, value, onChange }: {
  label: string; tabs: readonly (readonly [T, string])[]; value: T; onChange: (v: T) => void;
}) {
  return (
    <div role="tablist" aria-label={label} data-seg="filled" className="inline-flex flex-wrap items-center gap-0.5 rounded-md p-0.5">
      {tabs.map(([id, text]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id} onClick={() => onChange(id)}
          className={`tvc-control inline-flex h-[28px] items-center whitespace-nowrap rounded px-2.5 text-sm ${
            value === id ? "font-medium text-ink" : "text-ink-muted hover:text-ink"}`}>
          {text}
        </button>
      ))}
    </div>
  );
}

/** A small "nothing to draw" state inside a card — never a giant empty chart. */
function EmptyNote({ children }: { children: ReactNode }) {
  return <p className="py-8 text-center text-sm text-ink-faint">{children}</p>;
}

// ── Curves ──────────────────────────────────────────────────────────────────

const VIEWS: readonly [EquityView, string][] = [["equity", "Equity"], ["realized", "Cumulative P&L"], ["drawdown", "Drawdown"]];

/** The legend's figure for the shown series: its last value, in the chosen unit. */
function lastCurveValue(view: EquityView, unit: CurveUnit, bt: Backtest, model: ReportModel, cur: string | null): { text: string; tone: string } | null {
  const curve = bt.equityCurve ?? [];
  if (view === "drawdown") {
    const last = curve.at(-1);
    if (!last) return null;
    const amt = unit === "money" && drawdownHasAmounts(curve) ? drawdownAmount(last) : null;
    if (amt !== null) return { text: amt > 0 ? `−${fmtNum(amt)}${cur ? ` ${cur}` : ""}` : `0${cur ? ` ${cur}` : ""}`, tone: amt > 0 ? "text-down" : "text-ink" };
    return { text: last.drawdownPct > 0 ? `−${fmtNum(last.drawdownPct)}%` : "0%", tone: last.drawdownPct > 0 ? "text-down" : "text-ink" };
  }
  const raw = view === "equity" ? curve.at(-1)?.equity : model.realized.at(-1)?.value ?? 0;
  if (raw === undefined) return null;
  const value = curveValue(view, unit, raw, bt.initialCapital);
  const delta = view === "equity" ? raw - bt.initialCapital : raw;
  const text = unit === "pct" ? fmtPct(value) : `${view === "realized" && value > 0 ? "+" : ""}${fmtNum(value)}${cur ? ` ${cur}` : ""}`;
  return { text, tone: tone(delta) };
}

const MARKS_ON_BY_DEFAULT = 400;

/** R25: zoom presets for the curve, offered only when shorter than the run. */
const ZOOMS: readonly (readonly [number, string])[] = [[30, "1M"], [91, "3M"], [182, "6M"], [365, "1Y"]];

/**
 * Equity / cumulative realized P&L / drawdown of one stored run in one
 * bordered card: the view switch top-left with the basis one "?" away, the
 * date range (All / 1Y / 6M / 3M / 1M — wheel and drag zoom and pan too), the
 * unit switch and expand top-right, a legend naming the series and its last
 * value, the drawdown band and the trades on the line (switchable), and buy
 * & hold fetched only when asked for.
 *
 * R25: `fill` makes the card take its container's height (the dock's
 * Overview), so the curve is the large graphic of the result.
 */
export function ReportCurves({ bt, model, split = null, plotHeight = 320, loadCandles, fill = false, marks = null, selected = null, onMarkClick, compact = false }: {
  /** R25 (phones): short labels, no expand, a two-line header. */
  compact?: boolean;
  bt: Backtest;
  model: ReportModel;
  split?: { inSample: SegmentWindow; outOfSample: SegmentWindow; holdout: SegmentWindow } | null;
  /** The plot's height; expand doubles it. Ignored with `fill`. */
  plotHeight?: number;
  /** The run's own candles over its window; offered as buy & hold when given. */
  loadCandles?: () => Promise<Candle[]>;
  fill?: boolean;
  /** R25: closed entries on the line (`curveMarks`), the selected one, and a click on one. */
  marks?: readonly CurveMark[] | null;
  selected?: string | null;
  onMarkClick?: (key: string) => void;
}) {
  const [view, setView] = useState<EquityView>("equity");
  /** R23 D6: money in the run's currency, or % of the initial capital. */
  const [unit, setUnit] = useState<CurveUnit>("money");
  const [expanded, setExpanded] = useState(false);
  const [underwater, setUnderwater] = useState(true);
  /* R25: past MARKS_ON_BY_DEFAULT entries the dots are off until asked for (a dense run reads as a smear); the selected trade is always drawn. */
  const [showMarks, setShowMarks] = useState(() => (marks?.length ?? 0) <= MARKS_ON_BY_DEFAULT);
  const [zoom, setZoom] = useState<{ days: number | null; nonce: number }>({ days: null, nonce: 0 });
  /** R25 review: after a wheel zoom or a drag no preset is pressed ("All" stayed pressed). */
  const [customRange, setCustomRange] = useState(false);
  const [bench, setBench] = useState<{ state: "off" | "loading" | "on" | "none" | "failed"; data: Benchmark | null }>({ state: "off", data: null });
  const cur = model.currency;
  const curve = bt.equityCurve ?? [];
  const spanDays = curve.length > 1 ? (curve[curve.length - 1]!.t - curve[0]!.t) / 86_400_000 : 0;
  const zooms = ZOOMS.filter(([d]) => d < spanDays * 0.9);

  const toggleBench = async (): Promise<void> => {
    if (!loadCandles) return;
    if (bench.state === "on") { setBench((b) => ({ ...b, state: "off" })); return; }
    if (bench.data) { setBench((b) => ({ ...b, state: "on" })); return; }
    setBench({ state: "loading", data: null });
    try {
      const data = buyAndHold(await loadCandles(), model.startMs, model.endMs, bt.initialCapital, bt.commissionPct);
      setBench({ state: data ? "on" : "none", data });
    } catch {
      setBench({ state: "failed", data: null });
    }
  };

  const m = model.marked;
  const inUnit = unit === "pct" ? "as % return on the initial capital" : `in ${cur ?? "the quote currency"}`;
  // Recheck LOW-5: said only when the stored curve demonstrably misses depth the run measured.
  const sampled = m && m.sampled ? ` The stored curve holds ${curve.length.toLocaleString()} points, not every bar; its deepest point is shallower than the headline drawdown, which was measured on every bar.` : "";
  const openEnd = model.openAtEnd ? ` It ends ${money(Math.abs(model.openAtEnd.unrealized), cur)} ${model.openAtEnd.unrealized >= 0 ? "above" : "below"} capital + closed net: a position still open at the last close.` : "";
  const note = view === "equity"
    ? `Marked equity ${inUnit}: capital + realized P&L + any open position at each bar's close.` + sampled + openEnd
    : view === "realized"
      ? `Cumulative realized P&L ${unit === "pct" ? "as % of the initial capital" : `in ${cur ?? "the quote currency"}`}: closed legs, net of costs, a step at each exit. Open positions are not included.`
      : m && m.sampled
        ? `Marked drawdown, % of the running peak at each bar's low. The stored curve is sampled: its deepest point is −${fmtNum(m.pct)}%; the headline −${fmtNum(m.headlinePct)}% was measured on every bar.`
        : "Marked drawdown, % of the running peak at each bar's low (open positions included).";
  /** What the reader must see without asking: the exceptions, not the definition. */
  const exception = view === "equity" ? (sampled + openEnd).trim() : view === "drawdown" && m && m.sampled ? note : "";
  const legend = lastCurveValue(view, unit, bt, model, cur);
  const name = VIEWS.find(([v]) => v === view)![1];
  const height = expanded ? Math.max(plotHeight * 2, 520) : plotHeight;
  const chip = (on: boolean) => `inline-flex items-center gap-1.5 rounded px-1 ${on ? "text-ink" : "text-ink-faint hover:text-ink"}`;
  const eye = (on: boolean) => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" />
      {!on && <path d="M2.5 13.5l11-11" />}
    </svg>
  );

  return (
    <ReportCard className={`p-3 ${fill ? "flex h-full min-h-0 flex-col gap-2" : "space-y-2"}`} data-report-curves="">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented filled label="Curve" value={view} onChange={setView}
          options={VIEWS.map(([value, label]) => ({ value, label: compact && value === "realized" ? "P&L" : label, title: label }))} />
        <InfoTip label="this curve">{note} The dashed line is the initial capital ({fmtNum(bt.initialCapital, 0)}{cur ? ` ${cur}` : ""}).</InfoTip>
        <div className="ml-auto flex items-center gap-1.5">
          {zooms.length > 0 && (
            <span role="group" aria-label="Date range" data-seg="filled" className="inline-flex items-center gap-0.5 rounded-md p-0.5" data-curve-zoom="">
              {[[null, "All"] as const, ...[...zooms].reverse()].map(([d, label]) => (
                <button key={label} type="button" aria-pressed={!customRange && zoom.days === d}
                  title={d === null ? "The whole run (wheel to zoom, drag to pan)" : `The run's last ${label}`}
                  onClick={() => { setCustomRange(false); setZoom((z) => ({ days: d, nonce: z.nonce + 1 })); }}
                  className={`tvc-control inline-flex h-[28px] items-center rounded px-2 text-xs ${!customRange && zoom.days === d ? "font-medium text-ink" : "text-ink-muted hover:text-ink"}`}>
                  {label}
                </button>
              ))}
            </span>
          )}
          {(view !== "drawdown" || drawdownHasAmounts(curve)) && (
            <Segmented filled label="Units" value={unit} onChange={setUnit}
              options={[
                { value: "money" as const, label: cur ?? "Amount", title: `Amounts in ${cur ?? "the quote currency"}` },
                { value: "pct" as const, label: "%", title: view === "drawdown" ? "As % of the running peak" : "As % of the initial capital" },
              ]} />
          )}
          {!fill && !compact && (
            <button type="button" aria-pressed={expanded} onClick={() => setExpanded((x) => !x)}
              aria-label={expanded ? "Shrink the curve" : "Expand the curve"} title={expanded ? "Shrink the curve" : "Expand the curve"}
              className="tvc-control flex h-[32px] w-[32px] items-center justify-center rounded-md border border-border text-ink-muted hover:text-ink">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                {expanded ? <path d="M6 2v4H2M10 14v-4h4" /> : <path d="M2 6V2h4M14 10v4h-4" />}
              </svg>
            </button>
          )}
        </div>
      </div>
      {/* The legend: the series and its last value, and the layers that can be switched. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs" data-curve-legend="">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={`h-2 w-2 rounded-full ${view === "drawdown" || legend?.tone === "text-down" ? "bg-down" : "bg-up"}`} />
          <span className="text-ink-muted">{name}</span>
          {legend && <span className={`tabular ${legend.tone}`}>{legend.text}</span>}
        </span>
        {view !== "drawdown" && (
          <button type="button" aria-pressed={underwater} onClick={() => setUnderwater((x) => !x)} className={chip(underwater)}
            title="The drawdown under the line: % below the running peak at each bar's low">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-down/60" />{compact ? "DD" : "Drawdown band"}
            {m && <span className="tabular text-ink-muted">−{fmtNum(m.headlinePct)}% max</span>}
            {eye(underwater)}
          </button>
        )}
        {marks && marks.length > 0 && view !== "drawdown" && (
          <button type="button" aria-pressed={showMarks} onClick={() => setShowMarks((x) => !x)} className={chip(showMarks)}
            title="Each closed entry on the line at its exit: green won, red lost. Click one to inspect it in the list of trades.">
            <span aria-hidden="true" className="h-2 w-2 rounded-full border border-ink-muted" />Trades
            <span className="tabular text-ink-muted">{marks.length}</span>
            {eye(showMarks)}
          </button>
        )}
        {loadCandles && view !== "drawdown" && (
          <button type="button" aria-pressed={bench.state === "on"} disabled={bench.state === "loading"}
            title="Compare with buying and holding the same market with the same capital and commission"
            onClick={() => void toggleBench()} className={chip(bench.state === "on")}>
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-ink-faint" />
            {bench.state === "loading" ? "Loading…" : "Buy & hold"}
            {bench.state === "on" && bench.data && <span className={`tabular ${signClass(bench.data.netPct)}`}>{fmtPct(bench.data.netPct)}</span>}
            {eye(bench.state === "on")}
          </button>
        )}
      </div>
      {curve.length > 0
        ? <div style={fill ? undefined : { height }} className={fill ? "min-h-[160px] flex-1" : undefined}>
            <EquityCurve points={curve} initialCapital={bt.initialCapital} view={view} split={split}
              realized={model.realized} benchmark={bench.state === "on" ? bench.data?.points ?? null : null}
              unit={unit} currency={cur} className="h-full" underwater={underwater} zoom={zoom} onUserRange={() => setCustomRange(true)} holdRange={customRange}
              marks={showMarks ? marks : selected && marks ? marks.filter((x) => x.key === selected) : null} selected={selected} {...(onMarkClick ? { onMarkClick } : {})} />
          </div>
        : <EmptyNote>No equity data</EmptyNote>}
      {/* The basis, in the DOM for every reader; its exceptions said out loud. */}
      <p className="sr-only" data-curve-basis={view}>{note}</p>
      {exception && <p className="px-1 text-xs text-ink-muted" data-curve-exception="">{exception}</p>}
      {bench.state === "on" && bench.data && (
        <p className="px-1 text-xs text-ink-muted" data-benchmark-note>
          Buy & hold: <span className={signClass(bench.data.netPct)}>{fmtPct(bench.data.netPct)}</span>{" "}
          ({money(bench.data.net, cur)}) — the same capital bought at the first bar&apos;s open ({day(bench.data.firstBarTime)})
          and sold at the last close ({day(bench.data.lastBarTime)}), paying {bt.commissionPct}% each way; no slippage or spread.
          {view === "drawdown" && " Drawn on the Equity and Cumulative P&L views."}
          {bench.data.partial && ` The candles start ${day(bench.data.firstBarTime)}, after the run's first bar, so it covers less of the window.`}
          {bench.data.partialEnd && ` The candles end ${day(bench.data.lastBarTime)}, before the run's last bar, so it covers less of the window.`}
        </p>
      )}
      {bench.state === "none" && <p className="px-1 text-xs text-ink-faint">No candles in this run&apos;s window to compare with.</p>}
      {bench.state === "failed" && <p className="px-1 text-xs text-warn">The candles for buy & hold could not be read.</p>}
    </ReportCard>
  );
}

/** R25: the run's closed entries as curve marks (key = the entry's first leg's trade number). */
export function curveMarks(model: ReportModel, trades: readonly Trade[]): CurveMark[] {
  const firstLeg = new Map<string, number>();
  for (const t of trades) {
    const k = `${t.direction}|${t.entryTime}`;
    const n = firstLeg.get(k);
    if (n === undefined || t.tradeNo < n) firstLeg.set(k, t.tradeNo);
  }
  return model.entries.map((e) => {
    const no = firstLeg.get(`${e.side}|${e.entryTime}`) ?? 0;
    return { key: String(no), t: e.exitTime, outcome: e.outcome, label: `#${no}` };
  });
}

// ── Headline strip ──────────────────────────────────────────────────────────

/**
 * R25: one cell of the headline strip — label, the figure large, one quiet
 * line under it (the basis or the exception). Cells share one bordered strip
 * divided by hairlines: the owner read four separate cards as "excessive
 * separation".
 */
/** R25: a short dock (a laptop's default height) drops the cells' quiet line — it stays the cell's tooltip — so the curve keeps its room. */
const DenseStrip = createContext(false);
function KeyCard({ label, children, sub, title }: {
  label: string; children: ReactNode; sub?: string | undefined; title?: string;
}) {
  const dense = useContext(DenseStrip);
  return (
    <div className={`min-w-0 px-3.5 ${dense ? "py-1.5" : "py-2"}`} data-metric-tile="" title={dense && sub ? sub : undefined}>
      <div className="truncate text-xs text-ink-muted" title={title}>{label}</div>
      <div className="mt-0.5 flex items-baseline gap-x-1.5 overflow-hidden whitespace-nowrap text-base font-semibold leading-6 tabular [&>span+span]:text-[13px]">{children}</div>
      {sub && !dense && <div className="truncate text-[11px] leading-4 text-ink-faint" title={sub}>{sub}</div>}
    </div>
  );
}

/**
 * The headline strip — net P&L, max drawdown, total trades, profitable
 * trades, profit factor, average trade — read from the run's stored metrics
 * and its rows through `headlineSummary` (one definition, reconciled in
 * tests/strategyHeadlineR25.test.ts); the basis of each one hover away and
 * its exceptions (an open position, breakevens, a small sample, an undefined
 * ratio) said in the cell.
 */
export function KeyMetricCards({ bt, model, trades, columns, dense = false }: {
  /** R25: the short dock's strip (no quiet line). */
  dense?: boolean;
  bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel | null; trades: readonly Trade[];
  /** R25: the dock measures its own width (a viewport breakpoint does not know the dock's). 5 leaves out Avg trade (Performance has it as Expectancy). */
  columns?: 2 | 3 | 5 | 6 | "scroll";
}) {
  const m = bt.metrics;
  const f = tradeFigures(m);
  const h = headlineSummary(bt, trades, Number.isFinite(bt.commissionPct) ? bt.commissionPct : null);
  const unit = unitOf(f.basis);
  const cur = model?.currency ?? null;
  const beRaw = trades.length > 0 && model ? breakevensAmongLosses(m, model.stats) : 0;
  const be = beRaw > 0 && f.basis === "entries" && beRaw <= f.losses ? beRaw : 0;
  const pfTone = profitFactorTone(f);
  const avgCls = h.avgTrade === null ? "text-ink-muted" : tone(h.avgTrade);
  return (
    <DenseStrip.Provider value={dense}>
    <section aria-label="Headline metrics" data-key-metrics="" data-columns={columns ?? "auto"}
      className={`grid gap-px overflow-hidden rounded-md border border-border bg-border [&>*]:bg-plot ${
        columns === "scroll" ? "!flex snap-x overflow-x-auto [&>*]:min-w-[172px] [&>*]:flex-1 [&>*]:snap-start" : columns === 6 ? "grid-cols-6" : columns === 5 ? "grid-cols-5" : columns === 3 ? "grid-cols-3" : columns === 2 ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3 xl:grid-cols-6"}`}>
      <KeyCard label="Net P&L"
        title={`Closed trades, net of commission, slippage and spread, over the initial capital (${fmtNum(bt.initialCapital, 0)}${cur ? ` ${cur}` : ""}). An open position is not included.`}
        sub={h.openPnl !== null ? `open position ${h.openPnl > 0 ? "+" : ""}${fmtNum(h.openPnl)}${cur ? ` ${cur}` : ""} not included` : `${cur ? `${cur} · ` : ""}on ${fmtNum(bt.initialCapital, 0)} capital`}>
        <span className={tone(h.net)}>{h.net > 0 ? "+" : ""}{fmtNum(h.net)}</span>
        <span className={`text-sm font-medium ${tone(h.netPct)}`}>{fmtPct(h.netPct)}</span>
      </KeyCard>
      <KeyCard label="Max drawdown"
        title="Marked equity (open positions at each bar's low), peak to trough, as a share of the peak — every bar, before the stored curve was sampled."
        sub={h.maxDrawdownPct > 0 ? `equity incl. open${cur && h.maxDrawdownAmount ? ` · ${cur}` : ""}` : "none"}>
        {h.maxDrawdownAmount !== null && h.maxDrawdownAmount > 0 && <span className="text-ink">{fmtNum(h.maxDrawdownAmount)}</span>}
        <span className={`${h.maxDrawdownAmount !== null && h.maxDrawdownAmount > 0 ? "text-sm font-medium " : ""}${h.maxDrawdownPct < 20 ? "text-ink" : "text-down"}`}>
          {drawdownText(h.maxDrawdownPct, (n) => fmtNum(n))}
        </span>
      </KeyCard>
      <KeyCard label="Total trades" title={`Closed ${unit}${f.basis === "entries" ? `; ${h.legs} exit legs (a partial take-profit closes one entry in several legs)` : ""}. An open position is not counted.`}
        sub={f.basis === "entries" ? `${unit} · ${h.legs} exit legs` : unit}>
        <span className="text-ink">{h.trades.toLocaleString()}</span>
      </KeyCard>
      <KeyCard label="Profitable trades"
        title={`Winning ${unit} over all closed ${unit}${be > 0 ? `; ${be} closed at exactly zero — neither won nor lost, counted in the denominator` : ""}.`}
        sub={f.count === 0 ? "no trades" : be > 0 ? `${f.wins}W / ${f.losses - be}L / ${be}BE ${unit}` : `${f.wins}W / ${f.losses}L ${unit}${f.count < LOW_SAMPLE_RUN ? " · low sample" : ""}`}>
        <span className="text-ink">{winRateText(f)}</span>
        {f.count > 0 && <span className="text-sm font-medium text-ink-muted">{f.wins}/{f.count}</span>}
      </KeyCard>
      <KeyCard label="Profit factor" title="Gross profit ÷ gross loss of the closed trades."
        sub={h.profitFactorWhyNot ?? (f.basis === "entries" ? "per entry" : "per leg")}>
        {/* R25 re-review: an undefined ratio is one honest dash with its reason, not "∞" beside "undefined". */}
        <span className={h.profitFactor === null ? "text-ink-muted" : pfTone === "up" ? "text-up" : pfTone === "down" ? "text-down" : "text-ink"}>{h.profitFactor === null ? "—" : profitFactorText(f)}</span>
      </KeyCard>
      {columns !== 5 && <KeyCard label="Avg trade" title={h.basis === "legs" ? "Mean net P&L per closed exit leg (the run recorded legs, not entries), and the run's mean return per leg." : "Mean net P&L per closed entry, and its mean net return on what the entry cost."}
        sub={h.avgTrade === null ? (model && model.recordedTrades > 0 ? "rows loading" : "no trades") : `per ${h.basis === "legs" ? "exit leg" : "entry"}, net${cur ? ` · ${cur}` : ""}`}>
        <span className={avgCls}>{h.avgTrade === null ? "—" : `${h.avgTrade > 0 ? "+" : ""}${fmtNum(h.avgTrade)}`}</span>
        {h.avgTradePct !== null && <span className={`text-sm font-medium ${tone(h.avgTradePct)}`}>{fmtPct(h.avgTradePct)}</span>}
      </KeyCard>}
    </section>
    </DenseStrip.Provider>
  );
}

// ── All metrics ─────────────────────────────────────────────────────────────

type Cell = { value: string; cls?: string; note?: string };
const blank: Cell = { value: "" };
const dash: Cell = { value: "—", cls: "text-ink-faint" };

function MetricRow({ label, all, long = blank, short = blank }: { label: string; all: Cell; long?: Cell | null; short?: Cell | null }) {
  const td = (c: Cell, first = false) => (
    <td className={`py-2 pl-4 text-right align-top tabular ${c.cls ?? "text-ink"}`}>
      <span className="whitespace-nowrap">{c.value}</span>
      {first && c.note && <span className="block text-xs font-normal text-ink-faint">{c.note}</span>}
    </td>
  );
  return (
    <tr className="border-b border-border/60 last:border-0">
      <th scope="row" className="whitespace-nowrap py-2 pr-4 text-left align-top font-normal text-ink max-sm:whitespace-normal">{label}</th>
      {td(all, true)}{long !== null && td(long)}{short !== null && td(short)}
    </tr>
  );
}

/** Every figure the run recorded or the report derives, All / Long / Short (R25: the table on its own, for the dock's Performance view). */
export function MetricsTable({ bt, model, narrow = false }: {
  bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel;
  /** R25 re-review: the container is narrow (measured — a 362 px tester on a tablet is not a phone viewport). */
  narrow?: boolean;
}) {
  const m = bt.metrics;
  const s = model.stats;
  const cur = model.currency;
  const days = (model.endMs - model.startMs) / 86_400_000;
  const ann = annualizedReturnPct(m.netProfit, bt.initialCapital, model.startMs, model.endMs);
  const dd = model.marked;
  const rdd = model.realizedDrawdown;
  const none = s.entries === 0;
  /** The same derivation (`tradeStats`) over one side's entries; null when that side never traded. */
  const sideStats = (k: "long" | "short"): TradeStats | null => {
    const xs = model.entries.filter((e) => e.side === k);
    return xs.length === 0 ? null : tradeStats(xs);
  };
  const L = sideStats("long");
  const S = sideStats("short");
  const moneyCell = (n: number | null, cls?: string): Cell => ({ value: money(n, cur), cls: n === null ? "text-ink-muted" : cls ?? tone(n) });
  /*
   * R25: side columns only when the run took both sides. A long-only run's
   * "Long" column repeated "All" — and, for gross figures, disagreed with it
   * (All was per exit LEG, Long per ENTRY: 158.12 vs 150.92), which read as an
   * error. Gross profit / loss are now per entry in every column, the basis the
   * headline's profit factor uses; the run's recorded per-leg totals are named.
   */
  const shorts = S !== null;
  const sides = shorts;
  const row = (label: string, all: Cell, f?: (x: TradeStats) => Cell) => (
    <MetricRow key={label} label={label} all={all}
      long={!sides ? null : f ? (L ? f(L) : dash) : blank} short={!sides ? null : f ? (S ? f(S) : dash) : blank} />
  );
  return (
    <div data-metrics-table="">
        <h4 className="pb-2 text-sm font-semibold text-ink">Metrics</h4>
        <div className="overflow-x-auto">
          {/* R25 review (phones): a long-only run's one-column table fits a phone — labels wrap, no sideways scroll. */}
          <table className={`w-full min-w-[420px] text-sm ${sides ? "" : "max-sm:min-w-0"} ${narrow && !sides ? "!min-w-0 [&_th[scope=row]]:!whitespace-normal" : ""}`}>
            <thead>
              <tr className="border-b border-border text-xs text-ink-muted">
                <th className="py-1.5 text-left font-normal"><span className="sr-only">Metric</span></th>
                <th className="py-1.5 pl-4 text-right font-normal">{sides ? "All" : "All (long only)"}</th>
                {sides && <th className="py-1.5 pl-4 text-right font-normal">Long</th>}
                {sides && <th className="py-1.5 pl-4 text-right font-normal">Short</th>}
              </tr>
            </thead>
            <tbody>
              {row("Net P&L (closed)", { value: `${money(m.netProfit, cur)} · ${fmtPct(m.netProfitPct)}`, cls: tone(m.netProfit), note: "net of commission, slippage and spread" },
                (x) => moneyCell(x.net))}
              {row("Gross profit", { value: none ? money(0, cur) : money(s.grossProfit, cur),
                note: `winning entries, net${none ? "" : ` · per exit leg ${money(m.grossProfit, cur)}`}` }, (x) => moneyCell(x.grossProfit, "text-ink"))}
              {row("Gross loss", { value: money(none || s.grossLoss === 0 ? 0 : -s.grossLoss, cur),
                note: `losing entries, net${none ? "" : ` · per exit leg ${money(m.grossLoss === 0 ? 0 : -Math.abs(m.grossLoss), cur)}`}` },
                (x) => moneyCell(x.grossLoss === 0 ? 0 : -x.grossLoss, "text-ink"))}
              {row("Profit factor (entries)", { value: none ? "—" : s.profitFactor === null ? "no losing entries" : fmtNum(s.profitFactor) },
                (x) => ({ value: x.profitFactor === null ? "—" : fmtNum(x.profitFactor) }))}
              {row("Commission paid", { value: money(m.commissionPaid, cur), note: `${bt.commissionPct}% per fill` })}
              {m.openTrade && row("Open position (unrealized)", {
                value: `${money(m.openTrade.unrealizedPnl, cur)} · ${fmtPct(m.openTrade.unrealizedPnlPct)}`, cls: signClass(m.openTrade.unrealizedPnl),
                note: "marked at the last close; not in the net P&L" })}
              {!m.openTrade && model.openAtEnd && row("Open position at the end (unrealized)", {
                value: money(model.openAtEnd.unrealized, cur), cls: tone(model.openAtEnd.unrealized),
                note: `the curve's last mark (${day(model.openAtEnd.at)}) minus capital + closed net; this run did not record the position itself; not in the net P&L` })}
              {row("Max drawdown (equity, incl. open)", {
                value: m.maxDrawdownPct > 0 ? `−${fmtNum(m.maxDrawdownPct)}%${dd && !dd.sampled && dd.amount !== null && dd.amount > 0 ? ` · ${money(dd.amount, cur)}` : ""}` : "none",
                cls: m.maxDrawdownPct > 0 ? "text-down" : "text-ink",
                note: dd && dd.troughTime !== null
                  ? dd.peakTime === null
                    // Recheck: no intrabar lows on record for this run — the peak and any recovery are unknown, not absent.
                    ? `deepest stored point ${day(dd.troughTime)}; peak and recovery not on record for this run`
                    : `${dd.sampled ? "deepest stored point " : ""}${day(dd.peakTime)} → ${day(dd.troughTime)}, ${dd.recoveredTime !== null ? `recovered ${day(dd.recoveredTime)}` : "not recovered by the end"}`
                  : "peak-to-trough of marked equity (capital + realized + open position at each bar's low), % of the peak" })}
              {row("Max drawdown (closed trades only)", {
                value: rdd.amount !== null && rdd.amount > 0 ? `−${fmtNum(rdd.pct)}% · ${money(rdd.amount, cur)}` : "none",
                cls: rdd.amount !== null && rdd.amount > 0 ? "text-down" : "text-ink",
                note: rdd.troughTime !== null ? `realized equity, ${day(rdd.peakTime)} → ${day(rdd.troughTime)}` : "realized equity never fell below a previous peak" })}
              {row("Entries / exit legs", { value: `${s.entries} / ${bt.metrics.totalTrades}` }, (x) => ({ value: String(x.entries) }))}
              {row("Wins / losses / breakevens", { value: none ? "—" : `${s.wins} / ${s.losses} / ${s.breakevens}`, note: "per entry; breakeven = exactly zero net P&L" },
                (x) => ({ value: `${x.wins} / ${x.losses} / ${x.breakevens}` }))}
              {row("Average win", { value: s.avgWin === null ? "—" : `${money(s.avgWin, cur)} · ${fmtPct(s.avgWinPct)}`, cls: s.avgWin === null ? "text-ink-muted" : "text-up" },
                (x) => ({ value: x.avgWin === null ? "—" : `${money(x.avgWin, cur)} · ${fmtPct(x.avgWinPct)}`, cls: x.avgWin === null ? "text-ink-muted" : "text-up" }))}
              {row("Average loss", { value: s.avgLoss === null ? "—" : `${money(s.avgLoss, cur)} · ${fmtPct(s.avgLossPct)}`, cls: s.avgLoss === null ? "text-ink-muted" : "text-down" },
                (x) => ({ value: x.avgLoss === null ? "—" : `${money(x.avgLoss, cur)} · ${fmtPct(x.avgLossPct)}`, cls: x.avgLoss === null ? "text-ink-muted" : "text-down" }))}
              {row("Avg win ÷ avg loss", { value: s.winLossRatio === null ? "—" : fmtNum(s.winLossRatio),
                ...(s.winLossRatio === null && !none ? { note: "needs at least one win and one loss" } : {}) },
                (x) => ({ value: x.winLossRatio === null ? "—" : fmtNum(x.winLossRatio) }))}
              {row("Largest win", moneyCell(s.largestWin, "text-ink"), (x) => moneyCell(x.largestWin, "text-ink"))}
              {row("Largest loss", moneyCell(s.largestLoss, "text-ink"), (x) => moneyCell(x.largestLoss, "text-ink"))}
              {row("Expectancy", { ...moneyCell(s.expectancy, signClass(s.expectancy)), note: "mean net P&L per entry" }, (x) => moneyCell(x.expectancy, signClass(x.expectancy)))}
              {row("Avg holding time", { value: durationText(s.avgHoldMs), note: none ? "no closed entries" : `wins ${durationText(s.avgHoldWinMs)} · losses ${durationText(s.avgHoldLossMs)}` },
                (x) => ({ value: durationText(x.avgHoldMs) }))}
              {row("Annualized return", { value: ann === null ? "—" : fmtPct(ann), cls: ann === null ? "text-ink-muted" : signClass(ann),
                note: ann === null ? (days < MIN_ANNUALIZE_DAYS ? `not meaningful under ${MIN_ANNUALIZE_DAYS} days (bars covered: ${Math.floor(days)} days)` : "not defined: the account did not survive") : "compounded over the window" })}
              {m.legWinRatePct !== undefined && row("Win rate per exit leg", { value: `${fmtNum(m.legWinRatePct, 1)}%` })}
              {m.legProfitFactor !== undefined && row("Profit factor per exit leg", { value: m.legProfitFactor === null ? "no losing legs" : fmtNum(m.legProfitFactor) })}
              {m.slEntries !== undefined && row("Entries stopped out", { value: `${m.slEntries}${m.slLossRatePct !== undefined ? ` · ${fmtNum(m.slLossRatePct, 1)}% at a loss` : ""}` })}
              {m.tpEntries !== undefined && row("Entries reaching a take-profit", { value: String(m.tpEntries) })}
            </tbody>
          </table>
        </div>
        <p className="pt-2 text-xs text-ink-faint">
          Whole window, including the validation window. Net P&amp;L, commission and drawdown are the run&apos;s recorded totals; trade figures are per closed entry{sides ? "; Long / Short: the entries on that side" : " (this run took no short entries, so there is no side split)"}.
        </p>
    </div>
  );
}

/** The metrics table one click away under the headline (Research's one-page report). */
export function AllMetrics({ bt, model, defaultOpen = false }: {
  bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel; defaultOpen?: boolean;
}) {
  return (
    <details className="group space-y-2" data-all-metrics open={defaultOpen || undefined}>
      <summary className="mx-auto flex w-max cursor-pointer select-none list-none items-center gap-1 rounded px-2 py-1 text-sm text-ink-muted hover:text-ink [&::-webkit-details-marker]:hidden">
        All metrics
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="transition-transform group-open:rotate-180">
          <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      </summary>
      <ReportCard className="px-4 pb-2 pt-3">
        <MetricsTable bt={bt} model={model} />
      </ReportCard>
    </details>
  );
}

// ── Charts drawn from the report's groupings ────────────────────────────────

/** Sparse axis labels: at most ~10 across. */
const every = (n: number): number => Math.max(1, Math.ceil(n / 10));

function Legend({ items }: { items: readonly (readonly [string, string])[] }) {
  return (
    <figcaption className="flex flex-wrap justify-center gap-x-4 gap-y-1 pt-1 text-xs text-ink-muted">
      {items.map(([cls, text]) => (
        <span key={text} className="inline-flex items-center gap-1.5"><span aria-hidden="true" className={`h-2 w-2 rounded-full ${cls}`} />{text}</span>
      ))}
    </figcaption>
  );
}

/**
 * Diverging bars, one per row (period): gains up in green, losses down in
 * red, from a zero line. Each bar says its figure on hover.
 */
function NetBars({ rows, currency, label }: { rows: readonly GroupRow[]; currency: string | null; label: string }) {
  const top = Math.max(0, ...rows.map((r) => r.net));
  const bottom = Math.max(0, ...rows.map((r) => -r.net));
  const span = top + bottom || 1;
  const step = every(rows.length);
  return (
    <figure aria-label={label} className="space-y-1" data-net-bars="">
      <div className="flex gap-2">
        <div className="flex h-44 flex-1 items-stretch gap-px">
          {rows.map((r) => (
            <div key={r.key} className="flex min-w-[2px] flex-1 flex-col"
              title={`${r.label}: ${r.count === 0 ? "no exits" : `${money(r.net, currency)} · ${r.count} ${r.count === 1 ? "exit" : "exits"} (${r.win} W / ${r.loss} L / ${r.breakeven} BE)`}`}>
              <div className="relative" style={{ flexGrow: top / span, flexBasis: 0 }}>
                {r.net > 0 && <div className="absolute inset-x-[15%] bottom-0 rounded-t-sm bg-up" style={{ height: `${(r.net / (top || 1)) * 100}%` }} />}
              </div>
              <div className="h-px bg-border-strong" />
              <div className="relative" style={{ flexGrow: bottom / span, flexBasis: 0 }}>
                {r.net < 0 && <div className="absolute inset-x-[15%] top-0 rounded-b-sm bg-down" style={{ height: `${(-r.net / (bottom || 1)) * 100}%` }} />}
              </div>
            </div>
          ))}
        </div>
        {/* The scale: the largest gain at the top, zero at the zero line, the largest loss at the bottom. */}
        <div className="relative w-16 text-right text-[11px] tabular text-ink-faint" aria-hidden="true">
          {top > 0 && <span className="absolute right-0 top-0">{fmtNum(top)}</span>}
          <span className={`absolute right-0 ${top > 0 && bottom > 0 ? "-translate-y-1/2" : top > 0 ? "-translate-y-full" : ""}`} style={{ top: `${(top / span) * 100}%` }}>0</span>
          {bottom > 0 && <span className="absolute bottom-0 right-0">−{fmtNum(bottom)}</span>}
        </div>
      </div>
      <div className="mr-[4.5rem] flex text-[11px] text-ink-faint">
        {rows.map((r, i) => <span key={r.key} className="flex-1 overflow-visible whitespace-nowrap text-center">{i % step === 0 ? r.label : ""}</span>)}
      </div>
    </figure>
  );
}

/** Stacked counts per row (time bucket): winners, losers, breakevens. */
function CountBars({ rows, label }: { rows: readonly GroupRow[]; label: string }) {
  const top = Math.max(1, ...rows.map((r) => r.count));
  const step = rows.length > 12 ? 3 : 1;
  return (
    <figure aria-label={label} className="space-y-1" data-count-bars="">
      <div className="flex gap-2">
        <div className="flex h-44 flex-1 items-end gap-1 border-b border-border">
          {rows.map((r) => (
            <div key={r.key} className="flex h-full flex-1 flex-col justify-end" title={`${r.label}: ${r.win} W / ${r.loss} L / ${r.breakeven} BE`}>
              {r.count > 0 && (
                <div className="flex flex-col-reverse overflow-hidden rounded-t-sm" style={{ height: `${(r.count / top) * 100}%` }}>
                  {(["win", "loss", "breakeven"] as const).map((k) => r[k] > 0 && (
                    <div key={k} style={{ flexGrow: r[k] }} className={k === "win" ? "bg-up" : k === "loss" ? "bg-down" : "bg-ink-faint"} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="flex w-8 flex-col justify-between text-right text-[11px] tabular text-ink-faint"><span>{top}</span><span>0</span></div>
      </div>
      <div className="mr-10 flex text-[11px] text-ink-faint">
        {rows.map((r, i) => <span key={r.key} className="flex-1 whitespace-nowrap text-center">{i % step === 0 ? r.label : ""}</span>)}
      </div>
      <Legend items={[["bg-up", "Winners"], ["bg-down", "Losers"], ["bg-ink-faint", "Breakevens"]]} />
    </figure>
  );
}

/** Horizontal bars, one per group, scaled to the largest magnitude (By signals / By side). */
function BarList({ rows, currency }: { rows: readonly GroupRow[]; currency: string | null }) {
  const scale = Math.max(...rows.map((r) => Math.abs(r.net)), 0) || 1;
  return (
    <ul className="divide-y divide-border/60" data-bar-list="">
      {rows.map((r) => (
        <li key={r.key} className="grid grid-cols-[minmax(110px,200px)_1fr_auto] items-center gap-3 py-2.5 text-sm"
          title={`${r.count} ${r.count === 1 ? "exit" : "exits"}: ${r.win} W / ${r.loss} L / ${r.breakeven} BE`}>
          <span className="truncate text-ink">{r.label} <span className="text-xs text-ink-faint">· {r.count}</span></span>
          <span className="h-2 rounded-sm bg-surface-2">
            <span className={`block h-full rounded-sm ${r.net >= 0 ? "bg-up" : "bg-down"}`} style={{ width: `${(Math.abs(r.net) / scale) * 100}%` }} />
          </span>
          <span className={`whitespace-nowrap text-right tabular ${tone(r.net)}`}>{r.net > 0 ? "+" : ""}{money(r.net, currency)}</span>
        </li>
      ))}
    </ul>
  );
}

function GroupTable({ rows, currency, label, empty }: { rows: readonly GroupRow[]; currency: string | null; label: string; empty: string }) {
  if (rows.every((r) => r.count === 0)) return <EmptyNote>{empty}</EmptyNote>;
  return (
    <div className="max-h-[320px] overflow-x-auto overflow-y-auto">
      <table className="w-full min-w-[420px] text-sm tabular">
        <thead>
          <tr className="border-b border-border text-left text-xs text-ink-muted">
            <th className="px-2 py-1.5 font-medium">{label}</th>
            <th className="px-2 py-1.5 text-right font-medium">Trades</th>
            <th className="px-2 py-1.5 text-right font-medium">W / L / BE</th>
            <th className="px-2 py-1.5 text-right font-medium">Net</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-b border-border/50">
              <td className="px-2 py-1 text-ink-muted">{r.label}</td>
              <td className="px-2 py-1 text-right">{r.count}</td>
              <td className="px-2 py-1 text-right text-ink-muted">{r.count === 0 ? "—" : `${r.win} / ${r.loss} / ${r.breakeven}`}</td>
              <td className={`px-2 py-1 text-right ${r.count === 0 ? "text-ink-faint" : signClass(r.net)}`}>
                {r.count === 0 ? "no exits" : money(r.net, currency)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The table behind a chart, one click away (the exact figures, every row). */
function AsTable({ children }: { children: ReactNode }) {
  return (
    <details className="pt-1">
      <summary className="w-max cursor-pointer select-none text-xs text-ink-muted hover:text-ink">Show as table</summary>
      <div className="pt-2">{children}</div>
    </details>
  );
}

/** Review LOW: "none" only when the run recorded none; otherwise its rows have not loaded yet. */
function noRows(model: ReportModel, none: string): string {
  return model.recordedTrades > 0
    ? `The run recorded ${model.recordedTrades} trade${model.recordedTrades === 1 ? "" : "s"}; their rows have not loaded yet.`
    : `No closed trades — ${none}.`;
}

/** A panel's title row: the chart's name left, its options right. */
function PanelHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 pb-2">
      <h4 className="text-sm font-semibold text-ink">{title}</h4>
      {children && <div className="ml-auto flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

// ── Performance analysis ───────────────────────────────────────────────────

function Breakdown({ model, trades }: { model: ReportModel; trades: readonly Trade[] }) {
  const [by, setBy] = useState<"signals" | "side">("signals");
  const sides = pnlBySide(model.entries);
  const signals = pnlByExitReason(trades);
  const empty = signals.every((r) => r.count === 0);
  return (
    <div>
      <PanelHead title="Profits and losses">
        <Segmented filled label="Breakdown by" value={by} onChange={setBy}
          options={[{ value: "signals" as const, label: "By signals" }, { value: "side" as const, label: "By side" }]} />
      </PanelHead>
      {empty ? <EmptyNote>{noRows(model, "nothing to break down")}</EmptyNote> : by === "signals" ? (
        <>
          <BarList rows={signals} currency={model.currency} />
          <p className="pt-2 text-xs text-ink-faint">By the signal that closed each leg — the run does not record which signal opened an entry.</p>
          <AsTable><GroupTable rows={signals} currency={model.currency} label="Exit signal (per leg)" empty="No closed trades in this window." /></AsTable>
        </>
      ) : <BarList rows={sides} currency={model.currency} />}
      {!empty && sides.length === 1 && <p className="pt-1 text-xs text-ink-faint">{sides[0]!.label} only: every entry in this run is on one side.</p>}
    </div>
  );
}

const PERIOD_NAME: Record<Period, string> = { day: "Daily", week: "Weekly", month: "Monthly", quarter: "Quarterly", year: "Yearly" };

function Periodic({ model }: { model: ReportModel }) {
  const offered = PERIODS.filter((p) => periodCount(model.startMs, model.endMs, p) <= MAX_PERIOD_ROWS);
  const [period, setPeriod] = useState<Period>(() => {
    const d = defaultPeriod(model.startMs, model.endMs);
    return offered.includes(d) ? d : offered.at(-1) ?? "year";
  });
  const shown: Period = offered.includes(period) ? period : offered.at(-1) ?? "year";
  const rows = periodic(model.entries, shown, model.startMs, model.endMs);
  const empty = rows.every((r) => r.count === 0);
  return (
    <div>
      <PanelHead title={`${PERIOD_NAME[shown]} P&L`}>
        <Segmented filled label="Period" value={shown} onChange={setPeriod}
          options={offered.map((p) => ({ value: p, label: PERIOD_NAME[p] }))} />
      </PanelHead>
      {empty ? <EmptyNote>{noRows(model, "no P&L by period")}</EmptyNote> : (
        <>
          <NetBars rows={rows} currency={model.currency} label={`${PERIOD_NAME[shown]} realized P&L (UTC)`} />
          <Legend items={[["bg-up", "Realized profit"], ["bg-down", "Realized loss"]]} />
        </>
      )}
      <AsTable><GroupTable rows={rows} currency={model.currency} label="Period (UTC)" empty="No closed trades in this window." /></AsTable>
    </div>
  );
}

/** R23 D6: periods when marked equity closed below a previous high, from the stored curve. */
function GrowthDecline({ model }: { model: ReportModel }) {
  const g = model.declines;
  if (!g) return <EmptyNote>This run stored no equity curve to read periods from.</EmptyNote>;
  const dip = g.worstDip && (g.periods.length === 0 || g.worstDip.pct > g.periods[0]!.depthPct + 1e-9) ? g.worstDip : null;
  const dipLine = dip && (
    <p data-worst-dip className="text-xs text-ink-muted">
      Worst dip at a bar&apos;s low (the headline drawdown&apos;s basis): <span className="tabular text-down">−{fmtNum(dip.pct)}%</span> on {day(dip.time)}
      {g.periods.length === 0 ? "; equity closed back at or above its high." : ", deeper than any close below a high."}
    </p>
  );
  if (g.periods.length === 0) {
    return (
      <div className="space-y-1 py-6 text-center">
        <p className="text-sm text-ink-faint">Equity never closed below a previous high in this window.</p>
        {dipLine}
      </div>
    );
  }
  const shown = g.periods.slice(0, 8);
  const recovered = g.periods.filter((p) => p.recoveredTime !== null);
  const avgRecover = recovered.length ? recovered.reduce((a, p) => a + (p.recoveredTime! - p.peakTime), 0) / recovered.length : null;
  const deepest = Math.max(...shown.map((p) => p.depthPct), 0.0001);
  return (
    <div className="space-y-2">
      <PanelHead title="Decline periods" />
      <p className="text-sm text-ink-muted">
        <span className="text-ink tabular">{g.periods.length}</span> decline {g.periods.length === 1 ? "period" : "periods"};
        below a previous high <span className="text-ink tabular">{fmtNum(g.belowHighPct, 1)}%</span> of the time
        {avgRecover !== null && <>; a recovered decline took <span className="text-ink tabular">{durationText(avgRecover)}</span> from high to high on average</>}
        {g.endsInDecline && "; the run ended below its high"}.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] text-sm tabular" data-decline-periods>
          <thead>
            <tr className="border-b border-border text-left text-xs text-ink-muted">
              <th className="px-2 py-1.5 font-medium">From high (UTC)</th>
              <th className="px-2 py-1.5 font-medium">Deepest</th>
              <th className="px-2 py-1.5 text-right font-medium">Depth</th>
              <th className="w-1/4 px-2 py-1.5 font-medium"><span className="sr-only">Depth bar</span></th>
              <th className="px-2 py-1.5 font-medium">Back at the high</th>
              <th className="px-2 py-1.5 text-right font-medium">Length</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.peakTime} className="border-b border-border/50">
                <td className="px-2 py-1.5 text-ink-muted">{day(p.peakTime)}</td>
                <td className="px-2 py-1.5 text-ink-muted">{day(p.troughTime)}</td>
                <td className="px-2 py-1.5 text-right text-down">−{fmtNum(p.depthPct)}%</td>
                <td className="px-2 py-1.5"><span aria-hidden="true" className="block h-2 rounded-sm bg-down/70" style={{ width: `${(p.depthPct / deepest) * 100}%` }} /></td>
                <td className="px-2 py-1.5 text-ink-muted">{p.recoveredTime === null ? "not by the end" : day(p.recoveredTime)}</td>
                <td className="px-2 py-1.5 text-right text-ink-muted">{p.recoveredTime === null ? "—" : durationText(p.recoveredTime - p.peakTime)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-ink-faint">
        Deepest first{g.periods.length > shown.length ? `, ${shown.length} of ${g.periods.length}` : ""}. From the stored curve ({g.points.toLocaleString()} points).
        A period is a stretch that CLOSED below the previous high; its depth is read at each bar&apos;s low, the headline&apos;s basis.
      </p>
      {dipLine}
    </div>
  );
}

/** R23 D6: how much of the time and of the capital the strategy used. Cash only. */
function ExposureView({ model }: { model: ReportModel }) {
  const e = model.exposure;
  if (!e) return <EmptyNote>{noRows(model, "nothing was held")}</EmptyNote>;
  return (
    <div className="space-y-3">
      <PanelHead title="Time and capital in use" />
      <dl className="grid max-w-2xl grid-cols-[auto_1fr] items-center gap-x-6 gap-y-2 text-sm tabular">
        <dt className="text-ink-muted">Time in the market</dt>
        <dd className="flex items-center gap-3"><span data-time-in-market>{fmtNum(e.timeInMarketPct, 1)}% of the window</span>
          <span aria-hidden="true" className="h-2 w-40 rounded-sm bg-surface-2"><span className="block h-full rounded-sm bg-ink-muted" style={{ width: `${Math.min(100, e.timeInMarketPct)}%` }} /></span></dd>
        <dt className="text-ink-muted">Capital committed per closed entry</dt>
        <dd>{e.avgCommittedPct === null ? "—" : `avg ${fmtNum(e.avgCommittedPct, 1)}% · max ${fmtNum(e.maxCommittedPct!, 1)}% of equity`}</dd>
      </dl>
      <p className="text-xs text-ink-faint">
        Time held: each trade from entry to exit (an open one to the end of the window), overlaps counted once. Capital committed: a closed entry&apos;s
        cost over the marked equity at the close before its bar. Runs are cash only — no margin, leverage, borrowing or funding, so there is no margin usage to show.
      </p>
    </div>
  );
}

type PerfTab = "breakdown" | "periodic" | "growth" | "exposure";
const PERF_TABS: readonly (readonly [PerfTab, string])[] = [
  ["breakdown", "Breakdown"], ["periodic", "Periodical"], ["growth", "Growth and decline"], ["exposure", "Exposure"],
];

/**
 * Performance analysis: P&L by closing signal and side, by period, the
 * stretches below a high, and the time and capital in use. The reference's
 * Benchmarking (per-period buy & hold) and Margin usage are not offered: a
 * per-period benchmark is not computed for a run (buy & hold is on the curve,
 * on request), and runs are cash-only.
 */
export function PerformanceAnalysis({ model, trades }: { model: ReportModel; trades: readonly Trade[] }) {
  const [tab, setTab] = useState<PerfTab>("breakdown");
  return (
    <section aria-label="Performance analysis" className="space-y-2" data-performance-analysis="">
      <SectionTitle title="Performance analysis" subtitle="Where the result came from, period by period, and what it cost on the way." />
      <ReportCard className="space-y-3 p-3">
        <SegTabs label="Performance analysis" tabs={PERF_TABS} value={tab} onChange={setTab} />
        <div role="tabpanel" aria-label={PERF_TABS.find(([id]) => id === tab)![1]}>
          {tab === "breakdown" ? <Breakdown model={model} trades={trades} />
            : tab === "periodic" ? <Periodic model={model} />
              : tab === "growth" ? <GrowthDecline model={model} />
                : <ExposureView model={model} />}
        </div>
      </ReportCard>
    </section>
  );
}

// ── Trades analysis ────────────────────────────────────────────────────────

/** The win rate as a ring: winning / losing / breakeven entries in proportion. */
function WinRing({ stats }: { stats: TradeStats }) {
  const r = 42;
  const c = 2 * Math.PI * r;
  const total = stats.entries || 1;
  const parts = ([["text-up", stats.wins], ["text-down", stats.losses], ["text-ink-faint", stats.breakevens]] as const).filter(([, n]) => n > 0);
  let at = 0;
  return (
    <svg viewBox="0 0 100 100" className="h-36 w-36 -rotate-90" aria-hidden="true">
      <circle cx="50" cy="50" r={r} fill="none" strokeWidth="9" className="text-surface-2" stroke="currentColor" />
      {parts.map(([cls, n]) => {
        const len = (n / total) * c;
        const el = <circle key={cls} cx="50" cy="50" r={r} fill="none" strokeWidth="9" stroke="currentColor" className={cls}
          strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-at} />;
        at += len;
        return el;
      })}
    </svg>
  );
}

function Distribution({ model, side }: { model: ReportModel; side: "all" | "long" | "short" }) {
  const entries = side === "all" ? model.entries : model.entries.filter((e) => e.side === side);
  const h = returnHistogram(entries);
  const s = side === "all" ? model.stats : tradeStats(entries);
  if (!h) {
    return <EmptyNote>{side === "all" ? "No closed trades — there is no distribution to draw." : `No ${side} entries in this run.`}</EmptyNote>;
  }
  const top = Math.max(...h.bins.map((b) => b.win + b.loss + b.breakeven));
  const share = (n: number): string => (s.entries === 0 || n === 0 ? "—" : `${fmtNum((n / s.entries) * 100, 2)}%`);
  const step = every(h.bins.length);
  return (
    <div className="flex flex-wrap gap-6">
      <figure className="min-w-[260px] flex-[3]" aria-label="Net return per entry">
        <div className="flex gap-2">
          <div className="flex h-48 flex-1 items-end gap-0.5 border-b border-border">
            {h.bins.map((b) => {
              const n = b.win + b.loss + b.breakeven;
              const label = `${fmtNum(b.from)}% to ${fmtNum(b.to)}%: ${n} ${n === 1 ? "entry" : "entries"}`;
              return (
                <div key={b.from} title={label} className="flex h-full flex-1 flex-col justify-end" data-bin={b.from}>
                  {n > 0 && (
                    <div className="flex flex-col-reverse overflow-hidden rounded-t-sm" style={{ height: `${(n / top) * 100}%` }}>
                      {(["loss", "breakeven", "win"] as const).map((k) => b[k] > 0 && (
                        <div key={k} style={{ flexGrow: b[k] }}
                          className={k === "win" ? "bg-up" : k === "loss" ? "bg-down" : "bg-ink-faint"} />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex w-6 flex-col justify-between text-right text-[11px] tabular text-ink-faint"><span>{top}</span><span>0</span></div>
        </div>
        <div className="mr-8 flex pt-1 text-[11px] tabular text-ink-faint">
          {h.bins.map((b, i) => <span key={b.from} className="flex-1 whitespace-nowrap text-center">{i % step === 0 ? `${fmtNum(b.from)}%` : ""}</span>)}
        </div>
        <figcaption className="flex flex-wrap justify-center gap-x-4 gap-y-1 pt-1 text-xs text-ink-muted">
          <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="h-2 w-2 rounded-full bg-down" />Loss</span>
          <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="h-2 w-2 rounded-full bg-up" />Profit</span>
          <span>Average loss <span className="tabular text-ink">{s.avgLossPct === null ? "—" : fmtPct(s.avgLossPct)}</span></span>
          <span>Average profit <span className="tabular text-ink">{s.avgWinPct === null ? "—" : fmtPct(s.avgWinPct)}</span></span>
          <span className="text-ink-faint">net return per entry, {fmtNum(h.width)}% bins</span>
        </figcaption>
      </figure>
      <div className="flex min-w-[240px] flex-[1] flex-col items-center gap-3" data-win-ring="">
        <div className="relative">
          <WinRing stats={s} />
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="text-xs text-ink-muted">Win rate</span>
            <span className={`text-lg font-medium tabular ${s.winRatePct !== null && s.wins > 0 ? "text-up" : "text-ink"}`}>
              {s.winRatePct === null ? "—" : `${fmtNum(s.winRatePct, 2)}%`}
            </span>
          </div>
        </div>
        <dl className="grid w-full grid-cols-[1fr_auto_auto] gap-x-4 gap-y-1 text-sm tabular">
          <dt className="inline-flex items-center gap-1.5 text-ink"><span aria-hidden="true" className="h-2 w-2 rounded-full bg-up" />Winning</dt>
          <dd className="text-right text-ink-muted">{s.wins} {s.wins === 1 ? "trade" : "trades"}</dd><dd className="text-right">{share(s.wins)}</dd>
          <dt className="inline-flex items-center gap-1.5 text-ink"><span aria-hidden="true" className="h-2 w-2 rounded-full bg-down" />Losing</dt>
          <dd className="text-right text-ink-muted">{s.losses} {s.losses === 1 ? "trade" : "trades"}</dd><dd className="text-right">{share(s.losses)}</dd>
          <dt className="inline-flex items-center gap-1.5 text-ink"><span aria-hidden="true" className="h-2 w-2 rounded-full bg-ink-faint" />Breakeven</dt>
          <dd className="text-right text-ink-muted">{s.breakevens} {s.breakevens === 1 ? "trade" : "trades"}</dd><dd className="text-right">{share(s.breakevens)}</dd>
        </dl>
      </div>
    </div>
  );
}

function StreakView({ model, measure }: { model: ReportModel; measure: "count" | "amount" }) {
  const st = streaks(model.entries);
  if (!st) return <EmptyNote>A streak needs at least two closed entries.</EmptyNote>;
  const runs = streakRuns(model.entries);
  const cur = model.currency;
  const size = (r: StreakRun): number => (measure === "count" ? r.count : Math.abs(r.amount));
  const top = Math.max(...runs.map(size), 0.0001);
  const shown = runs.length > 200 ? runs.slice(-200) : runs;
  const row = (label: string, x: typeof st.longestWin) => (
    <MetricRow label={label} all={{ value: x ? `${x.count} in a row · ${money(x.amount, cur)}` : "none", cls: x ? signClass(x.amount) : "text-ink-muted",
      ...(x ? { note: `${day(x.from)} → ${day(x.to)}` } : {}) }} />
  );
  return (
    <div className="space-y-3">
      <figure aria-label="Winning and losing streaks, in exit order" data-streak-chart="">
        <div className="flex gap-2">
          <div className="flex h-40 flex-1 items-end gap-0.5 border-b border-border">
            {shown.map((r) => (
              <div key={`${r.from}-${r.kind}`} className="flex h-full min-w-[2px] max-w-[48px] flex-1 flex-col justify-end"
                title={`${r.count} ${r.kind === "win" ? "winning" : "losing"} in a row · ${money(r.amount, cur)} · ${day(r.from)} → ${day(r.to)}`}>
                <div className={`rounded-t-sm ${r.kind === "win" ? "bg-up" : "bg-down"}`} style={{ height: `${(size(r) / top) * 100}%` }} />
              </div>
            ))}
          </div>
          <div className="flex w-14 flex-col justify-between text-right text-[11px] tabular text-ink-faint">
            <span>{measure === "count" ? top : fmtNum(top)}</span><span>0</span>
          </div>
        </div>
        <Legend items={[["bg-up", "Winning streaks"], ["bg-down", "Losing streaks"]]} />
      </figure>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[420px] text-sm"><tbody>
          {row("Longest winning streak", st.longestWin)}
          {row("Longest losing streak", st.longestLoss)}
        </tbody></table>
      </div>
      <p className="text-xs text-ink-faint">Each bar is one run of consecutive winning or losing entries, in exit order{runs.length > shown.length ? ` (the last ${shown.length} of ${runs.length})` : ""}; a breakeven ends a run.</p>
    </div>
  );
}

const BUCKET_NAME: Record<TimeBucket, string> = { hour: "Hours", weekday: "Days", month: "Months" };

function TimePatterns({ model, bucket, basis }: { model: ReportModel; bucket: TimeBucket; basis: "entry" | "exit" }) {
  const rows = timeBuckets(model.entries, bucket, basis);
  const empty = rows.every((r) => r.count === 0);
  return (
    <div className="space-y-2">
      {empty ? <EmptyNote>{noRows(model, "no results by time")}</EmptyNote>
        : <CountBars rows={rows} label={`Results by ${bucket === "hour" ? "hour" : bucket === "weekday" ? "day of week" : "month"} of the ${basis} (UTC)`} />}
      <AsTable>
        <GroupTable rows={rows} currency={model.currency}
          label={`${bucket === "hour" ? "Hour" : bucket === "weekday" ? "Day" : "Month"} (UTC, ${basis})`}
          empty="No closed trades in this window." />
      </AsTable>
    </div>
  );
}

/**
 * R23 D6: the engine's bar-based run-up and adverse move per entry, against
 * what the entry kept. One column per entry, in time order; the run's own
 * figures, not a reconstruction.
 */
function Excursions({ model }: { model: ReportModel }) {
  if (model.entries.length === 0) return <EmptyNote>{noRows(model, "no excursions to show")}</EmptyNote>;
  const withheld = model.unreliableEntries.size;
  const unreliable = (
    <p data-excursions-unreliable className="text-sm text-ink-faint">
      {withheld === model.entries.length ? "Run-up and adverse moves were not reliably recorded for this run" : `${withheld} of ${model.entries.length} entries are left out: their run-up and adverse moves were not reliably recorded`}
      {" "}— stored values below the trade&apos;s own move, beyond its slippage and spread (runs computed before the engine counted each
      trade&apos;s exit bar). They are not shown. A new run records them.
    </p>
  );
  if (withheld === model.entries.length) return <div className="py-6 text-center">{unreliable}</div>;
  const x = excursionSummary(model.entries, model.unreliableEntries);
  if (!x) return <EmptyNote>This run did not record run-up and adverse moves for its trades.</EmptyNote>;
  const top = Math.max(...x.rows.map((r) => Math.max(r.runUpPct, r.returnPct, 0)), 0.0001);
  const bottom = Math.max(...x.rows.map((r) => Math.max(r.adversePct, -r.returnPct, 0)), 0.0001);
  const scale = (v: number, of: number): string => `${Math.min(100, (v / of) * 100)}%`;
  const rows = x.rows.length > 200 ? x.rows.slice(-200) : x.rows;
  return (
    <div className="space-y-3">
      <figure aria-label="Run-up and adverse move per entry" className="space-y-1">
        <div className="flex gap-2">
          <div className="flex h-48 flex-1 gap-px" data-excursion-chart>
            {rows.map((r) => (
              <div key={r.entryTime} className="flex min-w-[2px] flex-1 flex-col"
                title={`${day(r.entryTime)}: net ${fmtPct(r.returnPct)} · run-up +${fmtNum(r.runUpPct)}% · adverse −${fmtNum(r.adversePct)}%`}>
                <div className="relative flex-1" style={{ flexGrow: top }}>
                  <div className="absolute inset-x-0 bottom-0 bg-up/25" style={{ height: scale(r.runUpPct, top) }} />
                  {r.returnPct > 0 && <div className="absolute inset-x-[20%] bottom-0 bg-up" style={{ height: scale(r.returnPct, top) }} />}
                </div>
                <div className="h-px bg-border-strong" />
                <div className="relative flex-1" style={{ flexGrow: bottom }}>
                  <div className="absolute inset-x-0 top-0 bg-down/25" style={{ height: scale(r.adversePct, bottom) }} />
                  {r.returnPct < 0 && <div className="absolute inset-x-[20%] top-0 bg-down" style={{ height: scale(-r.returnPct, bottom) }} />}
                </div>
              </div>
            ))}
          </div>
          <div className="relative w-14 text-right text-[11px] tabular text-ink-faint" aria-hidden="true">
            <span className="absolute right-0 top-0">+{fmtNum(top)}%</span>
            <span className="absolute right-0 -translate-y-1/2" style={{ top: `${(top / (top + bottom)) * 100}%` }}>0</span>
            <span className="absolute bottom-0 right-0">−{fmtNum(bottom)}%</span>
          </div>
        </div>
        <Legend items={[["bg-up", "Net profit"], ["bg-down", "Net loss"], ["bg-up/25", "Favorable excursion"], ["bg-down/25", "Adverse excursion"]]} />
        {rows.length < x.rows.length && <p className="text-center text-xs text-ink-faint">The last {rows.length} of {x.rows.length} entries, in time order.</p>}
      </figure>
      <dl className="grid grid-cols-3 gap-2 text-sm tabular">
        <div className="min-w-0"><dt className="truncate text-xs text-ink-muted">Winners&apos; avg run-up</dt><dd>{x.avgWinRunUpPct === null ? "—" : `+${fmtNum(x.avgWinRunUpPct)}%`}</dd></div>
        <div className="min-w-0"><dt className="truncate text-xs text-ink-muted">Winners kept</dt><dd title="Mean of net return ÷ run-up over winning entries">{x.winCapturePct === null ? "—" : `${fmtNum(x.winCapturePct, 0)}% of it`}</dd></div>
        <div className="min-w-0"><dt className="truncate text-xs text-ink-muted">Losers&apos; avg adverse</dt><dd>{x.avgLossAdversePct === null ? "—" : `−${fmtNum(x.avgLossAdversePct)}%`}</dd></div>
      </dl>
      {withheld > 0 && unreliable}
      <p className="text-xs text-ink-faint">Bar-based: the best and worst price reached while held, up to the exit fill, % of the entry price. On the exit bar the path is the engine&apos;s own (open → low → high on a rising bar, open → high → low on a falling one).</p>
    </div>
  );
}

type TradesTab = "distribution" | "streaks" | "time" | "excursions";
const TRADES_TABS: readonly (readonly [TradesTab, string])[] = [
  ["distribution", "Distribution"], ["streaks", "Streaks"], ["time", "Time patterns"], ["excursions", "Excursions"],
];
const PANEL_TITLE: Record<TradesTab, string> = {
  distribution: "Returns distribution", streaks: "Winning and losing streaks", time: "Results by time", excursions: "Trade excursions",
};

/** Trades analysis: what wins, what loses, and when — each from the run's own trade rows. */
export function TradesAnalysis({ model }: { model: ReportModel }) {
  const [tab, setTab] = useState<TradesTab>("distribution");
  const [side, setSide] = useState<"all" | "long" | "short">("all");
  const [measure, setMeasure] = useState<"count" | "amount">("count");
  const [bucket, setBucket] = useState<TimeBucket>("weekday");
  const [basis, setBasis] = useState<"entry" | "exit">("entry");
  const n = model.stats.entries;
  return (
    <section aria-label="Trades analysis" className="space-y-2" data-trades-analysis="">
      <SectionTitle title="Trades analysis" subtitle="What wins, what loses, and when — from this run's own trades." />
      <ReportCard className="space-y-3 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <SegTabs label="Trades analysis" tabs={TRADES_TABS} value={tab} onChange={setTab} />
          {n > 0 && n < LOW_SAMPLE_WINDOW && (
            <span className="text-xs text-warn" data-low-sample>
              {n} closed {n === 1 ? "entry" : "entries"} — a handful of outcomes, not a pattern.
            </span>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {tab === "distribution" && (
              <Segmented filled label="Side" value={side} onChange={setSide}
                options={[{ value: "all" as const, label: "All" }, { value: "long" as const, label: "Long" }, { value: "short" as const, label: "Short" }]} />
            )}
            {tab === "streaks" && (
              <Segmented filled label="Streak measure" value={measure} onChange={setMeasure}
                options={[{ value: "count" as const, label: "Count" }, { value: "amount" as const, label: "Amount" }]} />
            )}
            {tab === "time" && (
              <>
                <Segmented filled label="Time of" value={basis} onChange={setBasis}
                  options={[{ value: "entry" as const, label: "By entry time" }, { value: "exit" as const, label: "By exit time" }]} />
                <Segmented filled label="Bucket" value={bucket} onChange={setBucket}
                  options={(["hour", "weekday", "month"] as const).map((b) => ({ value: b, label: BUCKET_NAME[b] }))} />
              </>
            )}
          </div>
        </div>
        <div role="tabpanel" aria-label={TRADES_TABS.find(([id]) => id === tab)![1]}>
          <PanelHead title={PANEL_TITLE[tab]} />
          {tab === "distribution" ? <Distribution model={model} side={side} />
            : tab === "streaks" ? <StreakView model={model} measure={measure} />
              : tab === "time" ? <TimePatterns model={model} bucket={bucket} basis={basis} />
                : <Excursions model={model} />}
        </div>
      </ReportCard>
    </section>
  );
}

// ── Settings and assumptions ───────────────────────────────────────────────

/**
 * Every setting the run recorded (`runSettings`): strategy, market and venue,
 * window, validation, capital, sizing, fees, slippage, fills, engine and data
 * source.
 */
export function RunSettingsList({ bt, strategies }: { bt: Backtest; strategies: readonly Strategy[] }) {
  const rows = runSettings(bt, strategies);
  return (
    <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4" data-run-settings-list>
      {rows.map((r) => (
        <div key={r.label} className="min-w-0">
          <dt className="text-xs text-ink-muted">{r.label}</dt>
          <dd className="break-words text-ink tabular" title={r.title}>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

// ── The report ─────────────────────────────────────────────────────────────

export type ReportView = "report" | "trades";

/**
 * The strategy report, one page: notices that change how the figures read,
 * the curve card, the headline cards, All metrics, Performance analysis,
 * Trades analysis, and the run's settings and assumptions — or, as the
 * table view, the list of trades. The chart's dock and the Research page
 * render this, so the same stored run reads the same in both.
 */
export function StrategyReportView({ bt, trades, strategies, model, view = "report", plotHeight, loadCandles, split = null,
  notices, windows, settingsNote, curveNote, onJump }: {
  bt: Backtest & { metrics: BacktestMetrics };
  trades: readonly Trade[];
  strategies: readonly Strategy[];
  model: ReportModel;
  view?: ReportView;
  plotHeight?: number;
  loadCandles?: () => Promise<Candle[]>;
  split?: { inSample: SegmentWindow; outOfSample: SegmentWindow; holdout: SegmentWindow } | null;
  /** Said before the figures (the dock's "settings differ", a stock's price series). */
  notices?: ReactNode;
  /** The run's windows table (development / validation); omitted for a chart-only run. */
  windows?: ReactNode;
  /** One sentence on where this run lives (stored in Research / a chart-only Pine run). */
  settingsNote?: ReactNode;
  /** Said under the curve card (what the validation band and markers are). */
  curveNote?: ReactNode;
  onJump?: (t: Trade) => void;
}) {
  if (view === "trades") {
    return (
      <div data-report-trades="" className="h-[min(78vh,760px)]">
        <ReportTradeList bt={bt} trades={trades} currency={model.currency} {...(onJump ? { onJump } : {})} />
      </div>
    );
  }
  return (
    <div className="space-y-3" data-strategy-report="">
      {notices}
      <ExecutionNotice bt={bt} />
      <ReconcileNotice checks={model.checks} />
      <OpenPositionStrip bt={bt} currency={model.currency} />
      <ReportCurves key={`curves-${bt.id}`} bt={bt} model={model} split={split} {...(plotHeight ? { plotHeight } : {})}
        {...(loadCandles ? { loadCandles } : {})} />
      {curveNote}
      <KeyMetricCards bt={bt} model={model} trades={trades} />
      <AllMetrics key={`metrics-${bt.id}`} bt={bt} model={model} />
      <PerformanceAnalysis key={`perf-${bt.id}`} model={model} trades={trades} />
      <TradesAnalysis key={`trades-${bt.id}`} model={model} />
      <section aria-label="Settings and assumptions" className="space-y-2" data-run-assumptions-section="">
        <SectionTitle title="Settings and assumptions" subtitle="What this run was: market, window, validation, capital, sizing, fees, slippage, fills and engine." />
        <ReportCard className="space-y-4 p-3">
          <RunSettingsList bt={bt} strategies={strategies} />
          {windows}
          <p className="text-xs text-ink-faint">Cash account, long only, no leverage, margin, funding or borrowing.{settingsNote ? <> {settingsNote}</> : null}</p>
        </ReportCard>
      </section>
    </div>
  );
}

// ── R25: the Strategy Tester's workstation views ───────────────────────────

/*
 * R25 (owner: "a complete analytical workstation, not a form with stats
 * attached"). The chart's dock reads the same run through the same building
 * blocks as the one-page report above, arranged as views of a workstation:
 * a persistent headline strip (the dock draws it), then Overview (the curve,
 * large, with the result at a glance beside it), Performance (every metric,
 * P&L by period and by signal, declines, exposure), Trades analysis
 * (distribution, streaks, time, excursions — side by side), List of trades
 * (sortable, each one inspectable and found on the chart) and Properties
 * (what ran). Nothing is computed here that the one-page report does not.
 */
export type ReportTab = "overview" | "performance" | "analysis" | "trades" | "assumptions";
export const REPORT_TABS: readonly (readonly [ReportTab, string, string])[] = [
  ["overview", "Overview", "Overview"], ["performance", "Performance", "Performance"], ["analysis", "Trades analysis", "Analysis"],
  ["trades", "List of trades", "Trades"], ["assumptions", "Properties", "Properties"],
];

/** The workstation's views; `short` labels where the dock is narrow (a phone, a laptop with the watchlist open). */
export function ReportTabBar({ tab, onChange, tradeCount, short = false }: { tab: ReportTab; onChange: (t: ReportTab) => void; tradeCount: number | null; short?: boolean }) {
  return (
    <div role="tablist" aria-label="Report" className="flex min-w-0 items-center gap-0.5 overflow-x-auto" data-report-tabs="">
      {REPORT_TABS.map(([id, long, brief]) => { const label = short ? brief : long; return (
        <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => onChange(id)} data-report-tab={id}
          className={`tvc-control inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] max-sm:h-9 ${
            tab === id ? "font-medium text-ink" : "text-ink-muted hover:text-ink"}`}>
          {label}
          {id === "trades" && tradeCount !== null && tradeCount > 0 && (
            <span className="rounded bg-surface-2 px-1 text-[11px] tabular text-ink-muted">{tradeCount.toLocaleString()}</span>
          )}
        </button>
      ); })}
    </div>
  );
}

/** A titled card of the workstation's views. */
function Panel({ title, controls, children, className = "", ...rest }: {
  title: string; controls?: ReactNode; children: ReactNode; className?: string;
} & Record<`data-${string}`, string | undefined>) {
  return (
    <ReportCard className={`min-w-0 p-3 ${className}`} {...rest}>
      <PanelHead title={title}>{controls}</PanelHead>
      {children}
    </ReportCard>
  );
}

/** The result at a glance, beside the curve: returns, risk, trades — each figure the report's own. */
export function GlanceStats({ bt, model }: { bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel }) {
  const m = bt.metrics;
  const s = model.stats;
  const cur = model.currency;
  const ann = annualizedReturnPct(m.netProfit, bt.initialCapital, model.startMs, model.endMs);
  const rdd = model.realizedDrawdown;
  const st = streaks(model.entries);
  const g = model.declines;
  const longest = g && g.periods.length ? Math.max(...g.periods.map((p) => (p.recoveredTime ?? model.endMs) - p.peakTime)) : null;
  const item = (k: string, v: ReactNode, cls = "text-ink", title?: string) => (
    <div className="flex items-baseline justify-between gap-3 py-[3px]" title={title}>
      <dt className="truncate text-ink-muted">{k}</dt><dd className={`whitespace-nowrap tabular ${cls}`}>{v}</dd>
    </div>
  );
  const group = (name: string, children: ReactNode) => (
    <div className="space-y-0.5">
      <h4 className="pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{name}</h4>
      <dl>{children}</dl>
    </div>
  );
  return (
    <ReportCard className="flex min-h-0 flex-col gap-3 overflow-y-auto p-3 text-[13px]" data-glance-stats="">
      {group("Return", <>
        {item("Gross profit", money(m.grossProfit, cur))}
        {item("Gross loss", money(m.grossLoss === 0 ? 0 : -Math.abs(m.grossLoss), cur))}
        {item("Commission paid", money(m.commissionPaid, cur), "text-ink", `${bt.commissionPct}% per fill`)}
        {item("Annualized", ann === null ? "—" : fmtPct(ann), ann === null ? "text-ink-muted" : signClass(ann),
          ann === null ? `Not meaningful under ${MIN_ANNUALIZE_DAYS} days, or the account did not survive` : "Compounded over the window")}
      </>)}
      {group("Risk", <>
        {item("Max drawdown", m.maxDrawdownPct > 0 ? `−${fmtNum(m.maxDrawdownPct)}%` : "none", m.maxDrawdownPct > 0 ? "text-down" : "text-ink", "Marked equity incl. open positions, every bar")}
        {item("Closed-trade drawdown", rdd.amount !== null && rdd.amount > 0 ? `−${fmtNum(rdd.pct)}%` : "none", "text-ink", "Realized equity only")}
        {g && item("Below a previous high", `${fmtNum(g.belowHighPct, 1)}% of the time`)}
        {longest !== null && item("Longest decline", durationText(longest), "text-ink", "High to high (or to the end, if not recovered)")}
        {model.exposure && item("Time in the market", `${fmtNum(model.exposure.timeInMarketPct, 1)}%`)}
      </>)}
      {group("Trades", <>
        {item("Entries · exit legs", `${s.entries} · ${m.totalTrades}`)}
        {item("Avg win", s.avgWin === null ? "—" : money(s.avgWin, cur), s.avgWin === null ? "text-ink-muted" : "text-up")}
        {item("Avg loss", s.avgLoss === null ? "—" : money(s.avgLoss, cur), s.avgLoss === null ? "text-ink-muted" : "text-down")}
        {item("Avg win ÷ avg loss", s.winLossRatio === null ? "—" : fmtNum(s.winLossRatio))}
        {item("Largest win", s.largestWin === null ? "—" : money(s.largestWin, cur))}
        {item("Largest loss", s.largestLoss === null ? "—" : money(s.largestLoss, cur))}
        {item("Avg holding time", durationText(s.avgHoldMs))}
        {st && item("Longest losing streak", st.longestLoss ? `${st.longestLoss.count} in a row` : "none")}
      </>)}
    </ReportCard>
  );
}

/** Performance: every metric beside P&L by period and by signal; then declines and exposure. */
function PerformanceView({ bt, model, trades, wide, narrow = false }: { bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel; trades: readonly Trade[]; wide: boolean; narrow?: boolean }) {
  return (
    <div className={`grid gap-3 ${wide ? "grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" : "grid-cols-1"}`} data-performance-analysis="">
      <ReportCard className={`min-w-0 pb-2 pt-3 ${narrow ? "px-3" : "px-4"}`}><MetricsTable bt={bt} model={model} narrow={narrow} /></ReportCard>
      <div className="flex min-w-0 flex-col gap-3">
        <ReportCard className="min-w-0 p-3"><Periodic model={model} /></ReportCard>
        <ReportCard className="min-w-0 p-3"><Breakdown model={model} trades={trades} /></ReportCard>
      </div>
      <Panel title="Growth and decline" className={wide ? "col-span-2" : ""}><GrowthDecline model={model} /></Panel>
      <ReportCard className={`min-w-0 p-3 ${wide ? "col-span-2" : ""}`}><ExposureView model={model} /></ReportCard>
    </div>
  );
}

/** Trades analysis: four views side by side, each with its own options. */
function AnalysisView({ model, wide }: { model: ReportModel; wide: boolean }) {
  const [side, setSide] = useState<"all" | "long" | "short">("all");
  const [measure, setMeasure] = useState<"count" | "amount">("count");
  const [bucket, setBucket] = useState<TimeBucket>("weekday");
  const [basis, setBasis] = useState<"entry" | "exit">("entry");
  const n = model.stats.entries;
  const shorts = model.entries.some((e) => e.side === "short");
  return (
    <div className="space-y-2" data-trades-analysis="">
      {n > 0 && n < LOW_SAMPLE_WINDOW && (
        <p className="text-xs text-warn" data-low-sample>{n} closed {n === 1 ? "entry" : "entries"} — a handful of outcomes, not a pattern.</p>
      )}
      <div className={`grid gap-3 ${wide ? "grid-cols-2" : "grid-cols-1"}`}>
        <Panel title="Returns distribution" data-analysis="distribution" controls={shorts ? (
          <Segmented filled label="Side" value={side} onChange={setSide}
            options={[{ value: "all" as const, label: "All" }, { value: "long" as const, label: "Long" }, { value: "short" as const, label: "Short" }]} />
        ) : <span className="text-xs text-ink-faint">long entries only</span>}>
          <Distribution model={model} side={shorts ? side : "all"} />
        </Panel>
        <Panel title="Winning and losing streaks" data-analysis="streaks" controls={
          <Segmented filled label="Streak measure" value={measure} onChange={setMeasure}
            options={[{ value: "count" as const, label: "Count" }, { value: "amount" as const, label: "Amount" }]} />}>
          <StreakView model={model} measure={measure} />
        </Panel>
        <Panel title="Results by time (UTC)" data-analysis="time" controls={<>
          <Segmented filled label="Time of" value={basis} onChange={setBasis}
            options={[{ value: "entry" as const, label: "Entry" }, { value: "exit" as const, label: "Exit" }]} />
          <Segmented filled label="Bucket" value={bucket} onChange={setBucket}
            options={(["hour", "weekday", "month"] as const).map((b) => ({ value: b, label: BUCKET_NAME[b] }))} />
        </>}>
          <TimePatterns model={model} bucket={bucket} basis={basis} />
        </Panel>
        <Panel title="Trade excursions" data-analysis="excursions"><Excursions model={model} /></Panel>
      </div>
    </div>
  );
}

/**
 * The body of one workstation view. The dock draws the tab bar and the
 * headline strip; this fills the rest. `width` is the dock's measured width.
 */
export function ReportWorkspace({ tab, bt, trades, strategies, model, width, loadCandles, onShowOnChart, selectedTrade, onSelectTrade,
  notices, windows, settingsNote, tradeActions }: {
  tab: ReportTab;
  bt: Backtest & { metrics: BacktestMetrics };
  trades: readonly Trade[];
  strategies: readonly Strategy[];
  model: ReportModel;
  width: number;
  loadCandles?: () => Promise<Candle[]>;
  onShowOnChart?: (t: Trade) => void;
  selectedTrade: string | null;
  onSelectTrade: (key: string | null) => void;
  notices?: ReactNode;
  windows?: ReactNode;
  settingsNote?: ReactNode;
  tradeActions?: ReactNode;
}) {
  const marks = useMemo(() => curveMarks(model, trades), [model, trades]);
  /* R25 review: a selected SECOND leg (#6 of an entry opened by #5) must emphasise its entry's dot, keyed by the first leg. */
  const selectedMark = useMemo(() => {
    if (selectedTrade === null) return null;
    const t = trades.find((x) => String(x.tradeNo) === selectedTrade);
    if (!t) return selectedTrade;
    const first = trades.filter((x) => x.direction === t.direction && x.entryTime === t.entryTime).reduce((a, b) => (b.tradeNo < a.tradeNo ? b : a), t);
    return String(first.tradeNo);
  }, [selectedTrade, trades]);
  const wide = width >= 1000;
  const phone = width > 0 && width < 640;
  /* R25: a dot clicked on the curve is inspected right under it (the list view has the full inspector). */
  const inspected = selectedTrade ? (
    <TradeInspectorLine selected={selectedTrade} trades={trades} commissionPct={Number.isFinite(bt.commissionPct) ? bt.commissionPct : null}
      currency={model.currency} excursionAllowance={excursionAllowanceOf(bt)} onSelect={onSelectTrade}
      {...(onShowOnChart ? { onShowOnChart } : {})} />
  ) : null;
  if (tab === "overview" && phone) {
    // R25 (phones): the curve keeps a readable fixed height and the view scrolls; the glance figures follow it.
    return (
      <div className="space-y-2 p-2" data-report-view="overview">
        {notices}
        <ExecutionNotice bt={bt} />
        <ReconcileNotice checks={model.checks} />
        <OpenPositionStrip bt={bt} currency={model.currency} />
        <ReportCurves key={`curves-${bt.id}`} bt={bt} model={model} plotHeight={260} compact marks={marks} selected={selectedMark}
          onMarkClick={onSelectTrade} {...(loadCandles ? { loadCandles } : {})} />
        {inspected}
        <GlanceStats bt={bt} model={model} />
      </div>
    );
  }
  if (tab === "overview") {
    return (
      <div className="flex h-full min-h-0 flex-col gap-2 p-2" data-report-view="overview">
        {notices}
        <ExecutionNotice bt={bt} />
        <ReconcileNotice checks={model.checks} />
        <OpenPositionStrip bt={bt} currency={model.currency} />
        <div className={`min-h-0 flex-1 ${wide ? "grid grid-cols-[minmax(0,1fr)_264px] gap-2" : "flex flex-col"}`}>
          <ReportCurves key={`curves-${bt.id}`} bt={bt} model={model} fill marks={marks} selected={selectedMark}
            onMarkClick={onSelectTrade} {...(loadCandles ? { loadCandles } : {})} />
          {wide && <GlanceStats bt={bt} model={model} />}
        </div>
        {inspected}
      </div>
    );
  }
  if (tab === "trades") {
    return (
      <div className={phone ? "h-[min(70vh,560px)] p-2" : "h-full min-h-0 p-2"} data-report-view="trades" data-report-trades="">
        <TradeWorkbench trades={trades} commissionPct={Number.isFinite(bt.commissionPct) ? bt.commissionPct : null}
          currency={model.currency} excursionAllowance={excursionAllowanceOf(bt)} selected={selectedTrade} onSelect={onSelectTrade}
          wide={width >= 1000} phone={phone} actions={tradeActions} {...(onShowOnChart ? { onShowOnChart } : {})} />
      </div>
    );
  }
  return (
    <div className="space-y-3 p-2" data-report-view={tab}>
      {tab === "performance" && <PerformanceView key={`perf-${bt.id}`} bt={bt} model={model} trades={trades} wide={width >= 940} narrow={phone} />}
      {tab === "analysis" && <AnalysisView key={`analysis-${bt.id}`} model={model} wide={width >= 900} />}
      {tab === "assumptions" && (
        <section aria-label="Settings and assumptions" className="space-y-2" data-run-assumptions-section="">
          <ReportCard className="space-y-4 p-3">
            <RunSettingsList bt={bt} strategies={strategies} />
            {windows}
            <p className="text-xs text-ink-faint">Cash account, long only, no leverage, margin, funding or borrowing.{settingsNote ? <> {settingsNote}</> : null}</p>
          </ReportCard>
        </section>
      )}
    </div>
  );
}

/** The one-page report's list of trades: the workbench with its own selection. */
function ReportTradeList({ bt, trades, currency, onJump }: {
  bt: Backtest; trades: readonly Trade[]; currency: string | null; onJump?: (t: Trade) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <TradeWorkbench trades={trades} commissionPct={Number.isFinite(bt.commissionPct) ? bt.commissionPct : null}
      currency={currency} excursionAllowance={excursionAllowanceOf(bt)} selected={selected} onSelect={setSelected}
      {...(onJump ? { onShowOnChart: onJump } : {})} />
  );
}
