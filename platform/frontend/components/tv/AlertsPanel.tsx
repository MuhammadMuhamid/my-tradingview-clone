"use client";
import { useCallback, useEffect, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import { StaleNotice } from "@/components/StaleNotice";
import { api } from "@/lib/api";
import { freshAt, type Freshness } from "@/lib/freshness";
import type { Alert, Deployment } from "@/lib/types";
import { fmtAgo, fmtPrice } from "@/lib/format";
import { Notice, StatusBadge } from "@/components/ui";
import {
  ActivationDialog, DeploymentStatusBadge, RunnerOffRowNote, type ActivationOutcome,
} from "@/components/DeploymentStatus";
import { automationsRailCount, RUNNER_OFF_NOTICE, runnerOff } from "@/lib/evaluationState";
import { useStrategyRunner } from "@/lib/useEvaluationState";
import { describeAction, type FailureCopy } from "@/lib/errorCopy";
import { EditAlertModal } from "./EditAlertModal";
import { startVisiblePolling } from "@/lib/visiblePolling";

/**
 * The automation sidebar: running strategy deployments with
 * pause/resume/delete, and the log of every signal they sent and how the bot
 * answered.
 *
 * FE-01: this was called "Alerts", which is also what the price and moving
 * average notifications are called. Two very different things sharing one word
 * is how a user ends up believing a live 800 USDT deployment will merely buzz
 * their phone. Notifications live on the /alerts page and in the MA panel;
 * everything in here places orders.
 */
export function AlertsPanel({ onCreateAlert }: { onCreateAlert: () => void }) {
  const ask = useAsk();
  const [tab, setTab] = useState<"alerts" | "log">("alerts");
  const [deps, setDeps] = useState<Deployment[]>([]);
  const [log, setLog] = useState<Alert[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Deployment | null>(null);
  /** SAFE-01 X-03: the paused automation being resumed, behind the same acknowledgement as /trading. */
  const [activating, setActivating] = useState<Deployment | null>(null);
  /**
   * A swallowed poll failure left this panel showing a deployment as "active"
   * for as long as the chart stayed open, which on the panel that says whether
   * money is moving is the one place a frozen answer is unacceptable.
   */
  const [freshness, setFreshness] = useState<Freshness>({ lastOkAt: null, lastError: null });
  /* REV-UX-01: the headline is the reader's, the cause is the tooltip's. */
  const [actionError, setActionError] = useState<FailureCopy | null>(null);
  /** C-04: a "Running" tab must not list automations nothing runs as running. */
  const runner = useStrategyRunner();

  const refresh = useCallback(async () => {
    try {
      const [d, a] = await Promise.all([api.listDeployments(), api.listAlerts(100)]);
      setDeps(d);
      setLog(a);
      setFreshness(freshAt(Date.now()));
    } catch (e) {
      setFreshness((f) => ({ ...f, lastError: (e as Error).message }));
    }
  }, []);

  useEffect(() => {
    void refresh();
    return startVisiblePolling(() => void refresh(), 10_000);
  }, [refresh]);

  const depSymbol = (id: string): string => deps.find((d) => d.id === id)?.symbol ?? "";

  /**
   * FE-12: pausing or deleting had `finally { setBusy(null) }` and no catch, so
   * a failure spun the button, restored it, and changed nothing — the user
   * believing they had stopped a strategy that was still running.
   */
  const act = async (d: Deployment, what: string, fn: () => Promise<unknown>) => {
    setBusy(d.id);
    setActionError(null);
    try {
      await fn();
    } catch (e) {
      setActionError(describeAction(e, `${what} ${d.symbol}`));
    } finally {
      // Always re-read: the row must show what the server holds, not what the
      // click intended.
      await refresh();
      setBusy(null);
    }
  };

  /*
   * Pause stays one click: it is the safety action. Resume used to start the
   * automation with one click too — live orders included — while /trading
   * asked for an acknowledgement. It now opens the same dialog (and step-up
   * when the automation sends real orders).
   */
  const toggle = (d: Deployment) => {
    if (d.status === "active") return act(d, "pause", () => api.pauseDeployment(d.id));
    setActionError(null);
    setActivating(d);
  };
  const onActivationSettled = useCallback((outcome: ActivationOutcome) => {
    if (outcome.kind === "failed" && activating) {
      setActionError(describeAction(outcome.error, `activate ${activating.symbol}`));
    }
    void refresh();
  }, [activating, refresh]);
  const closeActivation = useCallback(() => setActivating(null), []);

  const remove = async (d: Deployment) => {
    if (!await ask.confirm({
      title: `Stop the automation on ${d.symbol} ${d.timeframe}?`,
      body: "It stops evaluating and is deleted. Alerts it has already sent are kept.",
      confirmLabel: "Stop and delete", tone: "danger",
    })) return;
    void act(d, "delete", () => api.deleteDeployment(d.id));
  };

  return (
    <aside className="flex h-full w-[85vw] max-w-[290px] shrink-0 flex-col border-l border-border bg-surface md:w-[290px]">
      {/* tabs */}
      <div className="flex items-center gap-1 border-b border-border p-2" role="tablist" aria-label="Automations">
        {([["alerts", "Running"], ["log", "Order log"]] as const).map(([t, label]) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
              tab === t ? "bg-surface-2 text-ink" : "text-ink-muted hover:text-ink"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {(freshness.lastError || actionError) && (
        <div className="space-y-1.5 border-b border-border px-2 py-2">
          <StaleNotice state={freshness} />
          {actionError && (
            <div role="alert" title={actionError.detail}
              className="rounded-md border border-down/40 bg-down/10 px-2.5 py-1.5 text-[11px] text-down">
              {actionError.headline}
            </div>
          )}
        </div>
      )}
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
        <button onClick={onCreateAlert} className="rounded p-1 text-ink-muted hover:bg-state-hover hover:text-ink" title="Automate a strategy — sends live orders">
          <svg width="15" height="15" viewBox="0 0 15 15" fill="none"><path d="M7.5 2v11M2 7.5h11" stroke="currentColor" strokeWidth="1.5" /></svg>
        </button>
        <span className="text-xs text-ink-faint">
          {tab === "alerts"
            ? automationsRailCount(deps.filter((d) => d.status === "active").length, runner)
            : `${log.length} events`}
        </span>
      </div>

      {tab === "alerts" && runnerOff(runner) && deps.length > 0 && (
        <div className="border-b border-border px-2 py-2" data-runner-off>
          <Notice tone="info" role="status">{RUNNER_OFF_NOTICE}</Notice>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === "alerts" ? (
          deps.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
              <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="#8c8c8c" strokeWidth="1.2">
                <path d="M13 2L4 14h7l-1 8 9-12h-7z" />
              </svg>
              <p className="text-sm text-ink-muted">
                An automation runs a strategy server-side and sends every buy and sell to your bot
                as a real order.
              </p>
              <p className="text-xs text-ink-faint">
                Looking to be notified about a price instead? That is the bell in the toolbar — the alerts you have armed are listed under Moving averages.
              </p>
              <button onClick={onCreateAlert} className="rounded-md bg-ink px-4 py-1.5 text-sm font-semibold text-bg hover:bg-ink/90">
                Automate a strategy
              </button>
            </div>
          ) : (
            deps.map((d) => (
              <div key={d.id} className="group border-b border-border/50 px-3 py-2.5 hover:bg-state-hover/60">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-medium text-ink">{d.symbol} <span className="text-ink-faint">· {d.timeframe}</span></span>
                  <DeploymentStatusBadge status={d.status} runner={runner} />
                </div>
                <div className="mt-0.5 flex items-center justify-between">
                  <span className="text-xs text-ink-faint">
                    {d.delivery === "off" ? "log only" : d.delivery === "paper" ? "paper" : d.delivery}
                    {d.buyQuoteQty != null && <> · {d.buyQuoteQty} USDT</>}
                    {" · "}{d.runtimeState.position === "long" ? "in position" : "flat"}
                    {d.status === "active" && runnerOff(runner) && (
                      <span className="block"><RunnerOffRowNote status={d.status} runner={runner} /></span>
                    )}
                  </span>
                  {/*
                    Revealed on hover OR on focus. Without `focus-within` a
                    keyboard user tabbed into a control that was still at zero
                    opacity — three invisible stops, one of which stops a live
                    strategy. Delete is also pushed away from Pause: they sat a
                    4px gap apart, on the panel where the two mistakes are not
                    equally recoverable.
                  */}
                  <span className="flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                    <button
                      onClick={() => setEditing(d)}
                      disabled={busy === d.id}
                      aria-label={`Edit the automation on ${d.symbol} ${d.timeframe}`}
                      className="rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-border hover:text-ink"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => void toggle(d)}
                      disabled={busy === d.id}
                      aria-label={`${d.status === "active" ? "Pause" : "Resume"} the automation on ${d.symbol} ${d.timeframe}`}
                      data-help={d.status === "active"
                        ? "Stops evaluating now. Nothing already sent is recalled."
                        : "Asks you to confirm first; one that sends real orders also asks for your authenticator code."}
                      className="rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-border hover:text-ink"
                    >
                      {d.status === "active" ? "Pause" : "Resume"}
                    </button>
                    <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
                    <button
                      onClick={() => remove(d)}
                      disabled={busy === d.id}
                      aria-label={`Stop and delete the automation on ${d.symbol} ${d.timeframe}`}
                      className="rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-down/20 hover:text-down"
                    >
                      Delete
                    </button>
                  </span>
                </div>
              </div>
            ))
          )
        ) : log.length === 0 ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-sm text-ink-faint">
            No orders sent yet. Every signal an automation produces appears here with the
            answer your bot gave.
          </div>
        ) : (
          log.map((a) => (
            <div key={a.id} className="border-b border-border/50 px-3 py-2">
              <div className="flex items-center justify-between text-[13px]">
                <span>
                  <span className={`font-semibold ${a.action === "buy" ? "text-up" : "text-down"}`}>
                    {a.action.toUpperCase()}
                  </span>{" "}
                  <span className="text-ink">{depSymbol(a.deploymentId)}</span>
                </span>
                <span className="tabular text-ink-muted">{fmtPrice(a.triggerPrice)}</span>
              </div>
              <div className="mt-0.5 flex items-center justify-between text-xs text-ink-faint">
                <span>{a.reason ?? "signal"} · {fmtAgo(a.firedAt)}</span>
                <StatusBadge status={a.deliveryStatus} />
              </div>
            </div>
          ))
        )}
      </div>

      <ActivationDialog deployment={activating} runner={runner}
        onClose={closeActivation} onSettled={onActivationSettled} />
      <EditAlertModal
        deployment={editing}
        onClose={() => setEditing(null)}
        onSaved={() => { void refresh(); }}
      />
    </aside>
  );
}
