"use client";
/**
 * The Bot: every account's own operating surface for the separately deployed
 * execution Bot (BOT_CONTROL_CONTRACT v1.2). OWNER17 ACCT-C: the bots, trades,
 * exchange accounts and notifications shown are the signed-in account's own;
 * the installation-wide controls (global halt, global entries pause, risk
 * limits) are the operator's and are read-only for everyone else.
 *
 * Every command goes browser → this Platform's route → a request signed for
 * this account → the Bot, with the credential re-entered each time (`StepUpDialog`). The
 * Bot keeps the exchange keys; nothing secret ever reaches this page.
 *
 * Three habits the page keeps:
 *   - each Bot fact is shown under its own name (`BotStatusStrip`), never as
 *     one "connected = ready" badge;
 *   - an outcome nobody knows is shown as unknown and checked, never as a
 *     success or a failure (`useBotCommands`);
 *   - the Platform halt and the Bot halt are two different switches, and the
 *     page says what each one blocks.
 */
import Link from "next/link";
import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button, Card, CardHeader, Checkbox, Empty, Field, Loading, Notice, PAGE_TAB, Select, TextInput,
} from "@/components/ui";
import {
  api, ApiError, botControlApi,
  type BotControlPanel, type BotRiskView, type BotSummary, type BotTradesPage, type BotViewBot, type BotViewTrade,
} from "@/lib/api";
import { useSession } from "@/lib/session";
import { shariahApi } from "@/lib/shariah";
import { signClass } from "@/lib/format";

import { BotStatusStrip } from "@/components/bot/BotStatusStrip";
import { PersonalControlsCard } from "@/components/bot/PersonalControlsCard";
import { TradeCards, TradesTable, dollars, money, type TradeActions, type TradeTab } from "@/components/bot/BotTrades";
import { RiskLimitsCard } from "@/components/bot/RiskLimitsCard";
import { StepUpDialog } from "@/components/bot/StepUpDialog";
import { useBotCommands } from "@/components/bot/commandRunner";
import {
  BOT_HALT_BLOCKS, HALT_SCOPE_TEXT, PLATFORM_HALT_BLOCKS, RECOVERY_NOTE, archiveIntro, routingLabel, tradePanelHref,
} from "@/components/bot/botCopy";
import { BotShell } from "@/components/bot/BotShell";
import { OutcomeNotices } from "@/components/bot/OutcomeNotices";
import { BotsCard } from "@/components/bot/BotsCard";
import { EntriesCard } from "@/components/bot/EntriesCard";
import { ExecutionNotificationsCard } from "@/components/bot/ExecutionNotificationsCard";
import { HistorySummary } from "@/components/bot/HistorySummary";
import { PartialCloseFields } from "@/components/bot/PartialCloseFields";
import { TwoFactorBanner } from "@/components/bot/TwoFactorBanner";
import { capability, capabilityNote, closeBlockReason, startSummary } from "@/components/bot/botLogic";
import { useVisiblePolling } from "@/components/bot/polling";

/** R22: zero P&L reads neutral, not as a gain. */
const pnlClass = (n: number | null | undefined) => (n === 0 ? "text-ink" : signClass(n));

const PAGE_SIZE = 50;

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The Platform's connection to the Bot being off is a setting, not an outage. */
const connectionIsOff = (error: unknown) =>
  error instanceof ApiError && error.status === 404 && /manual trading is disabled/i.test(error.message);

function Figure({ label, value, className = "text-ink" }: { label: string; value: string; className?: string }) {
  return (
    <div className="min-w-0 border-l border-border px-4 py-3 first:border-l-0">
      <div className="text-[12.5px] text-ink-muted">{label}</div>
      <div className={`mt-1 text-[18px] font-semibold leading-[24px] tabular ${className}`}>{value}</div>
    </div>
  );
}

function Pill({ children, tone }: { children: string; tone: "warn" | "down" | "neutral" }) {
  const skin = tone === "warn" ? "border-warn/30 bg-warn/10 text-warn"
    : tone === "down" ? "border-down/30 bg-down/10 text-down" : "border-border bg-surface-2 text-ink-muted";
  return <span className={`inline-flex h-6 items-center rounded-full border px-2.5 text-[12.5px] font-medium ${skin}`}>{children}</span>;
}

