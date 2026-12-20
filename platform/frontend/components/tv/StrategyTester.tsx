"use client";
import { isEquityAdjustment, strategySeriesNote, type EquityAdjustment } from "@/lib/equityAdjustment";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { nativeOnlyNotice, storedIntervalFor } from "@/lib/timeframes";
import { bucketOpenTime, resolutionMs, type Resolution } from "@/lib/resolution";
import { displaySymbol, displayTicker } from "@/lib/instrument";
import { TradeList } from "@/components/TradeList";
import { Metrics } from "@/components/Metrics";
import { breakevensAmongLosses } from "@/lib/strategyReport";
import {
  AllMetrics, ReconcileNotice, ReportAnalysis, ReportCurves, RunAssumptions, useReportModel,
} from "@/components/report/StrategyReport";
import { Separator, StatusBadge } from "@/components/ui";
import { api, researchApi } from "@/lib/api";
import type { Backtest, Interval, OpenTrade, Strategy, StrategyParams, Trade } from "@/lib/types";
import { DEFAULT_PROPERTIES, type StrategyProperties } from "./StrategySettingsModal";
import { fmtNum, fmtPct, fmtPrice, fmtUtcStamp, signClass } from "@/lib/format";
import { canonicalDisplayParts, legacyBinanceSpotTicker } from "@/lib/instrument";
import { marketRefusal, venueFee } from "@/lib/researchMarkets";
import { downloadText, tradesCsv, tradesCsvName } from "@/lib/tradeExport";
import { describeAction, type FailureCopy } from "@/lib/errorCopy";

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
}

/**
 * Default start of the backtest window. Both date fields are free-text inputs —
 * this is only the value they start on, and typing over it is always respected.
 * Changed from 2025-11-01 to 2025-07-01 on 2026-07-30.
 */
const DEFAULT_START = "2025-07-01";

/*
 * The last applied range (layout / optimizer deep link) that auto-ran, kept
 * for the page's lifetime rather than the component's. The chart page holds
 * its `requestedRange` while the tester is unmounted (bottom-panel tab
 * switch, Replay), and a per-mount ref launched a second server run on every
 * remount (OWNER17:BT-03). Nonces are timestamps, unique per application.
 */
let autoRanNonce = 0;

/** Two runs' parameters, as stored (JSON: no undefined keys, any key order). */
function sameParams(a: StrategyParams, b: StrategyParams): boolean {
  const x = JSON.parse(JSON.stringify(a)) as StrategyParams;
  const y = JSON.parse(JSON.stringify(b)) as StrategyParams;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => k in y && x[k] === y[k]);
}

/**
 * TradingView-style Strategy Tester bottom panel: strategy picker + settings
 * gear + date range + Run; Overview (key stats + cumulative equity) and
 * Trades tabs. Completed runs push their trades up so the main chart can draw
 * entry/exit markers.
 */
