"use client";
/**
 * OWNER17 ACCT-C — this account's own halt and entries pause.
 *
 * Every account has the same card. Its personal halt stops ITS bots' signals
 * and its manual BUYs at the Bot and holds its TP/SL (as the global halt
 * does); its own SELL / Close / Partial keep working. Its personal pause stops
 * only its BUYs. The global halt and pause are installation-wide, set by the
 * operator, apply to every account and override these; they are shown here
 * read-only so the two are never confused.
 *
 * R21 item 8: the same two switches also cover this account's OWN automations'
 * 3Commas / custom-webhook deliveries (the Platform half): Halt sends nothing
 * for them, Pause holds their entries and still sends their exits. The two
 * halves are answered and shown separately; neither is inferred from the other.
 *
 * OWNER17 ACCT-E: the account's personal risk limits sit here too. They gate
 * only its own new entries against its own trades; reaching its daily-loss
 * limit switches on its own halt (never the global one). The installation's
 * emergency limits, set by the operator, still count every account together.
 */
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Button, Card, CardHeader, Chip, Disclosure, Field, Loading, Notice, TextInput } from "@/components/ui";
import { botControlApi, type AccountDeliveriesHalf, type BotAccountLimits, type BotAccountStatus } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { StepUpDialog } from "./StepUpDialog";
import { useBotCommands } from "./commandRunner";
import { OutcomeNotices } from "./OutcomeNotices";

/** What the button does (each half's actual state is shown separately below — review LOW-3). */
export const PERSONAL_HALT_POLICY =
  "Stops all automation for your account only. At the Bot: your bots' signals and your manual BUYs are refused "
  + "and TP/SL protection is NOT checked; your own SELL, Close and Partial still work. On Trading Scene: your "
  + "3Commas, custom-webhook, and paper or off automations send or simulate nothing, neither entries nor exits. "
  + "Nobody else's bots or automations are touched.";
/** R21 item 8: what Trading Scene cannot do at an external provider, stated at the control. */
export const PERSONAL_HALT_DELIVERIES =
  "Trading Scene cannot close or change a position held at 3Commas or behind your own webhook: halting closes "
  + "nothing there, and any take-profit or stop-loss set at that provider keeps running under its control. While "
  + "you are halted your automations' exit signals are not sent either, so close those positions at the provider "
  + "if you need to. Reaching your daily-loss limit halts your Bot trading only, not these deliveries: Trading "
  + "Scene does not see the results of trades placed at those providers.";
export const PERSONAL_PAUSE_POLICY =
  "Stops your new entries only: your BUYs at the Bot and your automations' entry signals (3Commas, custom-webhook, "
  + "paper and off). Exits keep working everywhere: your automations' exit signals are still sent, and TP/SL, Close "
  + "and Partial keep working at the Bot.";
/** Review LOW-3: said whenever the two halves disagree, so no sentence above reads as the current state. */
export const SPLIT_STATE_NOTE =
  "Your two halves differ right now. A daily-loss latch or a halt set on the Bot's own server holds the Bot only, "
  + "and a Bot that could not be reached was not changed. Use the buttons to bring both halves to the same state.";
export const GLOBAL_HALT_NOTE =
  "The global halt and pause are set by the operator for the whole installation and apply to every account, "
  + "including yours, whatever your own switches say.";
/** OWNER17 ACCT-E: exactly what each switch stops, so none is read as more than it enforces. */
export const PERSONAL_LIMITS_NOTE =
  "Your limits count only your own trades and gate only your own new BUYs; exits are never capped. When your "
  + "daily loss reaches your limit, your own halt switches on (as above) and stays on until you resume it, which "
  + "is refused while the loss is still at your limit. That latch holds your Bot trading only; it does not stop your "
  + "3Commas or custom-webhook deliveries. Empty means the installation's value.";
export const INSTALLATION_LIMITS_NOTE =
  "The operator's emergency limits cover the whole installation. Exposure and open trades count every account "
  + "together. The daily-loss limit counts the accounts still trading together (an account already held by its own "
  + "daily-loss limit is not counted again); reaching it halts the Bot for everyone. Your own loss reaching your own "
  + "limit halts only you, even when it is the same number. The Bot's global halt does not stop 3Commas deliveries; "
  + "of the operator's halts, only the Platform halt stops every account's automation deliveries.";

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

/** The Platform half's answer, in words: what it did to this account's own deliveries. */
export function deliveriesNote(kind: "halt" | "entries", on: boolean, half: AccountDeliveriesHalf): string {
  const state = kind === "halt"
    ? (on ? "halted (nothing is sent; nothing is closed at the provider)" : "resumed")
    : (on ? "new entries paused (exits are still sent)" : "new entries resumed");
  return `Your automations' deliveries (3Commas, webhook, paper): ${state}${half.changed ? "" : " (it already was)"}.`;
}