/**
 * R22-05: the operator sees the installation's status and switches in full. An ordinary account (read-only there)
 * gets them one click away behind a one-line state, opened by itself whenever something needs attention (a halt,
 * a latch, or a status that could not be read). The account's own view of the global halt/pause stays in "Your trading".
 */
/*
 * R22-05 folded the installation section for ordinary accounts. R23 D3 (owner: "explicit operator
 * expansion") folds it for the operator too: the status, halt explanations, installation pause and
 * emergency limits open on request — and by themselves on a Bot halt, Platform halt, installation
 * pause, daily-loss latch or an unreadable status. The operator's emergency Halt/Resume Bot switch
 * stays outside the fold, in the section's heading row, so it is always one click away.
 */
function InstallationScope({ operator, attention, summary, children }: {
  operator: boolean; attention: boolean; summary: string; children: ReactNode;
}) {
  // R23 G1: attention OPENS the section; it never closes it under the operator. Bound as `open={attention}`,
  // a resume (attention → false) or a poll snapped the section shut, hiding the outcome just acted on.
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => { if (attention && ref.current) ref.current.open = true; }, [attention]);
  return (
    <details ref={ref} data-installation-details className="group">
      <summary className="cursor-pointer text-sm text-ink-muted hover:text-ink">
        {operator ? "Installation status, halt scope, new-entry pause and emergency limits"
          : "Installation status, halts and emergency limits"} <span className="text-ink-faint">· {summary}</span>
      </summary>
      <div className="mt-3 space-y-4">{children}</div>
    </details>
  );
}

type Dialog =
  | { type: "halt" }
  | { type: "resume" }
  | { type: "bot"; bot: BotViewBot; target: "active" | "paused" }
  | { type: "close"; trade: BotViewTrade }
  | { type: "partial"; trade: BotViewTrade }
  | { type: "archive"; trade: BotViewTrade; archived: boolean };

/** What the trades list is showing; reloads (polling, after a command) keep it. */
interface TradesView { tab: TradeTab; botId: string; page: number; showArchived: boolean }

const num = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;

/** R20-06: where an old `/bot#bots` link now goes. */
export function legacyBotsTarget(hash: string): string | null {
  return hash === "#bots" ? "/bot/bots" : null;
}

/**
 * R20-06: the Execution Bot's two own views over ONE set of reads, commands
 * and confirmations. `overview` (/bot) is status, halts, personal controls,
 * entries, notifications, limits, figures and trades; `bots` (/bot/bots) is
 * the bots with their start/stop confirmations and their trades. "Bots" used
 * to be `/bot#bots`, an anchor on the overview that left Overview selected and
 * did nothing when the list had not loaded (owner, 2026-12-18); an old
 * `/bot#bots` link now lands on /bot/bots.
 */
