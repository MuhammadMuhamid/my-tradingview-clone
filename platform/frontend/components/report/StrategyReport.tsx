"use client";
/**
 * R20-03A — the strategy report, shared by the chart's Strategy Tester and the
 * Research run page.
 *
 * Every figure comes from `lib/strategyReport.ts` (the one derivation module)
 * over a STORED run: its trade rows, its stored equity curve and its headline
 * metrics. Opening, switching tabs or changing the chart never re-runs
 * anything; a run is shown as the historical record it is. The only fetch made
 * here is the buy-and-hold benchmark's candles, and only when asked for.
 */
import { useMemo, useState, type ReactNode } from "react";
import { EquityCurve, type CurveUnit, type EquityView } from "@/components/EquityCurve";
import { Metrics } from "@/components/Metrics";
import { Button, Notice } from "@/components/ui";
import { fmtNum, fmtPct, fmtPrice, signClass } from "@/lib/format";
import { LOW_SAMPLE_WINDOW, runSettings } from "@/lib/backtestFigures";
import {
  annualizedReturnPct, breakevensAmongLosses, buyAndHold, declinePeriods, defaultPeriod, durationText, entriesOf,
  entryKeysOf, excursionAllowanceOf, excursionSummary, exposure, unreliableExcursionLegs, markedDrawdown, MIN_ANNUALIZE_DAYS,
  MAX_PERIOD_ROWS, openAtEnd, periodCount, periodic, PERIODS, pnlByExitReason, pnlBySide, realizedDrawdown, realizedSeries,
  reconcile, reportWindow, returnHistogram, runCurrency, streaks, timeBuckets, tradeStats,
  type Benchmark, type DeclineSummary, type Exposure, type GroupRow, type MarkedDrawdown, type OpenAtEnd, type Period,
  type ReconcileCheck, type ReportEntry,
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

// ── Context: what this run is ───────────────────────────────────────────────

/**
 * What this run is, then what it assumed — read from the RUN (`runSettings`),
 * not from the chart's current settings: a historical run keeps its own.
 *
 * R23 D6: the identity (strategy, market and venue, interval, window,
 * validation) is one line that is always on screen; the execution
 * assumptions follow as a short line with the capital, fee and slippage in
 * its summary and the full wording one click away. The same component in the
 * chart's dock and on the Research page, so a reopened run reads the same.
 */
export function RunAssumptions({ bt, strategies, compact = false }: {
  bt: Backtest; strategies: readonly Strategy[];
  /** R24 F: the dock keeps the identity to one line (its full text on hover; every row is under Assumptions). */
  compact?: boolean;
}) {
  const rows = runSettings(bt, strategies);
  const currency = runCurrency(bt);
  const find = (label: string) => rows.find((r) => r.label === label);
  const short: Record<string, string> = { "Window requested (UTC)": "Window (UTC)", "Validation split": "Validation", Symbol: "Market", Timeframe: "Interval" };
  const line = (labels: readonly string[]) => labels.map(find).filter((r) => r !== undefined).map((r, i) => (
    <span key={r.label} title={r.title}>
      {i > 0 && <span aria-hidden="true" className="px-1.5 text-ink-faint">·</span>}
      <span className="text-ink-faint">{short[r.label] ?? r.label}</span>{" "}
      <span className="text-ink">{r.value}{r.label === "Initial capital" && currency && !r.value.includes(currency) ? ` ${currency}` : ""}</span>
    </span>
  ));
  // R22-06: the validation split too — except on a stress window, which has none.
  const identity = ["Strategy", "Symbol", "Timeframe", "Window requested (UTC)", ...(bt.stressRunId ? [] : ["Validation split"])];
  const execution = ["Initial capital", "Position size", "Commission", "Slippage", "Entry fills"];
  const capital = find("Initial capital");
  const slip = find("Slippage");
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-0.5 text-xs text-ink-muted" data-run-assumptions>
      <p data-run-identity className={compact ? "flex min-w-0 items-baseline" : undefined}>
        <span className={compact ? "min-w-0 truncate" : undefined}
          title={compact ? identity.map(find).filter((r) => r !== undefined).map((r) => `${short[r.label] ?? r.label} ${r.value}`).join(" · ") : undefined}>
          {line(identity)}
        </span>
        <span aria-hidden="true" className="shrink-0 px-1.5 text-ink-faint">·</span>
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} data-run-execution-toggle
          title="The run's capital, sizing, fees, slippage and fills"
          className="shrink-0 rounded text-ink-faint underline-offset-2 hover:text-ink hover:underline">
          Assumptions: {capital ? `${capital.value}${currency && !capital.value.includes(currency) ? ` ${currency}` : ""}` : "—"}
          {" · "}{Number.isFinite(bt.commissionPct) ? `${bt.commissionPct}% per fill` : "fee as the script declares"}
          {" · "}{slip ? slip.value.replace(/ per fill$/, "") : "—"} slippage {open ? "‹" : "›"}
        </button>
      </p>
      {/* In the DOM either way (a reader's find-in-page, a test), shown on request. */}
      <p data-run-execution hidden={!open}>{line(execution)}</p>
    </div>
  );
}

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
 * R23 D6 — the head of the report: what ran, then the key-performance strip,
 * any reconcile notice and an open position. The chart's dock and the
 * Research page render THIS, so the same stored run reads the same in both.
 */
