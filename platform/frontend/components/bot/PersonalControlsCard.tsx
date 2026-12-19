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
 *
 * OWNER17 ACCT-E: the account's personal risk limits sit here too. They gate
 * only its own new entries against its own trades; reaching its daily-loss
 * limit switches on its own halt (never the global one). The installation's
 * emergency limits, set by the operator, still count every account together.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader, Field, Loading, Notice, TextInput } from "@/components/ui";
import { botControlApi, type BotAccountLimits, type BotAccountStatus } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { StepUpDialog } from "./StepUpDialog";
import { useBotCommands } from "./commandRunner";
import { OutcomeNotices } from "./OutcomeNotices";

export const PERSONAL_HALT_POLICY =
  "Your halt is the Bot halt for your own bots and trades only: your bots' signals are refused, your manual "
  + "BUYs are refused and TP/SL protection is NOT checked. Your own SELL, Close and Partial still work. "
  + "It does not touch anyone else's bots.";
export const PERSONAL_HALT_DELIVERIES =
  "It does not stop your automations' 3Commas deliveries, or a custom delivery to any webhook other than your own Bot. "
  + "Of the halts, only the operator's Platform halt stops those; to stop your own, pause or stop that automation.";
export const GLOBAL_HALT_NOTE =
  "The global halt and pause are set by the operator for the whole installation and apply to every account, "
  + "including yours, whatever your own switches say.";
/** OWNER17 ACCT-E: exactly what each switch stops, so none is read as more than it enforces. */
export const PERSONAL_LIMITS_NOTE =
  "Your limits count only your own trades and gate only your own new BUYs; exits are never capped. When your "
  + "daily loss reaches your limit, your own halt switches on (as above) and stays on until you resume it, which "
  + "is refused while the loss is still at your limit. Like your halt, it does not stop 3Commas or other-webhook "
  + "deliveries. Empty means the installation's value.";
export const INSTALLATION_LIMITS_NOTE =
  "The operator's emergency limits count every account's trades together; reaching the installation's daily-loss "
  + "limit halts the Bot for everyone. The Bot's global halt does not stop 3Commas deliveries either; of the halts, "
  + "only the operator's Platform halt stops every automation's signals, 3Commas included.";

