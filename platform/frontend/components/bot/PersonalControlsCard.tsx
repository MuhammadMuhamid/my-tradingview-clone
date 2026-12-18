"use client";
/**
 * OWNER17 ACCT-C — this account's own halt and entries pause.
 *
 * Every account has the same card. Its personal halt stops ITS bots' signals
 * and its manual BUYs at the Bot; its own SELL / Close / Partial and TP/SL
 * protection keep working. Its personal pause stops only its BUYs. The global
 * halt and pause are installation-wide, set by the operator, apply to every
 * account and override these; they are shown here read-only so the two are
 * never confused.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader, Field, Loading, Notice, TextInput } from "@/components/ui";
import { botControlApi, type BotAccountStatus } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { StepUpDialog } from "./StepUpDialog";
import { useBotCommands } from "./commandRunner";
import { OutcomeNotices } from "./OutcomeNotices";

export const PERSONAL_HALT_POLICY =
  "Your halt is the Bot halt for your own bots and trades only: your bots' signals are refused, your manual "
  + "BUYs are refused and TP/SL protection is NOT checked. Your own SELL, Close and Partial still work. "
  + "It does not touch anyone else's bots.";
export const PERSONAL_HALT_DELIVERIES =
  "It does not stop your automations' 3Commas deliveries, or a custom delivery to any webhook other than your own Bot.";
export const GLOBAL_HALT_NOTE =
  "The global halt and pause are set by the operator for the whole installation and apply to every account, "
  + "including yours, whatever your own switches say.";

type Dialog = { kind: "halt" | "entries"; on: boolean } | null;

export function PersonalControlsCard({ disabledReason }: { disabledReason?: string | null }) {
  const [status, setStatus] = useState<BotAccountStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    try { setStatus(await botControlApi.accountStatus()); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const commands = useBotCommands(() => { void load(); });

  const personal = status?.personal;
  const global = status?.global;
  const off = disabledReason ?? null;
  const reasonOk = reason.trim().length >= 3 && reason.trim().length <= 200;
  const open = (kind: "halt" | "entries", on: boolean) => { setReason(""); setDialog({ kind, on }); };

  return (
    <Card>
      <CardHeader title="Your trading" right={status ? <div className="flex flex-wrap gap-2">
        {personal?.halted
          ? <Button disabled={!!off} title={off ?? undefined} onClick={() => open("halt", false)}>Resume my trading…</Button>
          : <Button variant="danger" disabled={!!off} title={off ?? undefined} onClick={() => open("halt", true)}>Halt my trading…</Button>}
        {personal?.entriesPaused
          ? <Button disabled={!!off} title={off ?? undefined} onClick={() => open("entries", false)}>Resume my entries…</Button>
          : <Button disabled={!!off} title={off ?? undefined} onClick={() => open("entries", true)}>Pause my entries…</Button>}
      </div> : undefined} />
      <div className="space-y-3 px-4 py-3">
        <OutcomeNotices outcomes={commands.outcomes} onRecheck={commands.recheck} onDismiss={commands.dismiss} />
        {!status && !error && <Loading>Reading your trading status…</Loading>}
        {/* Quiet on purpose: the page around it already reports a Bot outage once. */}
        {error && <Notice tone="warn"><span title={error}>Your own halt and pause could not be read from the Bot. Reload to try again.</span></Notice>}
        {status && <>
          <p className="text-sm text-ink">{PERSONAL_HALT_POLICY}</p>
          <p className="text-xs text-ink-muted">{PERSONAL_HALT_DELIVERIES}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-md border border-border p-3" data-control="personal">
              <h3 className="text-sm font-semibold text-ink">Your halt <span className="font-normal text-ink-muted">· {personal?.halted ? "halted" : "not halted"}</span></h3>
              {personal?.halted && <p className="mt-1 text-xs text-ink-faint">Since {fmtDateTime(personal.haltedAt)}{personal.haltedReason ? ` · ${personal.haltedReason}` : ""}</p>}
              <h3 className="mt-2 text-sm font-semibold text-ink">Your new entries <span className="font-normal text-ink-muted">· {personal?.entriesPaused ? "paused" : "not paused"}</span></h3>
              {personal?.entriesPaused && <p className="mt-1 text-xs text-ink-faint">Since {fmtDateTime(personal.entriesPausedAt)}{personal.entriesPausedReason ? ` · ${personal.entriesPausedReason}` : ""}</p>}
              <p className="mt-2 text-xs text-ink-muted">{status.bots.active} active bot{status.bots.active === 1 ? "" : "s"} · {status.openTrades} open trade{status.openTrades === 1 ? "" : "s"} · {status.exchangeAccounts.testnet + status.exchangeAccounts.mainnet} exchange account{status.exchangeAccounts.testnet + status.exchangeAccounts.mainnet === 1 ? "" : "s"}</p>
            </div>
            <div className="rounded-md border border-border p-3" data-control="global">
              <h3 className="text-sm font-semibold text-ink">Global halt <span className="font-normal text-ink-muted">· {global?.halted ? "halted" : "not halted"}</span></h3>
              <h3 className="mt-1 text-sm font-semibold text-ink">Global new entries <span className="font-normal text-ink-muted">· {global?.entriesPaused ? "paused" : "not paused"}</span></h3>
              <p className="mt-1 text-xs text-ink-muted">{GLOBAL_HALT_NOTE}</p>
            </div>
          </div>
          {(global?.halted || global?.entriesPaused) && <Notice tone="warn" role="status">
            The operator has {global.halted ? "halted the whole installation" : "paused new entries for the whole installation"}; that applies to your account too.
          </Notice>}
          {status.dryRun && <Notice>The Bot is in dry run: nothing reaches an exchange.</Notice>}
        </>}
      </div>

      {dialog && <StepUpDialog open tier="grant" autoSubmit allowsPassword={dialog.on} danger={dialog.on}
        title={dialog.kind === "halt" ? (dialog.on ? "Halt my trading" : "Resume my trading") : (dialog.on ? "Pause my new entries" : "Resume my new entries")}
        confirmLabel={dialog.on ? (dialog.kind === "halt" ? "Halt" : "Pause") : "Resume"}
        canConfirm={!dialog.on || reasonOk} onCancel={() => setDialog(null)}
        intro={<p>{dialog.kind === "halt"
          ? (dialog.on ? `${PERSONAL_HALT_POLICY} ${PERSONAL_HALT_DELIVERIES}` : "Your bots act on signals again, TP/SL is checked again and your manual BUYs are accepted, unless the operator's global halt is on.")
          : (dialog.on ? "Stops your new BUYs only. Your exits, TP/SL, Close and Partial keep working." : "Your BUYs are accepted again, unless the operator's global pause is on.")}</p>}
        onConfirm={(credential) => {
          const d = dialog;
          return commands.run({
            intent: `account_${d.kind}:${d.on}:${reason.trim()}`,
            label: d.kind === "halt" ? (d.on ? "Halt my trading" : "Resume my trading") : (d.on ? "Pause my entries" : "Resume my entries"),
            send: (requestId) => d.kind === "halt"
              ? botControlApi.setAccountHalt(requestId, d.on, reason.trim(), credential)
              : botControlApi.setAccountEntries(requestId, d.on, reason.trim(), credential),
            describe: (result) => result.changed === false ? "It already was." : "Done.",
          });
        }}>
        {dialog.on && <Field label="Reason" help="3 to 200 characters.">
          <TextInput value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} className="w-full" />
        </Field>}
      </StepUpDialog>}
    </Card>
  );
}