export function RunReportHead({ bt, trades, strategies, model, compact = false, children }: {
  bt: Backtest & { metrics: BacktestMetrics };
  trades: readonly Trade[];
  strategies: readonly Strategy[];
  model: ReportModel | null;
  compact?: boolean;
  /** Said between the identity and the figures (the dock's "settings differ" note). */
  children?: ReactNode;
}) {
  return (
    <div className="space-y-2" data-run-report-head>
      <RunAssumptions bt={bt} strategies={strategies} compact={compact} />
      {children}
      <Metrics m={bt.metrics} initialCapital={bt.initialCapital} compact={compact}
        currency={model?.currency ?? null} drawdown={model?.marked ?? null}
        openUnrealized={model?.openAtEnd?.unrealized ?? null}
        breakevens={trades.length > 0 && model ? breakevensAmongLosses(bt.metrics, model.stats) : null} />
      {model && <ReconcileNotice checks={model.checks} />}
      <OpenPositionStrip bt={bt} currency={model?.currency ?? null} />
    </div>
  );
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

// ── Curves ──────────────────────────────────────────────────────────────────

const VIEWS: readonly [EquityView, string][] = [["equity", "Equity"], ["realized", "Realized P&L"], ["drawdown", "Drawdown"]];

/**
 * Equity / cumulative realized P&L / drawdown of one stored run, with the
 * basis and units said under the chart, and an optional buy-and-hold line
 * that is fetched only when asked for.
 */
export function ReportCurves({ bt, model, split = null, className = "h-[260px]", loadCandles, title, fill = false }: {
  bt: Backtest;
  model: ReportModel;
  split?: { inSample: SegmentWindow; outOfSample: SegmentWindow; holdout: SegmentWindow } | null;
  className?: string;
  /** The run's own candles over its window; offered as buy & hold when given. */
  loadCandles?: () => Promise<Candle[]>;
  /** Rendered at the start of the control row (a card title, for instance). */
  title?: (view: EquityView) => ReactNode;
  /**
   * R23 D6: fill the parent's height (the chart's dock), the plot taking what
   * the controls and notes leave; `className` is ignored. The plot resizes
   * with the dock (the chart library observes its box).
   */
  fill?: boolean;
}) {
  const [view, setView] = useState<EquityView>("equity");
  /** R23 D6: money in the run's currency, or % of the initial capital. */
  const [unit, setUnit] = useState<CurveUnit>("money");
  const [bench, setBench] = useState<{ state: "off" | "loading" | "on" | "none" | "failed"; data: Benchmark | null }>({ state: "off", data: null });
  const cur = model.currency;
  const curve = bt.equityCurve ?? [];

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
  const note = view === "equity"
    ? `Marked equity ${inUnit}: capital + realized P&L + any open position at each bar's close.`
      // Recheck LOW-5: said only when the stored curve demonstrably misses depth the run measured
      // (an older run stored every Nth point; newer runs keep each bucket's peak and trough).
      + (m && m.sampled ? ` The stored curve holds ${curve.length.toLocaleString()} points, not every bar; its deepest point is shallower than the headline drawdown, which was measured on every bar.` : "")
      + (model.openAtEnd ? ` It ends ${money(Math.abs(model.openAtEnd.unrealized), cur)} ${model.openAtEnd.unrealized >= 0 ? "above" : "below"} capital + closed net: a position still open at the last close.` : "")
    : view === "realized"
      ? `Cumulative realized P&L ${unit === "pct" ? "as % of the initial capital" : `in ${cur ?? "the quote currency"}`}: closed legs, net of costs, a step at each exit. Open positions are not included.`
      : m && m.sampled
        ? `Marked drawdown, % of the running peak at each bar's low. The stored curve is sampled: its deepest point is −${fmtNum(m.pct)}%; the headline −${fmtNum(m.headlinePct)}% was measured on every bar.`
        : "Marked drawdown, % of the running peak at each bar's low (open positions included).";

  return (
    <div className={fill ? "flex h-full min-h-0 flex-col gap-1" : "space-y-1"} data-report-curves>
      <div className="flex flex-wrap items-center gap-2">
        {title?.(view)}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-xs text-ink-faint">initial {fmtNum(bt.initialCapital, 0)}{cur ? ` ${cur}` : ""}</span>
          <div role="group" aria-label="Curve" className="flex">
            {VIEWS.map(([v, label]) => (
              <Button key={v} variant="ghost" pressed={view === v} onClick={() => setView(v)}>{label}</Button>
            ))}
          </div>
          {view !== "drawdown" && (
            <div role="group" aria-label="Units" className="flex">
              <Button variant="ghost" pressed={unit === "money"} onClick={() => setUnit("money")}
                title={`Amounts in ${cur ?? "the quote currency"}`}>{cur ?? "Amount"}</Button>
              <Button variant="ghost" pressed={unit === "pct"} onClick={() => setUnit("pct")}
                title="As % of the initial capital">%</Button>
            </div>
          )}
          {loadCandles && (
            <Button variant="ghost" pressed={bench.state === "on"} disabled={bench.state === "loading"}
              title="Compare with buying and holding the same market with the same capital and commission"
              onClick={() => void toggleBench()}>
              {bench.state === "loading" ? "Loading…" : "Buy & hold"}
            </Button>
          )}
        </div>
      </div>
      {curve.length > 0
        ? <EquityCurve points={curve} initialCapital={bt.initialCapital} view={view} split={split}
            realized={model.realized} benchmark={bench.state === "on" ? bench.data?.points ?? null : null}
            unit={unit} currency={cur}
            className={fill ? "min-h-0 flex-1" : className} />
        : <div className="py-10 text-center text-ink-faint">No equity data</div>}
      {/* In the dock the basis is one line (its full wording on hover), so the plot keeps the height. */}
      <p className={`px-1 text-xs text-ink-faint ${fill ? "truncate" : ""}`} title={fill ? note : undefined} data-curve-basis={view}>{note}</p>
      {bench.state === "on" && bench.data && (
        <p className="px-1 text-xs text-ink-muted" data-benchmark-note>
          Buy & hold: <span className={signClass(bench.data.netPct)}>{fmtPct(bench.data.netPct)}</span>{" "}
          ({money(bench.data.net, cur)}) — the same capital bought at the first bar&apos;s open ({day(bench.data.firstBarTime)})
          and sold at the last close ({day(bench.data.lastBarTime)}), paying {bt.commissionPct}% each way; no slippage or spread.
          {view !== "equity" && " Drawn on the Equity view."}
          {bench.data.partial && ` The candles start ${day(bench.data.firstBarTime)}, after the run's first bar, so it covers less of the window.`}
          {bench.data.partialEnd && ` The candles end ${day(bench.data.lastBarTime)}, before the run's last bar, so it covers less of the window.`}
        </p>
      )}
      {bench.state === "none" && <p className="px-1 text-xs text-ink-faint">No candles in this run&apos;s window to compare with.</p>}
      {bench.state === "failed" && <p className="px-1 text-xs text-warn">The candles for buy & hold could not be read.</p>}
    </div>
  );
}

// ── All metrics ─────────────────────────────────────────────────────────────

function Row({ label, value, note, valueClass = "text-ink" }: { label: string; value: string; note?: string; valueClass?: string }) {
  return (
    <tr className="border-b border-border/50">
      <th scope="row" className="py-1 pr-4 text-left font-normal text-ink-muted">{label}</th>
      <td className={`whitespace-nowrap py-1 pr-4 text-right tabular ${valueClass}`}>{value}</td>
      <td className="py-1 text-xs text-ink-faint">{note ?? ""}</td>
    </tr>
  );
}

/** Every figure the run recorded or the report derives, one disclosure away. */
export function AllMetrics({ bt, model, defaultOpen = false }: {
  bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel;
  /** R24 F: the dock's Performance view opens on the table rather than on a disclosure. */
  defaultOpen?: boolean;
}) {
  const m = bt.metrics;
  const s = model.stats;
  const cur = model.currency;
  const days = (model.endMs - model.startMs) / 86_400_000;
  const ann = annualizedReturnPct(m.netProfit, bt.initialCapital, model.startMs, model.endMs);
  const dd = model.marked;
  const rdd = model.realizedDrawdown;
  const none = s.entries === 0;
  return (
    <details className="rounded-md border border-border" data-all-metrics open={defaultOpen || undefined}>
      <summary className="cursor-pointer select-none px-4 py-2 text-xs font-medium text-ink-muted hover:text-ink">All metrics</summary>
      <div className="overflow-x-auto px-4 pb-3">
        <table className="w-full min-w-[520px] text-sm">
          <tbody>
            <Row label="Net P&L (closed)" value={`${money(m.netProfit, cur)} · ${fmtPct(m.netProfitPct)}`} valueClass={tone(m.netProfit)}
              note="net of commission, slippage and spread" />
            <Row label="Gross profit" value={money(m.grossProfit, cur)} note="winning legs, net" />
            <Row label="Gross loss" value={money(m.grossLoss === 0 ? 0 : -Math.abs(m.grossLoss), cur)} note="losing legs, net" />
            <Row label="Commission paid" value={money(m.commissionPaid, cur)} note={`${bt.commissionPct}% per fill`} />
            {m.openTrade && (
              <Row label="Open position (unrealized)" value={`${money(m.openTrade.unrealizedPnl, cur)} · ${fmtPct(m.openTrade.unrealizedPnlPct)}`}
                valueClass={signClass(m.openTrade.unrealizedPnl)} note="marked at the last close; not in the net P&L" />
            )}
            {!m.openTrade && model.openAtEnd && (
              <Row label="Open position at the end (unrealized)" value={money(model.openAtEnd.unrealized, cur)}
                valueClass={tone(model.openAtEnd.unrealized)}
                note={`the curve's last mark (${day(model.openAtEnd.at)}) minus capital + closed net; this run did not record the position itself; not in the net P&L`} />
            )}
            <Row label="Max drawdown (equity, incl. open)" value={m.maxDrawdownPct > 0 ? `−${fmtNum(m.maxDrawdownPct)}%${dd && !dd.sampled && dd.amount !== null && dd.amount > 0 ? ` · ${money(dd.amount, cur)}` : ""}` : "none"}
              note={dd && dd.troughTime !== null
                ? dd.peakTime === null
                  // Recheck: no intrabar lows on record for this run — the peak and any recovery are unknown, not absent.
                  ? `deepest stored point ${day(dd.troughTime)}; peak and recovery not on record for this run`
                  : `${dd.sampled ? "deepest stored point " : ""}${day(dd.peakTime)} → ${day(dd.troughTime)}, ${dd.recoveredTime !== null ? `recovered ${day(dd.recoveredTime)}` : "not recovered by the end"}`
                : "peak-to-trough of marked equity (capital + realized + open position at each bar's low), % of the peak"} />
            <Row label="Max drawdown (closed trades only)" value={rdd.amount !== null && rdd.amount > 0 ? `−${fmtNum(rdd.pct)}% · ${money(rdd.amount, cur)}` : "none"}
              note={rdd.troughTime !== null ? `realized equity, ${day(rdd.peakTime)} → ${day(rdd.troughTime)}` : "realized equity never fell below a previous peak"} />
            <Row label="Entries / exit legs" value={`${s.entries} / ${bt.metrics.totalTrades}`} />
            <Row label="Wins / losses / breakevens" value={none ? "—" : `${s.wins} / ${s.losses} / ${s.breakevens}`}
              note="per entry; breakeven = exactly zero net P&L" />
            <Row label="Average win" value={s.avgWin === null ? "—" : `${money(s.avgWin, cur)} · ${fmtPct(s.avgWinPct)}`} valueClass={s.avgWin === null ? "text-ink-muted" : "text-up"} />
            <Row label="Average loss" value={s.avgLoss === null ? "—" : `${money(s.avgLoss, cur)} · ${fmtPct(s.avgLossPct)}`} valueClass={s.avgLoss === null ? "text-ink-muted" : "text-down"} />
            <Row label="Avg win ÷ avg loss" value={s.winLossRatio === null ? "—" : fmtNum(s.winLossRatio)}
              note={s.winLossRatio === null && !none ? "needs at least one win and one loss" : undefined} />
            <Row label="Largest win" value={money(s.largestWin, cur)} />
            <Row label="Largest loss" value={money(s.largestLoss, cur)} />
            <Row label="Expectancy" value={money(s.expectancy, cur)} note="mean net P&L per entry" valueClass={signClass(s.expectancy)} />
            <Row label="Avg holding time" value={durationText(s.avgHoldMs)}
              note={none ? "no closed entries" : `wins ${durationText(s.avgHoldWinMs)} · losses ${durationText(s.avgHoldLossMs)}`} />
            <Row label="Annualized return" value={ann === null ? "—" : fmtPct(ann)}
              note={ann === null ? (days < MIN_ANNUALIZE_DAYS ? `not meaningful under ${MIN_ANNUALIZE_DAYS} days (bars covered: ${Math.floor(days)} days)` : "not defined: the account did not survive") : "compounded over the window"} />
            {m.legWinRatePct !== undefined && <Row label="Win rate per exit leg" value={`${fmtNum(m.legWinRatePct, 1)}%`} />}
            {m.legProfitFactor !== undefined && <Row label="Profit factor per exit leg" value={m.legProfitFactor === null ? "no losing legs" : fmtNum(m.legProfitFactor)} />}
            {m.slEntries !== undefined && <Row label="Entries stopped out" value={`${m.slEntries}${m.slLossRatePct !== undefined ? ` · ${fmtNum(m.slLossRatePct, 1)}% at a loss` : ""}`} />}
            {m.tpEntries !== undefined && <Row label="Entries reaching a take-profit" value={String(m.tpEntries)} />}
          </tbody>
        </table>
      </div>
    </details>
  );
}

// ── Analysis ────────────────────────────────────────────────────────────────

export type AnalysisTab = "distribution" | "streaks" | "periodic" | "time" | "breakdown" | "excursions" | "growth" | "exposure";
const ALL_TABS: readonly [AnalysisTab, string][] = [
  ["distribution", "Distribution"], ["streaks", "Streaks"], ["periodic", "Periodic"], ["time", "Time patterns"], ["breakdown", "Breakdown"],
  ["excursions", "Excursions"], ["growth", "Growth & decline"], ["exposure", "Exposure"],
];

/** A diverging bar: P&L scaled to the largest magnitude in its table. */
function NetBar({ net, scale }: { net: number; scale: number }) {
  const w = scale > 0 ? Math.min(50, (Math.abs(net) / scale) * 50) : 0;
  return (
    <div className="relative h-2 w-full min-w-[80px] rounded-sm bg-surface-2" aria-hidden="true">
      <div className="absolute inset-y-0 left-1/2 w-px bg-border-strong" />
      {w > 0 && <div className={`absolute inset-y-0 ${net >= 0 ? "left-1/2 bg-up" : "right-1/2 bg-down"}`} style={{ width: `${w}%` }} />}
    </div>
  );
}

function GroupTable({ rows, currency, label, empty }: { rows: readonly GroupRow[]; currency: string | null; label: string; empty: string }) {
  if (rows.every((r) => r.count === 0)) return <p className="py-4 text-center text-sm text-ink-faint">{empty}</p>;
  const scale = Math.max(...rows.map((r) => Math.abs(r.net)));
  return (
    <div className="max-h-[320px] overflow-x-auto overflow-y-auto">
      <table className="w-full min-w-[520px] text-sm tabular">
        <thead>
          <tr className="border-b border-border text-left text-xs text-ink-muted">
            <th className="px-2 py-1.5 font-medium">{label}</th>
            <th className="px-2 py-1.5 text-right font-medium">Trades</th>
            <th className="px-2 py-1.5 text-right font-medium">W / L / BE</th>
            <th className="px-2 py-1.5 text-right font-medium">Net P&L</th>
            <th className="w-1/3 px-2 py-1.5 font-medium"><span className="sr-only">Net P&L bar</span></th>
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
              <td className="px-2 py-1">{r.count > 0 && <NetBar net={r.net} scale={scale} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Distribution({ model }: { model: ReportModel }) {
  const h = returnHistogram(model.entries);
  const s = model.stats;
  if (!h) return <p className="py-4 text-center text-sm text-ink-faint">No closed trades — there is no distribution to draw.</p>;
  const top = Math.max(...h.bins.map((b) => b.win + b.loss + b.breakeven));
  const share = (n: number): string => `${fmtNum((n / s.entries) * 100, 1)}%`;
  return (
    <div className="flex flex-wrap gap-6">
      <figure className="min-w-[260px] flex-1" aria-label="Net return per entry">
        <div className="flex h-36 items-end gap-0.5 border-b border-border">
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
        <figcaption className="mt-1 flex justify-between text-xs text-ink-faint tabular">
          <span>{fmtNum(h.bins[0]!.from)}%</span>
          <span>net return per entry, {fmtNum(h.width)}% bins</span>
          <span>{fmtNum(h.bins.at(-1)!.to)}%</span>
        </figcaption>
      </figure>
      <dl className="grid min-w-[220px] grid-cols-[auto_auto_auto] content-start gap-x-4 gap-y-1 text-sm tabular">
        <dt className="text-up">Winning</dt><dd className="text-right">{s.wins}</dd><dd className="text-right text-ink-muted">{share(s.wins)}</dd>
        <dt className="text-down">Losing</dt><dd className="text-right">{s.losses}</dd><dd className="text-right text-ink-muted">{share(s.losses)}</dd>
        <dt className="text-ink-muted">Breakeven</dt><dd className="text-right">{s.breakevens}</dd><dd className="text-right text-ink-muted">{share(s.breakevens)}</dd>
        <dt className="text-ink-muted">Avg win</dt><dd className="col-span-2 text-right">{fmtPct(s.avgWinPct)}</dd>
        <dt className="text-ink-muted">Avg loss</dt><dd className="col-span-2 text-right">{fmtPct(s.avgLossPct)}</dd>
      </dl>
    </div>
  );
}

function StreakTable({ model }: { model: ReportModel }) {
  const st = streaks(model.entries);
  if (!st) return <p className="py-4 text-center text-sm text-ink-faint">A streak needs at least two closed entries.</p>;
  const cur = model.currency;
  const row = (label: string, x: typeof st.longestWin) => (
    <Row label={label} value={x ? `${x.count} in a row · ${money(x.amount, cur)}` : "none"}
      note={x ? `${day(x.from)} → ${day(x.to)}` : undefined} valueClass={x ? signClass(x.amount) : "text-ink-muted"} />
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[420px] text-sm"><tbody>
        {row("Longest winning streak", st.longestWin)}
        {row("Longest losing streak", st.longestLoss)}
      </tbody></table>
    </div>
  );
}

function Periodic({ model }: { model: ReportModel }) {
  const offered = PERIODS.filter((p) => periodCount(model.startMs, model.endMs, p) <= MAX_PERIOD_ROWS);
  const [period, setPeriod] = useState<Period>(() => {
    const d = defaultPeriod(model.startMs, model.endMs);
    return offered.includes(d) ? d : offered.at(-1) ?? "year";
  });
  const shown: Period = offered.includes(period) ? period : offered.at(-1) ?? "year";
  return (
    <div className="space-y-2">
      <div role="group" aria-label="Period" className="flex flex-wrap gap-1">
        {offered.map((p) => (
          <Button key={p} variant="ghost" pressed={shown === p} onClick={() => setPeriod(p)}>
            {p === "day" ? "Daily" : p === "week" ? "Weekly" : p === "month" ? "Monthly" : p === "quarter" ? "Quarterly" : "Yearly"}
          </Button>
        ))}
      </div>
      <GroupTable rows={periodic(model.entries, shown, model.startMs, model.endMs)} currency={model.currency}
        label="Period (UTC)" empty="No closed trades in this window." />
    </div>
  );
}

function TimePatterns({ model }: { model: ReportModel }) {
  const [bucket, setBucket] = useState<TimeBucket>("weekday");
  const [basis, setBasis] = useState<"entry" | "exit">("entry");
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-3">
        <div role="group" aria-label="Bucket" className="flex gap-1">
          {(["hour", "weekday", "month"] as const).map((b) => (
            <Button key={b} variant="ghost" pressed={bucket === b} onClick={() => setBucket(b)}>
              {b === "hour" ? "Hour" : b === "weekday" ? "Day of week" : "Month"}
            </Button>
          ))}
        </div>
        <div role="group" aria-label="Time of" className="flex gap-1">
          {(["entry", "exit"] as const).map((b) => (
            <Button key={b} variant="ghost" pressed={basis === b} onClick={() => setBasis(b)}>
              {b === "entry" ? "By entry time" : "By exit time"}
            </Button>
          ))}
        </div>
      </div>
      <GroupTable rows={timeBuckets(model.entries, bucket, basis)} currency={model.currency}
        label={`${bucket === "hour" ? "Hour" : bucket === "weekday" ? "Day" : "Month"} (UTC, ${basis})`}
        empty="No closed trades in this window." />
    </div>
  );
}

function Breakdown({ model, trades }: { model: ReportModel; trades: readonly Trade[] }) {
  const sides = pnlBySide(model.entries);
  return (
    <div className="space-y-3">
      <GroupTable rows={pnlByExitReason(trades)} currency={model.currency}
        label="Exit signal (per leg)" empty="No closed trades in this window." />
      <p className="text-xs text-ink-faint">
        By the signal that closed each leg — the run does not record which signal opened an entry.
      </p>
      {sides.length > 1
        ? <GroupTable rows={sides} currency={model.currency} label="Side" empty="" />
        : sides.length === 1 && <p className="text-xs text-ink-faint">{sides[0]!.label} only: every entry in this run is on one side.</p>}
    </div>
  );
}

/**
 * R23 D6: the engine's bar-based run-up and adverse move per entry, against
 * what the entry kept. One column per entry, in time order; the run's own
 * figures, not a reconstruction.
 */
function Excursions({ model }: { model: ReportModel }) {
  if (model.entries.length === 0) return <p className="py-4 text-center text-sm text-ink-faint">{noRows(model, "no excursions to show")}</p>;
  const withheld = model.unreliableEntries.size;
  const unreliable = (
    <p data-excursions-unreliable className="text-sm text-ink-faint">
      {withheld === model.entries.length ? "Run-up and adverse moves were not reliably recorded for this run" : `${withheld} of ${model.entries.length} entries are left out: their run-up and adverse moves were not reliably recorded`}
      {" "}— stored values below the trade&apos;s own move, beyond its slippage and spread (runs computed before the engine counted each
      trade&apos;s exit bar). They are not shown. A new run records them.
    </p>
  );
  if (withheld === model.entries.length) return <div className="py-4 text-center">{unreliable}</div>;
  const x = excursionSummary(model.entries, model.unreliableEntries);
  if (!x) return <p className="py-4 text-center text-sm text-ink-faint">This run did not record run-up and adverse moves for its trades.</p>;
  const top = Math.max(...x.rows.map((r) => Math.max(r.runUpPct, r.returnPct, 0)), 0.0001);
  const bottom = Math.max(...x.rows.map((r) => Math.max(r.adversePct, -r.returnPct, 0)), 0.0001);
  const scale = (v: number, of: number): string => `${Math.min(100, (v / of) * 100)}%`;
  const rows = x.rows.length > 200 ? x.rows.slice(-200) : x.rows;
  return (
    <div className="space-y-2">
      <figure aria-label="Run-up and adverse move per entry" className="space-y-1">
        <div className="flex h-40 gap-px" data-excursion-chart>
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
        <figcaption className="flex flex-wrap justify-between gap-2 text-xs text-ink-faint">
          <span>
            <span className="mr-1 inline-block h-2 w-2 bg-up/25" />run-up <span className="ml-2 mr-1 inline-block h-2 w-2 bg-down/25" />adverse
            <span className="ml-2 mr-1 inline-block h-2 w-2 bg-up" /><span className="mr-1 inline-block h-2 w-2 bg-down" />net return, per entry in time order
            {rows.length < x.rows.length && ` (the last ${rows.length} of ${x.rows.length})`}
          </span>
          <span>+{fmtNum(top)}% / −{fmtNum(bottom)}%</span>
        </figcaption>
      </figure>
      <dl className="grid grid-cols-[auto_auto] gap-x-6 gap-y-1 text-sm tabular sm:grid-cols-[auto_auto_auto_auto_auto_auto]">
        <dt className="text-ink-muted">Winners&apos; avg run-up</dt><dd>{x.avgWinRunUpPct === null ? "—" : `+${fmtNum(x.avgWinRunUpPct)}%`}</dd>
        <dt className="text-ink-muted">Winners kept</dt><dd title="Mean of net return ÷ run-up over winning entries">{x.winCapturePct === null ? "—" : `${fmtNum(x.winCapturePct, 0)}% of it`}</dd>
        <dt className="text-ink-muted">Losers&apos; avg adverse</dt><dd>{x.avgLossAdversePct === null ? "—" : `−${fmtNum(x.avgLossAdversePct)}%`}</dd>
      </dl>
      {withheld > 0 && unreliable}
      <p className="text-xs text-ink-faint">Bar-based: the best and worst price reached while held, up to the exit fill, % of the entry price. On the exit bar the path is the engine&apos;s own (open → low → high on a rising bar, open → high → low on a falling one).</p>
    </div>
  );
}

/** Review LOW: "none" only when the run recorded none; otherwise its rows have not loaded yet. */
function noRows(model: ReportModel, none: string): string {
  return model.recordedTrades > 0
    ? `The run recorded ${model.recordedTrades} trade${model.recordedTrades === 1 ? "" : "s"}; their rows have not loaded yet.`
    : `No closed trades — ${none}.`;
}

/** R23 D6: periods when marked equity closed below a previous high, from the stored curve. */
function GrowthDecline({ model }: { model: ReportModel }) {
  const g = model.declines;
  if (!g) return <p className="py-4 text-center text-sm text-ink-faint">This run stored no equity curve to read periods from.</p>;
  const dip = g.worstDip && (g.periods.length === 0 || g.worstDip.pct > g.periods[0]!.depthPct + 1e-9) ? g.worstDip : null;
  const dipLine = dip && (
    <p data-worst-dip className="text-xs text-ink-muted">
      Worst dip at a bar&apos;s low (the headline drawdown&apos;s basis): <span className="tabular text-down">−{fmtNum(dip.pct)}%</span> on {day(dip.time)}
      {g.periods.length === 0 ? "; equity closed back at or above its high." : ", deeper than any close below a high."}
    </p>
  );
  if (g.periods.length === 0) {
    return (
      <div className="space-y-1 py-4 text-center">
        <p className="text-sm text-ink-faint">Equity never closed below a previous high in this window.</p>
        {dipLine}
      </div>
    );
  }
  const shown = g.periods.slice(0, 8);
  const recovered = g.periods.filter((p) => p.recoveredTime !== null);
  const avgRecover = recovered.length ? recovered.reduce((a, p) => a + (p.recoveredTime! - p.peakTime), 0) / recovered.length : null;
  return (
    <div className="space-y-2">
      <p className="text-sm text-ink-muted">
        <span className="text-ink tabular">{g.periods.length}</span> decline {g.periods.length === 1 ? "period" : "periods"};
        below a previous high <span className="text-ink tabular">{fmtNum(g.belowHighPct, 1)}%</span> of the time
        {avgRecover !== null && <>; a recovered decline took <span className="text-ink tabular">{durationText(avgRecover)}</span> from high to high on average</>}
        {g.endsInDecline && "; the run ended below its high"}.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-sm tabular" data-decline-periods>
          <thead>
            <tr className="border-b border-border text-left text-xs text-ink-muted">
              <th className="px-2 py-1.5 font-medium">From high (UTC)</th>
              <th className="px-2 py-1.5 font-medium">Deepest</th>
              <th className="px-2 py-1.5 text-right font-medium">Depth</th>
              <th className="px-2 py-1.5 font-medium">Back at the high</th>
              <th className="px-2 py-1.5 text-right font-medium">Length</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.peakTime} className="border-b border-border/50">
                <td className="px-2 py-1 text-ink-muted">{day(p.peakTime)}</td>
                <td className="px-2 py-1 text-ink-muted">{day(p.troughTime)}</td>
                <td className="px-2 py-1 text-right text-down">−{fmtNum(p.depthPct)}%</td>
                <td className="px-2 py-1 text-ink-muted">{p.recoveredTime === null ? "not by the end" : day(p.recoveredTime)}</td>
                <td className="px-2 py-1 text-right text-ink-muted">{p.recoveredTime === null ? "—" : durationText(p.recoveredTime - p.peakTime)}</td>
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
  if (!e) return <p className="py-4 text-center text-sm text-ink-faint">{noRows(model, "nothing was held")}</p>;
  return (
    <div className="space-y-2">
      <dl className="grid max-w-xl grid-cols-[auto_auto] gap-x-6 gap-y-1 text-sm tabular">
        <dt className="text-ink-muted">Time in the market</dt><dd data-time-in-market>{fmtNum(e.timeInMarketPct, 1)}% of the window</dd>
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

/**
 * Where the result came from: distribution, streaks, periodic results, time
 * patterns and the breakdown by exit signal / side. Each says when the sample
 * is too small to read rather than drawing a figure from it.
 */
export function ReportAnalysis({ model, trades, only }: {
  model: ReportModel; trades: readonly Trade[];
  /** R24 F: the families this view shows (the dock files periodic and breakdown under Performance). */
  only?: readonly AnalysisTab[];
}) {
  const TABS = only ? ALL_TABS.filter(([id]) => only.includes(id)) : ALL_TABS;
  const [tab, setTab] = useState<AnalysisTab>(TABS[0]![0]);
  const n = model.stats.entries;
  return (
    <section aria-label="Trade analysis" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Trade analysis" className="flex flex-wrap gap-1">
          {TABS.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
              className={`tvc-control flex h-7 items-center rounded px-2 text-xs font-medium ${tab === id ? "text-ink" : "text-ink-muted hover:text-ink"}`}>
              {label}
            </button>
          ))}
        </div>
        {n > 0 && n < LOW_SAMPLE_WINDOW && (
          <span className="text-xs text-warn" data-low-sample>
            {n} closed {n === 1 ? "entry" : "entries"} — a handful of outcomes, not a pattern.
          </span>
        )}
      </div>
      <div role="tabpanel" aria-label={TABS.find(([id]) => id === tab)![1]}>
        {tab === "distribution" ? <Distribution model={model} />
          : tab === "streaks" ? <StreakTable model={model} />
            : tab === "periodic" ? <Periodic model={model} />
              : tab === "time" ? <TimePatterns model={model} />
                : tab === "excursions" ? <Excursions model={model} />
                  : tab === "growth" ? <GrowthDecline model={model} />
                    : tab === "exposure" ? <ExposureView model={model} />
                      : <Breakdown model={model} trades={trades} />}
      </div>
    </section>
  );
}

// ── R24 F: the dock's Performance and Assumptions views ─────────────────────

/**
 * Performance: every recorded and derived figure, then P&L by period and by
 * exit reason / side — the same tables the Research page shows under Trade
 * analysis, filed where a reader of the chart's dock looks for them.
 */
export function ReportPerformance({ bt, model, trades }: {
  bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel; trades: readonly Trade[];
}) {
  return (
    <div className="grid gap-4 2xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]" data-report-performance>
      <AllMetrics bt={bt} model={model} defaultOpen />
      <div className="space-y-4">
        <section aria-label="Periodic P&L" className="space-y-1">
          <h3 className="text-xs font-medium uppercase tracking-wide text-ink-faint">P&amp;L by period</h3>
          <Periodic model={model} />
        </section>
        <section aria-label="Performance breakdown" className="space-y-1">
          <h3 className="text-xs font-medium uppercase tracking-wide text-ink-faint">Breakdown</h3>
          <Breakdown model={model} trades={trades} />
        </section>
      </div>
    </div>
  );
}

/**
 * Every setting the run recorded (`runSettings`): strategy, market and venue,
 * window, validation, capital, sizing, fees, slippage, fills, engine and data
 * source — the Research page's "Run settings" list without its re-run
 * controls, which belong to that page.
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
