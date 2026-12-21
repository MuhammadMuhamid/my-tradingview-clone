"use client";
import { useEffect, useState, useCallback } from "react";
import { AccountPage } from "@/components/AccountPage";
import { useAsk } from "@/components/AskDialog";
import { Button, Card, CardHeader, Empty, LinkButton, PageShell, PageHeader, Notice, Loading, Section } from "@/components/ui";
import { DeploymentForm } from "@/components/DeploymentForm";
import { AlertFeed } from "@/components/AlertFeed";
import { EditAlertModal } from "@/components/tv/EditAlertModal";
import { StaleNotice } from "@/components/StaleNotice";
import { TradeOrderTimeline } from "@/components/TradeOrderTimeline";
import { api, type PaperResult } from "@/lib/api";
import { useIsInstallationOwner, useIsOperator } from "@/lib/session";
import { describeAction, describeFailure, type FailureCopy } from "@/lib/errorCopy";
import { freshAt, type Freshness } from "@/lib/freshness";
import { deliversLiveOrders } from "@/lib/types";
import type { Alert, Deployment, SymbolInfo } from "@/lib/types";
import { fmtAgo, fmtPrice } from "@/lib/format";
import { fmtChartBarTime, CHART_TIME_ZONE } from "@/lib/chartClock";
import { INTERVAL_MS } from "@/lib/types";
import { automationsHeadline, RUNNER_OFF_NOTICE, runnerOff, runnerPhrase } from "@/lib/evaluationState";
import { useStrategyRunner } from "@/lib/useEvaluationState";
import {
  ActivationDialog, DeploymentStatusBadge, RunnerOffRowNote, type ActivationOutcome,
} from "@/components/DeploymentStatus";
import { startVisiblePolling } from "@/lib/visiblePolling";

