"use client";

/*
 * R26 M-1 (owner decision 2026-12-21): a third-party automation receiver (a
 * 3Commas bot, or a custom webhook that is not this installation's Execution
 * Bot) is not trusted with a Shariah decision. Under Shariah Mode its BUYs are
 * refused until the owning account attests — for this exact pair and receiver
 * — that it trades Spot only, no leverage, never short. This shows the state
 * the server reports and makes or revokes the attestation (step-up when asked).
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui";
import { StepUpDialog } from "@/components/bot/StepUpDialog";
import type { DialogResult } from "@/components/bot/commandRunner";
import { isStepUpRefusal } from "@/components/DeploymentStatus";
import { automationApi, type ApiError, type BotCredential, type ShariahAttestationState } from "@/lib/api";
import { shortReason } from "@/lib/errorCopy";

export function ShariahAttestation({ deploymentId, revision }: { deploymentId: string; revision: string }) {
  const [state, setState] = useState<ShariahAttestationState | null>(null);
  const [stepUp, setStepUp] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => automationApi.shariahAttestation(deploymentId)
    .then((s) => { setState(s); setErr(null); })
    .catch(() => setState(null)), [deploymentId]);
  useEffect(() => { void load(); }, [load, revision]);

  if (!state || !state.required) return null;

  const attest = async (credential?: BotCredential): Promise<DialogResult> => {
    setBusy(true);
    try {
      await automationApi.attest(deploymentId, state.statementVersion, credential);
      setStepUp(null);
      await load();
      return { close: true };
    } catch (e) {
      if (isStepUpRefusal(e)) {
        if (!credential) { setStepUp(e); return { close: true }; } // not from the dialog: open it
        return { close: false, error: e.detail, ...(e.method ? { method: e.method } : {}) };
      }
      setStepUp(null);
      setErr((e as Error).message);
      return { close: true };
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-md border border-border bg-surface-2/60 px-3 py-2 text-xs text-ink-muted" data-shariah-attestation>
      <p className="font-medium text-ink">
        Shariah Mode: {state.current ? "receiver attested" : "receiver not attested — BUYs are refused while Mode is on"}
      </p>
      {!state.current && state.staleBecause && state.attestation && (
        <p className="mt-1">The earlier attestation no longer applies: {state.staleBecause}.</p>
      )}
      <p className="mt-1">{state.statement}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {!state.current && (
          <Button onClick={() => void attest()} disabled={busy}>I confirm this for this pair and receiver</Button>
        )}
        {state.current && (
          <Button onClick={() => { setBusy(true); void automationApi.revokeAttestation(deploymentId)
            .then(load).catch((e) => setErr((e as Error).message)).finally(() => setBusy(false)); }} disabled={busy}>
            Revoke attestation
          </Button>
        )}
      </div>
      {err && <p className="mt-1 text-down" title={err}>Not changed. {shortReason(err)}</p>}
      <StepUpDialog open={stepUp !== null} title="Confirm: attest this receiver" confirmLabel="Confirm" tier="grant"
        autoSubmit initialMethod={stepUp?.method ?? null}
        onCancel={() => setStepUp(null)} onConfirm={(credential) => attest(credential)}
        intro={<p>This lets Shariah-screened BUYs go to a receiver Trading Scene cannot verify. Confirm it is you.</p>} />
    </div>
  );
}
