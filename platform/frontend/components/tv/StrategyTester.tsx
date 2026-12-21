"use client";
import { isEquityAdjustment, strategySeriesNote, type EquityAdjustment } from "@/lib/equityAdjustment";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { nativeOnlyNotice, storedIntervalFor } from "@/lib/timeframes";
import { bucketOpenTime, resolutionMs, type Resolution } from "@/lib/resolution";
import { displayTicker } from "@/lib/instrument";
import { StrategyReportView, useReportModel, type ReportView } from "@/components/report/StrategyReport";
import { RunWindows } from "@/components/RunWindows";
import { Button, PopoverButton, Segmented, StatusBadge } from "@/components/ui";
import { ApiError, api, isBuiltinScript, researchApi, type PineScript } from "@/lib/api";
import { recall, remember } from "@/lib/browserStorage";
import { pineRunRange, pineRunSymbol } from "@/lib/indicators";
import { isChartPineRun, pineRunAsBacktest } from "@/lib/pineTesterRun";
import type { TesterPick } from "@/lib/scriptCatalogue";
import type { Backtest, Interval, OpenTrade, Strategy, StrategyParams, Trade } from "@/lib/types";
import { DEFAULT_PROPERTIES, type StrategyProperties } from "./StrategySettingsModal";
import { fmtUtcStamp } from "@/lib/format";
import { runCurrency } from "@/lib/strategyReport";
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
  properties, params, requestedRange, onTrades, onOpenTrade, chartAdjustment, height, onJumpTo, pickRequest,
}: {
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
}) {
  /** R24: the report (one scrolling page) or the list of trades — the reference's chart / table toggle. */
  const [view, setView] = useState<ReportView>("report");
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
        setErr({ headline: first ? `The script stopped at line ${first.line}: ${first.message}` : "The script could not be run.", detail: "" });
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
      setView("report");
    } catch (e) {
      if (attachSeq.current !== token) return;
      setErr(e instanceof ApiError && e.detail && (e.code === "pine_strategy_market" || e.status === 400 || e.status === 422)
        ? { headline: e.detail, detail: e.detail } : describeAction(e, "run the strategy"));
    } finally {
      if (attachSeq.current === token) setPineBusy(false);
    }
  };

  const launch = async (startDate = start, endDate = end) => {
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
      setView("report");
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
    setView("report");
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
  const tradesLabel = `List of trades${trades.length ? ` (${trades.length})` : ""}`;

  /*
   * R24 (owner round 2): the reference's tester grammar. One controls row —
   * strategy chip, report / trades toggle, testing-period chip (presets and
   * custom dates inside), capital chip (what the next run is charged, and the
   * way to change it), settings — with our run state, Research link and Run
   * at its right; under it ONE scrolling report (no tabs), filling the
   * dock's height. Empty, running and failed states fill the same space.
   */
  const plotHeight = height ? Math.max(200, Math.min(600, height - 175)) : 300;
  const shownCapital = run ? run.initialCapital : properties.initialCapital;
  const shownCurrency = run ? runCurrency(run) : null;
  const chip = "tvc-control flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm text-ink";
  return (
    <div className="flex flex-col bg-plot" style={height ? { height } : undefined} data-strategy-tester="">
      {/* ── controls: what will run, and Run ── */}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-border px-2 py-1.5" data-tester-setup="">
        <label className={`${chip} relative min-w-0 max-w-[170px] font-medium lg:max-w-[220px]`} title={selectedName}>
          <ChartGlyph />
          <span className="min-w-0 truncate">{selectedName}</span>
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
        <Segmented filled label="Report view" value={view} onChange={setView}
          options={[
            { value: "report" as const, label: <><ChartGlyph /><span className="sr-only">Report</span></>, title: "Report: curve, metrics and analysis" },
            { value: "trades" as const, label: <><TableGlyph /><span className="sr-only">{tradesLabel}</span></>, title: tradesLabel },
          ]} />
        <PopoverButton label="Testing period" title={`Testing period ${start} → ${end} (UTC) — the next run's dates`}
          className={chip} popoverClassName="w-[340px] p-1"
          popover={(close) => (
            <div className="text-sm" data-testing-period="">
              <div className="flex items-center justify-between px-3 pb-1 pt-2">
                <span className="font-medium text-ink">Testing period</span>
                <span className="text-xs text-ink-faint">UTC</span>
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
              </div>
            </div>
          )}>
          <CalendarGlyph />
          <span data-testing-period-text="">{fmtRangeDate(start, true)}<span className="hidden lg:inline">, {start.slice(0, 4)}</span> — {fmtRangeDate(end)}</span>
          <Caret />
        </PopoverButton>
        <PopoverButton label="Capital and execution" title="Capital, sizing, fees and slippage of the next run"
          className={chip} popoverClassName="w-[320px] p-3"
          popover={(close) => (
            <div className="space-y-2 text-sm" data-capital-popover="">
              <div className="font-medium text-ink">Capital and execution</div>
              <p className="text-xs text-ink-muted" data-planned-run-summary="">Next run: {planned}.</p>
              {run && (
                <p className="text-xs text-ink-faint">The report shown keeps its own: see Settings and assumptions at its end.</p>
              )}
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
          {shownCurrency && <span className="text-xs text-ink-muted">{shownCurrency}</span>}
          <Caret />
        </PopoverButton>
        <button
          onClick={() => onOpenSettings(pineMode ? { name: pineScript.name } : undefined)}
          aria-label="Strategy settings"
          title="Strategy settings"
          className="tvc-control flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-muted hover:text-ink"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33h0a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51h0a1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v0a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z" />
          </svg>
        </button>
        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          {run && !chartRun && (
            <span title={run.finishedAt ? `Result computed ${fmtUtcStamp(run.finishedAt)}` : undefined} className="inline-flex">
              <StatusBadge status={run.status} />
            </span>
          )}
          {chartRun && (
            <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-ink-muted" data-chart-run=""
              title="A Pine strategy run on the Pine engine for this chart. It is not stored: Research → Optimize stores Pine runs.">
              Pine run · not stored
            </span>
          )}
          {run?.finishedAt && (() => {
            // When this result was computed: a run reattached later may predate bars on the chart.
            const stamp = fmtUtcStamp(run.finishedAt);
            const today = stamp.startsWith(new Date().toISOString().slice(0, 10));
            return (
              <span className="hidden whitespace-nowrap text-xs tabular text-ink-faint 2xl:inline" title={`Result computed ${stamp}`}>
                computed {today ? stamp.slice(11) : stamp}
              </span>
            );
          })()}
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
          <button
            onClick={() => void launch()}
            disabled={!canRun}
            title={runTitle}
            data-run-state={runState}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-white transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {running && <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />}
            {running ? "Running…" : "Run backtest"}
          </button>
        </div>
      </div>
      {/* A refusal is said where Run is; a failure too while a report is shown (otherwise the body says it). */}
      {(runRefusal !== null || (err && m && run && model)) && (
        <div className="flex flex-wrap gap-x-3 border-b border-border px-3 py-1 text-xs">
          {runRefusal !== null && <span role="status" className="text-warn">{runRefusal}</span>}
          {err && m && run && model && <span role="alert" className="text-down" title={err.detail || undefined}>{err.headline}</span>}
        </div>
      )}

      {/* ── body: one scrolling report ── */}
      <div className="min-h-0 flex-1 overflow-y-auto" data-tester-body="">
        {!(m && run && model) ? (
          <TesterState running={running} run={run} err={err} name={selectedName}
            market={`${displayTicker(symbol)} ${timeframe}`} planned={planned} pine={pineMode} />
        ) : (
          <div className={view === "trades" ? "" : "px-3 py-3"} data-tester-report="">
            {view === "trades" && trades.length > 0 && (
              <div className="flex items-center justify-end gap-3 border-b border-border px-3 py-1" data-trades-bar="">
                <span className="mr-auto text-xs text-ink-muted">{tradesLabel}</span>
                {exportNote?.runId === run.id && <span role="status" className="text-xs text-ink-faint">{exportNote.text}</span>}
                {/* R22-06: the same CSV export the Research page offers, built from the rows shown. */}
                <button type="button" title="Download every trade as a CSV file"
                  onClick={() => setExportNote({ runId: run.id, text: downloadText(tradesCsvName(run), tradesCsv(trades, run.commissionPct))
                    ? `Exported ${trades.length} trade${trades.length === 1 ? "" : "s"}.` : "This browser could not save the file." })}
                  className="tvc-control flex h-7 items-center rounded px-2 text-xs text-ink-muted hover:text-ink">
                  Export trades (CSV)
                </button>
              </div>
            )}
            <StrategyReportView bt={{ ...run, metrics: m }} trades={trades} strategies={strategies} model={model}
              view={view} plotHeight={plotHeight} {...(loadRunCandles ? { loadCandles: loadRunCandles } : {})}
              {...(onJumpTo ? { onJump: (t: Trade) => onJumpTo(t.entryTime) } : {})}
              notices={(settingsDiffer || series) ? (
                <div className="space-y-1">
                  {settingsDiffer && (
                    <p className="text-xs text-warn" data-settings-differ>
                      Shown: this run as recorded. The settings or dates above differ from it — Run backtest to test them as a new run.
                    </p>
                  )}
                  {/* OWNER17 CH-01: a stock run names the series it read, and says when the chart draws another. */}
                  {series && (
                    <p className="text-xs text-ink-muted" data-strategy-series={series.differs ? "differs" : "same"}
                      title={series.differs ?? undefined}>
                      Prices: <span className="text-ink">{series.value}</span>, regular session
                      {series.differs && <span className="text-warn"> · {series.differs}</span>}
                    </p>
                  )}
                </div>
              ) : null}
              windows={chartRun ? null : (
                <RunWindows segments={run.segments} execution={run.executionTruth}
                  initialCapital={run.initialCapital} stressRunId={run.stressRunId} />
              )}
              settingsNote={chartRun
                ? "This Pine run was computed for this chart and is not stored; the Pine engine runs a documented subset of Pine v5."
                : "The stored run, its trades and its settings are the same on the Research page."} />
          </div>
        )}
      </div>
    </div>
  );
}

/** "Sep 21, 2026" from a UTC date field (the start's year is its own span, dropped on a narrow window). */
function fmtRangeDate(iso: string, noYear = false): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso
    : d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(noYear ? {} : { year: "numeric" }), timeZone: "UTC" });
}

