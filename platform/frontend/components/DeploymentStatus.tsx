"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, StatusBadge } from "@/components/ui";
import { Modal } from "@/components/Modal";
import { StepUpDialog } from "@/components/bot/StepUpDialog";
import type { DialogResult } from "@/components/bot/commandRunner";
import { ApiError, automationApi, type BotCredential, type StrategyRunnerStatus } from "@/lib/api";
import { activationAcknowledgement, type ActivationSummary } from "@/lib/deploymentConsent";
import { deploymentStatusLabel, RUNNER_OFF_ROW, runnerOff } from "@/lib/evaluationState";

/**
 * An automation's status badge, told whether a runner exists to run it.
 *
 * C-04: a green "Active" on an install whose strategy runner never started
 * read as "this is trading" when nothing evaluated it. The deployment's own
 * status is unchanged; the badge just stops claiming the part that is false.
 */
export function DeploymentStatusBadge({ status, runner }: {
  status: string;
  runner: StrategyRunnerStatus | null;
}) {
  const shown = deploymentStatusLabel(status, runner);
  if (shown.tone !== "warning") return <StatusBadge status={status} />;
  return (
    <span
      data-deployment-status={shown.key}
      className="inline-flex items-center rounded-full border border-warn/30 bg-warn/15 px-2 py-0.5 text-xs font-medium text-warn"
    >
      {shown.label}
    </span>
  );
}

/** The quiet line under an active automation's row when nothing runs it. */
export function RunnerOffRowNote({ status, runner }: {
  status: string;
  runner: StrategyRunnerStatus | null;
}) {
  if (status !== "active" || !runnerOff(runner)) return null;
  return <span className="text-warn" data-runner-off-row>{RUNNER_OFF_ROW}</span>;
}

/*
 * ── Activation (SAFE-01 X-03) ───────────────────────────────────────────────
 *
 * Starting an automation is the same decision wherever it is made: /trading,
 * the chart's automation rail, or the chart's Automate dialog. The chart rail
 * used to start a paused automation with one click and no acknowledgement,
 * while /trading required a checkbox. Both now use `ActivationDialog` below,
 * and every surface runs activation through `useActivation`, which asks for
 * step-up when the server does — it does so only for an automation that sends
 * real orders (grant tier: a recent code covers the next five minutes). Paper
 * and log-only activation never ask. Pausing and deleting are not here at all:
 * they stay one click.
 */

/** The answers that belong in the step-up dialog, not on the page (as for a manual BUY). */
const STEP_UP_REFUSALS = new Set(["step_up_required", "step_up_failed", "step_up_rate_limited", "step_up_busy",
  "two_factor_required", "step_up_unavailable", "auth_disabled"]);

export const isStepUpRefusal = (e: unknown): e is ApiError =>
  e instanceof ApiError && e.code !== null && STEP_UP_REFUSALS.has(e.code);

export const isActivationConflict = (e: unknown): boolean =>
  e instanceof ApiError && e.code === "deployment_changed";

type ActivationSnapshot = { id: string; revision: string };

export type ActivationOutcome =
  | { kind: "activated" }
  | { kind: "failed"; error: unknown }
  /** The step-up dialog was closed without confirming: the automation stays paused. */
  | { kind: "cancelled" };

/**
 * Activate one automation, opening the step-up dialog if the server asks for
 * it. Render `dialog`; while `confirming`, the surface hides its own dialog.
 */