export function BotView({ view: shown = "overview" }: { view?: "overview" | "bots" }) {
  const session = useSession();
  useEffect(() => {
    // An old bookmark or link: replaced, so Back does not bounce through it.
    const target = shown === "overview" ? legacyBotsTarget(window.location.hash) : null;
    if (target) window.location.replace(target);
  }, [shown]);
  const overview = shown === "overview";
  const [summary, setSummary] = useState<BotSummary | null>(null);
  const [bots, setBots] = useState<BotViewBot[] | null>(null);
  const [trades, setTrades] = useState<BotTradesPage | null>(null);
  const [panel, setPanel] = useState<BotControlPanel | null>(null);
  const [panelError, setPanelError] = useState<unknown>(null);
  const [tab, setTab] = useState<TradeTab>("active");
  const [botId, setBotId] = useState("");
  const [page, setPage] = useState(1);
  // Feature B: History hides archived trades unless this is on (`tradeArchive.v1`).
  const [showArchived, setShowArchived] = useState(false);
  const [overviewError, setOverviewError] = useState<unknown>(null);
  const [tradesError, setTradesError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [reason, setReason] = useState("");
  const [pct, setPct] = useState(50);
  // A slower older answer must not replace what the newest request asked for.
  const latestTrades = useRef(0);
  const view = useRef<TradesView>({ tab, botId, page, showArchived });
  view.current = { tab, botId, page, showArchived };

  const loadTrades = useCallback(async (next: TradesView) => {
    const request = ++latestTrades.current;
    try {
      // `archived` is sent only to show archived rows: the Bot's default hides them,
      // and an older Bot (no `tradeArchive.v1`) refuses the parameter.
      const result = await api.botTrades({ status: next.tab, botId: next.botId || undefined, page: next.page, pageSize: PAGE_SIZE,
        ...(next.tab === "closed" && next.showArchived ? { archived: "include" as const } : {}) });
      if (request !== latestTrades.current) return;
      setTrades(result);
      setTradesError(null);
    } catch (error) {
      if (request === latestTrades.current) setTradesError(error);
    }
  }, []);

  const loadPanel = useCallback(async () => {
    try {
      setPanel(await botControlApi.status());
      setPanelError(null);
    } catch (error) {
      setPanelError(error);
    }
  }, []);

  /** `silent`: the 15 s auto-refresh, which never shows "Loading…" or clears what is shown. */
  const loadAll = useCallback(async (next: TradesView, silent = false) => {
    if (!silent) setLoading(true);
    const [overview] = await Promise.all([
      Promise.all([api.botSummary(), api.botList()]).then(
        ([nextSummary, nextBots]) => ({ nextSummary, nextBots, error: null as unknown }),
        (error: unknown) => ({ nextSummary: null, nextBots: null, error }),
      ),
      loadTrades(next),
      loadPanel(),
    ]);
    setOverviewError(overview.error);
    if (overview.nextSummary) setSummary(overview.nextSummary);
    if (overview.nextBots) setBots(overview.nextBots);
    if (!silent) setLoading(false);
  }, [loadTrades, loadPanel]);

  useEffect(() => { void loadAll({ tab: "active", botId: "", page: 1, showArchived: false }); }, [loadAll]);

  const refreshAfterCommand = useCallback(() => { void loadAll(view.current); }, [loadAll]);
  const commands = useBotCommands(refreshAfterCommand);
  // P-21: silent, every 15 s, only while the tab is visible.
  useVisiblePolling(() => { void loadAll(view.current, true); }, session !== null);

  const showTrades = (next: { tab?: TradeTab; botId?: string; page?: number; showArchived?: boolean }) => {
    const target = { tab: next.tab ?? tab, botId: next.botId ?? botId, page: next.page ?? 1,
      showArchived: next.showArchived ?? showArchived };
    setTab(target.tab); setBotId(target.botId); setPage(target.page); setShowArchived(target.showArchived);
    setTrades(null);
    void loadTrades(target);
  };

  // ── can commands be sent at all? ─────────────────────────────────────────
  const authOff = session !== null && !session.authEnabled;
  // OWNER17 ACCT-C: the installation operator alone switches the GLOBAL controls; every
  // account commands its own bots and trades and its own halt / pause.
  const isOperator = session?.user?.role === "admin" || authOff;
  const channelOff = panel !== null && !panel.channel.configured;
  const commandsBlocked = authOff ? "Bot commands need sign-in to be turned on for this installation."
    : channelOff ? "Bot control channel not configured." : null;
  const canCommand = commandsBlocked === null && panel !== null;
  const canOperate = isOperator && canCommand;
  const operatorOnly = isOperator ? commandsBlocked : "Set by the operator for the whole installation.";

  const facts = panel?.facts ?? null;
  // R21 review LOW-1: the operator also sees the installation read (C3): every account's loss and what the
  // emergency limit counts. Never fetched for an ordinary account (installation totals are not theirs).
  const [installationRisk, setInstallationRisk] = useState<BotRiskView | null>(null);
  useEffect(() => {
    if (!isOperator || !panel) return;
    let live = true;
    botControlApi.riskLimits().then((r) => { if (live) setInstallationRisk(r); }, () => { if (live) setInstallationRisk(null); });
    return () => { live = false; };
  }, [isOperator, panel]);
  const halted = facts?.halt.halted ?? null;
  /* R23 D3: the account's own Shariah Mode, read once beside the Bot's account floor (never written here). */
  const [accountMode, setAccountMode] = useState<"enforce" | "off" | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    shariahApi.mode().then((m) => { if (live) setAccountMode(m.mode === "enforce" || m.mode === "off" ? m.mode : null); },
      () => { if (live) setAccountMode(null); });
    return () => { live = false; };
  }, []);
  const unreachable = overviewError && !connectionIsOff(overviewError);
  const off = connectionIsOff(overviewError);
  const lastPage = trades ? Math.max(1, Math.ceil(trades.total / trades.pageSize)) : 1;
  const close = () => setDialog(null);

  const operatorExit = capability(panel, "operatorExit.v1");
  const manageBots = capability(panel, "bots.v1");
  const tradeArchive = capability(panel, "tradeArchive.v1");
  const twoFactorOff = session?.user ? !session.user.twoFactorEnabled : false;
  const tradeActions: TradeActions = {
    enabled: canCommand, disabledReason: commandsBlocked ?? undefined,
    close: (trade) => setDialog({ type: "close", trade }),
    partial: (trade) => { setPct(50); setDialog({ type: "partial", trade }); },
    closeBlocked: (trade) => closeBlockReason(trade, bots, trades?.rows ?? [], operatorExit),
    // Feature B: only a Bot that advertises `tradeArchive.v1` gets Archive controls.
    ...(tradeArchive === "yes" ? { archive: (trade: BotViewTrade, archived: boolean) =>
      setDialog({ type: "archive", trade, archived }) } : {}),
  };

  const pctValid = Number.isInteger(pct) && pct >= 1 && pct <= 99;

  // R22-05: one trades card, shown with the account's own activity on the overview (before the installation section).
  const tradesCard = !off && <Card>
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-border px-4 pt-1">
          {/* R25: the card's two views are underline tabs (`PAGE_TAB`) on the card's hairline; pills are filters. */}
          <div role="group" aria-label="Trades" className="flex gap-6">
            {(["active", "closed"] as const).map((value) => (
              <button key={value} type="button" aria-pressed={tab === value}
                onClick={() => showTrades({ tab: value })} className={PAGE_TAB}>
                {value === "active" ? "Open trades" : "Trade history"}
              </button>
            ))}
          </div>
          {tab === "closed" && tradeArchive === "yes" && <label className="flex items-center gap-2 self-center py-1.5 text-[13px] text-ink-muted">
            <Checkbox checked={showArchived} onChange={(value) => showTrades({ showArchived: value })} label="Show archived" />
            <span>Show archived</span>
          </label>}
          {bots && bots.length > 1 && <label className="flex items-center gap-2 self-center py-1.5 text-[13px] text-ink-muted">
            Bot
            <Select className="min-h-11 sm:min-h-0" value={botId} onChange={(event) => showTrades({ botId: event.target.value })}>
              <option value="">All bots</option>
              {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </Select>
          </label>}
        </div>
        {!!tradesError && !unreachable && <div className="p-3"><Notice tone="error" role="alert">
          <span title={messageOf(tradesError)}>The trades could not be read from the Bot. Refresh to try again.</span>
        </Notice></div>}
        {!trades && !tradesError && <div className="p-3"><Loading>Reading trades…</Loading></div>}
        {tab === "closed" && tradeArchive === "no" && <p className="px-4 pt-2 text-xs text-ink-faint">
          {capabilityNote(tradeArchive, "Archiving trades from Trading Scene")}</p>}
        {trades && (trades.rows.length === 0
          ? <Empty>{tab === "active" ? "No open trades."
            : tradeArchive === "yes" && !showArchived ? "No closed trades to show. Archived trades are hidden; turn on Show archived to see them."
              : "No closed trades yet."}</Empty>
          : <>
            {tab === "closed" && <HistorySummary rows={trades.rows} total={trades.total}
              archivedHidden={tradeArchive === "yes" && !showArchived} />}
            <TradesTable tab={tab} rows={trades.rows} actions={tradeActions} />
            <TradeCards tab={tab} rows={trades.rows} actions={tradeActions} />
          </>)}
        {trades && trades.total > trades.pageSize && <div className="flex items-center justify-between border-t border-border px-3 py-2 sm:px-4">
          <Button variant="ghost" disabled={page <= 1} onClick={() => showTrades({ page: page - 1 })} className="min-h-11 sm:min-h-0">Previous</Button>
          <span className="text-xs text-ink-faint">Page {page} of {lastPage}</span>
          <Button variant="ghost" disabled={page >= lastPage} onClick={() => showTrades({ page: page + 1 })} className="min-h-11 sm:min-h-0">Next</Button>
        </div>}
      </Card>;

  return (
    <BotShell section={overview ? "overview" : "bots"} title="Execution Bot"
      description="Your bots, trades and controls, then the installation-wide switches. Exchange keys stay on the Bot; this page refreshes every 15 seconds while open."
      actions={<Button onClick={() => void loadAll({ tab, botId, page, showArchived })} disabled={loading}>
        {loading ? "Loading…" : "Refresh"}
      </Button>}>
      {twoFactorOff && !authOff && <TwoFactorBanner />}

      <OutcomeNotices outcomes={commands.outcomes} onRecheck={commands.recheck} onDismiss={commands.dismiss} />

      {commandsBlocked && <Notice tone="warn">{commandsBlocked} The controls below are off; everything is still shown.</Notice>}

      {off && <Notice>
        The Bot&apos;s read-only views are off on this installation (manual trading connection). Status, halt and limits below still work.
      </Notice>}
      {!!unreachable && <Notice tone="error" role="alert">
        <span title={messageOf(overviewError)}>
          Bot unreachable. The figures below may be out of date, or missing. Open trades keep running on the Bot.
        </span>
      </Notice>}
      {loading && !summary && !overviewError && <Loading>Reading the Bot…</Loading>}

      {overview && summary && <Card>
        <CardHeader title="Summary" right={<div className="flex flex-wrap gap-1.5">
          {(facts?.dryRun ?? summary.mode.dryRun) && <Pill tone="warn">Dry run (simulated)</Pill>}
          {facts ? <Pill tone={facts.exchange.routing === "MAINNET" ? "down" : facts.exchange.routing === "MIXED" ? "warn" : "neutral"}>
            {routingLabel(facts.exchange.routing)}</Pill>
            : <span title={`The per-account routing could not be read. The Bot's process default is ${summary.mode.binanceTestnet ? "testnet" : "mainnet"}.`}>
              <Pill tone="warn">Routing unknown</Pill></span>}
        </div>} />
        {/* R23 D3: an account with no bots and no trades reads as one line, not six zeros. */}
        {summary.stats.activeCount === 0 && summary.stats.closedCount === 0 && summary.stats.activeBotCount === 0
          && summary.stats.stoppedBotCount === 0 && !summary.stats.upnl && !summary.stats.locked && !summary.stats.totalRealizedPnl
          ? <p className="px-4 py-3 text-sm text-ink-muted" data-bot-summary-empty>
              No bots and no trades on your account yet. Create one under <Link href="/bot/bots" className="text-ink underline max-sm:inline-block max-sm:py-2.5">Bots</Link>;
              exchange keys are added under <Link href="/bot/accounts" className="text-ink underline max-sm:inline-block max-sm:py-2.5">Exchange accounts</Link> and stay on the Bot.
            </p>
          : <div className="grid grid-cols-2 divide-border sm:grid-cols-3 lg:grid-cols-6">
          <Figure label="Open P&L" value={money(summary.stats.upnl)} className={pnlClass(summary.stats.upnl)} />
          <Figure label="Realized P&L" value={money(summary.stats.totalRealizedPnl)} className={pnlClass(summary.stats.totalRealizedPnl)} />
          <Figure label="Realized today" value={money(summary.stats.todayPnl)} className={pnlClass(summary.stats.todayPnl)} />
          <Figure label="In open trades" value={dollars(summary.stats.locked)} />
          <Figure label="Trades" value={`${summary.stats.activeCount} open · ${summary.stats.closedCount} closed`} />
          <Figure label="Bots" value={`${summary.stats.activeBotCount} active · ${summary.stats.stoppedBotCount} stopped`} />
        </div>}
      </Card>}

      {/*
        R20-06: this account first — its activity, its own halt / pause /
        limits and its notifications — then, under their own heading, the
        installation-wide status and switches the operator holds.
      */}
      {overview && <>
      <PersonalControlsCard disabledReason={commandsBlocked} dryRunChip={!summary} />
      {tradesCard}
      <ExecutionNotificationsCard />
      <section aria-labelledby="bot-installation-heading" data-bot-installation className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-border pb-2 pt-2">
        <div>
          <h2 id="bot-installation-heading" className="text-[16px] font-semibold text-ink">Whole installation</h2>
          <p className="mt-0.5 text-[13px] text-ink-muted">
            {isOperator ? "You operate these switches for every account on this installation."
              : "Set by the operator for every account, including yours. Shown read-only."}
          </p>
        </div>
        {/* R23 D3: the operator's emergency switch is never folded; what it stops is said beside it. */}
        {isOperator && <div className="flex flex-wrap items-center gap-2" data-installation-emergency>
          <span className="text-[13px] text-ink-muted">Bot halt · {halted === null ? "unknown" : halted ? "halted" : "not halted"} — stops every account&apos;s automated Bot orders; TP/SL is not checked while halted</span>
          {halted !== false && <Button disabled={!canOperate} title={commandsBlocked ?? undefined}
            onClick={() => setDialog({ type: "resume" })}>Resume Bot…</Button>}
          <Button variant="danger" disabled={!canOperate} title={commandsBlocked ?? undefined}
            onClick={() => { setReason(""); setDialog({ type: "halt" }); }}>Halt Bot…</Button>
        </div>}
      </div>
      <InstallationScope operator={isOperator} attention={!!panelError || halted === true || panel?.platformHalt?.halted === true
        || panel?.platformEntries?.paused === true || facts?.entries?.paused === true || facts?.risk.latched === true}
        summary={`Bot ${halted === null ? "halt unknown" : halted ? "halted" : "not halted"} · Platform ${panel?.platformHalt ? (panel.platformHalt.halted ? "halted" : "not halted") : "halt unknown"}${panel?.platformEntries?.paused || facts?.entries?.paused ? " · new entries paused"
          : panel && (panel.platformEntries === null || (facts && !facts.entries)) ? " · new-entry pause unknown" : ""}${facts ? ` · ${facts.dryRun ? "dry run" : "live orders"}` : ""}`}>
      {/* ── status ───────────────────────────────────────────────────────── */}
      <Card>
        <CardHeader title="Bot status" right={panel ? <span className="text-xs text-ink-faint">Read {new Date(panel.readAt).toLocaleTimeString()}</span> : undefined} />
        <div className="px-4 py-3">
          {panel ? <BotStatusStrip panel={panel} floorScope="account" accountMode={accountMode} />
            : panelError ? <Notice tone="error" role="alert"><span title={messageOf(panelError)}>The Bot's status could not be read. Refresh to try again.</span></Notice>
              : <Loading>Reading the Bot's status…</Loading>}
        </div>
      </Card>


      {/* ── the two halt switches ────────────────────────────────────────── */}
      <Card>
        <CardHeader title="Halt" />
        <div className="space-y-3 px-4 py-3">
          {halted && <Notice tone="error" role="status">
            The Bot is halted{facts?.halt.haltedBy ? ` by ${facts.halt.haltedBy === "daily_loss" ? "the daily-loss limit" : facts.halt.haltedBy}` : ""}.
            {" "}TP/SL protection is NOT being checked.
          </Notice>}
          <p className="text-sm text-ink">{HALT_SCOPE_TEXT}</p>
          <div className="grid grid-cols-1 gap-x-8 gap-y-3 border-t border-border pt-3 sm:grid-cols-2">
            <div>
              <h3 className="text-sm font-semibold text-ink">Bot halt <span className="font-normal text-ink-muted">· {halted === null ? "unknown" : halted ? "halted" : "not halted"}</span></h3>
              <p className="mt-1 text-xs text-ink-muted">{BOT_HALT_BLOCKS}</p>
              <p className="mt-1 text-xs text-ink-faint">{isOperator ? "Switched with Halt Bot, above." : "Switched by the operator on this page."}</p>
            </div>
            <div className="sm:border-l sm:border-border sm:pl-8">
              <h3 className="text-sm font-semibold text-ink">Platform halt <span className="font-normal text-ink-muted">· {panel?.platformHalt ? (panel.platformHalt.halted ? "halted" : "not halted") : "unknown"}</span></h3>
              <p className="mt-1 text-xs text-ink-muted">{PLATFORM_HALT_BLOCKS}</p>
              <p className="mt-1 text-xs text-ink-faint">A separate switch, on <Link href="/operations" className="underline">Operations</Link>.</p>
            </div>
          </div>
        </div>
      </Card>

      <EntriesCard panel={panel} operator={isOperator} canCommand={canOperate} commandsBlocked={commandsBlocked}
        twoFactorEnabled={!twoFactorOff} onChanged={refreshAfterCommand} />

      <RiskLimitsCard risk={facts?.risk ?? null} installation={isOperator ? installationRisk : null} disabled={!canOperate} disabledReason={operatorOnly ?? undefined}
        onSubmit={(patch, credential) => commands.run({
          intent: `risk_limits:bot:${JSON.stringify(patch)}`, label: "Risk limits",
          send: (requestId) => botControlApi.setRiskLimits(requestId, patch, credential),
          describe: (result) => `Limits saved.${result.latched === true ? " The daily-loss latch is still set; resume separately." : ""}`,
        })} />
      </InstallationScope>
      </section>
      </>}



      {!overview && bots && <div id="bots"><BotsCard bots={bots} canCommand={canCommand} commandsBlocked={commandsBlocked}
        canManage={manageBots === "yes"} manageNote={capabilityNote(manageBots, "Creating and editing bots from Trading Scene")}
        onToggle={(bot) => setDialog({ type: "bot", bot, target: bot.status === "active" ? "paused" : "active" })} /></div>}
      {!overview && !bots && loading && <Loading>Reading your bots…</Loading>}

      {!overview && tradesCard}

      <footer className="space-y-1 border-t border-border pt-3 text-[12.5px] text-ink-faint">
        <p>{RECOVERY_NOTE}</p>
        {trades && trades.rows.length > 0 && <p>{trades.total} {tab === "active" ? "open" : "closed"} trade{trades.total === 1 ? "" : "s"} ·
          P&amp;L is net of the fees the Bot recorded from the fills.</p>}
      </footer>

      {/* ── dialogs ──────────────────────────────────────────────────────── */}
      <StepUpDialog open={dialog?.type === "halt"} title="Halt the Bot" confirmLabel="Halt Bot" danger allowsPassword tier="grant" autoSubmit
        canConfirm={reason.trim().length >= 3 && reason.trim().length <= 200} onCancel={close}
        intro={<><p>{HALT_SCOPE_TEXT}</p><p className="text-ink-muted">An existing halt is never overwritten; a daily-loss latch stays a daily-loss latch.</p></>}
        onConfirm={(credential) => commands.run({
          intent: `halt:bot:${reason.trim()}`, label: "Halt the Bot",
          send: (requestId) => botControlApi.halt(requestId, reason.trim(), credential),
          describe: (result) => result.alreadyHalted === true
            ? "The Bot was already halted; the existing halt was kept."
            : "The Bot is halted. TP/SL protection is not being checked until you resume.",
        })}>
        <Field label="Reason for halting" help="3 to 200 characters. Whoever finds the Bot halted needs to know why.">
          <TextInput value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} className="w-full" />
        </Field>
      </StepUpDialog>

      <StepUpDialog open={dialog?.type === "resume"} title="Resume the Bot" confirmLabel="Resume Bot" tier="grant" autoSubmit onCancel={close}
        intro={<><p>Automation starts again in both directions: signals, TradingView exits and the TP/SL monitors.</p>
          {facts?.risk.latched && <p className="text-warn">The daily-loss limit latched this halt. The Bot refuses to resume while the loss is still at the limit.</p>}</>}
        onConfirm={(credential) => commands.run({
          intent: "resume:bot", label: "Resume the Bot",
          send: (requestId) => botControlApi.resume(requestId, credential),
          describe: () => "The Bot resumed. TP/SL protection is being checked again.",
        })} />

      {dialog?.type === "bot" && <StepUpDialog open tier="grant" autoSubmit title={`${dialog.target === "active" ? "Start" : "Stop"} ${dialog.bot.name}`}
        confirmLabel={dialog.target === "active" ? "Start bot" : "Stop bot"} danger={dialog.target === "paused"} onCancel={close}
        intro={dialog.target === "active"
          ? <StartIntro bot={dialog.bot} dryRun={facts?.dryRun ?? null} />
          : <p>The bot stops acting on signals. Its open trades keep their TP/SL. {operatorExit === "yes"
            ? "Close and Partial still work on its trades from here."
            : "Closing one of its trades from here needs the bot running; Partial still works."}</p>}
        onConfirm={(credential) => commands.run({
          intent: `bot_status:${dialog.bot.id}:${dialog.target}`, label: `${dialog.target === "active" ? "Start" : "Stop"} ${dialog.bot.name}`,
          send: (requestId) => botControlApi.setBotStatus(requestId, dialog.bot.id, dialog.target, credential),
          describe: (result) => {
            const pending = num(result.unresolvedIntents);
            if (result.changed === false) return `It was already ${dialog.target === "active" ? "running" : "stopped"}.`;
            return dialog.target === "active"
              ? `Started. ${pending === null ? "The Bot did not report" : pending} unresolved intent${pending === 1 ? "" : "s"} for this bot.`
              : "Stopped.";
          },
        })} />}

      {dialog?.type === "close" && <StepUpDialog open tier="grant" autoSubmit title={`Close ${dialog.trade.pair}`} confirmLabel="Close trade" danger onCancel={close}
        intro={<><p>Sells this strategy trade&apos;s whole quantity at market through the Bot&apos;s normal exit path. It works while the Bot is halted.</p>
          <p className="text-ink-muted">{dialog.trade.botName ?? "Bot"} · {dialog.trade.pair} · quantity {dialog.trade.quantity}</p></>}
        onConfirm={(credential) => commands.run({
          intent: `trade_close:${dialog.trade.id}`, label: `Close ${dialog.trade.pair}`,
          chartHref: tradePanelHref(dialog.trade.pair),
          send: (requestId) => botControlApi.closeTrade(requestId, dialog.trade.id, credential),
          describe: (result) => result.status === "ignored_duplicate"
            ? "A close for this trade was already under way; no new order was placed."
            : "The close went through the Bot's exit path.",
        })} />}

      {dialog?.type === "partial" && <StepUpDialog open tier="grant" autoSubmit title={`Partial close ${dialog.trade.pair}`} confirmLabel={`Sell ${pct}%`} danger
        canConfirm={pctValid} onCancel={close}
        intro={<p>Sells part of this strategy trade at market through the Bot&apos;s partial-close path. It works while the Bot is halted.</p>}
        onConfirm={(credential) => commands.run({
          intent: `trade_partial_close:${dialog.trade.id}:${pct}`, label: `Partial close ${dialog.trade.pair}`,
          chartHref: tradePanelHref(dialog.trade.pair),
          send: (requestId) => botControlApi.partialCloseTrade(requestId, dialog.trade.id, pct, credential),
          describe: (result) => {
            const executed = num(result.executedQty);
            const requested = num(result.requestedQty);
            return executed !== null && requested !== null ? `Sold ${executed} of the ${requested} requested.` : "The partial close went through.";
          },
        })}>
        <PartialCloseFields trade={dialog.trade} pct={pct} onChange={setPct} />
      </StepUpDialog>}

      {dialog?.type === "archive" && <StepUpDialog open tier="grant" autoSubmit
        title={`${dialog.archived ? "Archive" : "Restore"} ${dialog.trade.pair}`}
        confirmLabel={dialog.archived ? "Archive trade" : "Restore trade"} onCancel={close}
        intro={dialog.archived
          ? <><p>{archiveIntro(dialog.trade.pair)}</p>
            <p className="text-ink-muted">Nothing is sent to the exchange. Realized P&amp;L, the daily-loss limit and any halt are unchanged.</p></>
          : <p>The trade is shown in History again. Its P&amp;L was never removed, so no figure changes.</p>}
        onConfirm={(credential) => commands.run({
          intent: `trade_archive:${dialog.trade.id}:${dialog.archived}`,
          label: `${dialog.archived ? "Archive" : "Restore"} ${dialog.trade.pair}`,
          send: (requestId) => botControlApi.archiveTrade(requestId, dialog.trade.id, dialog.archived, credential),
          describe: (result) => result.changed === false
            ? `It was already ${dialog.archived ? "archived" : "shown in History"}.`
            : dialog.archived ? "Archived. It is hidden from History; its P&L is still counted." : "Restored to History.",
        })} />}
    </BotShell>
  );
}

