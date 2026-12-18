"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { shortReason, unresolvedCause, unresolvedIsExchangeFault, unresolvedSymbolReason } from "@/lib/errorCopy";
import { useAsk } from "@/components/AskDialog";
import { Button, Card, Notice } from "@/components/ui";
import { useIsOperator } from "@/lib/session";
import { EMPTY_FILTERS, FilterPanel, countActive, type Filters } from "@/components/scanner/FilterPanel";
import { ScreenerTable } from "@/components/scanner/ScreenerTable";
import { COLUMNS } from "@/lib/scanner/columns";
import { api } from "@/lib/scanner/api";
import { fmtAge } from "@/lib/scanner/format";
import { freshnessOf } from "@/lib/scanner/freshness";
import { INDICATOR_KEYS, TIMEFRAMES, type IndicatorKey, type MarketIdentity, type SeriesSummary, type Snapshot } from "@/lib/scanner/types";
import {
  screenerShariahIdentity, screenerShariahStatus, shariahApi, type ScreenerShariahStatus, type ShariahMode,
} from "@/lib/shariah";
import { WORKSTATION_CATEGORIES, type WorkstationCategory } from "@/lib/workstation";
import { FindMarketButton } from "@/components/tv/FindMarketButton";
import type { SymbolSearchResult } from "@/lib/api";
import { displayTicker, displayVenue } from "@/lib/instrument";

/**
 * POLISH-01: what a market found by name means for the Screener's add field.
 * The Screener scores Spot pairs on its ONE venue (Binance, or the venue the
 * service reads instead), so a match there fills the field as BASE/QUOTE;
 * anything else is said, never swapped for a pair on the Screener's venue.
 */
function screenerPick(row: SymbolSearchResult, symbol: string, market: MarketIdentity | undefined):
  { pair: string } | { refusal: string } {
  const venue = (row.venueId ?? "BINANCE").toUpperCase();
  const home = (market?.venue ?? (market?.exchange === "binance" || !market ? "BINANCE" : market.exchange)).toUpperCase();
  const homeLabel = market?.label ?? (home === "BINANCE" ? "Binance" : home);
  if (venue === home && (row.instrumentType ?? "spot") === "spot") return { pair: `${row.baseAsset}/${row.quoteAsset}` };
  const where = displayVenue(symbol) ?? row.venueId ?? "another venue";
  return { refusal: `${displayTicker(symbol)} on ${where} is not a ${homeLabel} Spot pair; the Screener scores ${homeLabel} Spot pairs only.` };
}

