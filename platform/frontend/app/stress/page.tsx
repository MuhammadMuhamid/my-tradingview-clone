"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Button, Card, CardHeader, Chip, Empty, Field, Notice, PageHeader, PageShell, Section,
  Select, StatusBadge, TextInput,
} from "@/components/ui";
import { StressBenchmarkChart } from "@/components/StressBenchmarkChart";
import { MarketPicker, useResearchMarketsRead } from "@/components/research/MarketPicker";
import { marketNote, marketRefusal } from "@/lib/researchMarkets";
import { CancelStressButton, DeleteStressButton } from "@/components/research/jobState";
import { describeAction, describeFailure, type FailureCopy } from "@/lib/errorCopy";
import { api } from "@/lib/api";
import type {
  Backtest, Interval, StressBenchmarkPath, StressDiscovery, StressMethod, StressRun,
  StressRunDetail, StressWindow, SymbolInfo,
} from "@/lib/types";
import { displayTicker } from "@/lib/instrument";
import { runSymbolLabel, runSymbolTitle, tradeFigures } from "@/lib/backtestFigures";
import { fmtNum, fmtPct, signClass, UTC_DATE_NOTE } from "@/lib/format";
import {
  benchmarkSource, discoveryCompleteness, exposureNote, integritySummary, qualifiedBy, shortRunId,
  startableRunLabel, stressSourceDetail, stressSourceFromBacktest, stressSourceHeadline,
  windowIntegrityView, type StressIntegrityView, type StressSource,
} from "@/lib/stress";

const INTERVALS: Interval[] = ["1m", "5m", "15m", "1h", "4h", "1d"];
const METHODS: { value: StressMethod; label: string; hint: string }[] = [
  { value: "worst_return", label: "Worst return",
    hint: "the most negative move from the window's first open to its last close" },
  { value: "deepest_drawdown", label: "Deepest drawdown",
    hint: "the largest peak-to-trough fall inside the window" },
  { value: "highest_volatility", label: "Highest volatility",
    hint: "the most violent stretch, up or down" },
];
/*
 * The server's ceilings (`engine/stress.ts`), restated as input bounds so the
 * form does not invite a request the server will refuse. The server stays the
 * authority; these only shape the control.
 */
const MAX_TOP_N = 10;
const MAX_LENGTH_BARS = 20_000;
/*
 * The same default as an ordinary backtest (`BacktestForm`, and the backend's
 * DEFAULT_INITIAL_CAPITAL). This page defaulted to 10,000, so a default stress
 * run divided the same cash-sized trades by ten times the capital a default
 * backtest did, and its Strategy % read a tenth as large.
 */
const DEFAULT_CAPITAL = 1000;
const POLL_MS = 2500;

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
}

/**
 * Rewrite this page's address, keeping whatever the change does not name.
 *
 * `?from=` (whose settings) and `?run=` (which result is shown) are
 * independent, so changing one must not drop the other. The native history
 * call is the one Next integrates with `useSearchParams`, and a replace, not a
 * push: opening a run is looking at the page, not navigating away from it.
 */
function writeAddress(change: { from?: string | null; run?: string | null }): void {
  const query = new URLSearchParams(window.location.search);
  for (const [key, value] of Object.entries(change)) {
    if (value) query.set(key, value); else query.delete(key);
  }
  const search = query.toString();
  window.history.replaceState({}, "", search ? `/stress?${search}` : "/stress");
}

/** The sentence that has to travel with every number on this page. */
function EpistemicNotice() {
  return (
    <Notice tone="warn">
      <span className="font-medium">Stress windows are chosen with hindsight.</span>{" "}
      They are found by searching the benchmark&rsquo;s history for its worst
      stretches, so a result here measures robustness against conditions we
      already know were bad. It is <span className="font-medium">not</span>{" "}
      out-of-sample evidence and it does not support a claim about future
      performance. Read it beside a run&rsquo;s development and holdout windows,
      never as though it were one of them.
    </Notice>
  );
}

function Failure({ failure }: { failure: FailureCopy }) {
  return (
    <Notice tone="error" role="alert">
      {failure.headline}
      {failure.detail && <span className="ml-1 cursor-help text-ink-faint" title={failure.detail}>·</span>}
    </Notice>
  );
}

const DAY = 86_400_000;

/*
 * A window's data state, on its row. Complete is said quietly; the other
 * three are badges, in `warn` for honest degradation (impaired, not
 * comparable) and neutral for "not verified", which is an absence of
 * evidence rather than evidence of a fault. Same skin grammar as
 * `StatusBadge`, whose status map has no words for these.
 */
const INTEGRITY_SKIN: Record<Exclude<StressIntegrityView["state"], "complete">, string> = {
  impaired: "bg-warn/15 text-warn border-warn/30",
  not_comparable: "bg-warn/15 text-warn border-warn/30",
  unverified: "bg-ink-faint/15 text-ink-muted border-border",
};

