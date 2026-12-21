"use client";
import { useHydrated } from "@/lib/useHydrated";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import { Button, Card, CardHeader, Chip, Empty, ErrorNotice, FIELD, LinkButton, Loading, Notice, PageShell, Select, TextInput, PageHeader, Section, Checkbox } from "@/components/ui";
import { PushSetup } from "@/components/tv/PushSetup";
import { LevelAlertModal } from "@/components/tv/LevelAlertModal";
import { AlertEditor } from "@/components/tv/AlertEditor";
import { PriceAlertModal } from "@/components/tv/PriceAlertModal";
import {
  api, DEFAULT_ALERT_FREQUENCY, type BulkAlertAction, type MaAlert, type MaAlertEvent,
} from "@/lib/api";
import {
  alertColor, alertLineLabel, describeAlert,
  FREQUENCY_LABELS, isAlertActive,
} from "@/lib/alerts";
import { BulkEditAlertsModal } from "@/components/tv/BulkEditAlertsModal";
import { fmtAgo, fmtPrice } from "@/lib/format";
import {
  ALERT_STATUS_FILTERS, ALERT_TYPE_FILTERS, alertTimeframeOptions, buildBulkRequest,
  bulkCompletionMessage, describeAlertScope, filterAlerts, normalizeTimeframeFilter,
  selectionConfirmation, type AlertStatusFilter, type AlertTimeframeFilter,
  type AlertTypeFilter,
} from "@/lib/alertManagement";
import { editsInPriceDialog, leavesFilteredView } from "@/lib/alertEditing";
import { parseScannerAlertTarget } from "@/lib/spotScene";
import { alertFeedBadge, alertGroupHeader, alertMarketName } from "@/lib/alerts";
import { useResearchMarketsRead } from "@/components/research/MarketPicker";
import { displayTicker, displayVenue } from "@/lib/instrument";
import { FindMarketButton } from "@/components/tv/FindMarketButton";
import {
  ALERT_EVALUATOR_OFF_NOTICE, alertInventoryTitle, alertsPageDescription, alertStateLabel,
} from "@/lib/evaluationState";
import { useAlertEvaluatorOff } from "@/lib/useEvaluationState";
import { useIsOperator } from "@/lib/session";
import { startVisiblePolling } from "@/lib/visiblePolling";
/**
 * Every alert across every coin, in one place.
 *
 * The chart's MA panel only ever shows the symbol you are looking at, which
 * stops being useful past a handful of coins. This page is the inventory: what
 * is armed, what fired, and whether it actually reached a phone.
 */
