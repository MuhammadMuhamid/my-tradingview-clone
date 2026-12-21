"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { shortReason, unresolvedCause, unresolvedIsExchangeFault, unresolvedSymbolReason } from "@/lib/errorCopy";
import { useAsk } from "@/components/AskDialog";
import { Button, Card, Chip, Notice, PAGE_TAB } from "@/components/ui";
import { useIsOperator } from "@/lib/session";
import { EMPTY_FILTERS, FilterPanel, countActive, type Filters } from "@/components/scanner/FilterPanel";
import { ScreenerTable } from "@/components/scanner/ScreenerTable";
import { COLUMNS, COLUMN_SET_LABELS } from "@/lib/scanner/columns";
import { api, isWarming, MINE_LIMITS } from "@/lib/scanner/api";
import { fmtAge } from "@/lib/scanner/format";
import { freshnessOf, isCurrent } from "@/lib/scanner/freshness";
import {
  INDICATOR_KEYS, TIMEFRAMES, type IndicatorKey, type MarketIdentity, type PersonalScreener, type ScreenerColumnSet,
  type ScreenerPreferences, type SeriesSummary, type Snapshot,
} from "@/lib/scanner/types";
import {
  screenerShariahIdentity, screenerShariahStatus, shariahApi, type ShariahMode, type ShariahSymbolStatus,
} from "@/lib/shariah";
import { WORKSTATION_CATEGORIES, type WorkstationCategory } from "@/lib/workstation";
import { FindMarketButton } from "@/components/tv/FindMarketButton";
import {
  api as platformApi, isStaleRevision, revisionedApi, WATCHLISTS_CHANGED_EVENT, type ServerWatchlist, type SymbolSearchResult,
} from "@/lib/api";
import { canonicalizeLegacySpotSymbol, displayTicker, displayVenue } from "@/lib/instrument";

/** R20-02: the server's own default, used when the account's choice cannot be read. */
const DEFAULT_PREFERENCES: ScreenerPreferences = { watchlistId: null, columnSet: "overview" };
const VIEWS: readonly ScreenerColumnSet[] = ["overview", "performance", "technicals", "checklist"];
/** An own list is re-scored at most this often while the page is visible (the server caches 60 s). */
const OWN_LIST_POLL_MS = 120_000;
const NEW_LIST = "__new";
type OwnScan = Extract<PersonalScreener, { rows: unknown }>;

/**
 * R22-04: an own list's table from its own scan alone. The settings come with
 * the scan, so the rows show even while the shared starter table is still
 * being built (measured on a cold preview: four 15 s timeouts of /api/scanner
 * in a row, while the own list's scan was already done).
 */
function ownListSnapshot(scan: OwnScan, settings: NonNullable<OwnScan["settings"]>): Snapshot {
  return {
    exchange: "", market: { exchange: "", market_type: "", contract_type: null, linear: false, spot: false },
    generated_at: scan.computedAt, last_refresh_at: scan.computedAt, last_refresh_error: null,
    timeframes: scan.timeframes, ...settings, unverified_symbols: [], rows: scan.rows, compute_ms: 0,
  };
}

/** R22-04: which venues' reads failed in an own list's scan, and for how many of its markets. */
function unreadVenues(scan: OwnScan): Array<[string, number]> {
  const venues = new Map<string, number>();
  for (const row of scan.rows) {
    // A failed read only: a market that answered with no bars is not a provider failure.
    if (freshnessOf(row)?.state !== "failed") continue;
    const venue = row.market?.label ?? row.market?.exchange ?? "a provider";
    venues.set(venue, (venues.get(venue) ?? 0) + 1);
  }
  return [...venues];
}