type Dialog = { kind: "halt" | "entries"; on: boolean } | { kind: "limits"; on: true } | null;
type LimitKey = keyof BotAccountLimits;
const LIMIT_FIELDS: [LimitKey, string, string, boolean][] = [
  ["maxTotalExposureQuote", "Max total exposure", "USDT", false],
  ["maxConcurrentTrades", "Max open trades", "count", true],
  ["maxDailyLossQuote", "Daily-loss limit", "USDT", false],
];
const usd = (n: number) => `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

/** The changed personal limits, or the first problem. Empty = the installation's value (null). */
export function personalLimitsPatch(own: BotAccountLimits, draft: Record<LimitKey, string>):
  { patch: Partial<BotAccountLimits> } | { error: string } {
  const patch: Partial<BotAccountLimits> = {};
  for (const [key, label, , integer] of LIMIT_FIELDS) {
    const raw = draft[key].trim();
    const value = raw === "" ? null : Number(raw);
    if (value !== null && (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value)))) {
      return { error: `${label} must be ${integer ? "a whole number" : "a number"} above 0, or empty for the installation's value.` };
    }
    if (value !== own[key]) patch[key] = value;
  }
  return { patch };
}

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
  const [draft, setDraft] = useState<Record<LimitKey, string> | null>(null);
  const risk = status?.risk;
  const checked = risk && draft ? personalLimitsPatch(risk.limits.own, draft) : null;
  const limitsPatch = checked && "patch" in checked ? checked.patch : null;
  const openLimits = () => {
    if (!risk) return;
    setDraft(Object.fromEntries(LIMIT_FIELDS.map(([k]) => [k, risk.limits.own[k] === null ? "" : String(risk.limits.own[k])])) as Record<LimitKey, string>);
    setDialog({ kind: "limits", on: true });
  };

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
          {risk && <div className="rounded-md border border-border p-3" data-control="personal-limits">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">Your risk limits{risk.latched ? <span className="font-normal text-down"> · daily-loss limit reached: your halt is on</span> : null}</h3>
              <Button disabled={!!off} title={off ?? undefined} onClick={openLimits}>Edit my limits…</Button>
            </div>
            <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
              {LIMIT_FIELDS.map(([key, label, unit]) => {
                const value = risk.limits.effective[key];
                const used = key === "maxTotalExposureQuote" ? risk.snapshot.openExposureQuote
                  : key === "maxConcurrentTrades" ? risk.snapshot.openTrades : Math.max(0, -risk.snapshot.realisedPnlInWindow);
                return <div key={key}><dt className="text-ink-muted">{label}{key === "maxDailyLossQuote" ? ` (rolling ${risk.limits.dailyLossWindowHours} h)` : ""}</dt>
                  <dd className="tabular text-ink">{usd(used)} of {value === null ? "no limit" : `${usd(value)}${unit === "USDT" ? " USDT" : ""}`}
                    <span className="text-ink-faint">{risk.limits.own[key] === null ? " · installation value" : " · yours"}</span></dd></div>;
              })}
            </dl>
            {/* R20-06: the full rules sit one click away; the limits dialog states them again before any change. */}
            <details className="mt-2 text-xs">
              <summary className="cursor-pointer text-ink-muted hover:text-ink">How your limits and the installation&apos;s limits work</summary>
              <p className="mt-1 text-ink-muted">{PERSONAL_LIMITS_NOTE}</p>
              <p className="mt-1 text-ink-faint">{INSTALLATION_LIMITS_NOTE}</p>
            </details>
          </div>}
          {(global?.halted || global?.entriesPaused) && <Notice tone="warn" role="status">
            The operator has {global.halted ? "halted the whole installation" : "paused new entries for the whole installation"}; that applies to your account too.
            {global.halted ? " TP/SL protection is NOT being checked while the Bot is halted." : " Exits and TP/SL protection keep working."}
          </Notice>}
          {status.dryRun && <Notice>The Bot is in dry run: nothing reaches an exchange.</Notice>}
        </>}
      </div>

      {dialog?.kind === "limits" && risk && <StepUpDialog open tier="fresh" autoSubmit title="Change my risk limits"
        confirmLabel="Save my limits" canConfirm={!!limitsPatch && Object.keys(limitsPatch).length > 0}
        onCancel={() => { setDialog(null); setDraft(null); }}
        intro={<p>{PERSONAL_LIMITS_NOTE}</p>}
        onConfirm={(credential) => {
          const patch = limitsPatch ?? {};
          return commands.run({
            intent: `account_risk_limits:${JSON.stringify(patch)}`, label: "My risk limits",
            send: (requestId) => botControlApi.setAccountRiskLimits(requestId, patch, credential),
            describe: () => "Your limits are saved.",
          });
        }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {LIMIT_FIELDS.map(([key, label, unit, integer]) => {
            const cap = risk.limits.installation[key];
            return <Field key={key} label={`${label} (${unit})`} help={cap === null ? "Empty: no limit of your own." : `Installation: ${usd(cap)}. Yours can be lower.`}>
              <TextInput type="number" inputMode="decimal" min={0} step={integer ? 1 : "any"} className="w-40 tabular"
                value={draft?.[key] ?? ""} onChange={(e) => setDraft((d) => d && { ...d, [key]: e.target.value })} />
            </Field>;
          })}
        </div>
        {checked && "error" in checked && <Notice tone="error">{checked.error}</Notice>}
      </StepUpDialog>}

      {dialog && dialog.kind !== "limits" && <StepUpDialog open tier="grant" autoSubmit allowsPassword={dialog.on} danger={dialog.on}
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
