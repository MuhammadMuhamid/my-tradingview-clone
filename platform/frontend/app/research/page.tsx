"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Checkbox, Chip, Empty, Notice, PageHeader, PageShell, Section, Select, StatusBadge, TextInput, Loading, STACK } from "@/components/ui";
import { useAsk } from "@/components/AskDialog";
import { describeAction, shortReason, type FailureCopy } from "@/lib/errorCopy";
import { ApiError } from "@/lib/api";
import { BacktestForm } from "@/components/BacktestForm";
import { CompareRuns } from "@/components/CompareRuns";
import { api } from "@/lib/api";
import type { Backtest, Strategy, SymbolInfo } from "@/lib/types";
import { fmtPct, fmtDate, fmtAgo, signClass, UTC_DATE_NOTE } from "@/lib/format";
import {
  runSymbolLabel, runSymbolTitle,
  deleteBlocked, failureLineage, olderEngineTitle, profitFactorText, profitFactorTone, refusedSettingsNotice, runFailure,
  runMatches, strategyFor, tradeFigures, winRateText,
} from "@/lib/backtestFigures";
import type { JobFields } from "@/lib/api";
import { CancelRunButton, jobEnding, jobStatusLabel } from "@/components/research/jobState";
import { TAB_LABEL, TAB_PURPOSE, useResearchTab } from "@/components/research/ResearchTabs";
import { OptimizeTab, RECIPES_ANCHOR } from "@/components/research/OptimizeTab";
import { RecipeLeaderboards } from "@/components/research/RecipeLeaderboards";
import { SearchesList, StressPanel } from "@/components/research/ResearchPanels";
import { RunHistory } from "@/components/research/RunHistory";
import { ComputersPanel } from "@/components/research/ComputersPanel";
import { BacktestBatchResults } from "@/components/research/BatchResults";
import { ResearchFileExchange } from "@/components/research/ResearchFileExchange";
import {
  BACKTEST_BATCH_KEY, backtestBatchToSave, parseSavedBacktestBatch, type BacktestBatchRow,
} from "@/lib/marketBatch";
import { forget, recallJson, rememberJson } from "@/lib/browserStorage";

/** At most this many runs are compared at once — a side-by-side, not a table. */
const COMPARE_MAX = 2;

const STATUSES = ["done", "error", "running", "queued"] as const;

/**
 * Research — the same five tabs for every account (OWNER17:ACCT-A): its own
 * backtests, searches, Stress analyses, run history and computers, each scoped
 * to the account by the server. The recipe leaderboards under Results are the
 * installation owner account's; the server leaves them out for anyone else.
 */