export function useActivation(onSettled: (outcome: ActivationOutcome) => void) {
  const [pending, setPending] = useState<{ snapshot: ActivationSnapshot; refusal: ApiError } | null>(null);
  const settled = useRef(onSettled);
  useEffect(() => { settled.current = onSettled; }, [onSettled]);

  const start = useCallback(async (snapshot: ActivationSnapshot): Promise<void> => {
    try {
      await automationApi.activate(snapshot.id, snapshot.revision);
      settled.current({ kind: "activated" });
    } catch (e) {
      if (isStepUpRefusal(e)) setPending({ snapshot, refusal: e });
      else settled.current({ kind: "failed", error: e });
    }
  }, []);

  const confirmWithCredential = async (credential: BotCredential): Promise<DialogResult> => {
    if (!pending) return { close: true };
    try {
      await automationApi.activate(pending.snapshot.id, pending.snapshot.revision, credential);
      setPending(null);
      settled.current({ kind: "activated" });
      return { close: true };
    } catch (e) {
      if (isStepUpRefusal(e)) {
        return { close: false, error: e.detail, ...(e.method ? { method: e.method } : {}) };
      }
      setPending(null);
      settled.current({ kind: "failed", error: e });
      return { close: true };
    }
  };

  const dialog = (
    <StepUpDialog open={pending !== null} title="Confirm: start real orders" confirmLabel="Activate" tier="grant"
      autoSubmit initialMethod={pending?.refusal.method ?? null}
      onCancel={() => { if (pending) { setPending(null); settled.current({ kind: "cancelled" }); } }}
      onConfirm={confirmWithCredential}
      intro={<p>This automation sends real orders to your bot as soon as it starts. Confirm it is you.</p>} />
  );
  return { start, dialog, confirming: pending !== null };
}

/**
 * The acknowledgement every activation of an existing automation goes
 * through, then step-up if the server asks. `onSettled` reports the outcome;
 * the dialog closes itself (through `onClose`) once there is one.
 */
export function ActivationDialog({ deployment, runner, onClose, onSettled }: {
  deployment: (ActivationSummary & ActivationSnapshot) | null;
  runner: StrategyRunnerStatus | null;
  onClose: () => void;
  onSettled: (outcome: ActivationOutcome) => void;
}) {
  const [acknowledgedSnapshot, setAcknowledgedSnapshot] = useState<string | null>(null);
  const snapshotKey = deployment?.revision ? `${deployment.id}:${deployment.revision}` : null;
  const acknowledged = snapshotKey !== null && snapshotKey === acknowledgedSnapshot;
  const [busy, setBusy] = useState(false);
  // Never remembered between activations: every activation is its own decision.
  useEffect(() => { setAcknowledgedSnapshot(null); }, [snapshotKey]);
  const activation = useActivation(useCallback((outcome: ActivationOutcome) => {
    setAcknowledgedSnapshot(null);
    onSettled(outcome);
    onClose();
  }, [onSettled, onClose]));

  const activateNow = async () => {
    if (!deployment || !acknowledged || busy) return;
    setBusy(true);
    try { await activation.start(deployment); } finally { setBusy(false); }
  };
  const close = () => { setAcknowledgedSnapshot(null); onClose(); };

  return (
    <>
      <Modal
        open={deployment !== null && !activation.confirming}
        onClose={close}
        title="Activate deployment"
        footer={
          <>
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" onClick={() => void activateNow()} disabled={busy || !acknowledged}>
              {busy ? "Activating…" : "Activate"}
            </Button>
          </>
        }
      >
        {deployment && (
          <div className="space-y-3">
            <p className="rounded-md border border-down/40 bg-down/10 px-3 py-2 text-xs text-down">
              Activation starts this deployment immediately. Live delivery can place real orders;
              confirm the exact mode and size below.
            </p>
            {runnerOff(runner) && (
              <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn" data-runner-off>
                The strategy runner is off on this install, so this automation is saved as active
                but nothing evaluates it until the runner is turned on.
              </p>
            )}
            <label className="flex items-start gap-2 text-xs text-ink"
              data-help="Required each time. An automation that sends real orders also asks for your authenticator code next.">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledgedSnapshot(e.target.checked ? snapshotKey : null)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-warn"
              />
              <span>{activationAcknowledgement(deployment)}</span>
            </label>
          </div>
        )}
      </Modal>
      {activation.dialog}
    </>
  );
}
