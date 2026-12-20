"use client";
/**
 * Every Bot fact under its own name (contract §7, U1).
 *
 * There is deliberately no overall badge. "Connected" used to stand in for
 * "ready", and a Bot can be connected and halted, connected and simulated,
 * connected with its daily-loss latch set, reachable on one path and refused
 * on the other. Each line here is one fact, and a fact that could not be read
 * says "Unknown", never "off" or "none".
 */
import type { BotControlPanel } from "@/lib/api";
import { countedLoss, haltLabel, routingLabel, signedLabel, signedUsdt, webhookLabel } from "./botCopy";

type Tone = "ink" | "warn" | "down";
const TONE: Record<Tone, string> = { ink: "text-ink", warn: "text-warn", down: "text-down" };

function Item({ label, value, tone = "ink", detail, help }: {
  label: string; value: string; tone?: Tone; detail?: string;
  /** What this fact means, for a reader who has never seen the Bot (data-help). */
  help?: string;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-muted" data-help={help}>{label}</dt>
      <dd className={`text-sm font-medium ${TONE[tone]}`}>{value}</dd>
      {detail && <dd className="text-xs text-ink-faint">{detail}</dd>}
    </div>
  );
}

const usd = (n: number) => `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })} USDT`;
const UNKNOWN = "Unknown (status not read)";

/*
 * R20-09: the Shariah floor line names its SCOPE. /bot reads the Bot's floor
 * for the signed-in account (C0 named for the account); Operations reads the
 * installation-wide floor. Neither is the account's Shariah Mode itself, and
 * an account the Bot has not yet been told about is enforced (fail closed),
 * so "Enforced" here beside "Mode OFF" on the Shariah page is not a
 * contradiction. Wording only: no enforcement is changed.
 */
const FLOOR_SCOPE = {
  account: "The Bot's floor for this account's own bots and orders. Until the Bot has been told this "
    + "account's Shariah Mode it enforces (fail closed), so it can read Enforced while the Shariah page "
    + "shows Mode OFF; saving the Mode there updates it. It never lowers the installation-wide floor.",
  installation: "Installation-wide floor: covers Bot orders that carry no account's decision (direct webhooks, "
    + "unassigned automations) and follows the installation owner's Shariah Mode. Each account's own Mode is "
    + "on its Shariah page and may differ.",
} as const;

