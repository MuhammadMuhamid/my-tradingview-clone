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
import { EquityCurve, type EquityView } from "@/components/EquityCurve";
import { Button, Notice } from "@/components/ui";
import { fmtNum, fmtPct, signClass } from "@/lib/format";
import { LOW_SAMPLE_WINDOW, runSettings } from "@/lib/backtestFigures";
import {
  annualizedReturnPct, buyAndHold, defaultPeriod, durationText, entriesOf, markedDrawdown, MIN_ANNUALIZE_DAYS,
  MAX_PERIOD_ROWS, openAtEnd, periodCount, periodic, PERIODS, pnlByExitReason, pnlBySide, realizedDrawdown, realizedSeries,
  reconcile, reportWindow, returnHistogram, runCurrency, streaks, timeBuckets, tradeStats,
  type Benchmark, type GroupRow, type MarkedDrawdown, type OpenAtEnd, type Period, type ReconcileCheck, type ReportEntry,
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
 * The run's captured settings, compactly: what it was tested over and with.
 * Read from the RUN (`runSettings`), not from the chart's current settings —
 * a historical run keeps its own.
 */
export function RunAssumptions({ bt, strategies }: { bt: Backtest; strategies: readonly Strategy[] }) {
  const rows = runSettings(bt, strategies);
  // R22-06: the validation split too — except on a stress window, which has none.
  const pick = ["Strategy", "Window requested (UTC)", "Initial capital", "Position size", "Commission", "Slippage", "Entry fills",
    ...(bt.stressRunId ? [] : ["Validation split"])];
  const shown = pick.map((label) => rows.find((r) => r.label === label)).filter((r) => r !== undefined);
  const currency = runCurrency(bt);
  return (
    <p className="text-xs text-ink-muted" data-run-assumptions>
      {shown.map((r, i) => (
        <span key={r.label} title={r.title}>
          {i > 0 && <span aria-hidden="true" className="px-1.5 text-ink-faint">·</span>}
          <span className="text-ink-faint">{r.label === "Window requested (UTC)" ? "Window (UTC)" : r.label === "Validation split" ? "Validation" : r.label}</span>{" "}
          <span className="text-ink">{r.value}{r.label === "Initial capital" && currency && !r.value.includes(currency) ? ` ${currency}` : ""}</span>
        </span>
      ))}
    </p>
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
export function ReportCurves({ bt, model, split = null, className = "h-[260px]", loadCandles, title }: {
  bt: Backtest;
  model: ReportModel;
  split?: { inSample: SegmentWindow; outOfSample: SegmentWindow; holdout: SegmentWindow } | null;
  className?: string;
  /** The run's own candles over its window; offered as buy & hold when given. */
  loadCandles?: () => Promise<Candle[]>;
  /** Rendered at the start of the control row (a card title, for instance). */
  title?: (view: EquityView) => ReactNode;
}) {
  const [view, setView] = useState<EquityView>("equity");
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
  const note = view === "equity"
    ? `Marked equity in ${cur ?? "the quote currency"}: capital + realized P&L + any open position at each bar's close.`
      // Recheck LOW-5: said only when the stored curve demonstrably misses depth the run measured
      // (an older run stored every Nth point; newer runs keep each bucket's peak and trough).
      + (m && m.sampled ? ` The stored curve holds ${curve.length.toLocaleString()} points, not every bar; its deepest point is shallower than the headline drawdown, which was measured on every bar.` : "")
      + (model.openAtEnd ? ` It ends ${money(Math.abs(model.openAtEnd.unrealized), cur)} ${model.openAtEnd.unrealized >= 0 ? "above" : "below"} capital + closed net: a position still open at the last close.` : "")
    : view === "realized"
      ? `Cumulative realized P&L in ${cur ?? "the quote currency"}: closed legs, net of costs, a step at each exit. Open positions are not included.`
      : m && m.sampled
        ? `Marked drawdown, % of the running peak at each bar's low. The stored curve is sampled: its deepest point is −${fmtNum(m.pct)}%; the headline −${fmtNum(m.headlinePct)}% was measured on every bar.`
        : "Marked drawdown, % of the running peak at each bar's low (open positions included).";

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {title?.(view)}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-xs text-ink-faint">initial {fmtNum(bt.initialCapital, 0)}{cur ? ` ${cur}` : ""}</span>
          <div role="group" aria-label="Curve" className="flex">
            {VIEWS.map(([v, label]) => (
              <Button key={v} variant="ghost" pressed={view === v} onClick={() => setView(v)}>{label}</Button>
            ))}
          </div>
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
            className={className} />
        : <div className="py-10 text-center text-ink-faint">No equity data</div>}
      <p className="px-1 text-xs text-ink-faint" data-curve-basis={view}>{note}</p>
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
export function AllMetrics({ bt, model }: { bt: Backtest & { metrics: BacktestMetrics }; model: ReportModel }) {
  const m = bt.metrics;
  const s = model.stats;
  const cur = model.currency;
  const days = (model.endMs - model.startMs) / 86_400_000;
  const ann = annualizedReturnPct(m.netProfit, bt.initialCapital, model.startMs, model.endMs);
  const dd = model.marked;
  const rdd = model.realizedDrawdown;
  const none = s.entries === 0;
  return (
    <details className="rounded-md border border-border" data-all-metrics>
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

type AnalysisTab = "distribution" | "streaks" | "periodic" | "time" | "breakdown";
const TABS: readonly [AnalysisTab, string][] = [
  ["distribution", "Distribution"], ["streaks", "Streaks"], ["periodic", "Periodic"], ["time", "Time patterns"], ["breakdown", "Breakdown"],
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
 * Where the result came from: distribution, streaks, periodic results, time
 * patterns and the breakdown by exit signal / side. Each says when the sample
 * is too small to read rather than drawing a figure from it.
 */
export function ReportAnalysis({ model, trades }: { model: ReportModel; trades: readonly Trade[] }) {
  const [tab, setTab] = useState<AnalysisTab>("distribution");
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
                : <Breakdown model={model} trades={trades} />}
      </div>
    </section>
  );
}
