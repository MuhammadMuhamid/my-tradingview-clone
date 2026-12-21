"use client";

/*
 * R26 M-4 (owner decision 2026-12-21): this account's opt-in strict
 * compliance. With it on, a settled decision older than the hard expiry, with
 * no date, or conflicting with another of the account's decisions for the same
 * verified asset counts as REVIEW for new BUYs. Nothing is demoted or
 * rewritten; the server asks first when ELIGIBLE decisions would lapse, and
 * this shows that question rather than answering it.
 */
import { useState } from "react";
import { Button, Notice, Select } from "@/components/ui";
import { ShariahLapseConfirmation, shariahApi, type ShariahCompliancePolicy } from "@/lib/shariah";

export function StrictCompliance({ policy, held, canManage, onDone, onError }: {
  policy: ShariahCompliancePolicy;
  held: number;
  canManage: boolean;
  onDone: (message: string) => Promise<void> | void;
  onError: (headline: string, error: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ next: ShariahCompliancePolicy; wouldLapse: number; message: string } | null>(null);
  const value = policy.strict ? policy.hardExpiryDays ?? 0 : 0;

  const save = async (next: ShariahCompliancePolicy, confirm = false) => {
    setBusy(true);
    try {
      await shariahApi.setCompliancePolicy(next, confirm);
      setPending(null);
      await onDone(next.strict
        ? `Strict compliance is on: decisions older than ${next.hardExpiryDays} days, undated or conflicting count as `
          + "REVIEW for new BUYs. No decision was changed; re-screen to clear them."
        : "Strict compliance is off. Decision age is advisory again.");
    } catch (e) {
      if (e instanceof ShariahLapseConfirmation) setPending({ next, wouldLapse: e.wouldLapse, message: e.message });
      else onError("Strict compliance was not changed.", e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-b border-border px-4 py-2 text-xs text-ink-muted" data-strict-compliance>
      <div className="flex flex-wrap items-center gap-2">
        <span>Strict compliance: treat a decision as REVIEW for new BUYs after</span>
        {!canManage && <span className="text-ink">{policy.strict ? `${policy.hardExpiryDays} days` : "off"}</span>}
        {canManage && (
          <Select aria-label="Hard expiry after which a settled decision counts as REVIEW for new BUYs"
            disabled={busy} value={value}
            onChange={(e) => {
              const days = Number(e.target.value);
              void save(days === 0 ? { strict: false, hardExpiryDays: null } : { strict: true, hardExpiryDays: days });
            }}>
            <option value={0}>off (advisory only)</option>
            <option value={180}>180 days</option>
            <option value={365}>365 days</option>
            <option value={730}>730 days</option>
          </Select>
        )}
        <span className="text-ink-faint">
          Also holds undated decisions and ones that conflict with your other decision for the same asset. Selling is
          never affected; it is your freshness rule, not a religious ruling.
        </span>
      </div>
      {policy.strict && held > 0 && (
        <p className="mt-1 text-ink" data-strict-held>
          {held} decision{held === 1 ? " is" : "s are"} held as REVIEW for new BUYs by this rule. Their published
          classification, methodology and citations are unchanged.
        </p>
      )}
      {pending && (
        <div className="mt-2">
          <Notice tone="warn" role="alert">
            <span className="block">{pending.message}</span>
            <span className="mt-2 flex flex-wrap gap-2">
              <Button variant="primary" disabled={busy} onClick={() => void save(pending.next, true)}>
                Apply — {pending.wouldLapse} would count as REVIEW
              </Button>
              <Button disabled={busy} onClick={() => setPending(null)}>Cancel</Button>
            </span>
          </Notice>
        </div>
      )}
    </div>
  );
}