export default function AlertsPage() {
  const operator = useIsOperator();
  const ask = useAsk();
  const [alerts, setAlerts] = useState<MaAlert[] | null>(null);
  const [events, setEvents] = useState<MaAlertEvent[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  /** Support/resistance and pivot alerts are armed from here, not the chart. */
  const [levelOpen, setLevelOpen] = useState(false);
  /**
   * "Tell me when SOL reaches 150" is the alert a first-time user comes here
   * for. It used to be reachable only from a chart's price scale: this page
   * offered support/resistance, pivot and Fibonacci level alerts, and its
   * empty state sent people away to the chart for the plain one.
   */
  const [priceOpen, setPriceOpen] = useState(false);
  const [newSymbol, setNewSymbol] = useState("SOLUSDT");
  /*
   * OWNER17 AL-01: SOLUSDT is a Binance pair. On a server Binance refuses, the
   * field starts on the reachable market the Backtest form starts on, labelled
   * as this server's default — once, and never over a market the reader (or a
   * Screener link) chose.
   */
  const { markets } = useResearchMarketsRead();
  const [symbolChosen, setSymbolChosen] = useState(false);
  const hydrated = useHydrated();
  useEffect(() => {
    if (symbolChosen || !markets?.defaultMarket) return;
    setNewSymbol(markets.defaultMarket.symbol);
    setSymbolChosen(true);
  }, [markets, symbolChosen]);
  /** What a new alert is armed on: a ticker upper-cased, a canonical id exactly as the server named it. */
  const newAlertSymbol = /^instrument:v1:/i.test(newSymbol.trim()) ? newSymbol.trim() : newSymbol.trim().toUpperCase();
  /** A market chosen by search carries its venue; the field shows its ticker (UI contract) and this names where. */
  const pickedVenue = /^instrument:v1:/i.test(newSymbol.trim()) ? displayVenue(newSymbol.trim()) : null;
  const onboardingDefault = markets?.defaultMarket && markets.defaultMarket.symbol === newSymbol
    ? markets.defaultMarket : null;
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<AlertStatusFilter>("all");
  const [typeFilter, setTypeFilter] = useState<AlertTypeFilter>("all");
  const [timeframeFilter, setTimeframeFilter] = useState<AlertTimeframeFilter>("all");
  /** The alert open in the shared editor, or null. */
  const [editing, setEditing] = useState<MaAlert | null>(null);
  /**
   * Bulk actions act on ticked rows, never on the whole filtered result. A
   * primary red "Delete 185" that acted on everything the filter showed was
   * one accidental click from an empty inventory; now the widest an action can
   * reach is what has been explicitly selected, and "Select all shown" is the
   * deliberate step that makes that the whole list.
   */
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [toolsOpen, setToolsOpen] = useState(false);
  const [bulkEditing, setBulkEditing] = useState(false);
  /**
   * C-03: whether this install evaluates any of this. The rows, counts and
   * controls are unchanged — an armed alert is still armed and still editable
   * — but nothing here may say an alert is being watched when nothing is.
   */
  const evaluatorOff = useAlertEvaluatorOff();

  const refresh = useCallback(async () => {
    try {
      const [a, e] = await Promise.all([api.listMaAlerts(), api.maAlertEvents(50)]);
      setAlerts(a);
      setEvents(e);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
      setAlerts((cur) => cur ?? []);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const target = parseScannerAlertTarget(window.location.search);
    if (!target) return;
    setSymbolChosen(true);
    setNewSymbol(target.symbol);
    setLevelOpen(true);
  }, []);
  // A fired alert should show up here without a manual reload.
  useEffect(() => {
    return startVisiblePolling(() => void refresh(), 15_000);
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  /**
   * Only the timeframes some alert is on are offered, and the chosen one falls
   * back to "all" once its last alert is gone — otherwise deleting the last 4h
   * alert while filtered to 4h leaves an empty list under a filter the user
   * can no longer see the point of, which reads as "my alerts are gone".
   */
  const timeframeOptions = useMemo(
    () => alertTimeframeOptions(alerts ?? []), [alerts]
  );
  useEffect(() => {
    if (timeframeFilter !== "all" && !timeframeOptions.includes(timeframeFilter)) {
      setTimeframeFilter("all");
    }
  }, [timeframeOptions, timeframeFilter]);

  const filters = useMemo(() => normalizeTimeframeFilter({
    search, status: statusFilter, type: typeFilter, timeframe: timeframeFilter,
  }, alerts ?? []), [search, statusFilter, typeFilter, timeframeFilter, alerts]);
  const filteredAlerts = useMemo(
    () => filterAlerts(alerts ?? [], filters),
    [alerts, filters]
  );

  /** Filtered and grouped by coin, each coin's lines ordered longest-period first. */
  const bySymbol = useMemo(() => {
    const map = new Map<string, MaAlert[]>();
    for (const a of filteredAlerts) {
      const list = map.get(a.symbol) ?? [];
      list.push(a);
      map.set(a.symbol, list);
    }
    for (const list of map.values()) {
      list.sort((x, y) =>
        (x.conditionKind === "price" ? 0 : 1) - (y.conditionKind === "price" ? 0 : 1) ||
        (y.maLength ?? 0) - (x.maLength ?? 0) ||
        (x.maType ?? "").localeCompare(y.maType ?? "") ||
        (x.targetPrice ?? 0) - (y.targetPrice ?? 0)
      );
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filteredAlerts]);

  // "Active" rather than "enabled": a spent once_only alert is still enabled
  // but will never fire again, and counting it as armed would overstate what is
  // actually being watched.
  const activeCount = (alerts ?? []).filter(isAlertActive).length;
  /* R25 (pages review F6): armed but on a market this server cannot read — said in the count, not only per row. */
  const unreachableCount = (alerts ?? []).filter((a) => alertFeedBadge(a, evaluatorOff)?.tone === "down").length;
  /** The one reason every alert of a market shares (e.g. the venue refuses this server), or null. */
  const sharedFeedMessage = (list: readonly MaAlert[]): string | null => {
    const msgs = list.map((a) => alertFeedBadge(a, evaluatorOff)).map((b) => (b && b.tone !== "ok" ? b.message : null));
    return msgs.length > 0 && msgs[0] !== null && msgs.every((m) => m === msgs[0]) ? msgs[0] : null;
  };

  const act = async (id: string, fn: () => Promise<unknown>, message: string) => {
    setBusy(id);
    try {
      await fn();
      await refresh();
      setToast(message);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const selectedAlerts = useMemo(
    () => filteredAlerts.filter((a) => selected.has(a.id)), [filteredAlerts, selected]);
  const allShownSelected = filteredAlerts.length > 0 && selectedAlerts.length === filteredAlerts.length;
  const toggleSelected = (id: string) => setSelected((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleGroup = (ids: string[]) => setSelected((cur) => {
    const next = new Set(cur);
    const every = ids.every((id) => next.has(id));
    for (const id of ids) { if (every) next.delete(id); else next.add(id); }
    return next;
  });

  const bulkAct = async (action: BulkAlertAction) => {
    // Snapshot the exact IDs ticked at click time, restricted to rows that are
    // still shown. The server never interprets search/filter semantics, so a
    // refresh cannot widen this operation.
    const request = buildBulkRequest(action, selectedAlerts);
    if (!request) return;
    const { ids } = request;
    const message = selectionConfirmation(action, ids.length, filteredAlerts.length);
    if (message && !await ask.confirm({
      title: message,
      confirmLabel: action === "delete" ? "Delete" : "Confirm",
      tone: action === "delete" ? "danger" : "default",
    })) return;
    setBusy(`bulk-${action}`);
    try {
      const result = await api.bulkMaAlerts(request.action, request.ids);
      const completion = bulkCompletionMessage(action, ids.length, result);
      setSelected(new Set());
      await refresh();
      setToast(completion);
    } catch (e) {
      setErr((e as Error).message);
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  /** One answer to a saved edit, whichever dialog the alert was edited in. */
  const savedEdit = (updated: MaAlert, message: string): void => {
    // An edit can move an alert out of the list it was opened from — a
    // renamed symbol under an active search, a pause under "Active".
    // Vanishing silently is indistinguishable from a failed save, so it
    // is said out loud.
    const left = editing !== null &&
      leavesFilteredView(editing, updated, (x) => filterAlerts([x], filters).length === 1);
    setToast(left ? `${message} — no longer matches the current filters` : message);
    void refresh();
  };

  return (
    <PageShell>
      {/*
        R24 F: one header band. The device's notification switch is the page's
        action (top right), and the "these notify only" separation is the
        header's own sentence — not a second paragraph and a floating card.

        These alerts NOTIFY. They cannot reach a deployment, a broker or an
        order, and that separation is asserted over the alert runner's whole
        transitive import graph in tests/alertIsolation.test.ts. Saying so
        here is what stops the two surfaces being "unified" later by someone
        who reasonably assumes an alert is an alert.
      */}
      <PageHeader
        title="Alerts"
        meta={<Chip help="An alert sends a notification. It never places, changes or closes an order.">Notify only</Chip>}
        description={alertsPageDescription(evaluatorOff)}
        about={
          <p>
            {/*
              OWNER17:LANE-D: every account has its own automations, so every
              account is pointed at them. Webhook delivery health is the
              installation-wide Operations view (inventory §3), so only an
              account holding the operator capability is pointed there.
            */}
            These notify only. Strategy automations that place orders live on{" "}
            <a href="/trading" className="underline hover:text-ink">Trading → Automations</a>
            {operator ? (<>, and their delivery health is on{" "}
              <a href="/operations" className="underline hover:text-ink">Operations</a></>) : null}.
          </p>
        }
        aboutLabel="Alerts vs automations"
        actions={<div className="w-full sm:w-[320px]"><PushSetup onMessage={setToast} /></div>}
      />

      {evaluatorOff && (
        <div data-alert-evaluator-off>
          <Notice tone="warn" role="status">{ALERT_EVALUATOR_OFF_NOTICE}</Notice>
        </div>
      )}

      {/* TVP8: the raw thrown message was the whole of this banner. */}
      {err && <ErrorNotice error={err} what="your alerts" />}

      <Card>
        <CardHeader
          title={
            alerts === null
              ? "Active alerts"
              : `${alertInventoryTitle(activeCount, alerts.length, evaluatorOff)}${unreachableCount > 0
                ? ` · ${unreachableCount} cannot be checked here` : ""}`
          }
          right={
            // The button keeps its one line and the symbol field keeps its full
            // width at every size: a ticker like SOLUSDT is never clipped. On a
            // phone the whole block drops under the title (CardHeader wraps).
            <div className={`flex flex-wrap items-center gap-2 ${toolsOpen ? "" : "max-sm:hidden"}`}>
              <input
                // The control shows a ticker, never a canonical id (UI contract).
                value={onboardingDefault ? displayTicker(onboardingDefault.symbol)
                  : pickedVenue ? displayTicker(newSymbol) : newSymbol}
                onChange={(e) => { setSymbolChosen(true); setNewSymbol(e.target.value.toUpperCase()); }}
                placeholder="SYMBOL"
                aria-label="Symbol for a new alert"
                // R24: read-only until the page can take input — keys typed before hydration were
                // lost, then the server's default market landed over (or merged into) them.
                readOnly={!hydrated}
                title={onboardingDefault ? `${onboardingDefault.label} — ${onboardingDefault.reason}` : undefined}
                className={`${FIELD} w-[110px]`}
              />
              {onboardingDefault && (
                <span className="max-w-[160px] truncate text-[11px] text-ink-faint" data-alert-default-market
                  title={onboardingDefault.reason}>
                  {onboardingDefault.label} · this server&apos;s default
                </span>
              )}
              {!onboardingDefault && pickedVenue && (
                <span className="max-w-[120px] truncate text-[11px] text-ink-faint" data-alert-picked-venue>{pickedVenue}</span>
              )}
              {/* POLISH-01: the chart's name search — "Apple", "Solana" — rather than a ticker typed from memory. */}
              <FindMarketButton current={newAlertSymbol} ariaLabel="Find a market for a new alert by name"
                help="Search by ticker or name, for example Apple or Solana, or browse A to Z."
                onPick={(symbol) => { setSymbolChosen(true); setNewSymbol(symbol); }} />
              <Button variant="primary" onClick={() => setPriceOpen(true)} disabled={!newSymbol.trim()}
                className="shrink-0 whitespace-nowrap"
                help="Notify me when this symbol's price crosses a level you type.">
                Price alert
              </Button>
              <Button onClick={() => setLevelOpen(true)} disabled={!newSymbol.trim()}
                className="shrink-0 whitespace-nowrap"
                help="Notify me when price nears a level an indicator finds: support and resistance, pivot points, Fibonacci retracements or market structure.">
                Level alert
              </Button>
            </div>
          }
        />
        {/*
          Two rows, not one wrapping row. The bulk buttons act on whatever the
          filters above them currently select, and at a narrow width a single
          flex row put "Delete 42" beside an unrelated control — the one place
          in this page where proximity has to mean "these belong together".
        */}
        {alerts !== null && alerts.length > 0 && (
          <>
          {/* R25 (pages review F3): on a phone the add block and the filters fold behind one row, so the alerts start on the first screen. */}
          <button type="button" aria-expanded={toolsOpen} onClick={() => setToolsOpen((o) => !o)}
            className="tvc-control flex min-h-10 w-full items-center justify-between border-b border-border px-4 text-left text-[14px] text-ink sm:hidden">
            <span>New alert · search and filters</span>
            <span aria-hidden="true" className="text-ink-faint">{toolsOpen ? "Hide" : "Show"}</span>
          </button>
          <div className={`space-y-2 border-b border-border bg-surface-2/20 px-4 py-2.5 ${toolsOpen ? "" : "max-sm:hidden"}`}>
            <div className="flex flex-wrap items-center gap-2">
              <label className="min-w-[170px] basis-full sm:max-w-[260px] sm:flex-1 sm:basis-auto">
                <span className="sr-only">Search alert symbols</span>
                <TextInput
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search coin (BTCUSDT or btc)"
                  aria-label="Search alert symbols"
                  className="w-full"
                />
              </label>
              <Select
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value as AlertStatusFilter)}
                aria-label="Filter alerts by status"
                className="min-w-[calc(50%-4px)] flex-1 sm:min-w-0 sm:flex-none"
              >
                {ALERT_STATUS_FILTERS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Select>
              <Select
                value={typeFilter}
                onChange={(event) => setTypeFilter(event.target.value as AlertTypeFilter)}
                aria-label="Filter alerts by type"
                className="min-w-[calc(50%-4px)] flex-1 sm:min-w-0 sm:flex-none"
              >
                {ALERT_TYPE_FILTERS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Select>
              {/*
                Offered only when there is a choice to make: one timeframe in
                the whole list means this control can only ever select what is
                already shown.
              */}
              {timeframeOptions.length > 1 && (
                <Select
                  value={timeframeFilter}
                  onChange={(event) =>
                    setTimeframeFilter(event.target.value as AlertTimeframeFilter)}
                  aria-label="Filter alerts by timeframe"
                  className="min-w-[calc(50%-4px)] flex-1 sm:min-w-0 sm:flex-none"
                >
                  <option value="all">All timeframes</option>
                  {timeframeOptions.map((tf) => (
                    <option key={tf} value={tf}>{tf}</option>
                  ))}
                </Select>
              )}
              {(search.trim() !== "" || statusFilter !== "all" || typeFilter !== "all"
                || timeframeFilter !== "all") && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setSearch(""); setStatusFilter("all");
                    setTypeFilter("all"); setTimeframeFilter("all");
                  }}
                >
                  Clear
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {/*
                The scope is stated before the buttons that act on it. The
                buttons act on the ticked rows only; "Select all shown" is the
                one deliberate step that widens a selection to the filter.
              */}
              <label className="flex items-center gap-1.5 text-xs text-ink-muted">
<Checkbox
                  checked={allShownSelected}
                  onChange={() => setSelected(allShownSelected
                    ? new Set() : new Set(filteredAlerts.map((a) => a.id)))}
                  label={allShownSelected ? "Clear selection" : `Select all ${filteredAlerts.length} shown`}
                />
                {allShownSelected ? "Clear selection" : "Select all shown"}
              </label>
              <span className="mr-auto whitespace-nowrap text-xs text-ink-faint" aria-live="polite">
                {selectedAlerts.length > 0
                  ? `${selectedAlerts.length} selected · `
                  : ""}{describeAlertScope(filters, filteredAlerts.length)} of {alerts.length}
              </span>
              <Button
                onClick={() => void bulkAct("resume")}
                disabled={busy !== null || selectedAlerts.length === 0}
                label={`Resume ${selectedAlerts.length} selected alerts`}
              >
                {busy === "bulk-resume" ? "Resuming…" : `Resume${selectedAlerts.length ? ` ${selectedAlerts.length}` : ""}`}
              </Button>
              <Button
                onClick={() => void bulkAct("pause")}
                disabled={busy !== null || selectedAlerts.length === 0}
                label={`Pause ${selectedAlerts.length} selected alerts`}
              >
                {busy === "bulk-pause" ? "Pausing…" : `Pause${selectedAlerts.length ? ` ${selectedAlerts.length}` : ""}`}
              </Button>
              <Button
                onClick={() => setBulkEditing(true)}
                disabled={busy !== null || selectedAlerts.length === 0}
                label={`Edit ${selectedAlerts.length} selected alerts`}
              >
                Edit{selectedAlerts.length ? ` ${selectedAlerts.length}` : ""}
              </Button>
              <Button
                variant="ghost"
                className="text-down hover:bg-down/10"
                onClick={() => void bulkAct("delete")}
                disabled={busy !== null || selectedAlerts.length === 0}
                label={`Delete ${selectedAlerts.length} selected alerts`}
              >
                {busy === "bulk-delete" ? "Deleting…" : `Delete${selectedAlerts.length ? ` ${selectedAlerts.length}` : ""}`}
              </Button>
            </div>
          </div>
          </>
        )}
        {alerts === null ? (
          <Loading>Loading alerts…</Loading>
        ) : alerts.length === 0 ? (
          <Empty title="No alerts yet" action={<LinkButton href="/chart">Set one on the chart</LinkButton>}>
            No alerts yet. Type a symbol above and choose Price alert to be notified at a price. On a
            chart you can also click a price on the scale, or the bell beside any SMA or EMA.
          </Empty>
        ) : filteredAlerts.length === 0 ? (
          <Empty>No alerts match the current search and filters.</Empty>
        ) : (
          <div className="divide-y divide-border">
            {bySymbol.map(([symbol, list]) => (
              <div key={symbol}>
                <div className="flex items-baseline gap-2 border-b border-border/60 px-4 pb-1.5 pt-3">
                  <span className="relative top-[3px]"><Checkbox
                    checked={list.every((a) => selected.has(a.id))}
                    onChange={() => toggleGroup(list.map((a) => a.id))}
                    label={`Select all ${symbol} alerts`}
                  /></span>
                  {(() => {
                    const head = alertGroupHeader(list[0]?.canonicalInstrumentId ?? symbol,
                      list[0]?.providerId, list[0]?.priceBasis);
                    return (
                      <>
                        <span className="text-[14px] font-semibold text-ink" title={head.title}
                          data-alert-group-ticker>{head.ticker}</span>
                        <span className="text-[12px] text-ink-faint" title={head.title}
                          data-alert-group-source>{head.sub}</span>
                      </>
                    );
                  })()}
                  <span className="text-[12px] text-ink-faint">
                    {list.length} alert{list.length === 1 ? "" : "s"}
                  </span>
                </div>
                {/* R25 (pages review F3): a market-wide reason is said ONCE per market, not under every alert. */}
                {sharedFeedMessage(list) && (
                  <p data-alert-group-feed className="border-b border-border/60 px-4 py-1.5 text-[12.5px] text-warn">{sharedFeedMessage(list)}</p>
                )}
                {list.map((a) => (
                  <div key={a.id}
                    className={`group flex items-center gap-2 pl-4 pr-2 text-[14px] hover:bg-state-hover ${
                      selected.has(a.id) ? "bg-state-active" : ""}`}>
                    <Checkbox
                      checked={selected.has(a.id)}
                      onChange={() => toggleSelected(a.id)}
                      label={`Select ${alertMarketName(a)} ${alertLineLabel(a)}`}
                    />
                    {/*
                      The description is the edit affordance. Making the whole
                      row a button would swallow the pause and delete controls
                      inside it; making only a pencil icon clickable would hide
                      the primary action of the row behind a 15px target.
                    */}
                    <button
                      type="button"
                      onClick={() => setEditing(a)}
                      aria-label={`Edit alert — ${alertMarketName(a)} ${alertLineLabel(a)}, ${describeAlert(a)}`}
                      className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5 py-2.5 pl-2 pr-4 text-left"
                    >
                      <span className="inline-block h-[3px] w-4 shrink-0 rounded-full"
                        style={{ background: alertColor(a), opacity: isAlertActive(a) ? 1 : 0.3 }}
                        aria-hidden="true" />
                      <span className={`w-[84px] shrink-0 truncate font-medium ${isAlertActive(a) ? "text-ink" : "text-ink-faint"}`}>
                        {alertLineLabel(a)}
                      </span>
                      <span className={`min-w-0 break-words ${isAlertActive(a) ? "text-ink-muted" : "text-ink-faint"}`}>
                        {describeAlert(a)}
                      </span>
                      <span className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[12px] tabular text-ink-muted">
                        {a.timeframe}
                      </span>
                      {/* accent-is-meaning: a frequency other than the default is a
                          property of the alert, not a selected row. */}
                      {a.frequency !== DEFAULT_ALERT_FREQUENCY && (
                        <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[12px] text-accent">
                          {FREQUENCY_LABELS[a.frequency]}
                        </span>
                      )}
                      <span className="shrink-0 text-[12px] text-ink-faint">
                        {/* The cooldown only throttles the bar-close mode; showing
                            it beside an intrabar alert would describe a rule that
                            is not applied to it. */}
                        {a.frequency === DEFAULT_ALERT_FREQUENCY && `cooldown ${a.cooldownMin}m`}
                        {a.lastFiredAt && `${a.frequency === DEFAULT_ALERT_FREQUENCY ? " · " : ""}last fired ${fmtAgo(a.lastFiredAt)}`}
                      </span>
                      {(() => {
                        // AL-01: off Binance, what the runner last found on this market.
                        const badge = alertFeedBadge(a, evaluatorOff);
                        if (!badge) return null;
                        const tone = badge.tone === "ok" ? "bg-up/15 text-up"
                          : badge.tone === "warn" ? "bg-warn/15 text-warn"
                            : badge.tone === "down" ? "bg-down/15 text-down" : "bg-surface-2 text-ink-muted";
                        return (
                          <>
                            <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${tone}`} title={badge.title}
                              data-alert-feed-state={a.feedStatus?.state ?? "pending"}>
                              {badge.label}
                            </span>
                            {badge.tone !== "ok" && badge.message !== sharedFeedMessage(list) && (
                              <span className="basis-full text-[12px] text-ink-faint" data-alert-feed-message>
                                {badge.message}
                              </span>
                            )}
                          </>
                        );
                      })()}
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setEditing(a)}
                        aria-label={`Edit ${alertMarketName(a)} ${alertLineLabel(a)}`}
                        className="hidden rounded px-2 py-1 text-[12px] text-ink-faint transition-opacity hover:bg-state-hover hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 sm:block sm:opacity-0"
                      >
                        Edit
                      </button>
                      <button
                        disabled={busy !== null}
                        // Re-enabling also re-arms a spent once_only alert, which
                        // is why "Fired once — done" is offered as a button and
                        // not merely as a label.
                        onClick={() => void act(a.id,
                          () => api.updateMaAlert(a.id, { enabled: !a.enabled }),
                          `${alertMarketName(a)} ${alertLineLabel(a)} ${a.enabled ? "paused" : "re-armed"}`)}
                        aria-label={`${isAlertActive(a) ? "Pause" : "Re-arm"} ${alertMarketName(a)} ${alertLineLabel(a)}`}
                        className={`min-h-10 rounded px-2.5 text-[12.5px] transition-colors disabled:opacity-40 sm:min-h-[28px] ${
                          isAlertActive(a)
                            ? evaluatorOff || alertFeedBadge(a, evaluatorOff)?.tone === "down"
                              // Armed, and watched by nothing: not the green
                              // of a working alert.
                              ? "bg-warn/15 text-warn hover:bg-warn/25"
                              : "bg-up/15 text-up hover:bg-up/25"
                            : "bg-surface-2 text-ink-muted hover:text-ink"
                        }`}
                      >
                        {alertStateLabel(a, evaluatorOff)}
                      </button>
                      <button
                        disabled={busy !== null}
                        onClick={() => void act(a.id,
                          () => api.deleteMaAlert(a.id),
                          `Deleted ${alertMarketName(a)} ${alertLineLabel(a)}`)}
                        aria-label={`Delete ${alertMarketName(a)} ${alertLineLabel(a)}`}
                        className="flex h-10 w-10 items-center justify-center rounded text-ink-faint hover:bg-down/15 hover:text-down disabled:opacity-40 sm:h-7 sm:w-7"
                      >
                        <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
                          <path d="M1 1l9 9M10 1l-9 9" stroke="currentColor" strokeWidth="1.5" />
                        </svg>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* R25: what fired is the page's history — a Section under the inventory panel, not a second box. */}
      <Section title="Recently fired" count={events.length} flush>
        {events.length === 0 ? (
          <Empty>
            {evaluatorOff
              ? "Nothing has fired. This install does not evaluate alerts, so nothing will fire until the alert evaluator is turned on."
              : <>Nothing has fired yet. Alerts are checked as each candle closes — or during the candle,
                for alerts set to an intrabar frequency.</>}
          </Empty>
        ) : (
          <div className="divide-y divide-border">
            {events.map((e) => (
              <div key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 py-2.5 text-[14px]">
                <span className="w-[150px] shrink-0 font-medium text-ink">{e.title}</span>
                <span className="text-ink-muted">
                  {fmtPrice(e.price)}
                  <span className="text-ink-faint"> vs </span>
                  {fmtPrice(e.maValue)}
                </span>
                <span className={e.distancePct >= 0 ? "text-up" : "text-down"}>
                  {e.distancePct >= 0 ? "+" : ""}{e.distancePct.toFixed(2)}%
                </span>
                {/* An alert that fired mid-candle may have fired at a price the
                    finished candle never closed at. Saying so here is the honest
                    half of offering intrabar modes at all.
                    accent-is-meaning: this badge is a claim about the data, not a
                    selection. */}
                {e.intrabar && (
                  <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[11px] text-accent">
                    bar still forming
                  </span>
                )}
                <span className="ml-auto flex shrink-0 items-center gap-2 text-[11px]">
                  {/* Whether it actually reached a phone is the thing worth
                      surfacing — a fired alert nobody saw is a silent failure. */}
                  <span className={e.deliveryStatus === "delivered" ? "text-ink-faint" : "text-down"}>
                    {e.deliveryStatus === "delivered"
                      ? `sent to ${e.pushedTo} device${e.pushedTo === 1 ? "" : "s"}`
                      : e.deliveryStatus === "partial_failure"
                        ? `sent to ${e.pushedTo} · ${e.pushFailed} failed · ${e.pushPruned} pruned`
                        : e.deliveryStatus === "failed"
                          ? `delivery failed${e.pushFailed > 1 ? ` on ${e.pushFailed} devices` : ""}`
                          : e.pushPruned > 0
                            ? `no reachable device · ${e.pushPruned} pruned`
                            : "no device registered"}
                  </span>
                  <span className="text-ink-faint">{fmtAgo(e.firedAt)}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <PriceAlertModal
        open={priceOpen}
        onClose={() => setPriceOpen(false)}
        editing={null}
        symbol={newAlertSymbol}
        chartTimeframe="1h"
        initialPrice={null}
        lastPrice={null}
        onChart={false}
        existing={(alerts ?? []).filter((a) => a.symbol.toUpperCase() === newAlertSymbol.toUpperCase())}
        onSaved={(message) => { setToast(message); void refresh(); }}
      />

      <LevelAlertModal
        open={levelOpen}
        onClose={() => setLevelOpen(false)}
        symbol={newAlertSymbol}
        defaultTimeframe="1h"
        onSaved={(m) => { setToast(m); void refresh(); }}
      />

      {/*
        C14: a price alert is edited in the dialog that armed it, so the
        inventory and the chart open the same product for the same alert. No
        Pick control here — there is no chart on this page to pick from — and
        no live quote, so the dialog states no distance to one.
      */}
      <PriceAlertModal
        open={editing !== null && editsInPriceDialog(editing)}
        onClose={() => setEditing(null)}
        editing={editing !== null && editsInPriceDialog(editing) ? editing : null}
        symbol={editing?.symbol ?? newSymbol}
        chartTimeframe={editing?.timeframe ?? "1h"}
        initialPrice={null}
        lastPrice={null}
        onChart={false}
        onSaved={(message, updated) => {
          if (updated) savedEdit(updated, message);
          else { setToast(message); void refresh(); }
        }}
      />
      <AlertEditor
        alert={editing !== null && editsInPriceDialog(editing) ? null : editing}
        onClose={() => setEditing(null)}
        onSaved={(updated, message) => savedEdit(updated, message)}
        onDeleted={(_deleted, message) => { setToast(message); void refresh(); }}
      />

      <BulkEditAlertsModal
        alerts={selectedAlerts}
        open={bulkEditing}
        onClose={() => setBulkEditing(false)}
        onSaved={(message) => {
          // The selection is cleared on success for the same reason the bulk
          // actions clear it: the rows it named may no longer match the filters
          // they were picked under, and a stale selection acts on the wrong set.
          setSelected(new Set());
          setToast(message);
          void refresh();
        }}
      />

      {toast && (
        <div role="status" className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-md border border-border bg-surface px-4 py-2 text-sm text-ink shadow-xl">
          {toast}
        </div>
      )}
    </PageShell>
  );
}