export function PersonalControlsCard({ disabledReason, dryRunChip = true }: {
  disabledReason?: string | null;
  /** R25 review F12: off on the Bot page, whose Summary already states dry run beside the page title's facts. */
  dryRunChip?: boolean;
}) {
  const [status, setStatus] = useState<BotAccountStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Review MEDIUM-1: the Platform half is read even when the Bot's read fails. */
  const [deliveries, setDeliveries] = useState<BotAccountStatus["automationDeliveries"] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [reason, setReason] = useState("");
  /** R21 item 8: the last command's Platform half (deliveries), shown beside the Bot half's outcome. */
  const [deliveryNote, setDeliveryNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    const read = await botControlApi.accountStatusWithDeliveries();
    setStatus(read.status);
    setError(read.botError);
    setDeliveries(read.deliveries);
    setLoaded(true);
  }, []);
  useEffect(() => { void load(); }, [load]);
  const commands = useBotCommands(() => { void load(); });

  const personal = status?.personal;
  const global = status?.global;
  // Each half is shown from its own state; a button offers whatever either half still needs.
  const anyHalted = personal?.halted === true || deliveries?.halted === true;
  const anyRunning = personal?.halted !== true || deliveries?.halted !== true;
  const anyPaused = personal?.entriesPaused === true || deliveries?.entriesPaused === true;
  const anyEntering = personal?.entriesPaused !== true || deliveries?.entriesPaused !== true;
  const deliveriesWord = !deliveries ? "unknown" : deliveries.halted ? "halted: nothing is sent"
    : deliveries.entriesPaused ? "new entries paused: exits still sent" : "sending";
  // Review LOW-3: the halves' actual states, compared only where both are known.
  const split = !!personal && !!deliveries
    && (personal.halted !== deliveries.halted || personal.entriesPaused !== deliveries.entriesPaused);
  const botWord = (on: boolean | undefined, yes: string, no: string) => !status ? "Bot unavailable" : on ? yes : no;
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
      {/* R24 F: dry run is the card's state, read first beside its title — not a line under the limits. */}
      <CardHeader title="Your trading" right={dryRunChip && status?.dryRun
        ? <Chip tone="warn" title="The Bot is in dry run: nothing reaches an exchange.">Dry run · nothing reaches an exchange</Chip>
        : undefined} />
      <div className="space-y-4 px-4 py-4">
        {deliveryNote && <Notice tone="success" role="status">{deliveryNote}</Notice>}
        <OutcomeNotices outcomes={commands.outcomes} onRecheck={commands.recheck} onDismiss={commands.dismiss} />
        {!loaded && <Loading>Reading your trading status…</Loading>}
        {/* Quiet on purpose: the page around it already reports a Bot outage once. */}
        {error && <Notice tone="warn"><span title={error}>Your own halt and pause could not be read from the Bot.{deliveries ? " Your automations' deliveries below are read from Trading Scene and can still be halted, paused or resumed." : " Reload to try again."}</span></Notice>}
        {split && <Notice tone="warn" role="status">{SPLIT_STATE_NOTE}</Notice>}
        {(status || deliveries) && <>
          {/*
            R22-05: the account's actual state first, then each switch beside exactly what it does.
            R25: one control panel divided by hairlines — the state as a row of named facts, the two
            switches side by side with their full effect (verbatim, never folded), then the limits as
            used-of-limit meters. R24 drew five outlined boxes inside an outlined box.
          */}
          <div className="grid grid-cols-1 gap-x-8 gap-y-4 lg:grid-cols-2">
            <div data-control="personal">
              <h3 className="text-[12.5px] font-medium text-ink-muted">Your account</h3>
              <dl className="mt-1.5 divide-y divide-border text-[14px]">
                <StateRow label="Your Bot halt" value={botWord(personal?.halted, "halted", "not halted")} bad={personal?.halted === true}
                  since={personal?.halted ? `Since ${fmtDateTime(personal.haltedAt)}${personal.haltedReason ? ` · ${personal.haltedReason}` : ""}` : null} />
                <StateRow label="Your new entries at the Bot" value={botWord(personal?.entriesPaused, "paused", "not paused")} warn={personal?.entriesPaused === true}
                  since={personal?.entriesPaused ? `Since ${fmtDateTime(personal.entriesPausedAt)}${personal.entriesPausedReason ? ` · ${personal.entriesPausedReason}` : ""}` : null} />
                <StateRow data-control="deliveries" label={<>Your automations&apos; deliveries (3Commas, webhook, paper)</>} value={deliveriesWord}
                  bad={deliveries?.halted === true} warn={deliveries?.entriesPaused === true}
                  since={deliveries && (deliveries.halted || deliveries.entriesPaused) ? `Since ${fmtDateTime(deliveries.halted ? deliveries.haltedAt : deliveries.entriesPausedAt)}${(deliveries.halted ? deliveries.haltedReason : deliveries.entriesPausedReason) ? ` · ${deliveries.halted ? deliveries.haltedReason : deliveries.entriesPausedReason}` : ""}` : null} />
              </dl>
              {status && <p className="mt-2 text-[13px] text-ink-muted">{status.bots.active} active bot{status.bots.active === 1 ? "" : "s"} · {status.openTrades} open trade{status.openTrades === 1 ? "" : "s"} · {status.exchangeAccounts.testnet + status.exchangeAccounts.mainnet} exchange account{status.exchangeAccounts.testnet + status.exchangeAccounts.mainnet === 1 ? "" : "s"}</p>}
            </div>
            {status && <div data-control="global">
              <h3 className="text-[12.5px] font-medium text-ink-muted">Whole installation (operator)</h3>
              <dl className="mt-1.5 divide-y divide-border text-[14px]">
                <StateRow label="Bot halt — every account" value={global?.halted ? "halted" : "not halted"} bad={global?.halted === true} />
                <StateRow label="Bot new entries — every account" value={global?.entriesPaused ? "paused" : "not paused"} warn={global?.entriesPaused === true} />
              </dl>
              <p className="mt-2 text-[13px] leading-snug text-ink-muted">{GLOBAL_HALT_NOTE}</p>
            </div>}
          </div>
          <div className="grid grid-cols-1 items-start gap-x-8 gap-y-4 border-t border-border pt-4 lg:grid-cols-2">
            <div data-switch="pause">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="mr-auto text-[15px] font-semibold text-ink">Pause new entries <span className="font-normal text-ink-muted">· exits continue</span></h3>
                {anyPaused && <Button disabled={!!off} title={off ?? undefined} onClick={() => open("entries", false)}>Resume my entries…</Button>}
                {anyEntering && <Button disabled={!!off} title={off ?? undefined} onClick={() => open("entries", true)}>Pause my new entries…</Button>}
              </div>
              <p className="mt-2 text-[13px] leading-[19px] text-ink-muted">{PERSONAL_PAUSE_POLICY}</p>
            </div>
            <div data-switch="halt" className="lg:border-l lg:border-border lg:pl-8">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="mr-auto text-[15px] font-semibold text-ink">Halt all automation <span className="font-normal text-ink-muted">· entries and exits</span></h3>
                {anyHalted && <Button disabled={!!off} title={off ?? undefined} onClick={() => open("halt", false)}>Resume my automation…</Button>}
                {anyRunning && <Button variant="danger" disabled={!!off} title={off ?? undefined} onClick={() => open("halt", true)}>Halt all my automation…</Button>}
              </div>
              {/* R25 review F12: the consequence in one line first; the full verbatim effect stays visible under it. */}
              <p className="mt-2 text-[13.5px] font-medium leading-[19px] text-ink" data-halt-lead>
                Nothing automated runs for you until you resume, exits included, and TP/SL is not checked at the Bot.
              </p>
              <p className="mt-1.5 text-[13px] leading-[19px] text-ink-muted">{PERSONAL_HALT_POLICY}</p>
              <p className="mt-1.5 text-[13px] leading-[19px] text-ink-muted">{PERSONAL_HALT_DELIVERIES}</p>
            </div>
          </div>
          {risk && <div className="border-t border-border pt-4" data-control="personal-limits">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[15px] font-semibold text-ink">Your risk limits{risk.latched ? <span className="font-normal text-down"> · daily-loss limit reached: your halt is on</span> : null}</h3>
              <Button disabled={!!off} title={off ?? undefined} onClick={openLimits}>Edit my limits…</Button>
            </div>
            <dl className="mt-3 grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-3">
              {LIMIT_FIELDS.map(([key, label, unit]) => {
                const value = risk.limits.effective[key];
                const used = key === "maxTotalExposureQuote" ? risk.snapshot.openExposureQuote
                  : key === "maxConcurrentTrades" ? risk.snapshot.openTrades : Math.max(0, -risk.snapshot.realisedPnlInWindow);
                // A meter only where there is a limit to measure against; "no limit" is said, not drawn as empty.
                const share = value !== null && value > 0 ? Math.min(1, used / value) : null;
                return <div key={key}><dt className="text-[13px] text-ink-muted">{label}{key === "maxDailyLossQuote" ? ` (rolling ${risk.limits.dailyLossWindowHours} h)` : ""}</dt>
                  {/* R25 review F12: "0 of no limit" read as a typo — with no limit the figure is what is used, with its unit. */}
                  <dd className="mt-0.5 text-[14px] tabular text-ink">{value === null
                    ? `${usd(used)}${unit === "USDT" ? " USDT" : key === "maxConcurrentTrades" ? " open" : ""} used · no limit`
                    : `${usd(used)} of ${usd(value)}${unit === "USDT" ? " USDT" : ""}`}
                    <span className="text-ink-faint">{risk.limits.own[key] === null ? " · installation value" : " · yours"}</span></dd>
                  {share !== null && <div aria-hidden="true" className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface-3">
                    <div className={`h-full rounded-full ${share >= 1 ? "bg-down" : share >= 0.8 ? "bg-warn" : "bg-ink-faint"}`} style={{ width: `${share * 100}%` }} />
                  </div>}</div>;
              })}
            </dl>
            {/* R20-06: the full rules sit one click away; the limits dialog states them again before any change. */}
            <Disclosure summary="How your limits and the installation's limits work" className="mt-3">
              <p className="text-ink-muted">{PERSONAL_LIMITS_NOTE}</p>
              <p className="text-ink-faint">{INSTALLATION_LIMITS_NOTE}</p>
            </Disclosure>
          </div>}
          {(global?.halted || global?.entriesPaused) && <Notice tone="warn" role="status">
            The operator has {global.halted ? "halted the whole installation" : "paused new entries for the whole installation"}; that applies to your account too.
            {global.halted ? " TP/SL protection is NOT being checked while the Bot is halted." : " Exits and TP/SL protection keep working."}
          </Notice>}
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
        title={dialog.kind === "halt" ? (dialog.on ? "Halt all my automation" : "Resume my automation") : (dialog.on ? "Pause my new entries" : "Resume my new entries")}
        confirmLabel={dialog.on ? (dialog.kind === "halt" ? "Halt" : "Pause") : "Resume"}
        canConfirm={!dialog.on || reasonOk} onCancel={() => setDialog(null)}
        intro={<p>{dialog.kind === "halt"
          ? (dialog.on ? `${PERSONAL_HALT_POLICY} ${PERSONAL_HALT_DELIVERIES}` : "Your bots act on signals again, TP/SL is checked again, your manual BUYs are accepted and your automations' signals (3Commas, webhook, paper) are sent again, unless the operator's global halt is on. Signals missed while halted are not sent afterwards.")
          : (dialog.on ? PERSONAL_PAUSE_POLICY : "Your BUYs and your automations' entry signals are accepted again, unless the operator's global pause is on.")}</p>}
        onConfirm={(credential) => {
          const d = dialog;
          return commands.run({
            intent: `account_${d.kind}:${d.on}:${reason.trim()}`,
            label: d.kind === "halt" ? (d.on ? "Halt all my automation — Bot" : "Resume my automation — Bot") : (d.on ? "Pause my new entries — Bot" : "Resume my entries — Bot"),
            send: async (requestId) => {
              const both = d.kind === "halt"
                ? await botControlApi.setAccountHalt(requestId, d.on, reason.trim(), credential)
                : await botControlApi.setAccountEntries(requestId, d.on, reason.trim(), credential);
              setDeliveryNote(both.platform ? deliveriesNote(d.kind, d.on, both.platform) : null);
              // The Platform half has happened whatever the Bot half says: show its state now.
              if (both.platform) void load();
              return both.answer;
            },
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

/** R25: one named state on the control panel — "Your Bot halt · not halted" — the state word tinted only when it is not the normal one. */
function StateRow({ label, value, bad, warn, since, ...rest }: {
  label: ReactNode; value: string; bad?: boolean; warn?: boolean; since?: string | null; "data-control"?: string;
}) {
  return (
    <div {...rest} className="relative flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-1.5">
      {/* The " · " is spoken (and read by the tests) as the panel used to print it: "Your Bot halt · not halted". */}
      <dt className="font-medium text-ink">{label}<span className="sr-only"> · </span></dt>
      <dd className={`tabular ${bad ? "font-medium text-down" : warn ? "font-medium text-warn" : "text-ink-muted"}`}>{value}</dd>
      {since && <dd className="basis-full text-[12.5px] text-ink-faint">{since}</dd>}
    </div>
  );
}