/** "1K", "100K", "2.5M" — the capital chip's amount. */
function compactAmount(n: number): string {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

const Caret = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0 text-ink-muted">
    <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" />
  </svg>
);
const ChartGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true" className="shrink-0">
    <path d="M2.5 13.5l4-5 3 3 6-7" /><path d="M2.5 16h13" />
  </svg>
);
const TableGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <rect x="2.5" y="3" width="13" height="12" rx="1.5" /><path d="M2.5 7h13M2.5 11h13M7 3v12" />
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
function TesterState({ running, run, err, name, market, planned, pine }: {
  running: boolean; run: Backtest | null; err: FailureCopy | null;
  name: string; market: string; planned: string; pine: boolean;
}) {
  if (running) {
    return (
      <div role="status" className="flex h-full min-h-[140px] flex-col items-center justify-center gap-2 px-6 text-center" data-tester-state="running">
        <span aria-hidden="true" className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
        <p className="text-sm text-ink">
          {run?.status === "queued" ? "Waiting for a backtest worker…" : pine ? "Running the Pine strategy…" : "Backtest running — reading bars and simulating…"}
        </p>
        <p className="text-xs text-ink-muted">{name} · {market}</p>
      </div>
    );
  }
  if (run?.status === "error" || err) {
    return (
      <div role="alert" className="flex h-full min-h-[140px] flex-col items-center justify-center gap-1.5 px-6 text-center" data-tester-state="error">
        <p className="text-sm font-medium text-down">{err ? "This run was not started." : "The last run did not finish."}</p>
        <p className="max-w-[720px] text-xs text-ink-muted" title={err?.detail || run?.error || undefined}>
          {err?.headline ?? run?.error}
        </p>
        <p className="text-xs text-ink-faint">Change the dates, market or settings and press Run backtest again.</p>
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-1.5 px-6 text-center" data-tester-state="empty">
      <p className="text-sm text-ink">No result yet for <span className="font-medium">{name}</span> on {market}.</p>
      <p className="max-w-[760px] text-xs text-ink-muted" data-planned-run="">Planned: {planned}.</p>
      <p className="text-xs text-ink-faint">
        {pine ? "A Pine strategy runs on the Pine engine for this chart; its result is not stored."
          : "Run backtest queues a stored run; the report opens here and in Research."}
      </p>
    </div>
  );
}

/** The adjustment a run's bars were read at (its provenance). */
function readAdjustmentOf(run: Backtest): unknown {
  return (run.resultProvenance as { adjustmentMode?: unknown } | null | undefined)?.adjustmentMode;
}