/** "rate-limited by the exchange ×15, network error reaching the exchange ×2" */
function failingWords(summary: SeriesSummary): string {
  return Object.entries(summary.failing_by_reason).sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason} ×${count}`).join(", ");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function ScannerPage() {
  const ask = useAsk();
  /*
   * OWNER17:LANE-D: the screener's symbol list, checklist timeframes, presets,
   * refresh and calibration are ONE installation-wide configuration (the
   * external screening service, inventory §3), so they are the operator
   * capability's controls; every account reads the shared list and keeps its
   * own filters and columns.
   */
  const operator = useIsOperator();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [showFilters, setShowFilters] = useState(false);
  const [hiddenGroups, setHiddenGroups] = useState<Set<string>>(new Set());
  const [showExtras, setShowExtras] = useState(false);
  const [presets, setPresets] = useState<string[]>([]);
  const [selectedPreset, setSelectedPreset] = useState("");
  const [newSymbol, setNewSymbol] = useState("");
  /** Why a market found by name cannot be added here (POLISH-01); null when none. */
  const [pickNote, setPickNote] = useState<string | null>(null);
  /** Exact listing identity (Binance pair or canonical id) -> this account's status (OWNER17 SH-01C). */
  const [shariahStatuses, setShariahStatuses] = useState<Map<string, ScreenerShariahStatus> | null>(null);
  const [shariahError, setShariahError] = useState<string | null>(null);
  const [shariahMode, setShariahMode] = useState<ShariahMode | null>(null);
  const [category, setCategory] = useState<WorkstationCategory>("crypto_spot");
  const [categoryFields, setCategoryFields] = useState<Array<{ id: string; label: string; semantic: string }>>([]);
  const spotCategory = category === "crypto_spot";

  const load = useCallback(async () => {
    try {
      setSnapshot(await api.screener());
      setError(null);
    } catch (nextError) {
      setError(message(nextError));
    }
  }, []);

  /**
   * The scanner service knows nothing about Shariah, so the status is joined in
   * here rather than pushed into that service. OWNER17 SH-01C: each row is read
   * by its EXACT listing identity through the server gate — the same answer
   * enforcement gives this account — so a Coinbase row gets its own listing's
   * decision and never a Binance one. Read when the set of rows changes, not
   * per 15-second refresh: classifications change on publication, not on ticks.
   */
  const shariahIdentities = useMemo(() => [...new Set((snapshot?.rows ?? [])
    .map((row) => screenerShariahIdentity(row, snapshot!))
    .filter((id): id is string => id !== null))].sort().join(","), [snapshot]);
  const loadShariah = useCallback(async (identities: string, current: () => boolean) => {
    try {
      const ids = identities ? identities.split(",") : [];
      const [statuses, mode] = await Promise.all([
        ids.length ? shariahApi.statuses(ids) : Promise.resolve([]), shariahApi.mode()]);
      // A newer set of rows was asked for meanwhile: its answer wins.
      if (!current()) return;
      setShariahStatuses(new Map(statuses.map((status) => [status.symbol, screenerShariahStatus(status)])));
      setShariahMode(mode.mode);
      setShariahError(null);
    } catch (e) {
      if (!current()) return;
      /*
       * The scanner stays fully usable without it — but it must SAY so.
       *
       * A silent null removed the Shariah Mode line and the whole status column
       * from the screen, on a product where "may I buy this" is the question
       * that line answers. Absence read as "not applicable". The enforcement
       * itself is the backend's and is unaffected either way; what was missing
       * was the statement that this screen cannot show it.
       */
      setShariahStatuses(null);
      setShariahError((e as Error).message);
    }
  }, []);

  const loadPresets = useCallback(async () => {
    try { setPresets(Object.keys((await api.presets()).presets).sort()); }
    catch { /* Snapshot reads remain useful if optional preset storage fails. */ }
  }, []);

  useEffect(() => {
    void load();
    void loadPresets();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 15_000);
    return () => window.clearInterval(id);
  }, [load, loadPresets]);

  useEffect(() => {
    let current = true;
    void loadShariah(shariahIdentities, () => current);
    return () => { current = false; };
  }, [loadShariah, shariahIdentities]);

  useEffect(() => {
    let current = true;
    void api.screenerSchema(category).then((schema) => {
      if (current) setCategoryFields(schema.fields);
    }).catch(() => { if (current) setCategoryFields([]); });
    return () => { current = false; };
  }, [category]);

  const run = async (label: string, operation: () => Promise<unknown>, after?: () => void) => {
    setBusy(label);
    setError(null);
    try {
      await operation();
      after?.();
      await Promise.all([load(), loadPresets()]);
    } catch (nextError) {
      setError(message(nextError));
    } finally {
      setBusy(null);
    }
  };

  const changeIndicatorTimeframe = (indicator: IndicatorKey, timeframe: string) =>
    run(`Updating ${indicator}`, () => api.patchConfig({ indicators: { [indicator]: { timeframe } } }));
  const changeSlot = (slot: string, timeframe: string) =>
    run(`Updating ${slot}`, () => api.patchConfig({ strategy: { timeframes: { [slot]: timeframe } } }));
  const toggleGroup = (group: string) => setHiddenGroups((current) => {
    const next = new Set(current);
    if (next.has(group)) next.delete(group);
    else next.add(group);
    return next;
  });
  const removeSymbol = (symbol: string) => {
    void ask.confirm({
      title: `Remove ${symbol} from the Screener list?`,
      body: "The list is shared, so it is removed for everyone using this Screener.",
      confirmLabel: "Remove", tone: "danger",
    }).then((ok) => {
      if (ok) void run(`Removing ${symbol}`, () => api.removeSymbol(symbol));
    });
  };

  const state = useMemo(() => {
    const rows = snapshot?.rows ?? [];
    return {
      partial: rows.filter((row) => row.state === "partial" || row.state === "no_data").length,
      unresolved: rows.filter((row) => row.state === "unresolved").length,
      // SCR-01: the service's per-row freshness, evaluated when served (stale or failed).
      stale: rows.filter((row) => { const f = freshnessOf(row); return f !== null && f.state !== "current"; }).length,
      /*
       * Whether ANY row actually resolved against the exchange.
       *
       * `snapshot.market.spot` is hard-returned true by the scanner service and
       * is therefore a statement about the request, not about the answer — so
       * "API provenance verified" printed unchanged while every one of 36 rows
       * had failed to resolve. A provenance claim that survives total failure
       * is not a provenance claim.
       */
      resolvedAny: rows.some((row) => row.state !== "unresolved"),
      /*
       * Every row unresolved for the SAME exchange-side reason (a location
       * refusal, an unreachable directory). That is one fact about the
       * exchange, not 36 facts about symbols, so it is said once above the
       * table and the rows stop offering "Remove symbol" for it.
       */
      exchangeWide: rows.length > 0
        && rows.every((row) => row.state === "unresolved" && unresolvedIsExchangeFault(row.note)
          && unresolvedCause(row.note) === unresolvedCause(rows[0]?.note)),
      firstNote: rows[0]?.note ?? null,
      total: rows.length,
    };
  }, [snapshot]);
  /**
   * The snapshot the table renders, with the Shariah status joined onto each
   * row by its exact listing identity. A row with no exact identity, or no
   * answer, reads UNKNOWN — never another venue's classification.
   */
  const shariahSnapshot = useMemo(() => {
    if (!snapshot || !shariahStatuses) return snapshot;
    return {
      ...snapshot,
      rows: snapshot.rows.map((row) => {
        const identity = screenerShariahIdentity(row, snapshot);
        return { ...row, shariah: (identity && shariahStatuses.get(identity)) || ("UNKNOWN" as const) };
      }),
    };
  }, [snapshot, shariahStatuses]);

  /*
   * DATA-06 / SH-01C: Shariah decisions belong to one exact listing (a ticker
   * on another venue may be a different project). When no row on this venue can
   * be named exactly (Kraken keeps its own codes), every row is UNKNOWN and the
   * "eligible only" toggle would just empty the table; it is disabled and says
   * why instead. No ruling is borrowed.
   */
  const shariahVenueAssessed = !snapshot || snapshot.exchange.toLowerCase() === "binance"
    || shariahIdentities.length > 0;
  const categoryLabel = WORKSTATION_CATEGORIES.find((item) => item.id === category)?.label ?? category;
  const marketLabel = spotCategory
    ? snapshot?.market.spot
      ? `${snapshot.market.label ?? (snapshot.market.exchange === "binance" ? "Binance" : snapshot.market.exchange)} Spot`
      // Before the snapshot names its venue: say only what is known.
      : "Crypto Spot"
    : categoryLabel;

  /*
   * The service is gone and nothing has ever loaded. One state, said once:
   * the toolbar of refresh, timeframe, preset and add-symbol controls is
   * withheld — every one of them would call the same dead service — and the
   * body explains what is unavailable and offers the one action that can
   * help. It used to render the whole toolbar over a blank table with the
   * same failure written in two places.
   */
  const unavailable = spotCategory && snapshot === null && error !== null;
  if (unavailable) {
    const unconfigured = /not configured/i.test(error);
    return (
      <div className="ts-app scanner-workspace flex h-full min-h-0 flex-col bg-bg">
        <header className="border-b border-border bg-surface px-3 py-2">
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold text-ink">Market Screener</h1>
            <span className="rounded-md border border-border-strong bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-ink-muted">
              {marketLabel}
            </span>
            <select value={category} onChange={(event) => setCategory(event.target.value as WorkstationCategory)}
              className="scanner-select" aria-label="Screener market category">
              {WORKSTATION_CATEGORIES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </div>
        </header>
        {/*
          On a panel, as every other page's feedback is — this was a bare
          paragraph on the grey ground — and in the shared error notice, with
          the reported cause on hover. The copy names only what this reader can
          use.
        */}
        <div className="flex-1 p-3 sm:p-6">
          <Card className="mx-auto max-w-xl">
            <div className="space-y-3 p-4">
              <Notice tone="error" role="alert">
                <span className="font-medium">
                  {unconfigured ? "The Screener is not set up on this install." : "Screener service unavailable."}
                </span>{" "}
                {/* REV-UX-01: this line was the raw thrown message. */}
                <span title={error}>{shortReason(error)}</span>
              </Notice>
              <p className="text-sm leading-6 text-ink-muted">
                {unconfigured
                  ? "Screening runs in a separate service that this Platform has not been pointed at. The chart and alerts do not depend on it."
                  : "The screening service did not answer. The chart and alerts do not depend on it; this page will work again once the service is reachable."}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void load()}>Retry</Button>
                {unconfigured && operator && (
                  <a href="/operations"><Button>Operations</Button></a>
                )}
              </div>
            </div>
          </Card>
        </div>
      </div>
    );
  }

  return (
    <div className="ts-app scanner-workspace flex h-full min-h-0 flex-col bg-bg">
      <header className="border-b border-border bg-surface px-3 py-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
          <div className="mr-1 min-w-[220px]">
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-semibold text-ink">Market Screener</h1>
              <span className="rounded-md border border-border-strong bg-surface-2 px-1.5 py-0.5 font-medium text-ink-muted">
                {marketLabel}
              </span>
            </div>
            {/*
              "market identity loading" is a claim that something is still
              happening. Once the scanner service has failed, nothing is: the
              snapshot stays null, and this line sat next to a "Scanner service
              unavailable" banner insisting it was still loading.
            */}
            <p className="mt-0.5 text-[11px] text-ink-muted">
              {spotCategory ? "Exact Spot instruments" : "Separate market semantics"} · {!spotCategory
                ? "no compatible compute snapshot installed"
                : error ? "market identity unknown"
                  : !snapshot ? "market identity loading"
                    : !state.resolvedAny
                      ? state.total === 0
                        ? "no instruments in this snapshot"
                        : "no instrument resolved against the exchange"
                      : snapshot.market.spot ? "API provenance verified"
                        : "market identity unknown"}
            </p>
          </div>

          <label className="flex items-center gap-1 text-ink-muted">
            <span>Category</span>
            <select value={category} onChange={(event) => setCategory(event.target.value as WorkstationCategory)}
              className="scanner-select" aria-label="Screener market category">
              {WORKSTATION_CATEGORIES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          {!spotCategory && (
            <span role="status" className="rounded border border-warn/40 bg-warn/10 px-2 py-1 text-warn">
              {categoryLabel} fields are category-specific; this installed compute service has no compatible snapshot.
            </span>
          )}
          {spotCategory && <>
          <span className="text-ink-muted">
            {snapshot
              ? `${snapshot.rows.length} symbols · refreshed ${fmtAge(snapshot.last_refresh_at)}`
              : error ? "No snapshot loaded" : "Loading cached snapshot…"}
          </span>
          {state.partial > 0 && <span className="text-warn">Partial/no data {state.partial}</span>}
          {state.unresolved > 0 && <span className="text-warn">Unresolved {state.unresolved}</span>}
          {state.stale > 0 && <span className="text-warn" data-screener-stale-rows
            data-help="Rows whose latest read failed or whose data stops more than two bars ago. They show their last valid values, marked, after the current rows.">Stale rows {state.stale}</span>}
          {/* The same failing-series record Operations reads from /api/health. */}
          {(snapshot?.series_summary?.failing ?? 0) > 0 && (
            <span className="text-warn" data-screener-failing-series tabIndex={0}
              data-help={failingWords(snapshot!.series_summary!)}
              aria-label={`Failing series ${snapshot!.series_summary!.failing} of ${snapshot!.series_summary!.total}: ${failingWords(snapshot!.series_summary!)}`}>
              Failing series {snapshot!.series_summary!.failing} of {snapshot!.series_summary!.total}
            </span>
          )}

          {operator && (
            <button disabled={busy !== null} onClick={() => void run("Refreshing", () => api.refresh(false))}
              className="scanner-control" data-tooltip="Refresh"
              data-help="Ask the screening service for bars that closed since the last refresh. The table also reloads by itself every 15 seconds.">
              {busy === "Refreshing" ? "Refreshing…" : "Refresh"}
            </button>
          )}

          {snapshot?.strategy.enabled && !operator && (
            <span className="text-ink-muted"
              data-help="The checklist scores each symbol on these three timeframes. They are shared settings, chosen by this installation's operator.">
              Checklist timeframes {(["1h", "15m", "5m"] as const)
                .map((slot) => snapshot.strategy.timeframes[slot] ?? slot).join(" · ")}
            </span>
          )}
          {snapshot?.strategy.enabled && operator && (
            <span className="flex items-center gap-1"
              data-help="The checklist scores each symbol on three timeframes: a higher one for trend, a middle one and a lower one for timing. Changing one rescores every row for everyone using the Screener.">
              <span className="text-ink-muted">Checklist timeframes</span>
              {(["1h", "15m", "5m"] as const).map((slot) => (
                <label key={slot} className="flex items-center gap-1">
                  <span className="sr-only">{slot} checklist slot</span>
                  <select aria-label={`${slot} checklist slot timeframe`}
                    value={snapshot.strategy.timeframes[slot] ?? slot} disabled={busy !== null}
                    onChange={(event) => void changeSlot(slot, event.target.value)} className="scanner-select">
                    {TIMEFRAMES.map((timeframe) => <option key={timeframe}>{timeframe}</option>)}
                  </select>
                </label>
              ))}
            </span>
          )}

          {operator && <details className="relative">
            <summary className="scanner-control cursor-pointer list-none" data-tooltip="Indicator timeframes"
              data-help="The timeframe each single-timeframe column (EMA, RSI, MACD and the rest) is calculated on. Shared: a change applies for everyone.">
              Indicator timeframes
            </summary>
            <div className="absolute right-0 z-20 mt-1 grid w-56 gap-1 rounded border border-border bg-surface p-2 shadow-lg">
              {snapshot && INDICATOR_KEYS.map((indicator) => (
                <label key={indicator} className="flex items-center justify-between gap-2 text-ink-muted">
                  <span className="uppercase">{indicator}</span>
                  <select value={snapshot.indicators[indicator]?.timeframe ?? "1h"} disabled={busy !== null}
                    onChange={(event) => void changeIndicatorTimeframe(indicator, event.target.value)}
                    className="scanner-select" aria-label={`${indicator} indicator timeframe`}>
                    {TIMEFRAMES.map((timeframe) => <option key={timeframe}>{timeframe}</option>)}
                  </select>
                </label>
              ))}
            </div>
          </details>}

          <button onClick={() => setShowExtras((value) => !value)} className="scanner-control"
            data-help="Show or hide the secondary columns each group keeps folded. Only your view changes.">
            {showExtras ? "Fewer columns" : "More columns"}
          </button>
          <button onClick={() => setShowFilters((value) => !value)} className="scanner-control"
            data-help="Hide rows that do not meet conditions you set, for example RSI below 30. Only your view changes.">
            Filters{countActive(filters) ? ` (${countActive(filters)})` : ""}
          </button>

          {operator && <>
          <span className="flex items-center gap-1">
            <label className="sr-only" htmlFor="scanner-symbol">Add Spot symbol</label>
            <input id="scanner-symbol" value={newSymbol} onChange={(event) => { setNewSymbol(event.target.value); setPickNote(null); }}
              placeholder="ADD/USDT" className="scanner-input w-28"
              data-help="Add a Spot pair to the Screener, written BASE/QUOTE, for example DOGE/USDT. The list is shared by everyone." />
            <button disabled={busy !== null || !newSymbol.trim()} className="scanner-control"
              onClick={() => void run("Adding symbol", () => api.addSymbol(newSymbol.trim()), () => setNewSymbol(""))}>
              Add
            </button>
            <FindMarketButton className="h-7 px-2 text-xs" ariaLabel="Find a Spot pair to add by name"
              help="Search by ticker or name, for example Solana, or browse A to Z. A pair on the Screener's exchange fills the field; press Add to add it."
              onPick={(symbol, row) => {
                const pick = screenerPick(row, symbol, snapshot?.market);
                if ("pair" in pick) { setNewSymbol(pick.pair); setPickNote(null); } else setPickNote(pick.refusal);
              }} />
            {pickNote && <span role="status" className="text-xs text-ink-muted" data-screener-pick-note>{pickNote}</span>}
          </span>

          <span className="flex items-center gap-1">
            <select aria-label="Screener preset" className="scanner-select" value={selectedPreset}
              onChange={(event) => setSelectedPreset(event.target.value)}
              data-help="A preset is a saved set of timeframes and indicator settings. Load applies one for everyone; Save stores the current settings under a name.">
              <option value="">Preset…</option>
              {presets.map((preset) => <option key={preset}>{preset}</option>)}
            </select>
            <button className="scanner-control" disabled={!selectedPreset || busy !== null}
              onClick={() => void run("Loading preset", () => api.loadPreset(selectedPreset))}>Load</button>
            <button className="scanner-control" disabled={busy !== null} onClick={() => {
              void ask.promptFor({
                title: "Save Screener preset",
                label: "Save the current indicator configuration as",
                placeholder: "Preset name", confirmLabel: "Save",
              }).then((name) => {
                const trimmed = name?.trim();
                if (trimmed) void run("Saving preset", () => api.savePreset(trimmed), () => setSelectedPreset(trimmed));
              });
            }}>Save</button>
            <button className="scanner-control" disabled={!selectedPreset || busy !== null} onClick={() => {
              void ask.confirm({
                title: `Delete Screener preset “${selectedPreset}”?`,
                body: "The preset is shared, so it is deleted for everyone.",
                confirmLabel: "Delete", tone: "danger",
              }).then((ok) => {
                if (ok) void run("Deleting preset", () => api.deletePreset(selectedPreset), () => setSelectedPreset(""));
              });
            }}>Delete</button>
          </span>
          </>}
          {!operator && (
            <span className="text-ink-faint"
              data-help="The symbol list, timeframes and presets are shared by the whole installation and set by its operator. Filters and columns are yours to change.">
              Shared list · view only
            </span>
          )}
          </>}
        </div>

        {spotCategory && !shariahStatuses && shariahError && (
          <p role="alert" className="mt-1 text-xs text-warn">
            Shariah classifications could not be read, so the status column and Shariah Mode are
            not shown here. This screen only reports them — buying is gated by the server either
            way. <span className="text-ink-faint" title={shariahError}>{shortReason(shariahError)}</span>
          </p>
        )}
        {spotCategory && shariahStatuses && (
          <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
            <span>
              Shariah Mode is {shariahMode === "enforce" ? <span className="text-up">ON</span> : "OFF"}
              {shariahMode === "enforce" ? " — only ELIGIBLE assets can be bought." : ""}
            </span>
            <button
              className="scanner-control"
              disabled={!shariahVenueAssessed}
              aria-describedby={shariahVenueAssessed ? undefined : "screener-shariah-venue"}
              onClick={() => setFilters((old) => {
                const showingEligibleOnly = old.categorical.shariah?.length === 1
                  && old.categorical.shariah[0] === "ELIGIBLE";
                const next = { ...old.categorical };
                if (showingEligibleOnly) delete next.shariah; else next.shariah = ["ELIGIBLE"];
                return { ...old, categorical: next };
              })}
            >
              {filters.categorical.shariah?.length === 1 && filters.categorical.shariah[0] === "ELIGIBLE"
                ? "Show all statuses" : "Shariah-eligible only"}
            </button>
            {!shariahVenueAssessed && (
              <span id="screener-shariah-venue" data-screener-shariah-venue>
                Shariah decisions cover exact listings; {marketLabel} rows cannot be matched to one yet, so they are unassessed (UNKNOWN).
              </span>
            )}
          </p>
        )}
        {spotCategory && busy && busy !== "Refreshing" && <p role="status" className="mt-1 text-xs text-ink-muted">{busy}…</p>}
        {/*
          TVP8: this was `Scanner: {error}` — the raw thrown message with a
          three-letter prefix, and no sentence a reader can act on. The cause
          is the tooltip now, which is where a bug report gets it.
        */}
        {spotCategory && error && (
          <p role="alert" title={error} className="mt-1 text-xs text-down">
            The Screener did not answer. {shortReason(error)}
          </p>
        )}
        {spotCategory && snapshot?.last_refresh_error && !state.exchangeWide && <p role="alert" className="mt-1 text-xs text-down">Last refresh: {snapshot.last_refresh_error}</p>}
        {spotCategory && state.exchangeWide && (
          <div className="mt-2" data-screener-exchange-wide>
            <Notice tone="warn" role="status">
              <span className="font-medium">No row can be scored right now.</span>{" "}
              <span title={state.firstNote ?? snapshot?.last_refresh_error ?? ""}>{unresolvedSymbolReason(state.firstNote)}</span>{" "}
              The {state.total} symbols stay on the list. They can be scored when the exchange is reachable again.
              The Chart does not depend on this: <a href="/chart" className="underline">open the Chart</a> and
              search for a symbol to see which sources can show it from here.
            </Notice>
          </div>
        )}
        {spotCategory && (snapshot?.unverified_symbols.length ?? 0) > 0 && (
          <div role="status" aria-live="polite">
            {snapshot?.unverified_symbols.map((item) => (
              <p key={item.raw} className="mt-1 text-xs text-warn">Unverified {item.raw} — {item.note}</p>
            ))}
          </div>
        )}
      </header>

      <div className="flex min-h-0 flex-1">
        {!spotCategory ? (
          <div className="grid flex-1 place-items-center p-6 text-center">
            <div><p className="text-sm font-medium text-ink">No {categoryLabel} snapshot on this installation</p>
              <p className="mt-2 max-w-lg text-xs leading-5 text-ink-muted">The workstation keeps separate field contracts for each market category. It does not reuse Spot volume, 24×7 sessions or crypto indicators where those semantics do not apply.</p>
              {categoryFields.length > 0 && <div aria-label={`${categoryLabel} field contract`} className="mt-4 flex max-w-lg flex-wrap justify-center gap-1.5">
                {categoryFields.map((field) => <span key={field.id} title={field.semantic}
                  className="rounded border border-border bg-surface px-2 py-1 text-[11px] text-ink-muted">{field.label}</span>)}
              </div>}</div>
          </div>
        ) : shariahSnapshot ? (
          <ScreenerTable snapshot={shariahSnapshot} filters={filters} hiddenGroups={hiddenGroups}
            showExtras={showExtras} onToggleGroup={toggleGroup}
            onTimeframeChange={changeIndicatorTimeframe} busy={busy !== null}
            onRemoveSymbol={operator ? removeSymbol : undefined} causeShownAbove={state.exchangeWide} />
        ) : (
          <div className="grid flex-1 place-items-center p-6 text-sm text-ink-muted">
            <div className="text-center">
              <p>{error ? "Screener service unavailable." : "Loading the Screener…"}</p>
              {error && <button className="scanner-control mt-3" onClick={() => void load()}>Retry</button>}
            </div>
          </div>
        )}
        {showFilters && spotCategory && <FilterPanel specs={COLUMNS} filters={filters} onChange={setFilters}
          onClose={() => setShowFilters(false)} />}
      </div>

      <footer className="border-t border-border bg-surface px-3 py-1 text-[11px] text-ink-muted">
        {spotCategory
          ? "Checklist percentages are the share of conditions passing, not probabilities. Confluence Score is not a probability. Empirical calibration is separate and appears only when its sample fingerprint matches current settings."
          : `${categoryLabel} does not reuse Spot fields. A compatible category snapshot is required before rows or filters appear.`}
      </footer>
    </div>
  );
}