/** What starting a bot arms (the Classic confirmation's summary, without `window.confirm`). */
function StartIntro({ bot, dryRun }: { bot: BotViewBot; dryRun: boolean | null }) {
  const summary = startSummary(bot);
  return (
    <>
      <p>The bot acts on signals again. Signals queued while it was stopped (unresolved intents) may run once it starts; the Bot reports how many.</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md border border-border p-3 text-xs" aria-label="What starting arms">
        <dt className="text-ink-muted">Pairs</dt><dd className="text-ink">{summary.pairs}</dd>
        <dt className="text-ink-muted">Size</dt><dd className="text-ink">{summary.size}</dd>
        <dt className="text-ink-muted">Guards</dt>
        <dd className="text-ink">{summary.guards.map((g, i) => <span key={g.text} className={g.missing ? "font-semibold text-down" : undefined}>
          {i > 0 ? ", " : ""}{g.text}</span>)}</dd>
      </dl>
      <p className={dryRun === false ? "text-warn" : "text-ink-muted"}>
        {dryRun === true ? "The Bot is in dry run: signals are simulated, no exchange order is placed."
          : dryRun === false ? "Once started, an incoming signal places a real Binance Spot order."
            : "The Bot's mode could not be read: assume an incoming signal places a real Binance Spot order."}
      </p>
    </>
  );
}