export function BotStatusStrip({ panel, floorScope = "installation", accountMode }: {
  panel: BotControlPanel;
  /** Which Bot floor `panel` was read for: the signed-in account's (/bot) or the installation's (Operations). */
  floorScope?: keyof typeof FLOOR_SCOPE;
  /**
   * R23 D3: the account's own Shariah Mode, read from the Platform (`GET /api/shariah/mode`) beside the
   * Bot's floor, so the two scopes are each stated from their own authoritative read. Undefined = not read.
   */
  accountMode?: "enforce" | "off" | null;
}) {
  const facts = panel.facts;
  const signedTone: Tone = panel.signed.state === "CONNECTED" ? "ink"
    : panel.signed.state === "NOT_CONFIGURED" ? "warn" : "down";
  const halt = haltLabel(panel);
  const risk = facts?.risk;
  return (
    <dl aria-label="Bot status" className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      <Item label="Link to the Bot" value={panel.channel.configured ? "Set up" : "Not set up"}
        tone={panel.channel.configured ? "ink" : "warn"}
        help="Whether this Platform has been given the Bot's address and control key, so it can read the Bot's state and send it commands."
        detail={panel.channel.configured ? undefined : "The Bot URL and control key are not configured on this Platform."} />
      <Item label="Signed connection" value={signedLabel(panel.signed.state, panel.signed.cause)} tone={signedTone}
        help="Whether the Bot answered this Platform's last signed request. Every command to the Bot travels this way." />
      <Item label="Webhook signals" value={webhookLabel(panel.webhook)}
        tone={panel.webhook.state === "UNAVAILABLE" ? "down" : "ink"}
        detail="Used only by automations that deliver to a custom bot webhook, with their own secret."
        help="A second, separate route into the Bot: an automation set to a custom bot webhook signs its buy and sell signals with that automation's secret." />
      <Item label="Execution" value={facts ? (facts.dryRun ? "Dry run (simulated)" : "Live orders") : UNKNOWN}
        tone={facts ? "ink" : "warn"}
        detail={facts?.dryRun
          ? "The Bot simulates every order; nothing reaches an exchange. This is the Bot's own switch, separate from Paper automations, which the Platform simulates."
          : undefined}
        help="Dry run: the Bot accepts orders and simulates them. Live orders: the Bot sends them to the accounts under Exchange routing." />
      <Item label="Bot halt" value={halt ?? UNKNOWN} tone={!facts ? "warn" : facts.halt.halted ? "down" : "ink"}
        detail={facts?.halt.halted && facts.halt.haltedReason ? `Reason: ${facts.halt.haltedReason}` : undefined} />
      <Item label="Exchange routing" value={facts ? routingLabel(facts.exchange.routing) : UNKNOWN}
        tone={!facts ? "warn" : facts.exchange.routing === "MIXED" ? "warn" : "ink"}
        detail={facts ? `${facts.exchange.accounts.testnet} testnet · ${facts.exchange.accounts.mainnet} mainnet account(s)` : undefined} />
      <Item label="Risk limits"
        value={risk
          ? `Exposure incl. pending entries ${usd(risk.snapshot.openExposureQuote)} / ${risk.limits.maxTotalExposureQuote === null ? "no limit" : usd(risk.limits.maxTotalExposureQuote)}`
          : UNKNOWN}
        tone={!risk ? "warn" : risk.latched ? "down" : "ink"}
        detail={risk
          ? `Open trades incl. pending entries ${risk.snapshot.openTrades} / ${risk.limits.maxConcurrentTrades ?? "no limit"} · Daily loss `
            + `${usd(countedLoss(risk.snapshot.realisedPnlInWindow))} of `
            + `${risk.limits.maxDailyLossQuote === null ? "no limit (off)" : usd(risk.limits.maxDailyLossQuote)} over `
            + `${risk.limits.dailyLossWindowHours}h (realised P&L ${signedUsdt(risk.snapshot.realisedPnlInWindow)})`
            + `${risk.latched ? " · latched" : ""}`
          : undefined} />
      <Item label="Shariah floor"
        value={!facts ? UNKNOWN : `${facts.shariahFloor.mode === "enforce"
          ? `Enforced${facts.shariahFloor.policyVersion ? ` (policy ${facts.shariahFloor.policyVersion})` : ""}` : "Off"}${
          floorScope === "account" ? " · for your account" : " · installation-wide"}`}
        tone={facts ? "ink" : "warn"} detail={facts ? `${floorScope === "account" && accountMode !== undefined
          ? `Your Shariah Mode (Platform): ${accountMode === "enforce" ? "ON" : accountMode === "off" ? "OFF" : "could not be read"}. ` : ""}${FLOOR_SCOPE[floorScope]}` : undefined}
        help="The Execution Bot's own Shariah check on orders it receives, kept by the Bot separately from the Platform's Shariah Mode." />
      <Item label="TP/SL protection"
        value={!facts ? UNKNOWN : facts.halt.halted ? "NOT being checked (Bot halted)" : `Checked every ${facts.protection.intervalSec}s`}
        tone={!facts ? "warn" : facts.halt.halted ? "down" : "ink"}
        detail={facts ? (facts.protection.exchangeResting
          ? "Resting orders on the exchange."
          : "Checked by the Bot while it runs; nothing rests on the exchange, so nothing is checked while the Bot is down.")
          : undefined} />
      <Item label="Manual trading"
        value={!facts ? UNKNOWN : facts.manual.enabled ? "On" : "Off"} tone={facts ? "ink" : "warn"}
        detail={facts ? `Real-money (mainnet) manual orders ${facts.manual.mainnetEnabled ? "on" : "off"}` : undefined}
        help="Whether orders you place yourself from the chart's Trade panel are accepted by the Bot." />
    </dl>
  );
}