function IntegrityBadge({ view }: { view: StressIntegrityView }) {
  if (view.state === "complete") {
    return <span className="text-xs text-ink-muted" data-stress-integrity="complete">Complete</span>;
  }
  return (
    <span data-stress-integrity={view.state} title={view.detail ?? undefined}
      className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${INTEGRITY_SKIN[view.state]}`}>
      {view.label}
    </span>
  );
}

/**
 * The run-level warning, above the numbers it qualifies — never only in the
 * provenance line or a tooltip.
 */
function IntegrityNotice({ detail }: { detail: StressRunDetail }) {
  const summary = integritySummary(detail.windows, detail.benchmarkSymbol, detail.benchmarkInterval);
  if (!summary) return null;
  return (
    <div className="px-4 pt-3" data-stress-integrity-summary>
      <Notice tone={summary.tone} role="status">{summary.text}</Notice>
    </div>
  );
}

function WindowTable({ detail }: { detail: StressRunDetail }) {
  const benchmark = displayTicker(detail.benchmarkSymbol);
  const traded = displayTicker(detail.symbol);
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1280px] text-sm tabular">
        <thead>
          <tr className="border-b border-border text-left text-xs text-ink-muted">
            <th className="px-4 py-2 font-medium" title="Severity rank: 1 is the worst window found">Rank</th>
            <th className="px-4 py-2 font-medium" title={UTC_DATE_NOTE}>Window (UTC)</th>
            <th className="px-4 py-2 font-medium"
              title={`Whether ${benchmark}'s ${detail.benchmarkInterval} bars are contiguous inside the window: a window across missing bars spans more time than its length says`}>
              Data
            </th>
            <th className="px-4 py-2 font-medium"
              title={`The statistic of ${benchmark} this window was ranked on, and its value`}>
              Qualified by
            </th>
            <th className="px-4 py-2 font-medium text-right"
              title={`${benchmark} from the window's first open to its last close`}>Benchmark %</th>
            <th className="px-4 py-2 font-medium text-right"
              title={`${benchmark}'s deepest fall inside the window`}>Benchmark DD</th>
            <th className="px-4 py-2 font-medium text-right"
              title={`${traded} bought at the window's first open and held to its last close — what the traded market did, with no strategy involved`}>
              Target %
            </th>
            <th className="px-4 py-2 font-medium text-right"
              title="Net profit over the initial capital — see the sizing note below">Strategy %</th>
            <th className="px-4 py-2 font-medium text-right">Strategy DD</th>
            <th className="px-4 py-2 font-medium text-right">Trades</th>
            <th className="px-4 py-2 font-medium text-right"
              title="Entries the strategy signalled that were not traded: the account could not pay for them at the time, or the order bought less than one whole share, ounce or unit. Skipped, not traded.">
              Skipped
            </th>
            <th className="px-4 py-2 font-medium text-right">Win %</th>
            <th className="px-4 py-2 font-medium">Run</th>
          </tr>
        </thead>
        <tbody>
          {detail.results.map(({ window, backtest, target }) => {
            const m = backtest?.metrics ?? null;
            /*
             * A zero is ambiguous in the worst way here.
             *
             * "0 trades" over the market's worst stretch reads as "the strategy
             * survived it". It equally means the configuration could never have
             * taken a trade at all, or that the traded instrument did not exist
             * for most of the window. Both are already on the wire —
             * `explainNoEntries` was built for the first — and this page was
             * showing none of it.
             */
            const truth = backtest?.executionTruth ?? null;
            const covered = truth?.covered ?? null;
            const skipped = truth?.skippedEntries ?? null;
            // UNITSKIP-01: entries below one whole share / ounce / unit are skipped too, for their own reason.
            const below = truth?.belowOneUnit ?? null;
            const skippedCount = (skipped?.count ?? 0) + (below?.count ?? 0);
            const skippedWhy = [
              skipped ? `${skipped.count} entr${skipped.count === 1 ? "y" : "ies"} skipped — the first would have spent ${fmtNum(skipped.cash, 0)} while the account held ${fmtNum(skipped.equity, 0)}` : null,
              below ? `${below.count} entr${below.count === 1 ? "y" : "ies"} skipped — the order bought less than one whole ${below.unit} (${fmtNum(below.price, 2)} per ${below.unit} at the first)` : null,
            ].filter(Boolean).join("; ");
            /*
             * Both ends. The sibling check in `RunWindows` guarded only the
             * start and was corrected; this one, written in the same commit,
             * was not. The END matters more here — a stress window running past
             * the traded symbol's stored candles shows "0 trades" in silence,
             * which reads as the strategy surviving it.
             */
            const short = covered !== null
              && (covered.startMs > window.startMs + DAY || covered.endMs < window.endMs - DAY);
            const note = truth?.noEntryReason
              ? "This configuration could not have taken a trade in any window."
              : short
                ? `Data covers only ${day(covered.startMs)} to ${day(covered.endMs)} of this window.`
                : null;
            /*
             * A window across missing benchmark bars keeps its numbers — they
             * are what was computed — but loses the colour that reads as a
             * verdict, and says on the row what it actually spans.
             */
            const integrity = windowIntegrityView(window, detail.benchmarkInterval);
            const tone = (value: number) => integrity.comparable ? signClass(value) : "text-ink-faint";
            return (
              <tr key={window.backtestId} className="border-b border-border/50"
                data-stress-row data-comparable={integrity.comparable ? "true" : "false"}>
                <td className="px-4 py-2 align-top text-ink-muted">{window.rank}</td>
                <td className="px-4 py-2 align-top text-ink-muted">
                  {day(window.startMs)} → {day(window.endMs)}
                  {window.label && <span className="ml-1 text-ink-faint">{window.label}</span>}
                  {integrity.detail && integrity.state !== "unverified" && (
                    <span className="mt-1 block max-w-[360px] text-xs text-warn" data-stress-integrity-detail>
                      {integrity.detail}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2 align-top"><IntegrityBadge view={integrity} /></td>
                <td className="px-4 py-2 text-ink-muted">
                  {benchmark} {qualifiedBy(window)}
                </td>
                <td className={`px-4 py-2 text-right ${tone(window.benchmarkReturnPct)}`}>
                  {fmtPct(window.benchmarkReturnPct)}
                </td>
                <td className="px-4 py-2 text-right text-ink-muted">
                  -{fmtNum(window.benchmarkDrawdownPct)}%
                </td>
                <td className={`px-4 py-2 text-right ${target ? tone(target.returnPct) : "text-ink-faint"}`}
                  data-stress-target>
                  {target ? fmtPct(target.returnPct) : (
                    <span title={`${traded} has no stored bars for this window yet`}>—</span>
                  )}
                  {target && !target.complete && (
                    <span className="ml-1 cursor-help text-warn"
                      title={`${traded} data covers only ${day(target.startMs)} to ${day(target.endMs)} of this window.`}>
                      !
                    </span>
                  )}
                </td>
                <td className={`px-4 py-2 text-right ${m ? tone(m.netProfitPct) : "text-ink-faint"}`}
                  data-stress-strategy
                  title={integrity.comparable ? undefined : "Not comparable with this window's benchmark figures — see the window's data note"}>
                  {m ? fmtPct(m.netProfitPct) : "—"}
                </td>
                <td className="px-4 py-2 text-right text-ink-muted">
                  {m ? `-${fmtNum(m.maxDrawdownPct)}%` : "—"}
                </td>
                <td className="px-4 py-2 text-right">
                  {m ? m.totalTrades : "—"}
                  {note && (
                    <span className="ml-1 cursor-help text-warn" title={
                      truth?.noEntryReason ?? note
                    }>!</span>
                  )}
                </td>
                {/*
                  C-09: a window where most entries were unaffordable after an
                  early loss reads as a strategy that went quiet unless the
                  count is beside the trades.
                */}
                <td className={`px-4 py-2 text-right ${skippedCount > 0 ? "text-warn" : "text-ink-muted"}`} data-stress-skipped
                  title={skippedCount > 0 ? skippedWhy : truth ? undefined : "Not recorded for this run"}>
                  {m === null ? "—" : skippedCount > 0 ? skippedCount : truth ? 0 : "—"}
                </td>
                <td className="px-4 py-2 text-right">
                  {m && m.totalTrades > 0 ? `${fmtNum(m.winRatePct, 1)}%` : "—"}
                </td>
                <td className="px-4 py-2">
                  {backtest === null ? <span className="text-ink-faint">—</span>
                    : backtest.status === "done" ? (
                      <Link href={`/research/${backtest.id}`}
                        className="rounded text-ink underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                        open
                      </Link>
                    ) : (
                      <span className="inline-flex items-center gap-1">
                        <StatusBadge status={backtest.status} />
                        {/* A failed window used to show a bare red "Error" while the run said Done; the
                            engine's reason (e.g. an interior candle gap it refuses to compress) is the
                            fact the reader needs, so it is on the row, not only in the API. */}
                        {backtest.status === "error" && backtest.error && (
                          <span className="max-w-[260px] truncate text-xs text-ink-muted" title={backtest.error}
                            data-stress-window-error>
                            {backtest.error}
                          </span>
                        )}
                      </span>
                    )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {(() => {
        const silent = detail.results.filter((r) => r.backtest?.executionTruth?.noEntryReason);
        if (silent.length === 0) return null;
        const reason = silent[0]!.backtest!.executionTruth!.noEntryReason;
        // "Every window" was printed even when one window carried the reason; say the count.
        const scope = silent.length === detail.results.length
          ? "Every window above therefore shows no trades for that reason, not because the strategy weathered them."
          : `${silent.length} of ${detail.results.length} windows (marked !) show no trades for that reason, not because the strategy weathered them.`;
        return (
          <div className="border-t border-border px-4 py-2 text-xs text-warn">
            {reason}{" "}{scope}
          </div>
        );
      })()}
      <RunNotes detail={detail} />
    </div>
  );
}

/**
 * What every number in the table is a number OF.
 *
 * The old line said each window's figures were "directly comparable with any
 * other run on this install". Comparable in method, yes — same engine, same
 * warm-up, same no-lookahead rules. Comparable in magnitude only where the
 * capital, the sizing and the cost model match, because Strategy % is net
 * profit over the initial capital while each entry commits the strategy's own
 * cash size. That ratio is this run's, so it is stated here.
 */
function RunNotes({ detail }: { detail: StressRunDetail }) {
  const sizing = detail.results.find((r) => r.backtest?.executionTruth)?.backtest?.executionTruth?.sizing
    ?? null;
  // The worked example compares a market move with the strategy's sizing; a
  // window that is not comparable is not used for it.
  const worstTarget = detail.results
    .filter((r) => windowIntegrityView(r.window, detail.benchmarkInterval).comparable)
    .map((r) => r.target)
    .filter((t): t is NonNullable<typeof t> => !!t && t.complete)
    .sort((a, b) => a.returnPct - b.returnPct)[0] ?? null;
  const defaults = Object.keys(detail.params ?? {}).length === 0 && detail.configId === null;
  return (
    <div className="space-y-2 px-4 py-3 text-xs text-ink-faint">
      <p data-stress-exposure>
        {exposureNote(sizing, detail.initialCapital,
          worstTarget ? { returnPct: worstTarget.returnPct, symbol: detail.symbol } : null)}
      </p>
      <p>
        {defaults
          ? <>This run used the strategy&rsquo;s default parameters.{" "}</>
          : <>This run used {detail.configId === null
            ? "the parameters it was sent, not the strategy's defaults" : "a saved configuration"}.{" "}</>}
        Each window ran as an ordinary backtest — same engine, same warm-up, same
        no-lookahead rules — at {fmtNum(detail.initialCapital, 0)} initial capital,
        {" "}{fmtNum(detail.commissionPct, 3)} % commission per fill and {detail.slippageTicks} tick
        {detail.slippageTicks === 1 ? "" : "s"} of slippage. Its Strategy % compares with another
        run&rsquo;s only where the capital, sizing and costs match. The benchmark columns describe
        {" "}{displayTicker(detail.benchmarkSymbol)} on the {detail.benchmarkInterval} series; Target %
        and the strategy columns describe {displayTicker(detail.symbol)} on {detail.timeframe}.
      </p>
    </div>
  );
}

/** The provenance line under an opened run: what was searched, from where, and how. */
function DiscoveryLine({ discovery }: { discovery: StressDiscovery }) {
  const source = benchmarkSource(discovery.benchmark);
  return (
    <div className="border-t border-border px-4 py-3 text-xs text-ink-faint">
      Discovery searched {discovery.searched.bars.toLocaleString()} bars of{" "}
      {displayTicker(discovery.benchmark.symbol)} from{" "}
      <span className="cursor-help" title={source.detail}>{source.label}</span>, ranked by{" "}
      {discovery.config.method.replace(/_/g, " ")}, keeping{" "}
      {discovery.config.topN} window(s) at least{" "}
      {discovery.config.minSeparationBars} bars apart. Stored with the run, so the
      same windows can be produced again.{" "}
      <span data-stress-completeness>{discoveryCompleteness(discovery)}</span>
    </div>
  );
}

export default function StressPage() {
  // useSearchParams needs a Suspense boundary during static prerendering.
  // OWNER17:ACCT-A: every account's; each analysis is its starter's, server-side.
  return (
    <Suspense fallback={null}>
      <StressWorkspace />
    </Suspense>
  );
}

type SourceState =
  | { status: "loading"; backtestId: string }
  | { status: "ready"; source: StressSource }
  | { status: "failed"; backtestId: string; failure: FailureCopy };

function StressWorkspace() {
  const searchParams = useSearchParams();
  /*
   * `?from=<backtestId>` stresses a finished run's own settings. A choice made
   * on the page — another run, or the defaults — overrides the address it was
   * opened at; `chooseSource` rewrites the address to match, and the override
   * covers the render before Next notices.
   */
  const [override, setOverride] = useState<{ id: string | null } | null>(null);
  const fromId = override ? override.id : searchParams?.get("from") ?? null;
  const runParam = searchParams?.get("run") ?? null;

  const [symbols, setSymbols] = useState<SymbolInfo[]>([]);
  const [strategies, setStrategies] = useState<{ id: number; key: string; name: string }[]>([]);
  const [recent, setRecent] = useState<Backtest[]>([]);

  const [strategyKey, setStrategyKey] = useState("mtf_lean");
  const [symbol, setSymbol] = useState("SOLUSDT");
  const [timeframe, setTimeframe] = useState<Interval>("1h");
  const [benchmarkSymbol, setBenchmarkSymbol] = useState("BTCUSDT");
  const [benchmarkInterval, setBenchmarkInterval] = useState<Interval>("1d");
  const [start, setStart] = useState(isoDaysAgo(540));
  const [end, setEnd] = useState(isoDaysAgo(0));
  const [method, setMethod] = useState<StressMethod>("worst_return");
  const [lengthBars, setLengthBars] = useState(21);
  const [topN, setTopN] = useState(3);
  const [capital, setCapital] = useState(DEFAULT_CAPITAL);
  const [sourceState, setSourceState] = useState<SourceState | null>(null);
  /*
   * RESBT-02: Stress runs on any market a backtest does. On a server Binance
   * refuses, the untouched Binance defaults move to the market the other forms
   * start on; a run opened from a result keeps its own market.
   */
  const { markets, failed: marketsFailed } = useResearchMarketsRead();
  const fallback = markets?.defaultMarket?.symbol ?? null;
  /*
   * Only a LOADED run supplies the traded market (REVIEW-OWNER17-P1 stress L1):
   * a ?from= run that could not be loaded falls back to the defaults, so its
   * untouched SOLUSDT default waits and moves like any other.
   */
  const sourceReady = sourceState?.status === "ready";
  const [benchmarkChosen, setBenchmarkChosen] = useState(false);
  const [symbolChosen, setSymbolChosen] = useState(false);
  useEffect(() => {
    if (!fallback) return;
    if (!benchmarkChosen) setBenchmarkSymbol((current) => (current === "BTCUSDT" ? fallback : current));
    if (!sourceReady && !symbolChosen) setSymbol((current) => (current === "SOLUSDT" ? fallback : current));
  }, [fallback, sourceReady, benchmarkChosen, symbolChosen]);
  /*
   * OWNER17:BT-04 (same race as the Backtest form, REVIEW-FIXBTDEFAULT-01):
   * until the server has said which market it can read, an untouched field
   * still holds its built-in Binance default. Find windows and Run wait for
   * that answer, or for the question to fail; a quick click used to search or
   * run BTCUSDT/SOLUSDT on a server Binance refuses. A market chosen by hand,
   * or a run's own market (?from=), does not wait.
   */
  const marketsPending = markets === null && !marketsFailed;
  const benchmarkPending = marketsPending && !benchmarkChosen;
  const runPending = benchmarkPending || (marketsPending && !sourceReady && !symbolChosen);
  const chooseBenchmark = (next: string): void => { setBenchmarkChosen(true); setBenchmarkSymbol(next); };
  const chooseSymbol = (next: string): void => { setSymbolChosen(true); setSymbol(next); };

  const [preview, setPreview] = useState<
    { windows: StressWindow[]; discovery: StressDiscovery; path: StressBenchmarkPath | null } | null
  >(null);
  const [runs, setRuns] = useState<StressRun[]>([]);
  const [open, setOpen] = useState<StressRunDetail | null>(null);
  const [openPath, setOpenPath] = useState<{ id: string; path: StressBenchmarkPath } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FailureCopy | null>(null);

  useEffect(() => {
    api.listSymbols().then(setSymbols).catch(() => {});
    api.listStrategies().then((s) => setStrategies(s.map((x) => ({ id: x.id, key: x.key, name: x.name }))))
      .catch(() => {});
    api.listStressRuns().then(setRuns)
      .catch((e) => setErr(describeFailure(e, "Previous stress runs")));
    api.listBacktestSummaries().then(setRecent).catch(() => {});
  }, []);

  /*
   * Show a run AND give it an address.
   *
   * Opening a run from the list, or starting one, used to change only state:
   * the address stayed `/stress`, so a reload lost the result being read and
   * there was nothing to paste to anyone. `?run=` already opened a run; now
   * every way of showing one writes it.
   */
  const openIdRef = useRef<string | null>(null);
  /*
   * C-06: whether the run to start from has been changed since the shown
   * result was opened. A result for run A's settings used to sit unmarked
   * under a form that now said run B, or the defaults, and read as the answer
   * to the new choice.
   */
  const [sourceMoved, setSourceMoved] = useState(false);
  const showRun = useCallback((detail: StressRunDetail): void => {
    openIdRef.current = detail.id;
    setOpen(detail);
    setSourceMoved(false);
    writeAddress({ run: detail.id });
  }, []);

  // `?run=<id>` opens that stress run, so a window's result page can link back
  // to it. The address `showRun` just wrote is the run already on screen, and
  // is not fetched a second time.
  useEffect(() => {
    if (!runParam || runParam === openIdRef.current) return;
    let live = true;
    api.getStressRun(runParam).then((d) => { if (live) { openIdRef.current = d.id; setOpen(d); } })
      .catch((e) => { if (live) setErr(describeFailure(e, "That stress run")); });
    return () => { live = false; };
  }, [runParam]);

  /*
   * Load the run whose settings are being stressed, and put them into the
   * form. The strategy list is read again here rather than waited for, so the
   * banner never says "loading" because of an unrelated request.
   */
  useEffect(() => {
    if (!fromId) { setSourceState(null); return; }
    let live = true;
    setSourceState({ status: "loading", backtestId: fromId });
    Promise.all([api.getBacktest(fromId), api.listStrategies()])
      .then(([backtest, list]) => {
        if (!live) return;
        const source = stressSourceFromBacktest(backtest, list);
        if ("reason" in source) {
          setSourceState({ status: "failed", backtestId: fromId, failure: { headline: source.reason, detail: "" } });
          return;
        }
        setStrategyKey(source.strategyKey);
        setSymbol(source.symbol);
        setTimeframe(source.timeframe);
        setCapital(source.initialCapital);
        setSourceState({ status: "ready", source });
      })
      .catch((e) => {
        if (live) setSourceState({ status: "failed", backtestId: fromId, failure: describeFailure(e, `Run ${shortRunId(fromId)}`) });
      });
    return () => { live = false; };
  }, [fromId]);

  const source = sourceState?.status === "ready" ? sourceState.source : null;

  const chooseSource = (backtestId: string | null): void => {
    writeAddress({ from: backtestId });
    setOverride({ id: backtestId });
    setSourceMoved(true);
    if (backtestId === null) {
      // Back to what an unconfigured page offers, so nothing of the run lingers.
      setStrategyKey("mtf_lean");
      setSymbolChosen(false);
      setSymbol(fallback ?? "SOLUSDT");
      setTimeframe("1h");
      setCapital(DEFAULT_CAPITAL);
    }
  };

  const refreshRuns = useCallback((): void => {
    api.listStressRuns().then(setRuns).catch(() => {});
  }, []);

  /*
   * Poll while anything is still being simulated: the open run, so its rows
   * fill in, and the list, so a run that finished stops saying "Running".
   * The list used to be read once, on mount, and the server never settled a
   * run it was not asked for by id — so a finished run said "Running" until
   * the page was reloaded AND the run was opened.
   */
  const openRunning = open?.status === "running";
  const anyRunning = runs.some((r) => r.status === "running");
  useEffect(() => {
    if (!openRunning && !anyRunning) return;
    const t = setInterval(() => {
      if (openRunning && open) void api.getStressRun(open.id).then(setOpen).catch(() => {});
      if (anyRunning || openRunning) refreshRuns();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [openRunning, anyRunning, open, refreshRuns]);

  // The benchmark series is read once per opened run, not on every poll.
  const openId = open?.id ?? null;
  useEffect(() => {
    if (!openId) return;
    let live = true;
    api.getStressBenchmark(openId)
      .then((b) => { if (live) setOpenPath({ id: openId, path: b.path }); })
      .catch(() => { if (live) setOpenPath(null); });
    return () => { live = false; };
  }, [openId]);

  const discovery = {
    benchmarkSymbol, benchmarkInterval,
    startTime: new Date(start).toISOString(),
    endTime: new Date(end).toISOString(),
    method, lengthBars, topN,
  };

  const findWindows = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      const r = await api.stressWindows(discovery);
      setPreview({ windows: r.windows, discovery: r.discovery, path: r.path ?? null });
    } catch (e) { setErr(describeAction(e, "find the windows")); setPreview(null); }
    finally { setBusy(false); }
  };

  const run = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      const created = await api.createStressRun({
        ...discovery,
        ...(source
          ? {
            // The finished run's own configuration, every field of it.
            strategyKey: source.strategyKey, symbol: source.symbol, timeframe: source.timeframe,
            params: source.params, initialCapital: source.initialCapital,
            commissionPct: source.commissionPct, slippageTicks: source.slippageTicks,
            // Provenance for the result and the history row; discovery never sees it.
            sourceBacktestId: source.backtestId,
          }
          : { strategyKey, symbol, timeframe, initialCapital: capital }),
      });
      showRun(await api.getStressRun(created.id));
      refreshRuns();
    } catch (e) { setErr(describeAction(e, "start the stress run")); }
    finally { setBusy(false); }
  };

  const methodHint = METHODS.find((m) => m.value === method)?.hint ?? "";
  const strategyName = strategies.find((s) => s.key === strategyKey)?.name ?? strategyKey;
  const strategyNameById = (id: number): string | null => strategies.find((s) => s.id === id)?.name ?? null;
  // Runs a reader can start from: finished, and not themselves a stress window.
  // C-07: a run whose settings the server now refuses is not offered — its windows would all be refused.
  const startable = recent.filter((b) => b.status === "done" && b.stressRunId === null && !b.refusedSettings).slice(0, 50);
  const settingsLocked = sourceState !== null && sourceState.status !== "failed";
  const staleResult = open !== null && sourceMoved && (open.sourceBacktestId ?? null) !== (fromId ?? null);

  return (
    <PageShell>
      <PageHeader
        title="Stress analysis"
        meta={<Chip help="A stress analysis only simulates. Nothing here sends an order.">Simulation only</Chip>}
        description="Run a strategy through the periods in which the market itself behaved worst: first find the windows, then run the strategy through them."
        about={<p>
          The benchmark need not be the instrument you trade — a SOL strategy meets the
          market&rsquo;s stress largely through BTC, so testing it against BTC&rsquo;s worst
          stretches usually asks the better question.
        </p>}
      />

      <EpistemicNotice />

      {err && <Failure failure={err} />}

      <Card>
        <CardHeader title={<><StepNo n={1} />Define the stress</>} />
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <Field label="Benchmark" help={marketRefusal(benchmarkSymbol) ?? "whose bad periods define the windows"}>
              <MarketPicker ariaLabel="Benchmark" value={benchmarkSymbol} onChange={chooseBenchmark}
                symbols={symbols} markets={markets} />
            </Field>
            <Field label="Benchmark interval">
              <Select value={benchmarkInterval}
                onChange={(e) => setBenchmarkInterval(e.target.value as Interval)}>
                {INTERVALS.map((i) => <option key={i} value={i}>{i}</option>)}
              </Select>
            </Field>
            <Field label="Search from (UTC)" help={UTC_DATE_NOTE}>
              <TextInput type="date" value={start} onChange={(e) => setStart(e.target.value)} />
            </Field>
            <Field label="Search to (UTC)">
              <TextInput type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
            </Field>
            <Field label="Worst by" help={methodHint}>
              <Select value={method} onChange={(e) => setMethod(e.target.value as StressMethod)}>
                {METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <Field label="Window length"
              help={`in ${benchmarkInterval} benchmark bars`}>
              <TextInput type="number" min={2} max={MAX_LENGTH_BARS} value={lengthBars}
                onChange={(e) => setLengthBars(Number(e.target.value))} />
            </Field>
            <Field label="How many windows"
              help={`at most ${MAX_TOP_N}, each at least one window length apart`}>
              <TextInput type="number" min={1} max={MAX_TOP_N} value={topN}
                onChange={(e) => setTopN(Number(e.target.value))} />
            </Field>
          </div>

          {/*
            Discovery is offered on its own because it genuinely is on its
            own: no strategy is named while the windows are chosen, and being
            able to see that for yourself is what makes the analysis
            believable rather than merely asserted.
          */}
          <div className="flex flex-wrap items-end gap-3">
            <Button onClick={() => void findWindows()} disabled={busy || benchmarkPending}>
              {busy ? "Working…" : benchmarkPending ? "Finding a market this server can read…" : "Find the windows"}
            </Button>
          </div>

          {preview && (
            <div className="rounded-md border border-border">
              <div className="border-b border-border px-3 py-2 text-xs text-ink-muted">
                {preview.windows.length === 0
                  ? "No window met the configuration."
                  : `${preview.windows.length} window${preview.windows.length === 1 ? "" : "s"} of ${displayTicker(benchmarkSymbol)}, chosen from market data alone — no strategy was named.`}
              </div>
              {preview.path && (
                <StressBenchmarkChart symbol={preview.discovery.benchmark.symbol}
                  interval={preview.discovery.benchmark.interval} path={preview.path}
                  windows={preview.windows} range={preview.discovery.searched} />
              )}
              {preview.windows.map((w) => {
                const integrity = windowIntegrityView(w, preview.discovery.benchmark.interval);
                return (
                <div key={w.rank}
                  className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border/50 px-3 py-2 text-xs last:border-0">
                  <span className="text-ink-muted">#{w.rank}</span>
                  <span className="text-ink tabular">{day(w.startMs)} → {day(w.endMs)}</span>
                  <IntegrityBadge view={integrity} />
                  <span className="text-ink-muted">qualified by {qualifiedBy(w)}</span>
                  <span className={integrity.comparable ? signClass(w.benchmarkReturnPct) : "text-ink-faint"}>
                    return {fmtPct(w.benchmarkReturnPct)}
                  </span>
                  <span className="text-ink-muted">drawdown -{fmtNum(w.benchmarkDrawdownPct)}%</span>
                  <span className="text-ink-faint">volatility {fmtNum(w.benchmarkVolatilityPct)}</span>
                  {integrity.detail && integrity.state !== "unverified" && (
                    <span className="basis-full text-warn" data-stress-integrity-detail>{integrity.detail}</span>
                  )}
                </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader title={<><StepNo n={2} />The strategy to run through them</>} />
        <div className="space-y-4 p-4">
          {/*
            Which configuration runs is the first thing said, not a footnote
            under the results. The page used to run every strategy at its
            defaults while the reader had a tuned run in mind, and admitted it
            only beneath the table.
          */}
          <div data-stress-source>
            {sourceState?.status === "ready" ? (
              <Notice tone="info" role="status">
                <span className="font-medium">{stressSourceHeadline(sourceState.source)}</span>
                <span className="block text-xs text-ink-muted">
                  {stressSourceDetail(sourceState.source)}. The strategy, symbol, interval and capital
                  are that run&rsquo;s, so they are fixed here.
                </span>
                <span className="mt-1 flex flex-wrap gap-3 text-xs">
                  <Link href={`/research/${sourceState.source.backtestId}`}
                    className="rounded text-ink underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                    Open run {shortRunId(sourceState.source.backtestId)}
                  </Link>
                  <button type="button" onClick={() => chooseSource(null)}
                    className="rounded text-ink underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                    Use the strategy&rsquo;s defaults instead
                  </button>
                </span>
              </Notice>
            ) : sourceState?.status === "loading" ? (
              <Notice tone="info" role="status">
                Loading the settings of run {shortRunId(sourceState.backtestId)}…
              </Notice>
            ) : sourceState?.status === "failed" ? (
              <Notice tone="warn" role="alert">
                {sourceState.failure.headline}
                {sourceState.failure.detail && (
                  <span className="ml-1 cursor-help text-ink-faint" title={sourceState.failure.detail}>·</span>
                )}{" "}
                Until another run is chosen, the strategy runs with its default parameters.
              </Notice>
            ) : (
              <p className="text-sm text-ink-muted">
                <span className="font-medium text-ink">{strategyName} will run with its default
                parameters</span> and the default cost model — not a configuration you have tuned.
                This page has no parameter editor; to stress a configuration, start from a run of it.
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <Field label="Start from a run" help="its parameters, capital and costs">
              <Select value={fromId ?? ""} onChange={(e) => chooseSource(e.target.value || null)}>
                <option value="">Strategy defaults</option>
                {/* A run opened by link need not be among the recent ones listed. */}
                {fromId && !startable.some((b) => b.id === fromId) && (
                  <option value={fromId}>{shortRunId(fromId)}</option>
                )}
                {startable.map((b) => (
                  <option key={b.id} value={b.id}>
                    {startableRunLabel(b, strategyNameById(b.strategyId))}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Strategy">
              <Select value={strategyKey} disabled={settingsLocked}
                onChange={(e) => setStrategyKey(e.target.value)}>
                {strategies.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label="Traded symbol" help={marketRefusal(symbol) ?? marketNote(symbol) ?? undefined}>
              <MarketPicker ariaLabel="Traded symbol" value={symbol} disabled={settingsLocked} onChange={chooseSymbol}
                symbols={symbols} markets={markets} />
            </Field>
            <Field label="Traded interval">
              <Select value={timeframe} disabled={settingsLocked}
                onChange={(e) => setTimeframe(e.target.value as Interval)}>
                {(INTERVALS.includes(timeframe) ? INTERVALS : [...INTERVALS, timeframe]).map((i) => (
                  <option key={i} value={i}>{i}</option>
                ))}
              </Select>
            </Field>
            <Field label="Initial capital">
              <TextInput type="number" min={1} value={capital} disabled={settingsLocked}
                onChange={(e) => setCapital(Number(e.target.value))} />
            </Field>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <Button variant="primary" onClick={() => void run()} disabled={busy || runPending || sourceState?.status === "loading"}>
              {runPending ? "Finding a market this server can read…" : "Run the strategy through them"}
            </Button>
          </div>
        </div>
      </Card>

      {open && (
        <div data-stress-result data-stale={staleResult ? "true" : "false"}>
        <Card>
          <CardHeader
            title={`${displayTicker(open.symbol)} · ${open.timeframe} through ${displayTicker(open.benchmarkSymbol)}'s worst ${open.discovery.config.lengthBars} ${open.benchmarkInterval} bars`
              + (open.sourceBacktestId ? ` · settings of run ${shortRunId(open.sourceBacktestId)}` : "")}
            right={<span className="flex items-center gap-2">
              <StatusBadge status={open.status} />
              {/* X-11: a running analysis can be stopped; finished windows are kept. */}
              {open.status === "running" && (
                <CancelStressButton id={open.id}
                  onChanged={() => { void api.getStressRun(open.id).then(setOpen).catch(() => {}); refreshRuns(); }} />
              )}
            </span>}
          />
          {open.status === "error" && open.error && (
            <p className="px-4 pt-3 text-sm text-ink-muted">{open.error}</p>
          )}
          <IntegrityNotice detail={open} />
          {staleResult && (
            <div className="px-4 pt-3">
              <Notice tone="warn">
                This result stressed {open.sourceBacktestId
                  ? `the settings of run ${shortRunId(open.sourceBacktestId)}`
                  : "the settings that were on the form"}, not the{" "}
                {fromId ? `run ${shortRunId(fromId)}` : "defaults"} now chosen above. Run the
                strategy through the windows again to stress the new choice.
              </Notice>
            </div>
          )}
          <div className={staleResult ? "opacity-50" : undefined}>
            {openPath && openPath.id === open.id && (
              <StressBenchmarkChart symbol={open.discovery.benchmark.symbol}
                interval={open.discovery.benchmark.interval} path={openPath.path}
                windows={open.windows} range={open.discovery.searched} />
            )}
            <WindowTable detail={open} />
            <DiscoveryLine discovery={open.discovery} />
          </div>
        </Card>
        </div>
      )}

      <Section title="Previous stress runs" count={runs.length} flush>
        {runs.length === 0 ? (
          <Empty>No stress runs yet. Define one above.</Empty>
        ) : (
          <div className="divide-y divide-border/50 border-b border-border/50">
            {runs.map((r) => (
              <div key={r.id} className="flex items-center gap-2 pr-2">
              <button type="button"
                onClick={() => void api.getStressRun(r.id).then(showRun)
                  .catch((e) => setErr(describeFailure(e, "That stress run")))}
                className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 px-1 py-2.5 text-left text-sm hover:bg-state-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                <span className="font-medium text-ink" title={runSymbolTitle(r.symbol)}>
                  {strategyNameById(r.strategyId) ? `${strategyNameById(r.strategyId)} · ` : ""}
                  {runSymbolLabel(r.symbol)} · {r.timeframe}
                </span>
                <span className="text-ink-muted">
                  vs {runSymbolLabel(r.benchmarkSymbol)} {r.benchmarkInterval} ·{" "}
                  {r.discovery.config.method.replace(/_/g, " ")} ·{" "}
                  {r.windows.length} window{r.windows.length === 1 ? "" : "s"} ·{" "}
                  {r.sourceBacktestId
                    ? `settings of run ${shortRunId(r.sourceBacktestId)}`
                    : Object.keys(r.params ?? {}).length === 0 && r.configId === null
                      ? "defaults" : "explicit parameters"}
                </span>
                <StatusBadge status={r.status} />
                {/* R25 (pages review F3): what the run came to — the strategy's worst window, from the window backtests. */}
                {(() => {
                  const done = r.windows.map((w) => recent.find((b) => b.id === w.backtestId))
                    .filter((b): b is Backtest => !!b && b.status === "done" && !!b.metrics);
                  // A window with no trade has no result to sign ("+0.00%" read as a flat win).
                  const nets = done.filter((b) => tradeFigures(b.metrics!).count > 0).map((b) => b.metrics!.netProfitPct);
                  if (done.length > 0 && nets.length === 0) return <span data-stress-outcome className="text-ink-muted">Strategy: no trades in any window</span>;
                  if (nets.length === 0) return null;
                  const worst = Math.min(...nets);
                  return <span data-stress-outcome className="tabular text-ink-muted">
                    Strategy worst window <span className={signClass(worst)}>{fmtPct(worst)}</span>
                    {nets.length < r.windows.length ? ` (${nets.length} of ${r.windows.length} read)` : ""}
                  </span>;
                })()}
                <span className="ml-auto text-[12.5px] text-ink-faint">{day(Date.parse(r.createdAt))}</span>
              </button>
              {/* R20-03: one's own ended analysis can be deleted, with its windows. */}
              <DeleteStressButton id={r.id} running={r.status === "running"} windows={r.windows.length}
                label={`${runSymbolLabel(r.symbol)} ${r.timeframe} stress analysis from ${day(Date.parse(r.createdAt))}`}
                onDeleted={(id) => {
                  setRuns((all) => all.filter((x) => x.id !== id));
                  if (openIdRef.current === id) { openIdRef.current = null; setOpen(null); writeAddress({ run: null }); }
                }} />
              </div>
            ))}
          </div>
        )}
      </Section>
    </PageShell>
  );
}

/** R25: the two steps of a stress analysis are numbered, so the order of the page is its procedure. */
function StepNo({ n }: { n: number }) {
  return <span aria-hidden="true" className="mr-2 inline-flex h-5 w-5 items-center justify-center rounded-full bg-surface-3 align-[1px] text-[12px] font-semibold text-ink-muted">{n}</span>;
}