export function StrategyTester({
  symbol, timeframe, strategies, strategy, onStrategyChange, onOpenSettings,
  properties, params, requestedRange, onTrades, onOpenTrade, chartAdjustment, height, onJumpTo,
}: {
  symbol: string;
  /** OWNER17 CH-01: the series the chart draws for a stock/ETF (undefined elsewhere). */
  chartAdjustment?: EquityAdjustment;
  timeframe: Resolution;
  strategies: Strategy[];
  strategy: Strategy | null;
  onStrategyChange: (key: string) => void;
  onOpenSettings: () => void;
  properties: StrategyProperties;
  params: StrategyParams;
  requestedRange?: { start: string; end: string; nonce: number; run?: boolean } | null;
  onTrades: (trades: Trade[]) => void;
  /** Running position from the finished run, so the chart can draw SL/TP lines. */
  onOpenTrade?: (openTrade: OpenTrade | null) => void;
  /** R20-03A: the bottom panel's dragged / maximized height, which a result fills. */
  height?: number;
  /** R20-03A: scroll the focused chart to a time (a trade row's "Chart"). */
  onJumpTo?: (timeMs: number) => void;
}) {
  const [tab, setTab] = useState<"overview" | "analysis" | "trades">("overview");
  /** The last export's acknowledgement, for the run it was made from only (review LOW). */
  const [exportNote, setExportNote] = useState<{ runId: string; text: string } | null>(null);
  const [start, setStart] = useState(DEFAULT_START);
  const [end, setEnd] = useState(isoDaysAgo(0));
  const [run, setRun] = useState<Backtest | null>(null);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [err, setErr] = useState<FailureCopy | null>(null);
  /*
   * OWNER17:BT-03: which run this tester is attached to. Bumped by a market /
   * interval / strategy change and by every launch, so a response that
   * belongs to an earlier one (a slow history read for the previous symbol,
   * a poll of the previous run) is dropped rather than shown here.
   */
  const attachSeq = useRef(0);
  const requestedRangeRef = useRef(requestedRange);
  requestedRangeRef.current = requestedRange;

  useEffect(() => {
    if (!requestedRange) return;
    setStart(requestedRange.start);
    setEnd(requestedRange.end);
  }, [requestedRange]);

  // Poll while a run is queued/running. Unmounting stops the polling only:
  // the run is the server's, and coming back reattaches it (below).
  useEffect(() => {
    if (!run || (run.status !== "queued" && run.status !== "running")) return;
    const token = attachSeq.current;
    const timer = setInterval(async () => {
      try {
        const fresh = await api.getBacktest(run.id);
        if (attachSeq.current !== token) return;
        setRun(fresh);
        if (fresh.status === "done") {
          const t = await api.getBacktestTrades(fresh.id);
          if (attachSeq.current !== token) return;
          setTrades(t);
          onTrades(t);
          onOpenTrade?.(fresh.metrics?.openTrade ?? null);
        }
      } catch { /* transient */ }
    }, 2500);
    return () => clearInterval(timer);
  }, [run, onTrades, onOpenTrade]);

  /*
   * The backtester reads the candle store, so it runs on a STORED interval.
   *
   * A chart on `45m` has no stored 45-minute series to backtest — and running
   * the `15m` it is folded from, under a button on a 45-minute chart, would
   * report a backtest of a strategy nobody asked for. So the run is refused
   * with the reason on the button, and the timeframe is left to the user.
   */
  const backtestTimeframe = storedIntervalFor(timeframe);
  /*
   * UX-04: a Binance Spot pair goes as its store ticker; any other market the
   * engine runs (crypto spot, U.S. stocks/ETFs, OANDA FX and metals —
   * RESBT-01/02) goes as its canonical id, as the Research form sends it. The
   * Tester said "Binance Spot only" long after the engine stopped being.
   */
  const legacyTicker = legacyBinanceSpotTicker(symbol);
  const marketRefused = legacyTicker === null ? marketRefusal(symbol) : null;
  const backtestSymbol = legacyTicker
    ?? (marketRefused === null && canonicalDisplayParts(symbol) ? symbol : null);
  const backtestNotice = backtestSymbol === null
    ? `${marketRefused ?? "The backtester cannot address this instrument."} Chart studies remain available.`
    : nativeOnlyNotice(timeframe, "the backtester");

  /*
   * OWNER17:BT-03: the run lives on the server, not in this component. On
   * mount, and whenever the market, the stored interval or the strategy
   * changes, show the newest run of THIS account for exactly that market,
   * interval and strategy (the shared history `/research` lists) — a queued
   * or running one resumes polling, a finished one brings its trades back to
   * the chart. Another market's run is never shown here.
   */
  const attachKey = strategy && backtestSymbol !== null && backtestTimeframe !== null
    ? `${backtestSymbol}|${backtestTimeframe}|${strategy.id}` : null;
  const attachedOnce = useRef(false);
  // Unmounted: nothing still in flight (history read, poll) reaches the chart.
  useEffect(() => () => { attachSeq.current += 1; }, []);

  /**
   * The newest run of this market, stored interval and strategy. A Stress
   * window is an ordinary row over the same market and strategy, but it is a
   * hindsight-chosen slice of another run, never the chart's own run.
   */
  const newestFor = (rows: Backtest[], strategyId: number) => rows.find((r) => r.symbol === backtestSymbol
    && r.timeframe === backtestTimeframe && r.strategyId === strategyId && !r.stressRunId) ?? null;

  /** Show a server run: its dates, and once finished its trades on the chart. */
  const show = async (found: Backtest, token: number) => {
    // Never pair this run's figures with the previous run's rows (review LOW-1).
    if (found.id !== run?.id) setTrades([]);
    setRun(found);
    setStart(found.startTime.slice(0, 10));
    setEnd(found.endTime.slice(0, 10));
    if (found.status !== "done") return;
    const t = await api.getBacktestTrades(found.id);
    if (attachSeq.current !== token) return;
    setTrades(t);
    onTrades(t);
    onOpenTrade?.(found.metrics?.openTrade ?? null);
  };

  useEffect(() => {
    const token = ++attachSeq.current;
    setRun(null);
    setTrades([]);
    setErr(null);
    // A change, not the mount: the chart's markers are the previous run's.
    if (attachedOnce.current) { onTrades([]); onOpenTrade?.(null); }
    attachedOnce.current = true;
    if (!strategy || backtestSymbol === null || backtestTimeframe === null) return;
    const strategyId = strategy.id;
    void (async () => {
      try {
        const rows = await api.listBacktests(backtestSymbol);
        if (attachSeq.current !== token) return;
        const found = newestFor(rows, strategyId);
        if (!found) return;
        // A range applied upstream (layout, optimizer) wins: its dates stay,
        // and a run over other dates is not passed off as its result.
        const asked = requestedRangeRef.current;
        if (asked && (asked.start !== found.startTime.slice(0, 10) || asked.end !== found.endTime.slice(0, 10))) return;
        await show(found, token);
      } catch { /* no history read: the tester starts empty, as before */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachKey]);

  /** What a run of this chart's settings over these dates asks the server for. */
  const requestFor = (strategyKey: string, symbol: string, interval: Interval, startDate: string, endDate: string) => ({
    strategyKey,
    symbol,
    timeframe: interval,
    startTime: new Date(startDate).toISOString(),
    endTime: new Date(endDate + "T23:59:59Z").toISOString(),
    params: {
      ...params,
      qty_cash: properties.qtyType === "cash"
        ? (properties.qtyValue ?? properties.qtyCash)
        : properties.qtyCash,
      qty_pct_equity: properties.qtyType === "percent_of_equity"
        ? (properties.qtyValue ?? 100)
        : 0,
    },
    initialCapital: properties.initialCapital,
    // The default commission is Binance's; another venue is charged its
    // own default by the server unless the reader set a figure (review F4).
    ...(legacyTicker !== null || properties.commissionPct !== DEFAULT_PROPERTIES.commissionPct
      ? { commissionPct: properties.commissionPct } : {}),
    slippageTicks: properties.slippageTicks,
  });

  const launch = async (startDate = start, endDate = end) => {
    if (!strategy || backtestTimeframe === null || backtestSymbol === null) return;
    const token = ++attachSeq.current;
    setErr(null);
    setTrades([]);
    onTrades([]);
    onOpenTrade?.(null);
    try {
      const bt = await api.createBacktest(
        requestFor(strategy.key, backtestSymbol, backtestTimeframe, startDate, endDate));
      if (attachSeq.current !== token) return;
      setRun(bt);
      setTab("overview");
    } catch (e) {
      if (attachSeq.current === token) setErr(describeAction(e, "run the backtest"));
    }
  };

  /*
   * An auto-run (layout opened on page load, optimizer deep link) reuses the
   * newest run of this market, interval and strategy when it is exactly the
   * run it would queue — same dates, parameters, capital, commission and
   * slippage — and is queued, running or finished. Every chart load with a
   * current layout queued a new identical run (OWNER17:BT-03 review M2).
   * Anything different queues as before; the Run button always queues.
   */
  /*
   * A finished run is reused only while no bar of its interval has closed
   * since it was computed, so a reload hours later on a 1h chart is not
   * answered with a result missing those bars. The epoch-UTC grid is the bar
   * grid of a 24/7 crypto market; a stock's or FX pair's sessions are not on
   * it, so their finished runs are not reused (queue when unsure).
   */
  const noBarClosedSince = (finishedAt: string | null | undefined, interval: Interval) => {
    const at = finishedAt ? Date.parse(finishedAt) : NaN;
    if (!Number.isFinite(at)) return false;
    if (legacyTicker === null && canonicalDisplayParts(symbol)?.type !== "spot") return false;
    return at >= bucketOpenTime(Date.now(), resolutionMs(interval));
  };

  const autoRun = async (startDate: string, endDate: string) => {
    if (!strategy || backtestTimeframe === null || backtestSymbol === null) return;
    const token = ++attachSeq.current;
    const wanted = requestFor(strategy.key, backtestSymbol, backtestTimeframe, startDate, endDate);
    let reuse: Backtest | null = null;
    try {
      const candidate = newestFor(await api.listBacktests(backtestSymbol), strategy.id);
      if (candidate && (candidate.status === "queued" || candidate.status === "running" || candidate.status === "done")
        && candidate.configId == null && candidate.holdoutFraction == null
        // Not a result the server would now refuse, or one from an older engine.
        && candidate.engineCurrency?.current !== false && !candidate.refusedSettings
        && (candidate.status !== "done" || noBarClosedSince(candidate.finishedAt, backtestTimeframe))
        && Date.parse(candidate.startTime) === Date.parse(wanted.startTime)
        && Date.parse(candidate.endTime) === Date.parse(wanted.endTime)
        && candidate.initialCapital === wanted.initialCapital
        && candidate.slippageTicks === wanted.slippageTicks
        && sameParams(candidate.params, wanted.params)) {
        // Not sent means the venue's default, which the server states.
        const fee = "commissionPct" in wanted ? wanted.commissionPct
          : venueFee(backtestSymbol, await researchApi.researchMarkets())?.takerPct;
        if (fee !== undefined && candidate.commissionPct === fee) reuse = candidate;
      }
    } catch { /* no history read: queue, as before */ }
    if (attachSeq.current !== token) return;
    if (!reuse) return void launch(startDate, endDate);
    setErr(null);
    setTab("overview");
    await show(reuse, token).catch(() => { /* the run is shown; its trades load on the next visit */ });
  };

  // Auto-run when a layout (or optimizer deep link) was just applied upstream;
  // the nonce guard makes this fire exactly once per application, and the
  // strategy dependency waits until the strategy list has loaded.
  useEffect(() => {
    if (!requestedRange?.run || !strategy) return;
    if (autoRanNonce === requestedRange.nonce) return;
    autoRanNonce = requestedRange.nonce;
    void autoRun(requestedRange.start, requestedRange.end);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedRange, strategy]);

  const m = run?.metrics ?? null;
  /*
   * R20-03A: the report reads the run as recorded. Changing the chart's
   * settings afterwards does not re-run it; it is said, and Run backtest is
   * the deliberate way to test the new ones (a new run, a new identity).
   */
  const model = useReportModel(run?.status === "done" ? run : null, trades);
  const settingsDiffer = (() => {
    if (!run || run.status !== "done" || !strategy || backtestTimeframe === null || backtestSymbol === null) return false;
    const wanted = requestFor(strategy.key, backtestSymbol, backtestTimeframe, start, end);
    return !sameParams(run.params, wanted.params) || run.initialCapital !== wanted.initialCapital
      || run.slippageTicks !== wanted.slippageTicks
      || ("commissionPct" in wanted && run.commissionPct !== wanted.commissionPct)
      || run.startTime.slice(0, 10) !== start || run.endTime.slice(0, 10) !== end;
  })();
  /** The run's own bars over its own window, for the buy-and-hold line — fetched only when asked for. */
  const loadRunCandles = run ? () => api.candlesRange(run.symbol, run.timeframe,
    Date.parse(run.startTime), Date.parse(run.endTime), 200000, undefined, "backtest",
    isEquityAdjustment(readAdjustmentOf(run)) ? readAdjustmentOf(run) as EquityAdjustment : "raw") : undefined;
  const readAdjustment = run ? readAdjustmentOf(run) : undefined;
  const series = isEquityAdjustment(readAdjustment) ? strategySeriesNote(readAdjustment, chartAdjustment) : null;
  const running = run !== null && (run.status === "queued" || run.status === "running");
  /* FC2-M3: `.ts-date` is the design-system date field; see app/globals.css. */
  const inputBox = "ts-date shrink-0";

  return (
    <div className="shrink-0 bg-surface">
      {/* header bar */}
      {/*
        No collapse control here. The panel this renders inside already has
        one, in its tab strip, and two chevrons a row apart that collapse
        overlapping amounts of the same panel is a coin toss for the user —
        one hid the tester and left the tab strip, the other hid both.
      */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1.5">
        <select
          value={strategy?.key ?? ""}
          onChange={(e) => onStrategyChange(e.target.value)}
          aria-label="Strategy"
          className="h-7 rounded-md border border-control-border bg-transparent px-2 text-sm font-medium text-ink outline-none focus:border-accent"
        >
          {strategies.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
        </select>
        <button
          onClick={onOpenSettings}
          aria-label="Strategy settings"
          title="Strategy settings"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-state-hover hover:text-ink"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33h0a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51h0a1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v0a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z" />
          </svg>
        </button>
        <Separator />
        {/*
          The ticker, not the URN. This line printed
          `instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot 15m` across the
          tester's toolbar — the canonical id as primary copy, which is the
          one thing the symbol display policy exists to prevent. The
          qualified identity is the tooltip, as it is everywhere else.
        */}
        <span className="text-xs text-ink-faint" title={displaySymbol(symbol)}>
          {displayTicker(symbol)} {timeframe}
        </span>
        <input type="date" value={start} aria-label="Backtest start date"
          onChange={(e) => setStart(e.target.value)} className={inputBox} />
        <span aria-hidden="true" className="text-xs text-ink-faint">&rarr;</span>
        <input type="date" value={end} aria-label="Backtest end date"
          onChange={(e) => setEnd(e.target.value)} className={inputBox} />
        {/*
          R20-03A: date presets for the NEXT run. They only fill the two
          fields; nothing runs until Run backtest, and a shown result keeps
          its own dates (said below when they differ).
        */}
        <div role="group" aria-label="Backtest range presets" className="flex">
          {([[7, "7D"], [30, "30D"], [90, "90D"], [365, "1Y"]] as const).map(([days, label]) => (
            <button key={label} type="button" title={`Last ${days} days, to today (UTC)`}
              onClick={() => { setStart(isoDaysAgo(days)); setEnd(isoDaysAgo(0)); }}
              data-active={start === isoDaysAgo(days) && end === isoDaysAgo(0) ? "true" : undefined}
              className="tvc-control flex h-7 items-center rounded px-1.5 text-xs text-ink-muted hover:text-ink">
              {label}
            </button>
          ))}
        </div>
        <button
          onClick={() => void launch()}
          disabled={running || !strategy || backtestTimeframe === null || backtestSymbol === null}
          title={backtestNotice ?? undefined}
          className="flex h-7 shrink-0 items-center rounded-md bg-accent px-3 text-xs font-semibold text-white transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {running ? "Running…" : "Run backtest"}
        </button>
        {backtestNotice !== null && (
          <span role="status" className="text-xs text-warn">{backtestNotice}</span>
        )}
        {run && <StatusBadge status={run.status} />}
        {run && (
          /* accent-is-meaning: a link to this run in Research, not a selection state */
          <Link href={`/research/${run.id}`} title={`Open run ${run.id} in Research`}
            className="text-xs tabular text-accent underline-offset-2 hover:underline">
            Run {run.id.slice(0, 8)}
          </Link>
        )}
        {/* accent-is-meaning: a link to the account's run history (OWNER17:CMP-07), not a selection state */}
        <Link href="/research?tab=results" title="Every run you started, from the chart or Research, on any device"
          className="text-xs text-accent underline-offset-2 hover:underline">
          All runs
        </Link>
        {run?.finishedAt && (() => {
          // When this result was computed: a run reattached later may predate bars on the chart.
          const stamp = fmtUtcStamp(run.finishedAt);
          const today = stamp.startsWith(new Date().toISOString().slice(0, 10));
          return (
            <span className="text-xs tabular text-ink-faint" title={`Result computed ${stamp}`}>
              computed {today ? stamp.slice(11) : stamp}
            </span>
          );
        })()}
        {err && <span className="text-xs text-down" title={err.detail || undefined}>{err.headline}</span>}
        <div className="ml-auto flex gap-1" role="tablist" aria-label="Strategy tester results">
          {(["overview", "analysis", "trades"] as const).map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={`tvc-control flex h-7 items-center rounded px-2 text-xs font-medium capitalize ${
                tab === t ? "text-ink" : "text-ink-muted hover:text-ink"
              }`}
            >
              {t === "trades" ? `List of trades${trades.length ? ` (${trades.length})` : ""}` : t === "analysis" ? "Analysis" : "Overview"}
            </button>
          ))}
        </div>
      </div>

      {/*
        body

        Height follows the content. A fixed 300px reserved the tester's full
        height for the one-line "run a backtest" placeholder, so a workspace
        that had never run one gave a third of the screen to an empty box
        while the candles above it were squeezed into what was left.
      */}
      <div className={`overflow-y-auto ${tab === "overview" && !m ? "py-6" : height ? "" : "h-[220px] sm:h-[280px]"}`}
        style={height && !(tab === "overview" && !m) ? { height: Math.max(140, height - 44) } : undefined}>
          {tab === "overview" ? (
            m && run ? (
              <div className="flex flex-col gap-2 px-4 py-3">
                <RunAssumptions bt={run} strategies={strategies} />
                {settingsDiffer && (
                  <p className="text-xs text-warn" data-settings-differ>
                    Shown: this run as recorded. The settings or dates above differ from it — Run backtest to test them as a new run.
                  </p>
                )}
                <Metrics m={m} initialCapital={run.initialCapital} compact
                  currency={model?.currency ?? null} drawdown={model?.marked ?? null}
                  openUnrealized={model?.openAtEnd?.unrealized ?? null}
                  breakevens={trades.length > 0 && model ? breakevensAmongLosses(m, model.stats) : null} />
                {model && <ReconcileNotice checks={model.checks} />}
                {/* OWNER17 CH-01: a stock run names the series it read, and says when the chart draws another. */}
                {series && (
                  <p className="text-xs text-ink-muted" data-strategy-series={series.differs ? "differs" : "same"}
                    title={series.differs ?? undefined}>
                    Prices: <span className="text-ink">{series.value}</span>, regular session
                    {series.differs && <span className="text-warn"> · {series.differs}</span>}
                  </p>
                )}
                {m.openTrade && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-xs">
                    <span className="rounded bg-warn/20 px-1.5 py-0.5 font-semibold text-warn">OPEN TRADE</span>
                    <span className="text-ink-muted">Entry <span className="text-ink">{fmtPrice(m.openTrade.entryPrice)}</span></span>
                    <span className="text-ink-muted">Last <span className="text-ink">{fmtPrice(m.openTrade.lastPrice)}</span></span>
                    <span className="text-ink-muted">SL <span className="text-down">{m.openTrade.stop === null ? "—" : fmtPrice(m.openTrade.stop)}</span></span>
                    <span className="text-ink-muted">TP <span className="text-up">{m.openTrade.target === null ? "—" : fmtPrice(m.openTrade.target)}</span></span>
                    <span className="text-ink-muted">Unrealized{" "}
                      <span className={signClass(m.openTrade.unrealizedPnlPct)}>
                        {fmtPct(m.openTrade.unrealizedPnlPct)} ({fmtNum(m.openTrade.unrealizedPnl)}{model?.currency ? ` ${model.currency}` : ""})
                      </span>
                    </span>
                    <span className="text-ink-faint">{fmtNum(m.openTrade.barsHeld, 0)} bars held</span>
                  </div>
                )}
                {model && (
                  <ReportCurves key={`curves-${run.id}`} bt={run} model={model} loadCandles={loadRunCandles}
                    className={height && height > 520 ? "h-[300px]" : "h-[180px]"} />
                )}
                {model && <AllMetrics key={`metrics-${run.id}`} bt={{ ...run, metrics: m }} model={model} />}
              </div>
            ) : (
              <div className="flex items-center justify-center px-4 text-center text-sm text-ink-faint">
                {running ? "Backtest running — fetching data and simulating…"
                  : run?.status === "error" ? <span className="text-down">{run.error}</span>
                  : "Configure the date range and hit “Run backtest” to see results here."}
              </div>
            )
          ) : tab === "analysis" ? (
            model ? <div className="px-4 py-3"><ReportAnalysis key={run!.id} model={model} trades={trades} /></div>
              : <div className="px-4 py-6 text-center text-sm text-ink-faint">
                  {running ? "Backtest running — the analysis appears when it finishes." : "Run a backtest to analyse its trades."}
                </div>
          ) : (<>
            {/* R22-06: the same CSV export the Research page offers, built from the rows shown. */}
            {run && trades.length > 0 && (
              <div className="flex items-center justify-end gap-2 px-3 pt-1.5">
                {exportNote?.runId === run.id && <span role="status" className="text-xs text-ink-faint">{exportNote.text}</span>}
                <button type="button" title="Download every trade as a CSV file"
                  onClick={() => setExportNote({ runId: run.id, text: downloadText(tradesCsvName(run), tradesCsv(trades, run.commissionPct))
                    ? `Exported ${trades.length} trade${trades.length === 1 ? "" : "s"}.` : "This browser could not save the file." })}
                  className="tvc-control flex h-7 items-center rounded px-2 text-xs text-ink-muted hover:text-ink">
                  Export trades (CSV)
                </button>
              </div>
            )}
            <TradeList trades={trades} commissionPct={run?.commissionPct ?? null}
              {...(onJumpTo ? { onJump: (t: Trade) => onJumpTo(t.entryTime) } : {})} />
          </>)}
      </div>
    </div>
  );
}

/** The adjustment a run's bars were read at (its provenance). */
function readAdjustmentOf(run: Backtest): unknown {
  return (run.resultProvenance as { adjustmentMode?: unknown } | null | undefined)?.adjustmentMode;
}