/** The same identity rule the server's own-list scan uses (canonical id, or a legacy Binance pair). */
function sameListEntry(entry: string, key: string): boolean {
  return (canonicalizeLegacySpotSymbol(entry) ?? entry).toLowerCase() === key.toLowerCase();
}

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
  const [warming, setWarming] = useState<{ seconds: number; retryMs: number } | null>(null);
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
  const [shariahStatuses, setShariahStatuses] = useState<Map<string, ShariahSymbolStatus> | null>(null);
  /** The row identities the statuses above answer (R25: rows outside it are "not read yet", not UNKNOWN). */
  const [shariahLoadedFor, setShariahLoadedFor] = useState<string | null>(null);
  const [shariahError, setShariahError] = useState<string | null>(null);
  const [shariahMode, setShariahMode] = useState<ShariahMode | null>(null);
  const [category, setCategory] = useState<WorkstationCategory>("crypto_spot");
  const [categoryFields, setCategoryFields] = useState<Array<{ id: string; label: string; semantic: string }>>([]);
  const spotCategory = category === "crypto_spot";
  /*
   * R20-02: the account's own list and view. `preferences` is null until read
   * (the table waits, so a saved Strategy checklist never flashes Overview).
   */
  const [preferences, setPreferences] = useState<ScreenerPreferences | null>(null);
  const [lists, setLists] = useState<ServerWatchlist[]>([]);
  const [mine, setMine] = useState<PersonalScreener | null>(null);
  const [mineError, setMineError] = useState<string | null>(null);
  /** Outcome of the last own-list action (added, already listed, could not save). */
  const [listNote, setListNote] = useState<string | null>(null);
  const mineSeq = useRef(0);
  /** R22-04: the own-list read in flight (one at a time; cancelled on leaving the list). */
  const mineAbort = useRef<AbortController | null>(null);
  /** When the read in flight started (null: none) — the real elapsed time is shown, never a made-up progress. */
  const [mineStartedAt, setMineStartedAt] = useState<number | null>(null);
  const [, setClock] = useState(0);
  const ownListId = preferences?.watchlistId ?? null;
  const ownListRef = useRef<string | null>(null);
  ownListRef.current = ownListId;
  /** Whether the shared table is what is shown (its 15-second poll runs only then). */
  const starterShownRef = useRef(true);
  const columnSet = preferences?.columnSet ?? DEFAULT_PREFERENCES.columnSet;

  const load = useCallback(async () => {
    try {
      const body = await api.screener();
      if (isWarming(body)) {
        // R22: the service is building its first table after a restart — say so, and ask again soon.
        setWarming({ seconds: Math.max(0, Math.round((body.warming.now - body.warming.since) / 1000)),
          retryMs: Math.min(Math.max(body.warming.retry_after_ms, 1_000), 10_000) });
        setError(null);
        return;
      }
      setWarming(null);
      setSnapshot(body);
      setError(null);
    } catch (nextError) {
      setError(message(nextError));
    }
  }, []);
  useEffect(() => {
    if (!warming) return;
    const id = window.setTimeout(() => void load(), warming.retryMs);
    return () => window.clearTimeout(id);
  }, [warming, load]);

  /*
   * R20-02: what the table shows. On an own list: the shared snapshot's
   * settings (strategy, indicator timeframes, scoring) with the list's own
   * scored rows — the same calculation, never a second scanner. A list the
   * server no longer finds falls back to the starter list, said once.
   */
  const ownList: OwnScan | null = ownListId && mine?.universe.kind === "watchlist"
    && mine.preferences.watchlistId === ownListId ? mine as OwnScan : null;
  const ownListGone = Boolean(ownListId && mine?.universe.kind === "starter");
  const onStarter = !ownListId || ownListGone;
  // The shared table's 15-second poll runs on the starter list, and also while no shared
  // snapshot is held at all: an own list borrows its settings and cannot show rows without it.
  starterShownRef.current = onStarter || snapshot === null;
  const viewSnapshot = useMemo<Snapshot | null>(() => {
    if (onStarter) return snapshot;
    if (!ownList) return null;
    // R22-04: the scan's own settings first (what its rows were scored with); the shared table only for an older server.
    if (ownList.settings) return ownListSnapshot(ownList, ownList.settings);
    if (!snapshot) return null;
    return {
      ...snapshot, rows: ownList.rows, last_refresh_at: ownList.computedAt, last_refresh_error: null,
      unverified_symbols: [], series_summary: undefined, freshness: undefined,
    };
  }, [onStarter, snapshot, ownList]);

  // An own list's scan arrived without settings (older server) and the shared ones never did: ask again now.
  const ownScanned = ownList !== null && !ownList.settings;
  useEffect(() => { if (ownScanned && snapshot === null) void load(); }, [ownScanned, snapshot, load]);

  /**
   * The scanner service knows nothing about Shariah, so the status is joined in
   * here rather than pushed into that service. OWNER17 SH-01C: each row is read
   * by its EXACT listing identity through the server gate — the same answer
   * enforcement gives this account — so a Coinbase row gets its own listing's
   * decision and never a Binance one. Read when the set of rows changes, not
   * per 15-second refresh: classifications change on publication, not on ticks.
   */
  const shariahIdentities = useMemo(() => [...new Set((viewSnapshot?.rows ?? [])
    .map((row) => screenerShariahIdentity(row, viewSnapshot!))
    .filter((id): id is string => id !== null))].sort().join(","), [viewSnapshot]);
  const loadShariah = useCallback(async (identities: string, current: () => boolean) => {
    try {
      const ids = identities ? identities.split(",") : [];
      const [statuses, mode] = await Promise.all([
        ids.length ? shariahApi.statuses(ids) : Promise.resolve([]), shariahApi.mode()]);
      // A newer set of rows was asked for meanwhile: its answer wins.
      if (!current()) return;
      setShariahStatuses(new Map(statuses.map((status) => [status.symbol, status])));
      setShariahLoadedFor(identities);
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
      // The shared table's 15-second poll is for the shared list; an own list has its own (below).
      if (document.visibilityState === "visible" && starterShownRef.current) void load();
    }, 15_000);
    return () => window.clearInterval(id);
  }, [load, loadPresets]);

  const loadLists = useCallback(async () => {
    try { setLists(await platformApi.listWatchlists()); } catch { /* the chooser keeps what it had */ }
  }, []);

  useEffect(() => {
    let current = true;
    void api.preferences().then((value) => { if (current) setPreferences(value); },
      () => { if (current) setPreferences(DEFAULT_PREFERENCES); });
    void loadLists();
    const onChanged = () => void loadLists();
    window.addEventListener(WATCHLISTS_CHANGED_EVENT, onChanged);
    return () => { current = false; window.removeEventListener(WATCHLISTS_CHANGED_EVENT, onChanged); };
  }, [loadLists]);

  /**
   * The own list, scored by the server (bounded, cached; `refresh` asks for a new scan).
   *
   * R22-04: one read at a time. A poll while one is in flight is dropped (the
   * answer is coming); a refresh — Refresh, or the list just edited — replaces
   * it. The read is cancelled when the page leaves the list, and bounded by
   * MINE_LIMITS.timeoutMs.
   */
  const loadMine = useCallback(async (refresh = false) => {
    if (mineAbort.current) {
      if (!refresh) return;
      mineAbort.current.abort();
    }
    const token = ++mineSeq.current;
    const controller = new AbortController();
    mineAbort.current = controller;
    let timedOut = false;
    const limit = MINE_LIMITS.timeoutMs;
    const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, limit);
    setMineStartedAt(Date.now());
    try {
      const next = await api.mine(refresh, controller.signal);
      if (token !== mineSeq.current) return;
      // The stored choice changed elsewhere (another tab): follow it rather than wait for a list never scanned.
      if (next.preferences.watchlistId !== ownListRef.current) setPreferences(next.preferences);
      setMine(next);
      setMineError(null);
    } catch (nextError) {
      if (token !== mineSeq.current) return;
      setMineError(timedOut
        ? `Scoring did not finish within ${limit / 1000} s, so it was stopped. The market data services may be slow right now.`
        : message(nextError));
    } finally {
      window.clearTimeout(timer);
      if (mineAbort.current === controller) mineAbort.current = null;
      if (token === mineSeq.current) setMineStartedAt(null);
    }
  }, []);

  useEffect(() => {
    const leave = () => { mineSeq.current += 1; mineAbort.current?.abort(); mineAbort.current = null; setMineStartedAt(null); };
    if (!ownListId) { leave(); setMine(null); setMineError(null); return; }
    setMine(null);
    setMineError(null);
    void loadMine();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadMine();
    }, OWN_LIST_POLL_MS);
    return () => { window.clearInterval(id); leave(); };
  }, [ownListId, loadMine]);

  // R22-04: while a scan is in flight, the elapsed seconds are redrawn once a second.
  useEffect(() => {
    if (mineStartedAt === null) return;
    const id = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [mineStartedAt]);
  const scoringSeconds = mineStartedAt === null ? 0 : Math.max(0, Math.floor((Date.now() - mineStartedAt) / 1_000));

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


  /** R20-02: save one preference change; the page follows the server's stored answer. */
  const savePreferences = async (change: Partial<ScreenerPreferences>) => {
    /*
     * A view applies at once. A LIST applies only once stored: the server scans
     * the stored list (review M1), so switching before the save confirms would
     * scan the old one — and an unsaved list could not be scanned at all.
     */
    const listChange = change.watchlistId !== undefined;
    if (!listChange) setPreferences((old) => ({ ...(old ?? DEFAULT_PREFERENCES), ...change }));
    try {
      setPreferences(await api.setPreferences(change));
      setListNote(null);
    } catch (nextError) {
      setListNote(listChange
        ? `Your list choice could not be saved, so the Screener stays on its current list. ${shortReason(message(nextError))}`
        : `Your choice could not be saved, so it lasts only until you leave this page. ${shortReason(message(nextError))}`);
    }
  };

  const chooseList = async (value: string) => {
    setListNote(null);
    if (value !== NEW_LIST) { await savePreferences({ watchlistId: value || null }); return; }
    const name = (await ask.promptFor({
      title: "New Screener list", label: "List name", placeholder: "For example: US tech, FX majors",
      confirmLabel: "Create",
    }))?.trim();
    if (!name) return;
    setBusy("Creating list");
    try {
      // Read the lists now: a list of this name may exist (made in another tab), and saving by name would empty it.
      const current = await platformApi.listWatchlists();
      setLists(current);
      if (current.some((item) => item.name.trim().toUpperCase() === name.toUpperCase())) {
        setListNote(`You already have a list called ${name}. Choose it from the list menu.`);
        return;
      }
      const created = await platformApi.upsertWatchlist({ name, symbols: [] });
      await loadLists();
      window.dispatchEvent(new window.Event(WATCHLISTS_CHANGED_EVENT));
      await savePreferences({ watchlistId: created.id });
    } catch (nextError) {
      setListNote(`The list could not be created. ${shortReason(message(nextError))}`);
    } finally {
      setBusy(null);
    }
  };

  /** Change this account's own list (at the revision just read, so a change made elsewhere is not undone). */
  const editOwnList = async (label: string, edit: (row: ServerWatchlist) => string[] | string) => {
    if (!ownListId) return;
    setBusy(label);
    setListNote(null);
    try {
      const row = (await platformApi.listWatchlists()).find((item) => item.id === ownListId);
      if (!row) { setListNote("That list no longer exists."); return; }
      const next = edit(row);
      if (typeof next === "string") { setListNote(next); return; }
      await revisionedApi.updateWatchlist(row.id, { symbols: next }, row.revision);
      await loadLists();
      window.dispatchEvent(new window.Event(WATCHLISTS_CHANGED_EVENT));
      await loadMine(true);
    } catch (nextError) {
      setListNote(isStaleRevision(nextError) ? "This list changed elsewhere; it has been reloaded. Try again."
        : `The list could not be changed. ${shortReason(message(nextError))}`);
      void loadLists();
    } finally {
      setBusy(null);
    }
  };
  const addToOwnList = (symbol: string) => void editOwnList("Adding market", (row) =>
    row.symbols.some((entry) => sameListEntry(entry, canonicalizeLegacySpotSymbol(symbol) ?? symbol))
      ? `${displayTicker(symbol)} is already on ${row.name}.` : [...row.symbols, symbol]);
  const removeFromOwnList = (key: string) => {
    void ask.confirm({
      title: `Remove ${displayTicker(key)} from ${listName}?`,
      body: "Only your list changes. The market stays on your other lists and on the chart.",
      confirmLabel: "Remove", tone: "danger",
    }).then((ok) => {
      if (ok) void editOwnList("Removing market", (row) => row.symbols.filter((entry) => !sameListEntry(entry, key)));
    });
  };

  const state = useMemo(() => {
    const rows = viewSnapshot?.rows ?? [];
    return {
      partial: rows.filter((row) => row.state === "partial" || row.state === "no_data").length,
      unresolved: rows.filter((row) => row.state === "unresolved").length,
      // SCR-01: the service's per-row freshness, evaluated when served (stale or failed).
      // R20-02: a closed session's latest values are not stale (isCurrent).
      stale: rows.filter((row) => freshnessOf(row) !== null && !isCurrent(row)).length,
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
  }, [viewSnapshot]);
  /**
   * The snapshot the table renders, with the Shariah status joined onto each
   * row by its exact listing identity. A row with no exact identity, or no
   * answer, reads UNKNOWN — never another venue's classification.
   */
  const shariahSnapshot = useMemo(() => {
    if (!viewSnapshot) return viewSnapshot;
    /*
     * R25 (pages review F5, P-54): while this set of rows' statuses is still being read, a row
     * shows "—" (not read yet), never UNKNOWN — UNKNOWN is a status with a meaning ("no
     * registry identity"), and flashing it on every row after a view switch said something false.
     */
    if (!shariahStatuses) {
      if (shariahError) return viewSnapshot;
      return { ...viewSnapshot, rows: viewSnapshot.rows.map((row) => ({ ...row, shariah: undefined, shariah_reason: null })) };
    }
    const pending = shariahLoadedFor !== shariahIdentities;
    return {
      ...viewSnapshot,
      rows: viewSnapshot.rows.map((row) => {
        const identity = screenerShariahIdentity(row, viewSnapshot);
        const status = identity ? shariahStatuses.get(identity) : undefined;
        if (!status && identity && pending) return { ...row, shariah: undefined, shariah_reason: null };
        return { ...row, shariah: screenerShariahStatus(status), shariah_reason: status?.buyBlockedReason ?? null };
      }),
    };
  }, [viewSnapshot, shariahStatuses, shariahError, shariahLoadedFor, shariahIdentities]);

  /*
   * DATA-06 / SH-01C: Shariah decisions belong to one exact listing (a ticker
   * on another venue may be a different project). When no row on this venue can
   * be named exactly (Kraken keeps its own codes), every row is UNKNOWN and the
   * "eligible only" toggle would just empty the table; it is disabled and says
   * why instead. No ruling is borrowed.
   */
  const shariahVenueAssessed = !snapshot || !onStarter || snapshot.exchange.toLowerCase() === "binance"
    || shariahIdentities.length > 0;
  /*
   * R20-09: under Shariah Mode the Screener opens on the eligible universe
   * (once per visit, and only where rows can be matched to a decision — an
   * unassessed venue would just empty the table). "Show all statuses" stays
   * one click away as the explicit research view; a row is never a trade
   * authorization either way, and the server gate decides every BUY.
   */
  const eligibleOnly = filters.categorical.shariah?.length === 1 && filters.categorical.shariah[0] === "ELIGIBLE";
  const toggleEligibleOnly = () => setFilters((old) => {
    const showingEligibleOnly = old.categorical.shariah?.length === 1 && old.categorical.shariah[0] === "ELIGIBLE";
    const next = { ...old.categorical };
    if (showingEligibleOnly) delete next.shariah; else next.shariah = ["ELIGIBLE"];
    return { ...old, categorical: next };
  });
  const shariahDefaultApplied = useRef(false);
  useEffect(() => {
    if (shariahDefaultApplied.current || shariahMode !== "enforce" || !shariahStatuses || !shariahVenueAssessed) return;
    shariahDefaultApplied.current = true;
    setFilters((old) => old.categorical.shariah
      ? old : { ...old, categorical: { ...old.categorical, shariah: ["ELIGIBLE"] } });
  }, [shariahMode, shariahStatuses, shariahVenueAssessed]);
  const categoryLabel = WORKSTATION_CATEGORIES.find((item) => item.id === category)?.label ?? category;
  const listName = ownList ? ownList.universe.name
    : lists.find((item) => item.id === ownListId)?.name ?? "Your list";
  const listed = lists.find((item) => item.id === ownListId)?.symbols.length;
  const scoringWhat = listed === undefined ? "your list" : `${listed} market${listed === 1 ? "" : "s"}`;
  const unread = ownList ? unreadVenues(ownList) : [];
  const starterLabel = snapshot?.market.spot
    ? `${snapshot.market.label ?? (snapshot.market.exchange === "binance" ? "Binance" : snapshot.market.exchange)} Spot`
    : "Crypto Spot";
  const marketLabel = spotCategory && !onStarter ? listName : spotCategory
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
  // On an own list the full-page state is only for when its scan failed too (it borrows the shared settings).
  const unavailable = spotCategory && snapshot === null && error !== null && (onStarter || mineError !== null);
  if (unavailable) {
    const unconfigured = /not configured/i.test(error);
    return (
      <div className="ts-app scanner-workspace flex h-full min-h-0 flex-col bg-surface">
        <header className="border-b border-border bg-surface px-4 pb-3 pt-4 sm:px-6">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="text-[20px] font-semibold leading-[26px] tracking-[-0.01em] text-ink">Market Screener</h1>
            <Chip>{marketLabel}</Chip>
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
    /* R22-04: on a phone the controls wrap tall, so the page scrolls and the table keeps a usable height (it scrolls sideways). */
    <div className="ts-app scanner-workspace flex h-full min-h-0 flex-col bg-surface max-sm:overflow-y-auto">
      <header className="border-b border-border bg-surface px-4 pb-3 pt-4 sm:px-6">
        {/*
          R22-04: the controls in the order they are used — WHAT is screened
          (market category, list, finding a market to add), then HOW it is
          shown (view, columns, filters), then the shared settings (checklist
          and indicator timeframes, presets). Both rows wrap on a narrow
          screen, so every control stays reachable.
        */}
        {/*
          R24c: TradingView's screener heading — the page title at 22px with
          the market it scores beside it, one muted provenance line under it,
          then the chip rows.
        */}
        <div className="mb-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-[20px] font-semibold leading-[26px] tracking-[-0.01em] text-ink">Market Screener</h1>
            <Chip>{marketLabel}</Chip>
          </div>
          {/*
            "market identity loading" is a claim that something is still
            happening. Once the scanner service has failed, nothing is: the
            snapshot stays null, and this line sat next to a "Scanner service
            unavailable" banner insisting it was still loading.
          */}
          <p className="mt-1 text-[13px] text-ink-muted">
            {spotCategory && !onStarter ? "Your list · exact markets on any venue" : spotCategory ? "Exact Spot instruments" : "Separate market semantics"} · {!spotCategory
              ? "no compatible compute snapshot installed"
              : !onStarter ? ownList ? "scored from your own market data" : mineError ? "your list could not be scored" : "scoring your list…"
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

        <div className="flex flex-wrap items-center gap-x-2 gap-y-2 text-sm" data-screener-toolbar="universe">
          {/* R24c: TradingView's filter chips show their value, not a caption; the name is the control's label. */}
          <label className="flex items-center">
            <span className="sr-only">Category</span>
            <select value={category} onChange={(event) => setCategory(event.target.value as WorkstationCategory)}
              className="scanner-select" aria-label="Screener market category">
              {WORKSTATION_CATEGORIES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          {spotCategory && (
            <label className="flex items-center"
              data-help="Which markets the Screener scores for you. The starter list is shared by everyone; your own lists are your watchlists and can hold stocks, ETFs, FX, metals and crypto on any venue the chart reads.">
              <span className="sr-only">List</span>
              <select aria-label="Screener list" className="scanner-select max-w-[14rem]" disabled={preferences === null || busy !== null}
                value={onStarter ? "" : ownListId ?? ""} onChange={(event) => void chooseList(event.target.value)}>
                <option value="">Starter · {starterLabel}</option>
                {lists.map((item) => <option key={item.id} value={item.id}>{item.name} ({item.symbols.length})</option>)}
                <option value={NEW_LIST}>New list…</option>
              </select>
            </label>
          )}
          {!spotCategory && (
            <span role="status" className="rounded border border-warn/40 bg-warn/10 px-2 py-1 text-warn">
              {categoryLabel} fields are category-specific; this installed compute service has no compatible snapshot.
            </span>
          )}

          {spotCategory && !onStarter && (
            <FindMarketButton className="!rounded-lg" label="Add market…" ariaLabel={`Add a market to ${listName} by name`}
              help="Search by ticker or name (Apple, EUR/USD, Solana) on any venue, then pick one to add it to this list."
              onPick={(symbol) => addToOwnList(symbol)} />
          )}
          {spotCategory && operator && onStarter && (
            <span className="flex items-center gap-1">
              <label className="sr-only" htmlFor="scanner-symbol">Add Spot symbol</label>
              <input id="scanner-symbol" value={newSymbol} onChange={(event) => { setNewSymbol(event.target.value); setPickNote(null); }}
                placeholder="ADD/USDT" className="scanner-input w-28"
                data-help="Add a Spot pair to the Screener, written BASE/QUOTE, for example DOGE/USDT. The list is shared by everyone." />
              <button disabled={busy !== null || !newSymbol.trim()} className="scanner-control"
                onClick={() => void run("Adding symbol", () => api.addSymbol(newSymbol.trim()), () => setNewSymbol(""))}>
                Add
              </button>
              <FindMarketButton className="!rounded-lg" ariaLabel="Find a Spot pair to add by name"
                help="Search by ticker or name, for example Solana, or browse A to Z. A pair on the Screener's exchange fills the field; press Add to add it."
                onPick={(symbol, row) => {
                  const pick = screenerPick(row, symbol, snapshot?.market);
                  if ("pair" in pick) { setNewSymbol(pick.pair); setPickNote(null); } else setPickNote(pick.refusal);
                }} />
              {pickNote && <span role="status" className="text-xs text-ink-muted" data-screener-pick-note>{pickNote}</span>}
            </span>
          )}

          {spotCategory && <span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:ml-auto">
            <span className="text-ink-muted" data-screener-scan-status>
              {!onStarter
                ? ownList
                  ? `${ownList.rows.length} market${ownList.rows.length === 1 ? "" : "s"} · ${mineStartedAt !== null
                    ? `scoring again… ${scoringSeconds} s` : `scored ${fmtAge(ownList.computedAt)}`}`
                  : mineError ? "Not scored"
                    : `Scoring ${scoringWhat}… ${scoringSeconds} s${scoringSeconds >= 15
                      ? " — first reads of a market are slow; this stops within two minutes" : ""}`
                : snapshot
                  ? `${snapshot.rows.length} symbols · refreshed ${fmtAge(snapshot.last_refresh_at)}`
                  : error ? "No snapshot loaded" : warming ? "Preparing after a restart…" : "Loading cached snapshot…"}
            </span>
            {state.partial > 0 && <span className="text-warn">Partial/no data {state.partial}</span>}
            {state.unresolved > 0 && <span className="text-warn">Unresolved {state.unresolved}</span>}
            {state.stale > 0 && <span className="text-warn" data-screener-stale-rows
              data-help="Rows whose latest read failed or whose data stops more than two bars ago. They show their last valid values, marked, after the current rows.">Stale rows {state.stale}</span>}
            {/* The same failing-series record Operations reads from /api/health. */}
            {onStarter && (snapshot?.series_summary?.failing ?? 0) > 0 && (
              <span className="text-warn" data-screener-failing-series tabIndex={0}
                data-help={failingWords(snapshot!.series_summary!)}
                aria-label={`Failing series ${snapshot!.series_summary!.failing} of ${snapshot!.series_summary!.total}: ${failingWords(snapshot!.series_summary!)}`}>
                Failing series {snapshot!.series_summary!.failing} of {snapshot!.series_summary!.total}
              </span>
            )}
            {!onStarter && (
              <button disabled={busy !== null || mineStartedAt !== null} onClick={() => void loadMine(true)} className="scanner-control"
                data-help="Score your list again from the latest closed bars. It is also rescored every two minutes while this page is open.">
                {mineStartedAt !== null ? "Scoring…" : "Refresh"}
              </button>
            )}
            {operator && onStarter && (
              <button disabled={busy !== null} onClick={() => void run("Refreshing", () => api.refresh(false))}
                className="scanner-control" data-tooltip="Refresh"
                data-help="Ask the screening service for bars that closed since the last refresh. The table also reloads by itself every 15 seconds.">
                {busy === "Refreshing" ? "Refreshing…" : "Refresh"}
              </button>
            )}
          </span>}
        </div>

        {spotCategory && (
          <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-2 text-sm" data-screener-toolbar="view">
            {/* R25 (pages review F2): the views are the page's underline tabs; pills stay for filters and presets. */}
            <span role="group" aria-label="Screener view" className="no-scrollbar flex max-w-full gap-5 overflow-x-auto border-b border-border">
              {VIEWS.map((view) => (
                <button key={view} type="button" aria-pressed={columnSet === view} disabled={preferences === null}
                  onClick={() => { if (columnSet !== view) void savePreferences({ columnSet: view }); }}
                  className={`${PAGE_TAB} disabled:cursor-not-allowed disabled:opacity-50`}>
                  {COLUMN_SET_LABELS[view]}
                </button>
              ))}
            </span>
            {columnSet === "checklist" && <button onClick={() => setShowExtras((value) => !value)} className="scanner-control"
              data-help="Show or hide the secondary columns each group keeps folded. Only your view changes.">
              {showExtras ? "Fewer columns" : "More columns"}
            </button>}
            <button onClick={() => setShowFilters((value) => !value)} className="scanner-control" aria-expanded={showFilters}
              data-help="Hide rows that do not meet conditions you set, for example RSI below 30. Only your view changes.">
              Filters{countActive(filters) ? ` (${countActive(filters)})` : ""}
            </button>

            {viewSnapshot?.strategy.enabled && (!operator || !onStarter) && (
              <span className="text-ink-muted"
                data-help="The checklist scores each symbol on these three timeframes. They are shared settings, chosen by this installation's operator.">
                Checklist timeframes {(["1h", "15m", "5m"] as const)
                  .map((slot) => viewSnapshot.strategy.timeframes[slot] ?? slot).join(" · ")}
              </span>
            )}
            {snapshot?.strategy.enabled && operator && onStarter && (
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

            {operator && onStarter && <details className="relative">
              <summary className="scanner-control cursor-pointer list-none text-xs" data-tooltip="Indicator timeframes"
                data-help="The timeframe each single-timeframe column (EMA, RSI, MACD and the rest) is calculated on. Shared: a change applies for everyone.">
                Indicator timeframes
              </summary>
              <div className="absolute left-0 z-20 mt-1 grid w-56 gap-1 rounded border border-border bg-surface p-2 shadow-lg">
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

            {operator && onStarter && (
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
            )}
            {!operator && onStarter && (
              <span className="text-ink-faint"
                data-help="The symbol list, timeframes and presets are shared by the whole installation and set by its operator. Filters and columns are yours to change.">
                Shared list · view only
              </span>
            )}
          </div>
        )}

        {spotCategory && listNote && <p role="status" className="mt-1 text-[12.5px] text-ink-muted" data-screener-list-note>{listNote}</p>}
        {spotCategory && ownListGone && (
          <p role="status" className="mt-1 text-[12.5px] text-warn">
            Your chosen list no longer exists, so the starter list is shown. Choose another list or make a new one.
          </p>
        )}
        {spotCategory && !onStarter && mineError && (
          <p role="alert" title={mineError} className="mt-1 text-[12.5px] text-down">
            Your list could not be scored. {shortReason(mineError)}{" "}
            <button className="underline" disabled={mineStartedAt !== null} onClick={() => void loadMine(true)}>Try again</button>
          </p>
        )}
        {/* R22-04: a scan that could not read every market says which provider, and offers a bounded retry. */}
        {spotCategory && ownList && !mineError && unread.length > 0 && (
          <p role="status" className="mt-1 text-[12.5px] text-warn" data-screener-unread>
            Not all market data could be read in this scan: {unread.map(([venue, count]) =>
              `${venue} (${count} market${count === 1 ? "" : "s"})`).join(", ")}. Those rows show what was read and are
            marked; a marker&apos;s help gives the reason.{" "}
            <button className="underline" disabled={mineStartedAt !== null} onClick={() => void loadMine(true)}>
              {mineStartedAt !== null ? "Trying again…" : "Try again"}
            </button>
          </p>
        )}
        {spotCategory && ownList && ownList.skipped.length > 0 && (
          <details className="mt-1 text-[12.5px] text-ink-muted" data-screener-skipped>
            <summary className="cursor-pointer">{ownList.skipped.length} on this list {ownList.skipped.length === 1 ? "is" : "are"} not scored</summary>
            <ul className="mt-1 space-y-0.5">
              {ownList.skipped.map((item) => (
                <li key={item.symbol}>{displayTicker(item.symbol)}: {item.reason}</li>
              ))}
            </ul>
          </details>
        )}
        {spotCategory && !shariahStatuses && shariahError && (
          <p role="alert" className="mt-1 text-[12.5px] text-warn">
            Shariah classifications could not be read, so the status column and Shariah Mode are
            not shown here. This screen only reports them — buying is gated by the server either
            way. <span className="text-ink-faint" title={shariahError}>{shortReason(shariahError)}</span>
          </p>
        )}
        {spotCategory && shariahStatuses && (
          <p className="mt-1 flex flex-wrap items-center gap-2 text-[12.5px] text-ink-muted">
            <span>
              {/* R23 D2: "OFF" ran into the next sentence ("Shariah Mode is OFF Screener rows …"). */}
              Shariah Mode is {shariahMode === "enforce" ? <span className="text-up">ON</span> : "OFF"}
              {shariahMode === "enforce" ? " — only ELIGIBLE assets can be bought." : "."}
              {" "}Screener rows are research, never a trade authorization.
            </span>
            <button
              className="scanner-control"
              disabled={!shariahVenueAssessed}
              aria-describedby={shariahVenueAssessed ? undefined : "screener-shariah-venue"}
              onClick={toggleEligibleOnly}
            >
              {eligibleOnly ? "Show all statuses" : "Shariah-eligible only"}
            </button>
            {shariahMode === "enforce" && shariahVenueAssessed && !eligibleOnly && (
              <span data-screener-shariah-research>Showing every status for research.</span>
            )}
            {!shariahVenueAssessed && (
              <span id="screener-shariah-venue" data-screener-shariah-venue>
                Shariah decisions cover exact listings; {marketLabel} rows cannot be matched to one yet, so they are unassessed (UNKNOWN).
              </span>
            )}
          </p>
        )}
        {spotCategory && busy && busy !== "Refreshing" && <p role="status" className="mt-1 text-[12.5px] text-ink-muted">{busy}…</p>}
        {/*
          TVP8: this was `Scanner: {error}` — the raw thrown message with a
          three-letter prefix, and no sentence a reader can act on. The cause
          is the tooltip now, which is where a bug report gets it.
        */}
        {/* An own list scored with its own settings does not depend on the shared table, so its failure is not said there. */}
        {spotCategory && error && (onStarter || !viewSnapshot) && (
          <p role="alert" title={error} className="mt-1 text-[12.5px] text-down">
            The Screener did not answer. {shortReason(error)}
          </p>
        )}
        {spotCategory && snapshot?.last_refresh_error && !state.exchangeWide && <p role="alert" className="mt-1 text-[12.5px] text-down">Last refresh: {snapshot.last_refresh_error}</p>}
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
              <p key={item.raw} className="mt-1 text-[12.5px] text-warn">Unverified {item.raw} — {item.note}</p>
            ))}
          </div>
        )}
      </header>

      <div className="flex min-h-0 flex-1 max-sm:min-h-[80vh]">
        {!spotCategory ? (
          <div className="grid flex-1 place-items-center p-6 text-center">
            <div><p className="text-sm font-medium text-ink">No {categoryLabel} snapshot on this installation</p>
              <p className="mt-2 max-w-lg text-xs leading-5 text-ink-muted">The shared starter list is crypto Spot only. To screen {categoryLabel.toLowerCase()} markets, put them on one of your own lists: choose Crypto Spot, then a list (or “New list…”) under List, and add markets by name. Each market is scored on its own sessions; measures that need traded volume are left blank where the market has none.</p>
              <Button className="mt-3" onClick={() => setCategory("crypto_spot")}>Open my lists</Button>
              {categoryFields.length > 0 && <div aria-label={`${categoryLabel} field contract`} className="mt-4 flex max-w-lg flex-wrap justify-center gap-1.5">
                {categoryFields.map((field) => <span key={field.id} title={field.semantic}
                  className="rounded border border-border bg-surface px-2 py-1 text-[11px] text-ink-muted">{field.label}</span>)}
              </div>}</div>
          </div>
        ) : preferences !== null && !onStarter && ownList && ownList.rows.length === 0 ? (
          <div className="grid flex-1 place-items-center p-6 text-center text-sm text-ink-muted" data-screener-empty-list>
            <div>
              <p className="font-medium text-ink">{listName} has no market the Screener can score yet.</p>
              <p className="mt-2 max-w-md text-xs leading-5">Add stocks, ETFs, FX, metals or crypto by name with “Add market…”. Up to 30 markets are scored per list.</p>
            </div>
          </div>
        ) : preferences !== null && shariahSnapshot ? (
          <ScreenerTable snapshot={shariahSnapshot} filters={filters} hiddenGroups={hiddenGroups}
            showExtras={showExtras} onToggleGroup={toggleGroup}
            onTimeframeChange={changeIndicatorTimeframe} busy={busy !== null} columnSet={columnSet}
            onRemoveSymbol={!onStarter ? removeFromOwnList : operator ? removeSymbol : undefined}
            causeShownAbove={state.exchangeWide}
            emptyNote={eligibleOnly ? (
              <p className="mt-2 flex flex-wrap items-center gap-2" data-screener-empty-shariah>
                <span>The Shariah-eligible view is on{shariahMode === "enforce" ? " (Shariah Mode is ON)" : ""}, and no market here is ELIGIBLE for you.</span>
                <button className="scanner-control" onClick={toggleEligibleOnly}>Show all statuses</button>
              </p>
            ) : undefined} />
        ) : (
          <div className="grid flex-1 place-items-center p-6 text-sm text-ink-muted">
            <div className="text-center">
              <p data-screener-wait>{!onStarter
                ? mineError ? "Your list could not be scored." : ownList ? "Loading the Screener…" : `Scoring ${listName}… ${scoringSeconds} s`
                : error ? "Screener service unavailable." : warming
                  ? `Preparing the shared table after a restart (${warming.seconds} s so far). This page updates by itself.`
                  : "Loading the Screener…"}</p>
              {!onStarter && mineError && <button className="scanner-control mt-3" disabled={mineStartedAt !== null}
                onClick={() => void loadMine(true)}>Try again</button>}
              {(onStarter || ownList) && error && <button className="scanner-control mt-3" onClick={() => void load()}>Retry</button>}
            </div>
          </div>
        )}
        {showFilters && spotCategory && <FilterPanel specs={COLUMNS} filters={filters} onChange={setFilters}
          onClose={() => setShowFilters(false)} />}
      </div>

      {/* R25 mobile: the checklist note is pinned only where checklist percentages are on screen; on a phone's purpose views it gave four lines to a column that is not shown. */}
      <footer className={`border-t border-border bg-surface px-3 py-1 text-[12px] text-ink-muted ${spotCategory && columnSet !== "checklist" ? "max-sm:hidden" : ""}`}>
        {spotCategory
          ? "Checklist percentages are the share of conditions passing, not probabilities. Confluence Score is not a probability. Empirical calibration is separate and appears only when its sample fingerprint matches current settings."
          : `${categoryLabel} does not reuse Spot fields. A compatible category snapshot is required before rows or filters appear.`}
      </footer>
    </div>
  );
}
