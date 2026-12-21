"use client";
import { isEquityAdjustment, strategySeriesNote, type EquityAdjustment } from "@/lib/equityAdjustment";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { nativeOnlyNotice, storedIntervalFor } from "@/lib/timeframes";
import { bucketOpenTime, resolutionMs, type Resolution } from "@/lib/resolution";
import { displayTicker, displayVenue } from "@/lib/instrument";
import { KeyMetricCards, ReportTabBar, ReportWorkspace, useReportModel, type ReportTab } from "@/components/report/StrategyReport";
import { RunWindows } from "@/components/RunWindows";
import { Button, PopoverButton } from "@/components/ui";
import { ApiError, api, isBuiltinScript, researchApi, type PineScript } from "@/lib/api";
import { useElementWidth } from "@/lib/useElementWidth";
import { recall, remember } from "@/lib/browserStorage";
import { pineRunRange, pineRunSymbol } from "@/lib/indicators";
import { isChartPineRun, pineRunAsBacktest } from "@/lib/pineTesterRun";
import type { TesterPick } from "@/lib/scriptCatalogue";
import type { Backtest, Interval, OpenTrade, Strategy, StrategyParams, Trade } from "@/lib/types";
import { DEFAULT_PROPERTIES, type StrategyProperties } from "./StrategySettingsModal";
import { fmtNum, fmtUtcStamp } from "@/lib/format";
import { runCurrency } from "@/lib/strategyReport";
import { canonicalDisplayParts, legacyBinanceSpotTicker } from "@/lib/instrument";
import { marketRefusal, venueFee } from "@/lib/researchMarkets";
import { downloadText, tradesCsv, tradesCsvName } from "@/lib/tradeExport";
import { describeAction, type FailureCopy } from "@/lib/errorCopy";
import { fillModelNotes, ignoredSettingsNotice, runFailure } from "@/lib/backtestFigures";
import { waitingNote } from "@/components/research/jobState";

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