function AutomationsView() {
  const [symbols, setSymbols] = useState<SymbolInfo[]>([]);
  const ask = useAsk();
  const [deps, setDeps] = useState<Deployment[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Deployment | null>(null);
  const [timelineDeploymentId, setTimelineDeploymentId] = useState<string | null>(null);
  /*
   * WS-01 (U-03): the chart's trade details link "Open automation" lands here
   * as `?timeline=<deployment id>`, so that automation's Timeline opens rather
   * than the plain list. Read after mount: the server render has no URL.
   */
  useEffect(() => {
    const linked = new URLSearchParams(window.location.search).get("timeline");
    if (linked) setTimelineDeploymentId(linked);
  }, []);
  const [paper, setPaper] = useState<PaperResult | null>(null);
  const [activationTarget, setActivationTarget] = useState<Deployment | null>(null);
  /**
   * FE-12/FE-13: this page used `refresh().catch(() => {})`, so a backend that
   * went away left it rendering the last successful response for as long as it
   * stayed open. On a page whose whole purpose is showing whether live trading
   * is running, a frozen "active" badge is worse than no badge.
   */
  const [freshness, setFreshness] = useState<Freshness>({ lastOkAt: null, lastError: null });
  /** The most recent failed action, which is separate from a failed poll. */
  /*
   * REV-UX-01: a FailureCopy, not a string.
   *
   * This was `Could not ${what} ${symbol}: ${(e as Error).message}` rendered
   * in an error `Notice` — the most prominent thing on the Trading page, with
   * a backend exception spliced into the middle of the sentence. The cause is
   * not discarded; it is the banner's tooltip, which is where a bug report
   * gets it from.
   */
  const [actionError, setActionError] = useState<FailureCopy | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /**
   * C-04: whether anything on this install runs an active automation. With
   * the strategy runner off, "1 running · Active" was the page's headline
   * while Operations said nothing was evaluated.
   */
  const runner = useStrategyRunner();
  /*
   * OWNER17 SH-01 B1: automations created before accounts owned their Shariah
   * decisions have no owner. Only the installation owner (whose they were) can
   * claim them; until then they read no account's decisions and do not buy
   * while anyone on this installation enforces Shariah Mode.
   */
  // ACCT-C review M5: the one owner account (ADMIN_USER_ID), as `deployments.ts` `isLegacyOwner` decides.
  const isInstallationOwner = useIsInstallationOwner();
  const ownerless = deps.filter((d) => !d.ownerUserId);
  const claim = (d: Deployment) => void act(d, "claim", () => api.claimDeployment(d.id));
  const claimAll = async () => {
    if (!await ask.confirm({
      title: `Claim ${ownerless.length} automation${ownerless.length === 1 ? "" : "s"} as yours?`,
      body: "They were created before each account owned its Shariah decisions. Once yours, they trade under "
        + "your Shariah Mode and your decisions. Each claim is recorded in the audit log.",
      confirmLabel: "Claim all",
    })) return;
    setActionError(null);
    try {
      await api.claimLegacyDeployments();
    } catch (e) {
      setActionError(describeAction(e, "claim the automations"));
    }
    await refresh();
  };

  const refresh = useCallback(async () => {
    try {
      const [d, a] = await Promise.all([api.listDeployments(), api.listAlerts(100)]);
      setDeps(d);
      setAlerts(a);
      setFreshness(freshAt(Date.now()));
    } catch (e) {
      // The data already on screen is kept — it is the last thing known to be
      // true — but the page now says how old it is.
      setFreshness((f) => ({ ...f, lastError: (e as Error).message }));
    }
  }, []);

  useEffect(() => {
    api.listSymbols().then(setSymbols).catch(() => {
      // Only used to populate the new-deployment form's symbol list; the form
      // reports its own failure when it is opened.
    });
    void refresh();
  }, [refresh]);

  // Live telemetry: poll alerts + deployment state.
  useEffect(() => {
    return startVisiblePolling(() => void refresh(), 5000);
  }, [refresh]);

  /** Load a paper deployment's simulated fills into the panel. */
  const openPaper = async (id: string): Promise<void> => {
    setActionError(null);
    try {
      setPaper(await api.paperResult(id));
    } catch (e) {
      setActionError(describeFailure(e, "The simulated fills"));
    }
  };

  /**
   * Run one action against a deployment, and say so when it fails.
   *
   * Neither of these had a catch. Pausing a live deployment while the backend
   * was unreachable left the button looking pressed, the row still reading
   * "active" and an unhandled rejection in the console — the user believing
   * they had stopped something that was still trading.
   */
  const act = async (d: Deployment, what: string, fn: () => Promise<unknown>) => {
    setBusy(d.id);
    setActionError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setActionError(describeAction(e, `${what} ${d.symbol}`));
      // Re-read, so the row shows what the server actually holds rather than
      // what the click implied.
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const toggle = (d: Deployment) => {
    // Pausing is a safety action and stays one click. Starting any mode requires
    // a fresh acknowledgement (ActivationDialog), and step-up when it sends real
    // orders; neither is remembered between activations.
    if (d.status === "active") {
      void act(d, "pause", () => api.pauseDeployment(d.id));
      return;
    }
    setActionError(null);
    setActivationTarget(d);
  };

  /** What the activation dialog reports; the row is re-read either way. */
  const onActivationSettled = useCallback((outcome: ActivationOutcome) => {
    const d = activationTarget;
    if (outcome.kind === "failed" && d) setActionError(describeAction(outcome.error, `activate ${d.symbol}`));
    void refresh();
  }, [activationTarget, refresh]);
  const closeActivation = useCallback(() => setActivationTarget(null), []);

  const remove = async (d: Deployment) => {
    if (!await ask.confirm({
      title: `Delete the deployment on ${d.symbol}?`,
      body: "Its alert history is removed with it. Nothing already sent to the bot is recalled.",
      confirmLabel: "Delete", tone: "danger",
    })) return;
    void act(d, "delete", () => api.deleteDeployment(d.id));
  };

  const activeCount = deps.filter((d) => d.status === "active").length;
  const activePaper = deps.filter((d) => d.status === "active" && d.delivery === "paper").length;
  const activeLive = deps.filter((d) => d.status === "active" && deliversLiveOrders(d.delivery)).length;
  const activeOff = activeCount - activePaper - activeLive;
  const isOperator = useIsOperator();
  const loaded = freshness.lastOkAt !== null;
  /** R23 D3: nothing saved and nothing signalled — one empty state, not two empty cards. */
  const nothingYet = loaded && deps.length === 0 && alerts.length === 0;

  return (
    <PageShell>
      {/* `actions` is why `PageHeader` takes one: a page title with a
          primary action beside it was the shape four pages hand-rolled. */}
      <PageHeader
        title="Automations"
        description="A strategy watching one symbol and timeframe, acting on each confirmed bar close. Notification alerts are separate, under Alerts."
        actions={
          <Button variant={showForm ? "ghost" : "primary"} className="shrink-0 whitespace-nowrap" onClick={() => setShowForm((s) => !s)}
            help="Opens the form. A new automation is saved paused and does nothing until you activate it; Live also asks you to confirm.">
            {showForm ? "Cancel" : "+ New automation"}
          </Button>
        }
      />

      {/*
        R23 D3: one status line — what this account has, what the installation does with it, and what
        each mode means — instead of a prose header plus a separate full-width runner paragraph.
      */}
      {/* R25: the status line is the page's at-a-glance panel — the count large, what each mode means as its legend. */}
      <div role="status" data-automations-status
        className="flex flex-col gap-1.5 rounded-lg border border-[var(--ts-line-soft)] bg-surface-2 px-4 py-3 text-[14px]">
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
          <span data-automations-count><span className="text-ink-muted">Yours: {deps.length} saved · </span>
            <span className="text-[16px] font-semibold text-ink">{automationsHeadline(activeCount, runner)}</span>
            {activeCount > 0 && <span className="text-ink-muted">{` · ${activePaper} paper, ${activeLive} live${activeOff > 0 ? `, ${activeOff} signals only` : ""}`}</span>}</span>
          {/* Off and halted are already in the count's own words ("· runner off", "· trading halted"). */}
          {!runnerOff(runner) && runner?.state !== "halted" && <span data-runner-state={runner?.state ?? "unknown"}>
            <span className="text-ink-muted">Strategy runner: </span><span className="font-medium text-ink">{runnerPhrase(runner, isOperator)}</span></span>}
          <span className="text-[12.5px] text-ink-faint sm:ml-auto">Paper simulates fills · Live sends real Spot orders to the execution bot · Off records signals only</span>
        </div>
        {runnerOff(runner) && <p data-runner-off className="text-[13px] text-warn">{RUNNER_OFF_NOTICE}</p>}
      </div>
      <StaleNotice state={freshness} />
      {actionError && (
        <Notice tone="error" role="alert" onDismiss={() => setActionError(null)}>
          <span title={actionError.detail}>{actionError.headline}</span>
        </Notice>
      )}

      {ownerless.length > 0 && (
        <div data-ownerless-automations>
          <Notice tone="warn" role="status">
            {ownerless.length === 1 ? "1 automation has" : `${ownerless.length} automations have`} no owning account
            because {ownerless.length === 1 ? "it was" : "they were"} created before each account owned its Shariah
            decisions. Without an owner no account&apos;s decisions apply, so while anyone here has Shariah Mode on,
            {ownerless.length === 1 ? " it does" : " they do"} not buy (selling is never blocked).
            {isInstallationOwner ? " Claim them as yours to trade under your own Mode and decisions."
              : " Only the installation owner can claim them."}
            {isInstallationOwner && (
              <span className="ml-2 inline-flex"><Button onClick={() => void claimAll()} disabled={busy !== null}>Claim all</Button></span>
            )}
          </Notice>
        </div>
      )}

      {showForm && <DeploymentForm symbols={symbols} onCreated={() => { setShowForm(false); void refresh(); }} />}

      {paper && (
        <Card>
          <CardHeader
            title={`Paper results — ${paper.symbol} ${paper.timeframe}`}
            right={
              <button
                onClick={() => setPaper(null)}
                aria-label="Close paper results"
                className="flex h-6 w-6 items-center justify-center rounded text-ink-faint hover:bg-state-hover hover:text-ink"
              >
                <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
                  <path d="M1 1l9 9M10 1l-9 9" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </button>
            }
          />
          <div className="space-y-3 px-4 pb-4">
            <p className="rounded border border-accent/30 bg-accent/10 px-3 py-2 text-xs text-ink">
              {paper.caveat}
            </p>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-4">
              <dt className="text-ink-muted">Realized</dt>
              <dd className={`text-right tabular ${paper.summary.realisedPnl >= 0 ? "text-up" : "text-down"}`}>
                {paper.summary.realisedPnl >= 0 ? "+" : ""}
                {paper.summary.realisedPnl.toFixed(2)} USDT
              </dd>
              <dt className="text-ink-muted">Commission</dt>
              <dd className="text-right tabular text-ink">
                {paper.summary.commissionPaid.toFixed(2)} USDT
              </dd>
              <dt className="text-ink-muted">Closed trades</dt>
              <dd className="text-right tabular text-ink">{paper.summary.sells}</dd>
              <dt className="text-ink-muted">Win rate</dt>
              <dd className="text-right tabular text-ink">
                {paper.summary.winRatePct === null ? "—" : `${paper.summary.winRatePct.toFixed(1)}%`}
              </dd>
              <dt className="text-ink-muted">Open position</dt>
              <dd className="text-right tabular text-ink">
                {paper.summary.openPosition.qty > 0
                  ? `${paper.summary.openPosition.qty.toFixed(6)} @ ${paper.summary.openPosition.entryPrice ?? "—"}`
                  : "flat"}
              </dd>
              <dt className="text-ink-muted">Simulated size</dt>
              <dd className="text-right tabular text-ink">{paper.buyQuoteQty ?? "—"} USDT</dd>
            </dl>
            {paper.fills.length === 0 ? (
              <Empty>No simulated fills yet. The strategy has not signalled since paper mode was set.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="ts-page-table w-full min-w-[560px] tabular">
                  <thead>
                    <tr className="border-b border-border text-xs text-ink-muted">
                      <th className="px-2 py-1.5 text-left">Bar ({CHART_TIME_ZONE})</th>
                      <th className="px-2 py-1.5 text-left">Action</th>
                      <th className="px-2 py-1.5 text-right">Price</th>
                      <th className="px-2 py-1.5 text-right">Qty</th>
                      <th className="px-2 py-1.5 text-right">Fee</th>
                      <th className="px-2 py-1.5 text-right">Realized</th>
                      <th className="px-2 py-1.5 text-left">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paper.fills.slice(0, 50).map((f) => (
                      <tr key={f.id} className="border-b border-border/50">
                        <td className="px-2 py-1.5 text-ink-faint">
                          {fmtChartBarTime(new Date(f.barTime).getTime(), INTERVAL_MS[paper.timeframe])}
                        </td>
                        <td className="px-2 py-1.5 font-medium">{f.action}</td>
                        <td className="px-2 py-1.5 text-right">{f.price}</td>
                        <td className="px-2 py-1.5 text-right">{f.qty.toFixed(6)}</td>
                        <td className="px-2 py-1.5 text-right">{f.commission.toFixed(4)}</td>
                        <td className={`px-2 py-1.5 text-right ${(f.realisedPnl ?? 0) >= 0 ? "text-up" : "text-down"}`}>
                          {f.realisedPnl === null ? "—" : f.realisedPnl.toFixed(2)}
                        </td>
                        <td className="px-2 py-1.5 text-ink-faint">{f.reason ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Card>
      )}

      {/* R25: the automations are the page's subject — a Section on the page's ground, not a boxed card. */}
      <Section title="Saved automations" count={deps.length} flush>
        {/*
          A list that has never been answered is not an empty list. On a first
          load that failed, this printed "No deployments yet. Create one to
          start live streaming" directly beneath a notice saying the page could
          not read anything — an invitation to create a second live deployment
          because the first one had become invisible.
        */}
        {deps.length === 0 && freshness.lastOkAt === null && freshness.lastError !== null ? (
          <div role="alert" className="py-8 text-sm text-down">
            Automations could not be read, so this is not a statement that you have none.
          </div>
        ) : deps.length === 0 && freshness.lastOkAt === null ? (
          <Loading>Loading automations…</Loading>
        ) : deps.length === 0 ? (
          <Empty title="No automations yet"
            action={!showForm && <>
              <Button variant="primary" onClick={() => setShowForm(true)}>Create a Paper automation</Button>
              <LinkButton href="/research" variant="ghost">Backtest a strategy first</LinkButton>
            </>}>
            Nothing is automated yet. Start with Paper: it runs the strategy on live bars and simulates every fill without sending an order.
            {nothingYet ? " Its buy and sell signals are listed here once it is active." : ""}</Empty>
        ) : (
          <div className="divide-y divide-border border-b border-border">
            {deps.map((d) => (
              /*
                Two lines with a hierarchy, not one wrapping row of nine equal
                chips. What the deployment IS — status, market, delivery — reads
                first; what it is currently DOING is the quieter line beneath.
              */
              <div key={d.id}>
                <div className="flex flex-col gap-x-3 gap-y-2 py-3 pl-1 pr-0.5 sm:flex-row sm:flex-wrap sm:items-center">
                  <div className="min-w-0 sm:flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <DeploymentStatusBadge status={d.status} runner={runner} />
                    <span className="text-[15px] font-semibold text-ink">{d.symbol}</span>
                    <span className="text-sm text-ink-muted">{d.timeframe}</span>
                    {/* accent-is-meaning: `paper` is what this deployment IS, and the
                        one badge a reader must never miss. Not a selection. */}
                    <span
                      className={
                        d.delivery === "paper"
                          ? "rounded bg-accent/15 px-1.5 py-0.5 text-xs font-medium text-accent"
                          : deliversLiveOrders(d.delivery)
                            ? "rounded border border-warn/40 bg-warn/15 px-1.5 py-0.5 text-xs font-medium text-warn"
                            : "rounded bg-surface-2 px-1.5 py-0.5 text-xs text-ink-muted"
                      }
                      title={
                        d.delivery === "paper"
                          ? "Paper: fills are simulated at the live cost model. No order is sent anywhere."
                          : deliversLiveOrders(d.delivery)
                            ? "Live: this deployment sends real buy and sell orders."
                            : "Off: signals are recorded and nothing is sent or simulated."
                      }
                    >
                      {d.delivery === "paper" ? "paper (simulated)"
                        : deliversLiveOrders(d.delivery) ? `${d.delivery} · live orders`
                        : d.delivery}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[13px]">
                    {d.buyQuoteQty != null && (
                      <span className="text-ink-muted">buy {d.buyQuoteQty} USDT</span>
                    )}
                    <span className={d.runtimeState.position === "long" ? "text-up" : "text-ink-faint"}>
                      {d.runtimeState.position === "long"
                        ? `in position @ ${fmtPrice(d.runtimeState.entryPrice)}`
                        : "flat"}
                    </span>
                    {d.lastBarTime && (
                      <span className="text-ink-faint">last bar {fmtAgo(d.lastBarTime)}</span>
                    )}
                    <RunnerOffRowNote status={d.status} runner={runner} />
                    {!d.ownerUserId && (
                      <span className="text-warn" data-ownerless>No owning account: does not buy under Shariah Mode</span>
                    )}
                  </div>
                  </div>
                  {/* R25 mobile: on a phone the row's actions take their own line, left-aligned, 40px tall. */}
                  <div className="flex flex-wrap items-center gap-2 sm:ml-auto sm:shrink-0 sm:justify-end">
                  <Button variant="ghost" onClick={() => setTimelineDeploymentId((current) => current === d.id ? null : d.id)}
                    aria-expanded={timelineDeploymentId === d.id}>
                    {timelineDeploymentId === d.id ? "Hide timeline" : "Timeline"}
                  </Button>
                  {d.delivery === "paper" && (
                    <Button variant="ghost" onClick={() => void openPaper(d.id)} disabled={busy !== null}>
                      Paper results
                    </Button>
                  )}
                  {!d.ownerUserId && isInstallationOwner && (
                    <Button onClick={() => claim(d)} disabled={busy !== null}>Claim as mine</Button>
                  )}
                  <Button variant="ghost" onClick={() => setEditing(d)} disabled={busy !== null}>Edit</Button>
                  <Button
                    variant={d.status === "active" ? "default" : "primary"}
                    onClick={() => void toggle(d)}
                    disabled={busy !== null}
                  >
                    {busy === d.id ? "Working…" : d.status === "active" ? "Pause" : "Activate"}
                  </Button>
                  {/* Separated from the reversible controls beside it. */}
                  <span className="mx-0.5 inline-block h-5 w-px bg-border" aria-hidden="true" />
                  <Button variant="danger" onClick={() => remove(d)} disabled={busy !== null}>Delete</Button>
                  </div>
                </div>
                {timelineDeploymentId === d.id && <TradeOrderTimeline kind="deployment" id={d.id} />}
              </div>
            ))}
          </div>
        )}
      </Section>

      <ActivationDialog deployment={activationTarget} runner={runner}
        onClose={closeActivation} onSettled={onActivationSettled} />

      {/* "Alert telemetry" beside a separate Alerts page read as the
          notification alerts. These are the automations' own signals. */}
      {!nothingYet && <Section title="Strategy signals" flush count={<span
          data-help="Buy and sell signals your automations produced, newest first. Price and indicator notifications are on the Alerts page.">
          last {alerts.length} · updates every 5 s</span>}>
        <AlertFeed alerts={alerts} />
      </Section>}

      <EditAlertModal
        deployment={editing}
        onClose={() => setEditing(null)}
        onSaved={() => { void refresh(); }}
      />
    </PageShell>
  );
}

/** OWNER17 ACCT-C: every signed-in account's own page (its own rows only, enforced by the backend and the Bot). */
export default function DeploymentsPage() {
  return <AccountPage title="Automations"><AutomationsView /></AccountPage>;
}