function BacktestsView() {
  const router = useRouter();
  const [symbols, setSymbols] = useState<SymbolInfo[]>([]);
  const [strategies, setStrategies] = useState<Strategy[]>([]);
  const [rows, setRows] = useState<(Backtest & JobFields)[]>([]);
  /*
   * Null until the list has been answered once.
   *
   * The failure was swallowed (`.catch(() => {})`), so `rows` stayed `[]` and a
   * backend that was down rendered as "No backtests yet. Configure one above" —
   * a confident empty state for a question that was never answered. An operator
   * reading that concludes their runs are gone.
   */
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  /** Runs ticked for comparison, in the order they were ticked. */
  const [picked, setPicked] = useState<string[]>([]);
  /*
   * "Edit and re-run" on a result page lands here as `?from=<id>`. Read from
   * `window.location` once on mount rather than `useSearchParams`, which would
   * oblige a Suspense boundary around the whole page for one optional value.
   */
  const [preset, setPreset] = useState<Backtest | null>(null);
  /** HVBO-4: the list's filter — words over symbol/strategy/status, and one status. */
  const [filterText, setFilterText] = useState("");
  const [filterStatus, setFilterStatus] = useState<string>("all");
  /** The run a delete is in flight for, and what the last one failed with. */
  const [deleting, setDeleting] = useState<string | null>(null);
  const [deleteErr, setDeleteErr] = useState<FailureCopy | null>(null);
  const ask = useAsk();
  /* RES-01: one Research entry with its task tabs; `?tab=` keeps the open one. */
  const [tab, chooseTab] = useResearchTab("backtest");
  /*
   * R25 review: a task panel, once opened, stays mounted (hidden) while another task is shown, so
   * switching tasks from the top bar keeps what was typed (Optimize's settings, a half-filled form).
   */
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setVisited((v) => (v.has(tab) ? v : new Set([...v, tab]))); }, [tab]);
  const shows = (t: string) => tab === t || visited.has(t);
  const [recipeOpen, setRecipeOpen] = useState(0);
  /** UX-03: "could not read" is not "there are none" — an empty Strategy list said nothing. */
  const [strategiesFailed, setStrategiesFailed] = useState<FailureCopy | null>(null);
  /** Bumped when a search starts, so the list below re-reads and shows it (JOURNEYS-A). */
  const [listVersion, setListVersion] = useState(0);
  /** A search to open in Optimize (`?run=` in a link, or a row under Results). */
  const [openSearch, setOpenSearch] = useState<string | null>(null);
  /** A recipe leaderboard to preselect (`?tree=` from Optimize's recipe section). */
  const [leaderTree, setLeaderTree] = useState<string | null>(null);
  /** BATCH-01: the markets of the last several-markets backtest, side by side. */
  const [batch, setBatch] = useState<{ rows: BacktestBatchRow[]; title: string } | null>(null);

  const remove = async (r: Backtest): Promise<void> => {
    const strategy = strategyFor(r, strategies);
    const ok = await ask.confirm({
      title: "Delete this backtest?",
      body: `${runSymbolLabel(r.symbol)} · ${r.timeframe}${strategy ? ` · ${strategy.name}` : ""}, created ${fmtDate(r.createdAt)}. `
        + "Its result and every trade it recorded are removed. This cannot be undone.",
      confirmLabel: "Delete run",
      tone: "danger",
    });
    if (!ok) return;
    setDeleting(r.id);
    setDeleteErr(null);
    try {
      await api.deleteBacktest(r.id);
      setRows((all) => all.filter((x) => x.id !== r.id));
      setPicked((p) => p.filter((x) => x !== r.id));
    } catch (e) {
      // A 409 is the server's sentence about this run (running, or a stress
      // window) and is the thing to say; anything else is a cause for the tooltip.
      setDeleteErr(e instanceof ApiError && (e.status === 409 || e.status === 404)
        ? { headline: `Could not delete the run. ${e.status === 404 ? "It no longer exists." : e.detail}`, detail: e.detail }
        : describeAction(e, "delete the run"));
      if (e instanceof ApiError && e.status === 404) setRows((all) => all.filter((x) => x.id !== r.id));
    } finally {
      setDeleting(null);
    }
  };

  const refresh = () => api.listBacktestSummaries()
    .then((r) => { setRows(r); setError(null); })
    .catch((e) => setError((e as Error).message))
    .finally(() => setLoaded(true));

  useEffect(() => {
    api.listSymbols().then(setSymbols).catch(() => {});
    api.listStrategies().then(setStrategies)
      .catch((e) => setStrategiesFailed(describeAction(e, "load the strategies a search can run")));
    refresh();
    const query = new URLSearchParams(window.location.search);
    setOpenSearch(query.get("run"));
    // A search's own link (`?run=` without `?tab=`, as before Research had tabs) opens it under Optimize.
    if (query.get("run") && !query.get("tab")) chooseTab("optimize", { replace: true });
    setLeaderTree(query.get("tree"));
    const from = query.get("from");
    // An unreadable source run leaves the form on its defaults, which is what
    // the reader would have had without the link.
    if (from) api.getBacktest(from).then(setPreset).catch(() => {});
    /*
     * RESFIN-01: the last several-markets table comes back after a reload.
     * Only the grouping was kept; each market's run is read again here, so
     * its status and figures are the server's, as on its own page.
     */
    const saved = parseSavedBacktestBatch(recallJson<unknown>(BACKTEST_BATCH_KEY, null));
    if (saved) {
      void Promise.all(saved.rows.map(async (r): Promise<BacktestBatchRow> => {
        if (!r.runId) return { symbol: r.symbol, run: null, refusal: r.refusal };
        try {
          return { symbol: r.symbol, run: await api.getBacktest(r.runId), refusal: null };
        } catch (e) {
          return { symbol: r.symbol, run: null, refusal: null, unreadable: e instanceof ApiError && e.status === 404
            ? "This run no longer exists (it was deleted)."
            : `${describeAction(e, "read this market's run").headline} Reload the page to try again.` };
        }
      })).then((rows) => setBatch((now) => now ?? { rows, title: saved.title }));
    }
  }, []);

  // Poll while any run is queued/running.
  useEffect(() => {
    const anyPending = rows.some((r) => r.status === "queued" || r.status === "running");
    if (!anyPending) return;
    const t = setInterval(refresh, 2500);
    return () => clearInterval(t);
  }, [rows]);

  const shown = rows.filter((r) => runMatches(r, strategyFor(r, strategies), filterText, filterStatus));

  const runsCard = (
      /* R25: the runs are the Backtest task's subject — a full-width Section with its filter at the heading, not a boxed card. */
      <Section title="Recent runs" flush
        count={shown.length === rows.length ? `${rows.length} runs` : `${shown.length} of ${rows.length} runs`}
        actions={rows.length > 0 && <>
            <TextInput type="search" aria-label="Filter runs" placeholder="Filter by symbol, strategy or status"
              value={filterText} onChange={(e) => setFilterText(e.target.value)} className="w-72 max-w-full" />
            <Select aria-label="Status" value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
              <option value="all">All statuses</option>
              {STATUSES.map((s) => <option key={s} value={s}>{s[0]!.toUpperCase() + s.slice(1)}</option>)}
            </Select>
            {(filterText !== "" || filterStatus !== "all") && (
              <Button variant="ghost" onClick={() => { setFilterText(""); setFilterStatus("all"); }}>Clear filter</Button>
            )}
          </>}>
        {deleteErr && (
          <div className="pt-3">
            <Notice tone="error" role="alert" onDismiss={() => setDeleteErr(null)}>
              <span title={deleteErr.detail || undefined}>{deleteErr.headline}</span>
            </Notice>
          </div>
        )}
        {error && rows.length === 0 ? (
          <div role="alert" className="px-4 py-8 text-center text-sm text-down">
            The backtest list could not be loaded, so this is not a statement that you have none.
            {/* REV-UX-01: the cause is the tooltip, not a second line of prose. */}
            <span className="mt-1 block text-xs text-ink-faint" title={error}>{shortReason(error)}</span>
          </div>
        ) : !loaded ? (
          <Loading>Loading backtests…</Loading>
        ) : rows.length === 0 ? (
          <Empty title="No backtests yet">Set the strategy, market and dates above, then Run backtest. Each run is listed here with its result.</Empty>
        ) : shown.length === 0 ? (
          <Empty>No run matches this filter.</Empty>
        ) : (
          <div className="relative overflow-x-auto">
            {/* `relative`: the sr-only header labels are clipped here, not by the page panel (UX-02). */}
            <table className={`ts-page-table w-full min-w-[940px] tabular ${STACK.table}`}>
              <thead className={STACK.head}>
                <tr className="border-b border-border text-left">
                  <th className="w-8 py-2 pl-1"><span className="sr-only">Compare</span></th>
                  <th className="px-3 py-2">Symbol</th>
                  <th className="px-3 py-2">Strategy</th>
                  <th className="px-3 py-2">TF</th>
                  <th className="whitespace-nowrap px-3 py-2" title={UTC_DATE_NOTE}>Window (UTC)</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2 text-right">Net %</th>
                  <th className="px-3 py-2 text-right">PF</th>
                  <th className="px-3 py-2 text-right"
                    title="Entries. A run recorded before entries were counted separately shows exit legs, and says so.">Trades</th>
                  <th className="px-3 py-2 text-right">Win %</th>
                  <th className="px-3 py-2">When</th>
                  <th className="px-3 py-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className={STACK.body}>
                {shown.map((r) => {
                  /*
                   * C-07: settings the server now refuses produced figures
                   * about no market (Net −320 %, PF ∞, Win 100 %). They are
                   * not printed in the list; the badge says why.
                   */
                  const refused = refusedSettingsNotice(r);
                  const m = refused ? null : r.metrics;
                  const f = m ? tradeFigures(m) : null;
                  const pfTone = f ? profitFactorTone(f) : "none";
                  const clickable = r.status === "done";
                  const strategy = strategyFor(r, strategies);
                  const isPicked = picked.includes(r.id);
                  // X-11: an interrupted or cancelled run says so, not "the engine stopped".
                  const ending = r.status === "error" ? jobEnding(r) : null;
                  const failure = ending ? { ...ending, detail: r.error ?? "" } : r.status === "error" ? runFailure(r.error) : null;
                  const older = r.status === "done" ? olderEngineTitle(r) : null;
                  const blocked = deleteBlocked(r);
                  return (
                    <tr
                      key={r.id}
                      onClick={() => clickable && router.push(`/research/${r.id}`)}
                      className={`border-b border-border/50 ${clickable ? "hover:bg-state-hover cursor-pointer" : ""} ${STACK.row}`}
                    >
                      {/*
                        The symbol is the link, not just the row.

                        Row click stays — it is the pointer affordance the table
                        was built around — but a `<tr onClick>` has no tab stop
                        and no Enter handler, so opening a result was impossible
                        without a mouse, and this is the ONLY route to one.
                      */}
                      <td className={`py-2 pl-1 ${STACK.cell}`} onClick={(e) => e.stopPropagation()}>
                        {clickable && (
                          <Checkbox checked={isPicked}
                            disabled={!isPicked && picked.length >= COMPARE_MAX}
                            label={`Compare ${runSymbolLabel(r.symbol)} ${r.timeframe} run from ${fmtDate(r.createdAt)}`}
                            onChange={(on) => setPicked((p) => on ? [...p, r.id].slice(-COMPARE_MAX) : p.filter((x) => x !== r.id))} />
                        )}
                      </td>
                      <td className={`whitespace-nowrap px-3 py-2 font-medium text-ink ${STACK.cell} ${STACK.lead}`} title={runSymbolTitle(r.symbol)}>
                        {clickable ? (
                          <Link href={`/research/${r.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="rounded text-ink underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center">
                            {runSymbolLabel(r.symbol)}
                          </Link>
                        ) : runSymbolLabel(r.symbol)}
                        {/*
                          A stress window is an ordinary backtest row, chosen
                          with hindsight. Unmarked, it reads as one more quick
                          run over a strangely short window.
                        */}
                        {r.stressRunId !== null && (
                          <span className="ml-2 rounded border border-border px-1.5 py-0.5 text-[11px] font-normal text-ink-muted"
                            title="One window of a stress analysis — its dates were chosen with hindsight">
                            Stress
                          </span>
                        )}
                        {/* C-02: produced by a correction set the server no longer runs. */}
                        {older && !refused && (
                          <span data-older-engine-badge
                            className="ml-2 rounded border border-warn/40 px-1.5 py-0.5 text-[11px] font-normal text-warn"
                            title={older}>
                            Older engine
                          </span>
                        )}
                        {refused && (
                          <span data-refused-badge
                            className="ml-2 rounded border border-down/40 px-1.5 py-0.5 text-[11px] font-normal text-down"
                            title={refused}>
                            Refused settings
                          </span>
                        )}
                      </td>
                      <td className={`min-w-[190px] px-3 py-2 text-ink-muted ${STACK.cell}`} title={strategy ? `key ${strategy.key}` : undefined}>
                        {strategy ? strategy.name : strategies.length === 0 ? "—" : `#${r.strategyId}`}
                      </td>
                      <td className={`px-3 py-2 text-ink-muted ${STACK.cell}`}>{r.timeframe}</td>
                      <td className={`whitespace-nowrap px-3 py-2 text-ink-muted ${STACK.cell}`}>{fmtDate(r.startTime)} → {fmtDate(r.endTime)}</td>
                      <td className={`px-3 py-2 ${STACK.cell}`}>
                        <StatusBadge status={jobStatusLabel(r)} />
                        {/*
                          The engine's own words (`invalid SOLUSDT 1h backfill:
                          empty_series`) were this cell's body. They are the
                          tooltip now; the cell says what happened.
                        */}
                        {/* R23 D4: three lines at most in the table; the full sentence (and why it names other bars) on hover and on the run's page. */}
                        {failure && <div data-run-failure className={`mt-1 line-clamp-3 max-w-[260px] text-xs ${r.endReason === "cancelled" ? "text-ink-muted" : "text-down"}`}
                          title={[failure.detail, failureLineage(r, r.error)].filter(Boolean).join(" — ")}>{failure.headline}</div>}
                      </td>
                      <td className={`px-3 py-2 text-right ${m && f && f.count > 0 ? signClass(m.netProfitPct) : "text-ink-faint"} ${STACK.cell}`}>{m ? (f && f.count === 0 ? "no trades" : fmtPct(m.netProfitPct)) : "—"}</td>
                      <td className={`px-3 py-2 text-right ${pfTone === "up" ? "text-up" : pfTone === "down" ? "text-down" : ""} ${STACK.cell}`}>
                        {f ? profitFactorText(f) : "—"}
                      </td>
                      <td className={`px-3 py-2 text-right ${STACK.cell}`}>
                        {f ? f.count : "—"}
                        {f?.basis === "legs" && <span className="ml-1 text-xs text-ink-faint">legs</span>}
                      </td>
                      <td className={`px-3 py-2 text-right ${STACK.cell}`}>{f ? winRateText(f) : "—"}</td>
                      <td className={`whitespace-nowrap px-3 py-2 text-ink-faint ${STACK.cell} ${STACK.hide}`}>{fmtAgo(r.createdAt)}</td>
                      <td className={`whitespace-nowrap px-3 py-2 text-right ${STACK.cell} ${STACK.end}`} onClick={(e) => e.stopPropagation()}>
                        <CancelRunButton run={r} label={`Cancel ${runSymbolLabel(r.symbol)} ${r.timeframe} run from ${fmtDate(r.createdAt)}`}
                          onChanged={(row) => setRows((all) => all.map((x) => (x.id === row.id ? row : x)))} />
                        <Button variant="ghost" disabled={blocked !== null || deleting === r.id}
                          label={`Delete ${runSymbolLabel(r.symbol)} ${r.timeframe} run from ${fmtDate(r.createdAt)}`}
                          title={blocked ?? "Delete this run and its trades"}
                          onClick={() => void remove(r)}>
                          {deleting === r.id ? "Deleting…" : "Delete"}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {picked.length < COMPARE_MAX && rows.some((r) => r.status === "done") && (
              <p className="px-1 py-2 text-[12.5px] text-ink-faint">
                Tick two finished runs to compare them side by side.
              </p>
            )}
          </div>
        )}
      </Section>
  );
  const compare = (() => {
        const [a, b] = picked.map((id) => rows.find((r) => r.id === id)).filter((r): r is Backtest => r !== undefined);
        return a && b ? <CompareRuns a={a} b={b} strategies={strategies} onClear={() => setPicked([])} /> : null;
      })();

  return (
    <PageShell>
      {/*
        R25: Research's five tasks are the top bar's tabs (`SECTION_TABS["/research"]`), as every
        section's are; the page is titled by the open task, with its one-sentence purpose. The
        private-to-you note and where each kind of research lives are one click away.
      */}
      <PageHeader
        title={TAB_LABEL[tab]}
        meta={<Chip help="Backtests, searches and stress analyses only simulate. Nothing here sends an order.">Simulation only</Chip>}
        description={<span data-tab-purpose>{TAB_PURPOSE[tab]}</span>}
        about={<>
          <p data-research-private-note>{RESEARCH_PRIVATE_NOTE} Nothing here places an order.</p>
          {tab === "backtest" && (
            /*
              R20-03: where each kind of research lives, inside Research. Recipes
              (walk-forward, holdout, replay) start from Optimize's recipe section and
              run on the account's computers (Computers); the Research service's own
              page is an optional diagnostic offered there, from the server's config,
              never a step a run needs.
            */
            <p data-research-map>
              Backtest tests one set of settings; Optimize tries many. Walk-forward, holdout and replay checks are{" "}
              {/* accent-is-meaning: a link's colour; nothing is "selected". */}
              <button type="button" className="text-accent underline" onClick={() => {
                const url = new URL(window.location.href);
                url.hash = RECIPES_ANCHOR;
                window.history.replaceState(window.history.state, "", url.toString());
                chooseTab("optimize");
              }}>research recipes under Optimize</button>; the computers that run them are under{" "}
              <button type="button" className="text-accent underline" onClick={() => chooseTab("computers")}>Computers</button>.
            </p>
          )}
        </>}
      />
      {strategiesFailed && (
        <Notice tone="error" role="alert">
          <span data-strategies-failed>{strategiesFailed.headline} A search cannot start until they load; reload the page to try again.</span>
        </Notice>
      )}

      {shows("backtest") && (<div hidden={tab !== "backtest"} data-research-panel="backtest" className="space-y-5">
      {/*
        Keyed on the preset AND, for a preset, on whether the strategy list has
        arrived: the form reads both into its initial state, and a strategy key
        resolved against an empty list would fall back to the default strategy.
        A blank form is never remounted, so nothing a reader has typed is lost.

        A queued run opens its own page, as Re-run on a result page already
        does. Refreshing the list instead left the reader to find the run they
        had just started among the others; the result page waits for a queued
        run itself, and the list is one Back away.
      */}
      <div id="new-backtest" />
          <BacktestForm key={preset ? `${preset.id}:${strategies.length > 0}` : "new"}
        symbols={symbols} strategies={strategies} preset={preset}
        onQueued={(id) => router.push(`/research/${id}`)}
        onQueuedBatch={(rows, summary) => {
          setBatch({ rows, title: `Several markets · ${summary}` });
          rememberJson(BACKTEST_BATCH_KEY, backtestBatchToSave(`Several markets · ${summary}`, rows));
          void refresh();
          document.getElementById("batch-results")?.scrollIntoView?.({ block: "start" });
        }} />
      <div id="batch-results" />
      {batch && <BacktestBatchResults rows={batch.rows} title={batch.title} onClear={() => { setBatch(null); forget(BACKTEST_BATCH_KEY); }} />}
      {runsCard}
      {compare}
      </div>)}

      {shows("optimize") && (<div hidden={tab !== "optimize"} data-research-panel="optimize" className="space-y-5">
        <OptimizeTab key={`${openSearch ?? "new"}:${recipeOpen}`} strategies={strategies} symbols={symbols} initialRunId={openSearch}
          onStarted={() => setListVersion((v) => v + 1)} />
        <SearchesList key={listVersion} strategies={strategies} onOpen={(id) => { setOpenSearch(id); window.scrollTo?.({ top: 0 }); }} />
      </div>)}

      {tab === "stress" && <StressPanel strategies={strategies} />}

      {/*
        OWNER17:CMP-07: every run the account started, of every kind, from the
        server (the same on reload and on another device). The searches list
        it replaces here stays under Optimize. The recipe leaderboards are the
        installation owner account's; for any other account the server says so
        and the component draws nothing.
      */}
      {shows("results") && (<div hidden={tab !== "results"} data-research-panel="results" className="space-y-5">
        <RunHistory onOpenSearch={(id) => { setOpenSearch(id); chooseTab("optimize"); window.scrollTo?.({ top: 0 }); }}
          onOpenRecipe={(id) => {
            // RES-02 / CMP-08 L6: Optimize's recipe section opens on this run (`?recipeRun=`).
            const url = new URL(window.location.href);
            url.searchParams.set("recipeRun", id);
            window.history.replaceState(window.history.state, "", url.toString());
            // The Optimize panel stays mounted once visited; a new key makes it read `?recipeRun=` again.
            setRecipeOpen((n) => n + 1);
            chooseTab("optimize");
          }} />
        {/* R25 review: Results lists every run ONCE (Run history, with outcomes); comparing and deleting
            backtests is the Backtest task's Recent runs. */}
        <RecipeLeaderboards embedded initialTree={leaderTree} />
        {/* OWNER17:SHARE-01: share this account's research as a file, and adopt a shared one. */}
        <ResearchFileExchange />
      </div>)}

      {shows("computers") && <div hidden={tab !== "computers"} data-research-panel="computers"><ComputersPanel /></div>}
    </PageShell>
  );
}

/** RES-01 / OWNER17:ACCT-A: what every account is told about its Research. */
const RESEARCH_PRIVATE_NOTE =
  "Your backtests, searches, stress analyses and recipe runs are private to your account.";

export default function BacktestsPage() {
  return <BacktestsView />;
}