/** R24 F: the tester's Pine strategy selection survives a reload (the native one is the layout's). */
const PINE_PICK_KEY = "tv.testerPine";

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
  properties, params, requestedRange, onTrades, onOpenTrade, chartAdjustment, height, onJumpTo, pickRequest, onInspectTrade,
  strategiesFailed = false, onRetryStrategies, onTesterLabel, onReportShown,
}: {
  /** R25 C4: a report is on screen (the dock may give it room once, if the reader has not sized it). */
  onReportShown?: () => void;
  /** R25 review: what the chart says about the trades it draws from this tester ("MSB + VWAP + pivots · 39 trades"), null when none. */
  onTesterLabel?: (label: string | null) => void;
  /** R25: the engine strategy list could not be read (after retries). */
  strategiesFailed?: boolean;
  onRetryStrategies?: () => void;
  symbol: string;
  /** OWNER17 CH-01: the series the chart draws for a stock/ETF (undefined elsewhere). */
  chartAdjustment?: EquityAdjustment;
  timeframe: Resolution;
  strategies: Strategy[];
  strategy: Strategy | null;
  onStrategyChange: (key: string) => void;
  /** Opens the strategy's settings; a Pine selection passes its name (its inputs are the script's). */
  onOpenSettings: (pine?: { name: string }) => void;
  /** R24 E: the Indicators dialog asked for this strategy (a new nonce per ask). Selects; never runs. */
  pickRequest?: { pick: TesterPick; nonce: number } | null;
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
  /** R25: the trade being inspected, so the chart can mark it (null: none). */
  onInspectTrade?: (trade: Trade | null) => void;
}) {
  /** R25: the workstation's view (Overview / Performance / Trades analysis / List of trades / Properties). */
  const [tab, setTab] = useState<ReportTab>("overview");
  /** R25: the inspected trade (its leg number), shared by the curve and the list. */
  const [selectedTrade, setSelectedTrade] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  /** R25: the newest COMPLETED run of this market and strategy, offered when the newest one was cancelled or failed. */
  const [lastDone, setLastDone] = useState<Backtest | null>(null);
  /** R25 review: a newer run of this market and strategy that did not finish, while the completed one is shown. */
  const [laterRun, setLaterRun] = useState<Backtest | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(wrapRef);
  /*
   * R24 F: a Pine strategy (built-in or the account's own) can be the tester's
   * selection. Null: the layout's server-engine strategy (`strategy`).
   */
  const [pineId, setPineId] = useState<string | null>(null);
  const [pineScripts, setPineScripts] = useState<PineScript[] | null>(null);
  const [pineBusy, setPineBusy] = useState(false);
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

  // The Pine strategies this account can test: the shared built-ins and its own.
  useEffect(() => {
    let live = true;
    api.listPineScripts()
      .then((all) => { if (live) setPineScripts(all.filter((x) => x.kind === "strategy")); })
      .catch(() => { if (live) setPineScripts([]); });
    const stored = recall(PINE_PICK_KEY);
    if (stored) setPineId(stored);
    return () => { live = false; };
  }, []);
  const choosePine = (id: string | null): void => {
    setPineId(id);
    remember(PINE_PICK_KEY, id ?? "");
  };
  // R24 E: a strategy picked in the Indicators dialog becomes the selection here.
  const pickNonce = pickRequest?.nonce;
  useEffect(() => {
    if (!pickRequest) return;
    choosePine(pickRequest.pick.kind === "pine" ? pickRequest.pick.id : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickNonce]);
  /** The selected Pine strategy, once the list has it (a deleted script falls back to the layout's). */
  const pineScript = pineId && pineScripts ? pineScripts.find((x) => x.id === pineId) ?? null : null;
  const pineMode = pineScript !== null;
  const pineSymbol = pineRunSymbol(symbol);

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
  const attachKey = pineMode ? ["pine", pineScript.id, pineSymbol ?? "", timeframe].join("|")
    : strategy && backtestSymbol !== null && backtestTimeframe !== null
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
    setLastDone(null);
    setLaterRun(null);
    setPineBusy(false);
    // A change, not the mount: the chart's markers are the previous run's.
    if (attachedOnce.current) { onTrades([]); onOpenTrade?.(null); }
    attachedOnce.current = true;
    // A Pine chart run is not stored: there is nothing on the server to reattach.
    if (pineMode || !strategy || backtestSymbol === null || backtestTimeframe === null) return;
    const strategyId = strategy.id;
    void (async () => {
      try {
        const rows = await api.listBacktests(backtestSymbol);
        if (attachSeq.current !== token) return;
        const found = newestFor(rows, strategyId);
        if (!found) return;
        const done = found.status === "error"
          ? rows.find((r) => r.symbol === backtestSymbol && r.timeframe === backtestTimeframe && r.strategyId === strategyId
            && !r.stressRunId && r.status === "done") ?? null
          : null;
        /*
         * R25 review: a later run that was cancelled or failed must not hide the
         * last completed report. The completed one is shown; the later one is
         * named in the report bar and one click away.
         */
        if (done) {
          const asked0 = requestedRangeRef.current;
          if (!asked0 || (asked0.start === done.startTime.slice(0, 10) && asked0.end === done.endTime.slice(0, 10))) {
            setLaterRun(found);
            await show(done, token);
            return;
          }
        }
        setLastDone(done);
        // A range applied upstream (layout, optimizer) wins: its dates stay,
        // and a run over other dates is not passed off as its result.
        const asked = requestedRangeRef.current;
        if (asked && (asked.start !== found.startTime.slice(0, 10) || asked.end !== found.endTime.slice(0, 10))) {
          // R25 re-review: the layout's own dates win, but the latest completed run is one click away, not hidden.
          const latestDone = found.status === "done" ? found : rows.find((r) => r.symbol === backtestSymbol && r.timeframe === backtestTimeframe
            && r.strategyId === strategyId && !r.stressRunId && r.status === "done") ?? null;
          setLastDone(latestDone);
          return;
        }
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

  /*
   * R24 F: a Pine strategy runs on the Pine engine (`POST /api/pine/run`, the
   * editor's and the settings search's entry point) over the dates above with
   * the chart's strategy properties; the answer is read by the same report.
   * The commission is sent only when the reader changed it, so the venue's
   * default (or the script's own declaration) applies otherwise, as for a
   * server run.
   */
  /*
   * Only the properties the reader changed from the defaults are sent: the
   * script's own strategy() declaration (capital, sizing, fee, slippage)
   * applies otherwise — as in the Pine editor and Research → Optimize, so the
   * same script reads the same in all three.
   */
  const pineOverrides: { initialCapital?: number; slippageTicks?: number; qtyPctEquity?: number; qtyCash?: number; commissionPct?: number } = {};
  if (properties.initialCapital !== DEFAULT_PROPERTIES.initialCapital) pineOverrides.initialCapital = properties.initialCapital;
  if (properties.slippageTicks !== DEFAULT_PROPERTIES.slippageTicks) pineOverrides.slippageTicks = properties.slippageTicks;
  if (properties.commissionPct !== DEFAULT_PROPERTIES.commissionPct) pineOverrides.commissionPct = properties.commissionPct;
  if ((properties.qtyType ?? "cash") !== DEFAULT_PROPERTIES.qtyType || (properties.qtyValue ?? null) !== DEFAULT_PROPERTIES.qtyValue) {
    if (properties.qtyType === "percent_of_equity") pineOverrides.qtyPctEquity = properties.qtyValue ?? 100;
    else pineOverrides.qtyCash = properties.qtyValue ?? properties.qtyCash;
  }

  const launchPine = async () => {
    if (!pineScript || pineSymbol === null) return;
    const token = ++attachSeq.current;
    setErr(null);
    setTrades([]);
    setRun(null);
    onTrades([]);
    onOpenTrade?.(null);
    setPineBusy(true);
    const range = pineRunRange({
      startTime: new Date(start).toISOString(), endTime: new Date(end + "T23:59:59Z").toISOString(),
    }, timeframe);
    try {
      const full = await api.getPineScript(pineScript.id);
      const result = await api.runPine({
        source: full.source, symbol: pineSymbol, timeframe, ...range, params: {}, ...pineOverrides,
      });
      if (attachSeq.current !== token) return;
      if (!result.ok) {
        const first = result.errors[0];
        // R25: a time limit is the engine's, not a line of the script ("stopped at line 1" read as a script error).
        setErr({ headline: !first ? "The script could not be run."
          : /took longer than|timed? ?out/i.test(first.message) ? `The Pine engine did not finish in time: ${first.message}. A shorter period or a coarser timeframe runs faster.`
            : `The script stopped at line ${first.line}: ${first.message}`, detail: "" });
        return;
      }
      const bt = pineRunAsBacktest(result, {
        scriptId: full.id, scriptName: full.name, symbol: pineSymbol, timeframe: timeframe as Interval,
        startTime: range.startTime, endTime: range.endTime, at: Date.now(),
      });
      if (!bt) {
        setErr({ headline: "This script returned no strategy result: it declares no strategy() trades.", detail: "" });
        return;
      }
      const rows = result.trades ?? [];
      setRun(bt);
      setTrades(rows);
      onTrades(rows);
      setTab("overview");
    } catch (e) {
      if (attachSeq.current !== token) return;
      setErr(e instanceof ApiError && e.detail && (e.code === "pine_strategy_market" || e.status === 400 || e.status === 422)
        ? { headline: e.detail, detail: e.detail } : describeAction(e, "run the strategy"));
    } finally {
      if (attachSeq.current === token) setPineBusy(false);
    }
  };

  const launch = async (startDate = start, endDate = end) => {
    setLaterRun(null);
    if (pineMode) { void launchPine(); return; }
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
    if (pineMode || !strategy || backtestTimeframe === null || backtestSymbol === null) return;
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

  /*
   * R25: one inspected trade for the curve, the list and the chart. Picking
   * one (a row, a dot on the curve) tells the chart page, which marks its
   * entry and exit; another run clears it.
   */
  const tradesRef = useRef(trades);
  tradesRef.current = trades;
  const selectTrade = useCallback((key: string | null) => {
    setSelectedTrade(key);
    const t = key === null ? null : tradesRef.current.find((x) => String(x.tradeNo) === key) ?? null;
    onInspectTrade?.(t);
  }, [onInspectTrade]);
  const runId = run?.id ?? null;
  useEffect(() => { setSelectedTrade(null); onInspectTrade?.(null); }, [runId, onInspectTrade]);
  // Leaving the tester (another dock view, Replay) takes the inspected trade's lines off the chart.
  useEffect(() => () => { onInspectTrade?.(null); }, [onInspectTrade]);

  const reportReady = Boolean(run && run.status === "done" && run.metrics);
  useEffect(() => { if (reportReady) onReportShown?.(); }, [reportReady, onReportShown]);
  const testerLabel = run && run.status === "done" && trades.length > 0
    ? `${pineMode ? pineScript.name : strategy?.name ?? "Strategy"} · ${(() => {
      // The headline's own count and unit (entries; exit legs on a run that recorded only legs).
      const n = run.metrics?.entries ?? run.metrics?.totalTrades ?? trades.length;
      const unit = run.metrics?.entries !== undefined ? (n === 1 ? "entry" : "entries") : (n === 1 ? "trade" : "trades");
      return `${n} ${unit}`;
    })()}` : null;
  useEffect(() => { onTesterLabel?.(testerLabel); }, [testerLabel, onTesterLabel]);
  useEffect(() => () => { onTesterLabel?.(null); }, [onTesterLabel]);

  /** R25: stop a stored run the server is still running (it ends as cancelled, said in the body). */
  const cancel = async (): Promise<void> => {
    if (!run) return;
    setCancelling(true);
    try {
      const fresh = await researchApi.cancelBacktest(run.id);
      setRun(fresh);
    } catch (e) {
      setErr(describeAction(e, "cancel the run"));
    } finally {
      setCancelling(false);
    }
  };

  const m = run?.metrics ?? null;
  /*
   * R20-03A: the report reads the run as recorded. Changing the chart's
   * settings afterwards does not re-run it; it is said, and Run backtest is
   * the deliberate way to test the new ones (a new run, a new identity).
   */
  const model = useReportModel(run?.status === "done" ? run : null, trades);
  const chartRun = run !== null && isChartPineRun(run);
  const settingsDiffer = (() => {
    if (!run || chartRun || run.status !== "done" || !strategy || backtestTimeframe === null || backtestSymbol === null) return false;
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
  const running = pineBusy || (run !== null && (run.status === "queued" || run.status === "running"));
  /* FC2-M3: `.ts-date` is the design-system date field; see app/globals.css. */
  const inputBox = "ts-date shrink-0";
  const selectedName = pineMode ? pineScript.name : strategy?.name ?? "No strategy";
  const runRefusal = pineMode
    ? (pineSymbol === null ? "The Pine engine cannot address this instrument. Chart studies remain available." : null)
    : backtestNotice;
  /* R25: a cash order size that the capital cannot pay (fees on top) would skip every entry — said before Run, not after. */
  const cashSize = !pineMode && properties.qtyType !== "percent_of_equity" ? (properties.qtyValue ?? properties.qtyCash) : null;
  const sizeWarning = cashSize !== null && cashSize >= properties.initialCapital
    ? `Each entry would spend ${cashSize.toLocaleString()} of ${properties.initialCapital.toLocaleString()} capital, before fees: the account could pay for no entry. Lower the order size or raise the capital in the strategy settings.`
    : null;
  const runTitle = runRefusal ?? (pineMode ? "Run this Pine strategy over the dates shown (not stored)" : "Queue a stored run over the dates shown");
  const runState = running ? "running" : run?.status ?? "idle";
  const canRun = !running && (pineMode ? pineSymbol !== null : Boolean(strategy) && backtestTimeframe !== null && backtestSymbol !== null);
  const builtinPine = (pineScripts ?? []).filter(isBuiltinScript);
  const ownPine = (pineScripts ?? []).filter((x) => !isBuiltinScript(x));
  /** What the next run will use, said before it runs (the empty state) — the chart's properties. */
  const planned = pineMode ? `${start} → ${end} UTC · `
    + (Object.keys(pineOverrides).length === 0 ? "the script's own strategy() capital, sizing, fee and slippage"
      : `your changed properties (${Object.keys(pineOverrides).join(", ")}) over the script's strategy() declaration`)
    : `${start} → ${end} UTC · capital ${properties.initialCapital.toLocaleString()} · `
    + `${properties.qtyType === "percent_of_equity" ? `${properties.qtyValue ?? 100}% of equity per entry` : `${(properties.qtyValue ?? properties.qtyCash).toLocaleString()} cash per entry`} · `
    + `${properties.commissionPct === DEFAULT_PROPERTIES.commissionPct && legacyTicker === null ? "the venue's default fee" : `${properties.commissionPct}% fee per fill`} · `
    + `${properties.slippageTicks} ticks slippage`;

  /*
   * R25 (owner: "a complete analytical workstation, not a form with stats
   * attached"). Three layers, each with one job:
   *   1. the identity bar — WHAT runs (strategy, its properties, the market)
   *      and on WHAT terms (testing period, capital, the executed
   *      assumptions), with the run's state and Run / Cancel at its end;
   *   2. the report bar — the workstation's views, and the run's links;
   *   3. the headline strip (always in view), then the chosen view filling
   *      the dock: the curve large on Overview, every metric on Performance,
   *      the distributions on Trades analysis, the inspectable list of trades.
   * Every control keeps one line: what does not fit the dock's measured
   * width is folded into the chip beside it, never wrapped or clipped.
   */
  const shownCapital = run ? run.initialCapital : properties.initialCapital;
  const shownCurrency = run ? runCurrency(run) : null;
  const w = width || 1200;
  /* R25 (owner: phones 390/430, tablet 768): under 640px the bars stack — strategy, properties and Run on one line; dates and capital on the next; touch-sized (36px) controls. */
  const narrow = (width || 1200) < 640;
  const chip = `tvc-control flex ${narrow ? "h-9" : "h-8"} shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[13px] text-ink`;
  /*
   * R25 review (laptop 1280, tablet with the watchlist open): the bar CLIPPED
   * ("Running…" read "Ru" once Cancel appeared). The bar now measures itself:
   * while its content is wider than it, it folds one more thing (market text →
   * period to its length → capital to its amount → a shorter strategy chip),
   * so Run / Cancel and every chip stay whole. A wider dock unfolds again.
   */
  const barRef = useRef<HTMLDivElement>(null);
  const [squeeze, setSqueeze] = useState(0);
  const squeezeKey = `${Math.round(w)}|${running}|${cancelling}|${selectedName}|${run?.id ?? ""}|${start}|${end}`;
  useLayoutEffect(() => { setSqueeze(0); }, [squeezeKey]);
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el || narrow) return;
    if (el.scrollWidth > el.clientWidth + 1 && squeeze < 4) setSqueeze((q) => Math.min(4, q + 1));
  });
  const hasReport = Boolean(m && run && model);
  const venue = displayVenue(symbol);
  const market = `${displayTicker(symbol)} · ${timeframe}${venue ? ` · ${venue}` : ""}`;
  /** The executed assumptions of the report shown (else the next run's), compact. */
  const assumptions = run && run.status === "done"
    ? `${fmtNum(run.commissionPct, run.commissionPct < 0.1 ? 3 : 2)}% fee · ${run.slippageTicks} tick${run.slippageTicks === 1 ? "" : "s"} slippage · ${sizingText(run.params, run.executionTruth?.sizing)}`
    : pineMode && Object.keys(pineOverrides).length === 0 ? "script's strategy() terms"
      : `${properties.commissionPct === DEFAULT_PROPERTIES.commissionPct && legacyTicker === null ? "venue fee" : `${properties.commissionPct}% fee`} · ${properties.slippageTicks} ticks · ${
        properties.qtyType === "percent_of_equity" ? `${properties.qtyValue ?? 100}% equity` : `${compactAmount(properties.qtyValue ?? properties.qtyCash)} cash`}`;
  const tested = run && run.status === "done" && model ? `${fmtDay(model.startMs)} → ${fmtDay(model.endMs)}` : null;
  const cancelled = run?.status === "error" && (run as Backtest & { endReason?: string | null }).endReason === "cancelled";
  const [statusTone, statusText] = running
    ? ["run", run?.status === "queued" ? "Queued" : "Running"]
    // R25 re-review: a failed start over a shown report — the report is the PREVIOUS run, said so.
    : err && run?.status === "done" ? ["muted", "Previous run · completed"]
    : err ? ["bad", "Not started"]
      : cancelled ? ["muted", "Cancelled"]
        : run?.status === "error" ? ["bad", "Failed"]
          : run?.status === "done" ? ["good", m && m.totalTrades === 0 ? "Completed · no trades" : "Completed"]
            : ["muted", "Not run"];
  const computed = run?.finishedAt ? fmtUtcStamp(run.finishedAt) : null;
  return (
    <div ref={wrapRef} className="flex flex-col bg-plot" style={height ? { height } : undefined} data-strategy-tester="" data-tester-width={w}>
      {/* ── 1. identity bar: what runs, on what terms, and Run ── */}
      <div ref={barRef} className={`flex shrink-0 items-center gap-1 whitespace-nowrap border-b border-border px-2 ${narrow ? "flex-wrap gap-y-1.5 py-1.5" : "h-11 overflow-hidden"}`}
        data-tester-setup="" data-squeeze={squeeze}>
        <label className={`${chip} relative min-w-0 font-semibold ${narrow ? "order-1 flex-1" : ""}`} style={{ maxWidth: narrow ? undefined : squeeze >= 4 ? 130 : w >= 1100 ? 260 : w >= 820 ? 210 : 160 }} title={`${selectedName} — change strategy`}>
          <StrategyGlyph />
          <span className="min-w-0 truncate" data-tester-strategy="">{selectedName}</span>
          <Caret />
          {/*
            R24 E/F: one picker for every strategy this account can test. The
            groups name the engine: server strategies store their runs (they
            reopen in Research); Pine strategies run on the Pine engine here.
            The native select sits over the chip, so the picker is the
            browser's own (keyboard, type-ahead) and the chip is what shows.
          */}
          <select
            value={pineMode ? `pine:${pineScript.id}` : strategy?.key ?? ""}
            onChange={(e) => {
              const v = e.target.value;
              if (v.startsWith("pine:")) { choosePine(v.slice(5)); return; }
              choosePine(null);
              if (v !== strategy?.key) onStrategyChange(v);
            }}
            aria-label="Strategy"
            className="absolute inset-0 cursor-pointer opacity-0"
          >
            <optgroup label="Strategy engine (runs stored in Research)">
              {strategies.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
            </optgroup>
            {builtinPine.length > 0 && (
              <optgroup label="Pine library (built-in)">
                {builtinPine.map((x) => <option key={x.id} value={`pine:${x.id}`}>{x.name}</option>)}
              </optgroup>
            )}
            {ownPine.length > 0 && (
              <optgroup label="My Pine strategies">
                {ownPine.map((x) => <option key={x.id} value={`pine:${x.id}`}>{x.name}</option>)}
              </optgroup>
            )}
          </select>
        </label>
        <button
          onClick={() => onOpenSettings(pineMode ? { name: pineScript.name } : undefined)}
          aria-label="Strategy settings"
          title="Strategy properties: inputs, capital, order size, commission, slippage"
          className={`tvc-control flex shrink-0 items-center justify-center rounded-md text-ink-muted hover:text-ink ${narrow ? "order-2 h-9 w-9" : "h-8 w-8"}`}
        >
          <GearGlyph />
        </button>
        {w >= 820 && squeeze < 1 && (
          <span className="shrink-0 truncate px-1 text-xs text-ink-muted" data-tester-market="" title={`Tested on the chart's market and timeframe: ${market}`}>{market}</span>
        )}
        {narrow ? <span aria-hidden="true" className="order-4 h-0 basis-full" /> : <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-border" />}
        <div className={narrow ? "order-5 min-w-0" : "contents"}>
        <PopoverButton label="Testing period" title={`Testing period ${start} → ${end} (UTC) — the next run's dates${tested ? `; the report shown covers ${tested}` : ""}`}
          className={chip} popoverClassName="w-[340px] p-1"
          popover={(close) => (
            <div className="whitespace-normal text-sm" data-testing-period="">
              <div className="flex items-center justify-between px-3 pb-1 pt-2">
                <span className="font-medium text-ink">Testing period</span>
                <span className="text-xs text-ink-faint">UTC · the next run</span>
              </div>
              {/*
                R20-03A: presets for the NEXT run. They only set the dates;
                nothing runs until Run backtest, and a shown result keeps its
                own dates (said on the report when they differ).
              */}
              <div role="group" aria-label="Backtest range presets">
                {([[7, "Last 7 days"], [30, "Last 30 days"], [90, "Last 90 days"], [365, "Last 365 days"]] as const).map(([days, label]) => (
                  <button key={label} type="button" title={`Last ${days} days, to today (UTC)`}
                    onClick={() => { setStart(isoDaysAgo(days)); setEnd(isoDaysAgo(0)); close(); }}
                    data-active={start === isoDaysAgo(days) && end === isoDaysAgo(0) ? "true" : undefined}
                    className="tvc-control flex h-9 w-full items-center rounded px-3 text-left text-ink">
                    {label}
                  </button>
                ))}
              </div>
              <div className="mt-1 space-y-2 border-t border-border px-3 pb-2 pt-2">
                <div className="text-xs text-ink-muted">Custom date range</div>
                <div role="group" aria-label="Backtest range" className="flex items-center gap-1.5">
                  <input type="date" value={start} aria-label="Backtest start date"
                    onChange={(e) => setStart(e.target.value)} className={inputBox} />
                  <span aria-hidden="true" className="text-xs text-ink-faint">&rarr;</span>
                  <input type="date" value={end} aria-label="Backtest end date"
                    onChange={(e) => setEnd(e.target.value)} className={inputBox} />
                </div>
                {tested && <p className="text-xs text-ink-faint">The report shown ran over {tested} (the bars it covered).</p>}
              </div>
            </div>
          )}>
          <CalendarGlyph />
          <span data-testing-period-text="" className="tabular">{squeeze >= 2 ? spanText(start, end) : w < 1000 ? `${start} → ${end}` : `${fmtRangeDate(start)} — ${fmtRangeDate(end)}`}</span>
          <Caret />
        </PopoverButton>
        </div>
        <div className={narrow ? "order-6" : "contents"}>
        <PopoverButton label="Capital and execution" title="Initial capital, order size, commission and slippage — of the report shown and of the next run"
          className={chip} popoverClassName="w-[340px] p-3"
          popover={(close) => (
            <div className="space-y-2 whitespace-normal text-sm" data-capital-popover="">
              <div className="font-medium text-ink">Capital and execution</div>
              {run && run.status === "done" && (
                <dl className="space-y-0.5 text-xs" data-executed-assumptions="">
                  <div className="pb-0.5 text-ink-muted">The report shown ran with</div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Initial capital</dt><dd className="tabular text-ink">{fmtNum(run.initialCapital, 0)}{shownCurrency ? ` ${shownCurrency}` : ""}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Order size</dt><dd className="tabular text-ink">{sizingText(run.params, run.executionTruth?.sizing)}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Commission</dt><dd className="tabular text-ink">{run.commissionPct}% per fill</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Slippage</dt><dd className="tabular text-ink">{run.slippageTicks} tick{run.slippageTicks === 1 ? "" : "s"}</dd></div>
                  {tested && <div className="flex justify-between gap-3"><dt className="text-ink-muted">Bars covered</dt><dd className="tabular text-ink">{tested} UTC</dd></div>}
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Account</dt><dd className="text-ink">cash, long only, no leverage</dd></div>
                </dl>
              )}
              <p className="text-xs text-ink-muted" data-planned-run-summary="">Next run: {planned}.</p>
              {(() => {
                const fills = fillModelNotes(pineMode ? "pine" : "native", run && run.status === "done" ? run : null);
                return (
                  <div className="text-xs text-ink-muted" data-fill-model="">
                    <div className="text-ink">{fills.heading}</div>
                    <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                      {fills.notes.map((n) => <li key={n}>{n}</li>)}
                    </ul>
                  </div>
                );
              })()}
              <Button variant="ghost" onClick={() => { close(); onOpenSettings(pineMode ? { name: pineScript.name } : undefined); }}>
                Change in strategy settings…
              </Button>
            </div>
          )}>
          <CoinGlyph />
          {/* Before a Pine run with no changed capital, the script's own strategy() capital applies — not the chart's default. */}
          {!run && pineMode && pineOverrides.initialCapital === undefined
            ? <span className="text-ink-muted">Script&apos;s capital</span>
            : <span className="tabular">{compactAmount(shownCapital)}</span>}
          {shownCurrency && squeeze < 3 && <span className="text-xs text-ink-muted">{shownCurrency}</span>}
          {w >= 1300 && squeeze < 1 && <span className="text-xs text-ink-muted" data-tester-assumptions="">· {assumptions}</span>}
          <Caret />
        </PopoverButton>
        </div>
        <div className={`ml-auto flex shrink-0 items-center gap-2 pl-2 ${narrow ? "order-3" : ""}`}>
          {running && run && !pineMode && (run.status === "queued" || run.status === "running") && (
            <button type="button" onClick={() => void cancel()} disabled={cancelling}
              title="Stop this run on the server" data-cancel-run=""
              className={`tvc-control flex ${narrow ? "h-9" : "h-8"} items-center rounded-md border border-border px-2.5 text-[13px] text-ink disabled:opacity-50`}>
              {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          )}
          {/* accent-is-meaning: Run is the tester's primary action, not a selection state */}
          <button className={`flex ${narrow ? "h-9" : "h-8"} shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-[13px] font-medium text-white transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-40`}
            onClick={() => void launch()}
            disabled={!canRun}
            title={runTitle}
            data-run-state={runState}
          >
            {running && <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />}
            {running ? (squeeze >= 3 ? "Running" : "Running…") : w >= 820 && squeeze < 2 ? "Run backtest" : "Run"}
          </button>
        </div>
      </div>
      {/* ── 2. report bar: the workstation's views, and where the run lives ── */}
      <div className={`flex shrink-0 items-center gap-2 border-b border-border px-2 ${narrow ? "flex-wrap gap-y-1 py-1" : "h-10"}`}>
        {hasReport
          ? <div className={narrow ? "w-full" : "min-w-0"}><ReportTabBar tab={tab} onChange={setTab} tradeCount={trades.length} short={w < 1000} /></div>
          : <span className="min-w-0 truncate px-1 text-xs text-ink-faint">{selectedName} · {market}</span>}
        <div className={`flex shrink-0 items-center gap-3 whitespace-nowrap ${narrow ? "w-full px-1 [&>a:first-of-type]:ml-auto" : "ml-auto"}`} data-tester-runbar="">
          {run && ignoredSettingsNotice(run) && (
            <span className="inline-flex items-center gap-1 rounded border border-warn/40 px-1.5 py-0.5 text-[11px] text-warn" data-ignored-settings=""
              title={ignoredSettingsNotice(run) ?? undefined}>
              <span aria-hidden="true">●</span>{w >= 1250 ? "Unknown settings ignored" : "Ignored"}
            </span>
          )}
          {settingsDiffer && (
            <span className="inline-flex items-center gap-1 rounded border border-warn/40 px-1.5 py-0.5 text-[11px] text-warn" data-settings-differ=""
              title="Shown: this run as recorded. The settings or dates above differ from it — Run backtest to test them as a new run. Changing the chart's settings never re-runs a stored result.">
              <span aria-hidden="true">●</span>{w >= 1250 ? "Settings changed since this run" : w >= 1000 ? "Settings changed" : "Changed"}
            </span>
          )}
          {laterRun && run && laterRun.id !== run.id && run.status === "done" && (
            <button type="button" data-later-run="" onClick={() => { const later = laterRun; setLaterRun(null); setLastDone(run); void show(later, ++attachSeq.current).catch(() => {}); }}
              title={`A later run (${laterRun.startTime.slice(0, 10)} → ${laterRun.endTime.slice(0, 10)}) ${(laterRun as Backtest & { endReason?: string | null }).endReason === "cancelled" ? "was cancelled" : "failed"}. Shown: the last completed run. Click to see the later one.`}
              className="tvc-control inline-flex h-6 items-center gap-1 rounded border border-border px-1.5 text-[11px] text-ink-muted">
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-ink-faint" />
              {w >= 1250 ? `Later run ${(laterRun as Backtest & { endReason?: string | null }).endReason === "cancelled" ? "cancelled" : "failed"}` : "Later run"}
            </button>
          )}
          <span className="inline-flex items-center gap-1.5 text-xs" data-run-status={statusTone}
            title={computed ? `Result computed ${computed}${chartRun ? " · Pine run, not stored" : ""}` : undefined}>
            {statusTone === "run"
              ? <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-ink-muted" />
              : <span aria-hidden="true" className={`h-2 w-2 rounded-full ${statusTone === "good" ? "bg-up" : statusTone === "bad" ? "bg-down" : "bg-ink-faint"}`} />}
            <span className={statusTone === "bad" ? "text-down" : "text-ink"}>{statusText}</span>
            {w >= 1200 && computed && !running && <span className="tabular text-ink-faint">computed {computed.slice(computed.startsWith(new Date().toISOString().slice(0, 10)) ? 11 : 0)}</span>}
          </span>
          {chartRun && (
            <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-ink-muted" data-chart-run=""
              title="A Pine strategy run on the Pine engine for this chart. It is not stored: Research → Optimize stores Pine runs.">
              {w >= 900 ? "Pine run · not stored" : "Pine"}
            </span>
          )}
          {run && !chartRun && (
            /* accent-is-meaning: a link to this run in Research, not a selection state */
            <Link href={`/research/${run.id}`} title={`Open run ${run.id} in Research — the same stored result, full page`}
              className="text-xs tabular text-accent underline-offset-2 hover:underline" data-open-in-research="">
              Research ↗
            </Link>
          )}
          {/* accent-is-meaning: a link to the account's run history (OWNER17:CMP-07), not a selection state */}
          <Link href="/research?tab=results" title="Every run you started, from the chart or Research, on any device"
            className="text-xs text-accent underline-offset-2 hover:underline">
            All runs
          </Link>
        </div>
      </div>
      {/* A refusal is said where Run is; a failure too while a report is shown (otherwise the body says it). */}
      {(runRefusal !== null || sizeWarning !== null || (err && hasReport)) && (
        <div className="flex shrink-0 flex-wrap gap-x-3 border-b border-border px-3 py-1 text-xs">
          {runRefusal !== null && <span role="status" className="text-warn">{runRefusal}</span>}
          {sizeWarning !== null && <span role="status" className="text-warn" data-size-warning="">{sizeWarning}</span>}
          {err && hasReport && (
            <span role="alert" className="text-down" title={err.detail || undefined} data-start-failed="">
              The new run was not started: {err.headline} <span className="text-ink-muted">Shown below: the previous completed run.</span>
            </span>
          )}
        </div>
      )}

      {/* ── 3. headline strip, then the chosen view ── */}
      {!(m && run && model) ? (
        <div className="min-h-0 flex-1 overflow-y-auto" data-tester-body="">
          <TesterState running={running} run={run} err={err} name={selectedName} cancelled={cancelled} strategyChosen={pineMode || strategy !== null}
            listFailed={strategiesFailed} listLoading={!strategiesFailed && strategies.length === 0}
            {...(onRetryStrategies ? { onRetry: onRetryStrategies } : {})}
            lastDone={lastDone && (run?.status === "error" || run === null) ? { label: `${lastDone.startTime.slice(0, 10)} → ${lastDone.endTime.slice(0, 10)}`,
              open: () => { const token = ++attachSeq.current; setErr(null); setLastDone(null); void show(lastDone, token).catch(() => {}); } } : null}
            market={market} planned={planned} pine={pineMode} />
        </div>
      ) : (
        <>
          <div className="shrink-0 px-2 pt-2" data-tester-headline="">
            <KeyMetricCards bt={{ ...run, metrics: m }} model={model} trades={trades} columns={w >= 1000 ? 6 : w >= 720 ? 5 : narrow ? "scroll" : 3}
              dense={!narrow && (height ?? 600) < 520} />
            {series && (
              <div className="flex flex-wrap gap-x-4 px-1 pt-1.5">
                {/* OWNER17 CH-01: a stock run names the series it read, and says when the chart draws another. */}
                {series && (
                  <p className="text-xs text-ink-muted" data-strategy-series={series.differs ? "differs" : "same"}
                    title={series.differs ?? undefined}>
                    Prices: <span className="text-ink">{series.value}</span>, regular session
                    {series.differs && <span className="text-warn"> · {series.differs}</span>}
                  </p>
                )}
              </div>
            )}
          </div>
          <div key={tab} className={`min-h-0 flex-1 ${(tab === "overview" || tab === "trades") && !narrow ? "overflow-hidden" : "overflow-y-auto"}`}
            data-tester-body="" data-tester-report="">
            <ReportWorkspace tab={tab} bt={{ ...run, metrics: m }} trades={trades} strategies={strategies} model={model}
              width={w} selectedTrade={selectedTrade} onSelectTrade={selectTrade}
              {...(loadRunCandles ? { loadCandles: loadRunCandles } : {})}
              {...(onJumpTo ? { onShowOnChart: (t: Trade) => { selectTrade(String(t.tradeNo)); onInspectTrade?.(t); onJumpTo(t.entryTime); } } : {})}
              windows={chartRun ? null : (
                <RunWindows segments={run.segments} execution={run.executionTruth}
                  initialCapital={run.initialCapital} stressRunId={run.stressRunId} />
              )}
              settingsNote={chartRun
                ? "This Pine run was computed for this chart and is not stored; the Pine engine runs a documented subset of Pine v5."
                : "The stored run, its trades and its settings are the same on the Research page."}
              tradeActions={trades.length > 0 ? (
                <>
                  {exportNote?.runId === run.id && <span role="status" className="text-xs text-ink-faint">{exportNote.text}</span>}
                  {/* R22-06: the same CSV export the Research page offers, built from the rows shown. */}
                  <button type="button" title="Download every trade as a CSV file"
                    onClick={() => setExportNote({ runId: run.id, text: downloadText(tradesCsvName(run), tradesCsv(trades, run.commissionPct))
                      ? `Exported ${trades.length} trade${trades.length === 1 ? "" : "s"}.` : "This browser could not save the file." })}
                    className="tvc-control flex h-7 items-center rounded-md border border-border px-2.5 text-xs text-ink">
                    Export CSV
                  </button>
                </>
              ) : undefined} />
          </div>
        </>
      )}
    </div>
  );
}

/** "Sep 21, 2026" from a UTC date field (the start's year is its own span, dropped on a narrow window). */
function fmtRangeDate(iso: string, noYear = false): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso
    : d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(noYear ? {} : { year: "numeric" }), timeZone: "UTC" });
}

/** "45 s", "6 min" — how long a run has been going. */
function elapsedText(ms: number): string {
  return ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

/** "365 days" — the testing period's length, when the bar has no room for its dates (they stay in the chip's title). */
function spanText(start: string, end: string): string {
  const d = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 864e5);
  return Number.isFinite(d) && d >= 0 ? `${d} day${d === 1 ? "" : "s"}` : `${start} → ${end}`;
}

/** "2026-03-21" from epoch ms (UTC). */
function fmtDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The order size a run recorded, in words ("10% of equity", "1,000 cash") — the engine's executed sizing first. */
function sizingText(params: StrategyParams, executed?: { mode?: string; value?: number } | null): string {
  if (executed && typeof executed.value === "number" && Number.isFinite(executed.value)) {
    if (executed.mode === "fixed_cash") return `${fmtNum(executed.value, 0)} cash per entry`;
    if (/pct|percent/.test(executed.mode ?? "")) return `${fmtNum(executed.value, executed.value % 1 === 0 ? 0 : 2)}% of equity`;
  }
  const pct = Number(params.qty_pct_equity ?? 0);
  if (Number.isFinite(pct) && pct > 0) return `${fmtNum(pct, pct % 1 === 0 ? 0 : 2)}% of equity`;
  const cash = Number(params.qty_cash ?? NaN);
  return Number.isFinite(cash) && cash > 0 ? `${fmtNum(cash, 0)} cash per entry` : "strategy's own sizing";
}

/** "1K", "100K", "2.5M" — the capital chip's amount. */
function compactAmount(n: number): string {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

const StrategyGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true" className="shrink-0 text-ink-muted">
    <path d="M2.5 13.5l4-5 3 3 6-7" /><path d="M12 4.5h3.5V8" />
  </svg>
);
const GearGlyph = () => (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33h0a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51h0a1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v0a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z" />
  </svg>
);
const Caret = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0 text-ink-muted">
    <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" />
  </svg>
);
const CalendarGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true" className="shrink-0 text-ink-muted">
    <rect x="2.5" y="3.5" width="13" height="12" rx="1.5" /><path d="M2.5 7.5h13M6 2v3M12 2v3" />
  </svg>
);
const CoinGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true" className="shrink-0 text-ink-muted">
    <circle cx="9" cy="9" r="6.5" /><path d="M11 6.6c-.4-.6-1.1-.9-2-.9-1.1 0-2 .6-2 1.5 0 2 4 1 4 3 0 .9-.9 1.5-2 1.5-.9 0-1.7-.4-2.1-1M9 4.5v1.2M9 12.3v1.2" />
  </svg>
);

/**
 * R24 F: what the tester body says before there is a report — never a blank
 * box. Running says what is happening; a failure says what happened and
 * keeps the engine's words one hover away; with no run yet, the planned run
 * is spelled out so Run is not a leap.
 */
function TesterState({ running, run, err, name, market, planned, pine, cancelled = false, strategyChosen = true, lastDone = null, listFailed = false, onRetry, listLoading = false }: {
  listFailed?: boolean; onRetry?: () => void; listLoading?: boolean;
  running: boolean; run: Backtest | null; err: FailureCopy | null;
  name: string; market: string; planned: string; pine: boolean; cancelled?: boolean; strategyChosen?: boolean;
  /** R25: the newest completed run of this market and strategy, when the newest one did not finish. */
  lastDone?: { label: string; open: () => void } | null;
}) {
  const offer = lastDone && (
    <button type="button" onClick={lastDone.open} data-open-last-done=""
      className="tvc-control mt-1 inline-flex h-8 items-center rounded-md border border-border px-3 text-xs text-ink">
      Show the last completed run ({lastDone.label})
    </button>
  );
  if (cancelled && !running) {
    return (
      <div role="status" className="flex h-full min-h-[140px] flex-col items-center justify-center gap-1.5 px-6 text-center" data-tester-state="cancelled">
        <p className="text-sm font-medium text-ink">This run was cancelled before it finished.</p>
        <p className="text-xs text-ink-muted">{name} · {market} · nothing from it is shown or counted.</p>
        <p className="text-xs text-ink-faint">Press Run backtest to start it again.</p>
        {offer}
      </div>
    );
  }
  if (running) {
    /*
     * R25 review: 6.5 minutes of one spinner sentence. Now: how long it has
     * been running, and the stage the server reports (its computer, its stage,
     * how long since its last report, or why it waits) — never a guessed
     * percentage or ETA, which the engine does not report.
     */
    const since = run ? Date.parse(run.startedAt ?? run.createdAt) : NaN;
    const elapsed = Number.isFinite(since) ? Math.max(0, Date.now() - since) : null;
    const stage = run ? waitingNote(run as Parameters<typeof waitingNote>[0], Date.now()) : null;
    return (
      <div role="status" className="flex h-full min-h-[140px] flex-col items-center justify-center gap-2 px-6 text-center" data-tester-state="running">
        <span aria-hidden="true" className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
        <p className="text-sm text-ink">
          {run?.status === "queued" ? "Waiting for a backtest worker…" : pine ? "Running the Pine strategy…" : "Backtest running — reading bars and simulating…"}
        </p>
        <p className="text-xs text-ink-muted">{name} · {market}{elapsed !== null && elapsed > 3000 ? ` · ${run?.status === "queued" ? "waiting" : "running"} for ${elapsedText(elapsed)}` : ""}</p>
        {stage && <p className="max-w-[640px] text-xs text-ink-faint" data-run-stage="">{stage}</p>}
        {!stage && elapsed !== null && elapsed > 60_000 && run?.status === "running" && (
          <p className="max-w-[640px] text-xs text-ink-faint">A long window on a short timeframe reads many bars first; the run reports no percentage. You can leave — it keeps running and reopens here.</p>
        )}
      </div>
    );
  }
  if (run?.status === "error" || err) {
    return (
      <div role="alert" className="flex h-full min-h-[140px] flex-col items-center justify-center gap-1.5 px-6 text-center" data-tester-state="error">
        <p className="text-sm font-medium text-down">{err ? "This run was not started." : "The last run did not finish."}</p>
        {/* R25 review: the engine's / provider's own words are one hover away, never the headline. */}
        <p className="max-w-[720px] text-xs text-ink-muted" title={err?.detail || run?.error || undefined} data-failure-detail="">
          {err?.headline ?? runFailure(run?.error).headline}
        </p>
        <p className="text-xs text-ink-faint">{err ? "Change the dates, market or settings and press Run backtest again." : runFailure(run?.error).action}</p>
        {offer}
      </div>
    );
  }
  if (!strategyChosen) {
    return (
      <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-1.5 px-6 text-center" data-tester-state="no-strategy">
        {listFailed ? (
          <>
            <p role="alert" className="text-sm font-medium text-down" data-strategies-failed="">The strategy list could not be loaded.</p>
            <p className="max-w-[640px] text-xs text-ink-muted">The server did not answer after four tries. Pine strategies in the menu still run; engine strategies need the list.</p>
            {onRetry && (
              <button type="button" onClick={onRetry} className="tvc-control mt-1 inline-flex h-8 items-center rounded-md border border-border px-3 text-xs text-ink">
                Retry
              </button>
            )}
          </>
        ) : listLoading ? (
          <>
            <p role="status" className="text-sm text-ink" data-strategies-loading="">Loading the strategy list…</p>
            <p className="max-w-[640px] text-xs text-ink-muted">Asked again automatically if the server is slow; this says so if it cannot be read.</p>
          </>
        ) : (
          <>
            <p className="text-sm text-ink">No strategy is selected for {market}.</p>
            <p className="max-w-[640px] text-xs text-ink-muted">Pick one in the strategy menu at the top left. The engine strategies load from the server; this says so if they cannot be read.</p>
          </>
        )}
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-1.5 px-6 text-center" data-tester-state="empty">
      <p className="text-sm text-ink">No result yet for <span className="font-medium">{name}</span> on {market}{lastDone ? " over these dates" : ""}.</p>
      <p className="max-w-[760px] text-xs text-ink-muted" data-planned-run="">Planned: {planned}.</p>
      <p className="text-xs text-ink-faint">
        {pine ? "A Pine strategy runs on the Pine engine for this chart; its result is not stored."
          : "Run backtest queues a stored run; the report opens here and in Research."}
      </p>
      {offer}
    </div>
  );
}

/** The adjustment a run's bars were read at (its provenance). */
function readAdjustmentOf(run: Backtest): unknown {
  return (run.resultProvenance as { adjustmentMode?: unknown } | null | undefined)?.adjustmentMode;
}
