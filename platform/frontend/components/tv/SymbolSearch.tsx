"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type SymbolSearchResult } from "@/lib/api";
import { shortReason } from "@/lib/errorCopy";
import { CaretGlyph } from "@/components/ui";
import {
  ALL_QUOTES, ALL_TYPES, ALL_VENUES, ASSET_CLASS_CHIPS, EXPIRY_LABELS, EXPIRY_OPTIONS, LIVE_EXPIRIES,
  NO_INTENT, SEARCH_MARKET, SEARCH_VENUE, TYPE_LABELS, chipById, chipDegradedTitle, chipForInstrument,
  chipTypeDefault, currentFirst, degradedFooter, queryLead, degradedSources, dialogClosed, matchParts, moveCursor, rowAvailability,
  isInstrument, readRecentSymbols, recentRowsFor, rememberRecentSymbol, trackedRows,
  pressEnter, queryChanged, quoteFilters, rankSearchResults, reasonForSource, responseArrived, rowAtCursor, rowDescription,
  rowTicker, rowTitle, rowTypeWords, rowsWhileSearching, searchKey, showsExpiry, typeOptionsFor, venueOptions,
  type SearchAssetClass, type SearchExpiry, type SearchInstrumentType, type SearchIntent,
} from "@/lib/symbolSearch";
import { displayTicker, storedSymbol } from "@/lib/instrument";
import { eligibleFirst, shariahApi, type ShariahMode, type ShariahSymbolStatus } from "@/lib/shariah";

/**
 * The symbol dialog.
 *
 * Crypto spot and derivatives, U.S. stocks/ETFs, OTC FX, exchange futures and
 * reference indices share search, but never identity. Every row names its
 * product type and venue, and carries settlement, expiry, feed status and
 * tracking state in its `title`; options remain outside this catalog.
 *
 * ── Several asset classes, so the class is the first control ───────────────
 *
 * This header used to say "there is no asset-class row because there is only
 * one asset class". That stopped being true with the traditional-markets
 * work, and the dialog kept the shape it implied: the PRIMARY filter was the
 * quote currency — a 24-chip grid, two rows deep — with venue, product type
 * and expiry stacked below it as three more bands. Six control bands and a
 * diagnostics banner stood between the title and the first result.
 *
 * The order now is the workstation's: box → asset-class chips → one row of
 * borderless dropdowns → rows → footer. Quote, venue, type and expiry all
 * survive with their state and their query untouched; they are behind the
 * dropdown row, which is where a secondary axis belongs. `lib/symbolSearch`
 * holds the chip table and the menus, so what the dialog OFFERS is a
 * testable claim rather than a grep over JSX.
 *
 * ── Which chart it changes ─────────────────────────────────────────────────
 *
 * The dialog is opened FOR a pane — the focused one from the toolbar, or a
 * specific one from its own header — and the caller holds that pane id for as
 * long as the dialog is open. This component never resolves "the active pane"
 * itself, so clicking another chart while the dialog is open cannot silently
 * move where the selection lands. The trigger's own label says which chart it
 * is about, so the dialog does not spend a paragraph repeating it.
 *
 * ── Keyboard ───────────────────────────────────────────────────────────────
 *
 * ↑/↓ move, Enter picks, Esc closes, Tab stays inside the panel. The cursor is
 * `-1` when nothing matched — clamping to 0 against an empty list left a
 * highlight pointing at a row that was not there. While a filter menu is open
 * it takes every key: ↑/↓ move within it, Enter commits, Escape closes THE
 * MENU and leaves the dialog standing.
 *
 * ── Open, then Enter, changes nothing ──────────────────────────────────────
 *
 * The box opens pre-filled with the chart's own ticker, selected, and the
 * chart's own instrument is moved to row 0 under the cursor when the answer
 * contains it. So the fastest possible gesture — open, Enter — re-selects
 * what is already on the chart. It used to pre-fill the BASE asset (`BTC`),
 * land the cursor on row 0 of 162 answers (a Hyperliquid perpetual) and make
 * that same gesture a silent symbol change, on a different venue, with a new
 * pair registered behind it.
 *
 * ── Enter cannot select a previous query's results ─────────────────────────
 *
 * Typing or pasting a ticker and hitting Enter immediately is the fastest way
 * to change symbol, and it was wrong. The search is debounced by 180 ms, so at
 * the moment Enter arrives `rows` still hold the answer to whatever was in the
 * box before — the dialog opens seeded with the CURRENT symbol, so pasting
 * "SOLUSDT" and pressing Enter re-selected BTCUSDT and looked like nothing had
 * happened.
 *
 * The rows now carry the query they answer. Enter against rows that do not
 * answer the current input does not guess and does not select: it FLUSHES the
 * pending debounce so the request goes out at once, and arms a one-shot intent
 * that the arriving results honour. The debounce timer is cleared by the flush,
 * so this issues one request rather than two.
 *
 * The arbitration itself — including the three ways an armed Enter must be
 * dropped rather than honoured — is `lib/symbolSearch`'s `SearchIntent`, pure
 * and unit-tested against the races directly:
 *
 *   the user typed again      the Enter was about the earlier text;
 *   the user closed the panel a cancelled dialog must not change the chart or
 *                             register a pair behind the user's back;
 *   the response is stale     a superseded query's answer is not an answer.
 *
 * ── Provider limitations, without a banner ─────────────────────────────────
 *
 * Provider health remains available to the filter model (including hover
 * reasons for a source that cannot answer), but is never a banner over the
 * results. MARKET-01: the footer — the quietest line in the dialog — says in
 * plain words when a venue cannot answer here ("Binance derivatives: Binance
 * is not available from this location"), and a row whose provider is not
 * connected says "Needs your connection — <reason>" after the rows that work.
 */

/** A trigger in the dropdown row, and the menu it opens. */
interface FilterOption { value: string; label: string; disabled?: boolean; suffix?: string; title?: string }
interface FilterMenu {
  id: string; name: string; trigger: string; value: string;
  options: FilterOption[]; pick: (value: string) => void;
}

/*
 * The asset disc.
 *
 * Our own vector, always (OV-K): a 24px disc carrying the base asset's
 * initial, tinted from a small fixed table for the bases a reader recognises
 * by colour and neutral for everything else. The row used to open on a 36×24
 * grey block holding three letters of a ticker that was already printed 8px
 * to its right.
 */
const ASSET_MARKS: Readonly<Record<string, string>> = Object.freeze({
  BTC: "bg-[#f7931a] text-[#0f0f0f]", ETH: "bg-[#627eea] text-[#f2f2f2]", SOL: "bg-[#9945ff] text-[#f2f2f2]",
  USDT: "bg-[#26a17b] text-[#f2f2f2]", USDC: "bg-[#2775ca] text-[#f2f2f2]", BNB: "bg-[#f3ba2f] text-[#0f0f0f]",
  XRP: "bg-[#23292f] text-[#f2f2f2]", ADA: "bg-[#0033ad] text-[#f2f2f2]", DOGE: "bg-[#c2a633] text-[#0f0f0f]",
});

function AssetMark({ asset }: { asset: string }) {
  return (
    <span aria-hidden="true" className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] ${
      ASSET_MARKS[asset.toUpperCase()] ?? "bg-state-active text-ink"}`}>
      {asset.slice(0, 1)}
    </span>
  );
}

function VenueMark({ label }: { label: string }) {
  return (
    <span aria-hidden="true"
      className="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-state-active text-[9px] font-semibold text-ink-muted">
      {label.slice(0, 1)}
    </span>
  );
}

/**
 * What a chosen row DOES.
 *
 * `symbol` replaces the pane's instrument; `compare` adds an overlay and
 * leaves the pane's own instrument alone. Same panel, same bands, same rows —
 * which is what the reference does, and why the comparison entry is no longer
 * a 512px form with a text field and a regex behind it (R4b-06 / R1c-14).
 */
export type SymbolSearchMode = "symbol" | "compare";

const TITLES: Readonly<Record<SymbolSearchMode, string>> = Object.freeze({
  symbol: "Symbol search", compare: "Compare symbol",
});

/** The identity a search row's Shariah status is read by: its exact canonical id, else its Binance pair. */
const shariahKey = (row: SymbolSearchResult): string => row.canonicalId ?? row.symbol;

export function SymbolSearch({
  open, current, mode = "symbol", seed, onClose, onSelect, onSymbolAdded, registers = true,
}: {
  open: boolean;
  current: string;
  /** `compare` adds an overlay instead of moving the pane. */
  mode?: SymbolSearchMode;
  /**
   * The letter that OPENED the dialog.
   *
   * TradingView opens its symbol search on any printable key pressed over the
   * chart, with that character already in the box. When the caller passes one
   * the box starts from it with the caret at the end rather than from the
   * chart's own ticker selected — typing `e` must not leave `BTCUSDT`
   * highlighted and about to be replaced by the NEXT key.
   */
  seed?: string;
  onClose: () => void;
  /** The chosen symbol; `row` is the search result it came from, for pickers that need its venue or pair. */
  onSelect: (symbol: string, row: SymbolSearchResult) => void;
  /** a new pair was registered locally — refresh the caller's symbol list */
  onSymbolAdded?: () => void;
  /**
   * OWNER17 POLISH-01: whether choosing an untracked Binance pair registers it
   * (the chart's behaviour). A picker that only NAMES a market — the Screener,
   * Alerts and Shariah pickers — passes false and decides for itself.
   */
  registers?: boolean;
}) {
  const [term, setTerm] = useState("");
  const [chip, setChip] = useState<SearchAssetClass>("all");
  const [quote, setQuote] = useState(ALL_QUOTES);
  const [venue, setVenue] = useState(ALL_VENUES);
  const [type, setType] = useState<SearchInstrumentType>(ALL_TYPES);
  const [expiry, setExpiry] = useState<SearchExpiry>(LIVE_EXPIRIES);
  const [venues, setVenues] = useState<{ id: string; label: string }[]>([]);
  const [quotes, setQuotes] = useState<string[]>([]);
  const [rows, setRows] = useState<SymbolSearchResult[]>([]);
  const [errors, setErrors] = useState<{ providerId: string; error: string }[]>([]);
  const [cursor, setCursor] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** Which dropdown is open, and where its own cursor sits. */
  const [menu, setMenu] = useState<string | null>(null);
  const [menuCursor, setMenuCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** Whatever had focus before the dialog opened, so it can be given back. */
  const restoreTo = useRef<HTMLElement | null>(null);
  const reqId = useRef(0);
  /**
   * Which query the rows answer, and whether an Enter is waiting for one.
   * A ref as well as state: the search effect reads it when a response lands,
   * and must see the value at THAT moment rather than the one captured when
   * the effect ran. `intentVersion` exists only to re-render the key handler.
   */
  const intent = useRef<SearchIntent>(NO_INTENT);
  const [intentVersion, setIntentVersion] = useState(0);
  const bumpIntent = useCallback(() => setIntentVersion((n) => n + 1), []);
  /** Whether the dialog is open, readable from an in-flight promise. */
  const openRef = useRef(open);
  openRef.current = open;
  /** The instrument on the chart, readable from an in-flight promise. */
  const currentRef = useRef(current);
  currentRef.current = current;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  /** What the rows on screen are when they answer no query (E7). */
  const [startList, setStartList] = useState<null | "recent" | "tracked">(null);
  /*
   * OWNER17 UX-02: what an EMPTY box opens on. The owner browses the whole
   * catalogue A–Z (the route's defined order: ticker, then venue) a page at a
   * time; recent symbols are one click away on their own tab rather than
   * being the only thing an empty box can show.
   */
  const [startTab, setStartTab] = useState<"all" | "recent">("all");
  /** Where the next page of the rows on screen starts; null when there is none (UX-02). */
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** The rows and their kind as of the last render, for the search effect (UX-02). */
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  /*
   * R20-09: under this account's Shariah Mode the list leads with what the
   * server gate would let it buy and marks every other row (never hides one:
   * charts and analysis stay open for all). The gate's own status read, the
   * same one the Screener and ticket use; nothing is decided here.
   */
  const [shariahMode, setShariahMode] = useState<ShariahMode | null>(null);
  const [shariahStatuses, setShariahStatuses] = useState<ReadonlyMap<string, ShariahSymbolStatus>>(new Map());
  const shariahAsked = useRef(new Set<string>());
  useEffect(() => {
    if (!open) return;
    let live = true;
    shariahAsked.current = new Set();
    setShariahStatuses(new Map());
    void shariahApi.mode().then((m) => { if (live) setShariahMode(m.mode); }).catch(() => { if (live) setShariahMode(null); });
    return () => { live = false; };
  }, [open]);
  useEffect(() => {
    if (!open || shariahMode !== "enforce") return;
    const keys = [...new Set(rows.map(shariahKey))].filter((k) => !shariahAsked.current.has(k));
    if (keys.length === 0) return;
    keys.forEach((k) => shariahAsked.current.add(k));
    void shariahApi.statuses(keys).then((answers) => setShariahStatuses((old) => {
      const next = new Map(old);
      for (const answer of answers) next.set(answer.symbol, answer);
      return next;
    })).catch(() => {
      // Review R20-09 recheck LOW-1: a failed read is asked again on the next rows change, not left unmarked.
      keys.forEach((k) => shariahAsked.current.delete(k));
    });
  }, [open, shariahMode, rows]);
  const shown = useMemo(() => shariahMode === "enforce"
    ? eligibleFirst(rows, shariahKey, shariahStatuses, (r) => (r.canonicalId ?? r.symbol) === current)
    : rows, [rows, shariahMode, shariahStatuses, current]);
  const startListRef = useRef(startList);
  startListRef.current = startList;
  /** Runs the debounced search immediately, cancelling the timer. */
  const flushSearch = useRef<(() => void) | null>(null);
  /** The open menu and its cursor, for the window key handler. */
  const menuRef = useRef<string | null>(null);
  menuRef.current = menu;
  const menuCursorRef = useRef(0);
  menuCursorRef.current = menuCursor;
  const menusRef = useRef<FilterMenu[]>([]);

  /*
   * SEARCH-01: the chip the dialog opens on is a guess from the chart, not the
   * reader's choice. Typing a DIFFERENT symbol (AAPL on a BTC chart) is a
   * search of the whole catalogue until they click a chip themselves.
   */
  const chipPicked = useRef(false);
  const openedTicker = useRef("");

  // Fresh dialog every time it opens, pre-seeded with the chart's own TICKER
  // so Enter re-selects it and typing replaces it (the selection is
  // highlighted), and on the chip of the chart's own asset class.
  useEffect(() => {
    if (!open) return;
    const seeded = seed !== undefined && seed.length > 0;
    // A letter typed on the chart starts a new search: it opens on All.
    const chart = seeded ? "all" : chipForInstrument(current);
    chipPicked.current = false;
    openedTicker.current = mode === "compare" ? "" : displayTicker(current).toUpperCase();
    /*
     * Three ways in, three starting terms.
     *
     *   a letter typed on the chart  that letter, caret at the end;
     *   compare mode                 empty — "open, Enter" must not compare
     *                                the chart with itself;
     *   everything else              the chart's own ticker, selected.
     */
    setTerm(seed !== undefined && seed.length > 0 ? seed : mode === "compare" ? "" : displayTicker(current));
    setChip(chart);
    setQuote(ALL_QUOTES);
    setVenue(ALL_VENUES);
    setType(chipTypeDefault(chart));
    setExpiry(LIVE_EXPIRIES);
    setStartTab("all");
    setCursor(0);
    setErr(null);
    setMenu(null);
    // A dialog that has just opened answers nothing yet; its rows are last
    // session's, and Enter must not treat them as this session's answer.
    intent.current = NO_INTENT;
    bumpIntent();
    restoreTo.current = typeof document === "undefined"
      ? null : (document.activeElement as HTMLElement | null);
    const t = setTimeout(() => {
      inputRef.current?.focus();
      // A seeded box continues what the user started typing; selecting it
      // would make their second keystroke delete their first.
      if (seed !== undefined && seed.length > 0) {
        const at = inputRef.current?.value.length ?? 0;
        inputRef.current?.setSelectionRange(at, at);
      } else {
        inputRef.current?.select();
      }
    }, 0);
    return () => {
      clearTimeout(t);
      // Returning focus matters here: the trigger is a toolbar button a
      // keyboard user was on, and dropping to <body> restarts their tab order
      // at the top of the page.
      const target = restoreTo.current;
      if (target?.isConnected) target.focus();
    };
  }, [open, current, mode, seed, bumpIntent]);

  /*
   * Closing drops the armed Enter AND invalidates every request in flight.
   *
   * The component stays mounted and merely renders null when closed
   * (`ChartDialogs` renders it unconditionally), so without this a request
   * issued by an impatient Enter would still resolve, still pass its own
   * freshness check, and still select a symbol — changing the chart and
   * possibly registering a new pair — after the user had pressed Escape.
   */
  useEffect(() => {
    if (open) return;
    intent.current = dialogClosed();
    reqId.current += 1;
    flushSearch.current = null;
    bumpIntent();
  }, [open, bumpIntent]);

  // Debounced search; out-of-order responses are dropped by request id.
  useEffect(() => {
    if (!open) return;
    // The chip joins the key because it changes the REQUEST (`assetClass`)
    // without changing any of the five axes `searchKey` was written for.
    const key = `${searchKey(term, quote, venue, type, expiry)}|${chip}`;
    // This effect re-runs exactly when the query changed, which is exactly
    // when a waiting Enter stops being about what the user typed.
    intent.current = queryChanged(intent.current);
    const id = ++reqId.current;
    setBusy(true);
    // Review F4: the next page belongs to the previous query; Load more must
    // not append it under this one before this answer lands.
    setNextOffset(null);
    let timer: ReturnType<typeof setTimeout> | null = null;
    // E7 (narrowed by OWNER17 UX-02 below): an empty box with no venue or quote narrowing lists what the user
    // has picked before — or, with no history yet, this installation's own
    // instruments — never the whole catalogue in alphabetical order. The
    // search still runs: it is what fills the venue and quote filters.
    //
    // OWNER17 UX-02: that list is now the Recent tab. The empty box opens on
    // the catalogue itself, A–Z, which the route answers in that order.
    const starting = startTab === "recent" && term.trim().length === 0 && quote === ALL_QUOTES && venue === ALL_VENUES;
    /*
     * UX-02: a typed query never shows rows that do not answer it. Until the
     * answer lands, a starting list is taken off the screen and an earlier
     * query's rows are narrowed to the ones that match what is typed; the
     * list and the footer say "Searching…" meanwhile.
     */
    if (term.trim().length > 0) {
      const before = rowsRef.current;
      const kept = rowsWhileSearching(before, term, startListRef.current !== null);
      if (kept.length !== before.length) {
        setRows(kept);
        setCursor(kept.length > 0 ? 0 : -1);
      }
      if (startListRef.current !== null) setStartList(null);
    } else if (!starting && startListRef.current !== null) {
      // Back on "All markets A–Z": the recent rows are not the catalogue.
      setRows([]);
      setCursor(-1);
      setStartList(null);
    }
    const run = () => {
      timer = null;
      /** Put `answered` on screen, and settle an Enter that was waiting for it. */
      let shown = false;
      const show = (answered: SymbolSearchResult[], list: null | "recent" | "tracked", more: number | null = null): void => {
        shown = true;
        setStartList(list);
        setNextOffset(more);
        // The chart's own instrument leads the list, so the keyboard cursor
        // opens on it and "open, Enter" is the no-op it looks like.
        // UX-02: except in the A–Z browse, whose order is the alphabet.
        const browsing = list === null && term.trim().length === 0;
        const ordered = browsing ? [...answered] : currentFirst(answered, currentRef.current);
        setRows(ordered);
        setCursor(ordered.length > 0 ? 0 : -1);
        setErr(null);
        // Enter was pressed while this query was still in flight. It meant
        // "take the best match for what I typed" — honoured only if the
        // dialog is still open.
        const settled = responseArrived(intent.current, key, openRef.current);
        intent.current = settled.intent;
        bumpIntent();
        const row = ordered[0];
        if (settled.action === "select-top" && row) void chooseRef.current(row);
      };
      /*
       * The starting list does not wait for the catalogue. An empty query asks
       * every provider for everything and takes seconds; the recent list is
       * already on this device and the tracked list is one local read, so they
       * are shown as soon as they exist and the search, when it lands, only
       * fills the venue and quote filters.
       */
      const recent = starting ? recentRowsFor(readRecentSymbols(), currentRef.current, modeRef.current) : [];
      if (recent.length > 0) show(recent, "recent");
      else if (starting) {
        void api.listSymbols(true).then(trackedRows).catch(() => [] as SymbolSearchResult[]).then((list) => {
          if (reqId.current !== id || shown) return;
          const own = list.filter((row) =>
            modeRef.current !== "compare" || !isInstrument(row, currentRef.current));
          if (own.length > 0) { show(own, "tracked"); setBusy(false); }
        });
      }
      api.searchMarket(term, quote === ALL_QUOTES ? "" : quote, venue === ALL_VENUES ? "" : venue, 60, type,
        expiry, "", chipById(chip).query.assetClass ?? "")
        .then((res) => {
          if (reqId.current !== id) return;
          setQuotes(res.quotes);
          setVenues(res.venues ?? []);
          setErrors(res.errors ?? []);
          // An empty box with nothing to start from falls back to the answer.
          // C-05: equal relevance goes to the primary venue and to spot.
          if (!shown) show(rankSearchResults(res.results, term), null, res.nextOffset ?? null);
        })
        .catch((e) => {
          if (reqId.current !== id) return;
          // The starting list answered no query, so a catalogue that failed to
          // load takes nothing away from it — only the filters stay empty.
          if (shown && starting) return;
          // A failed search must not leave the previous instrument list on
          // screen under an error: those rows are no longer an answer to what
          // was typed, and picking one would look like a successful search.
          setRows([]);
          setCursor(-1);
          intent.current = responseArrived(intent.current, key, false).intent;
          bumpIntent();
          setErr((e as Error).message);
        })
        .finally(() => { if (reqId.current === id) setBusy(false); });
    };
    timer = setTimeout(run, 180);
    // Enter may need this query NOW rather than in 180 ms. Flushing cancels
    // the timer first, so the impatient path costs one request, not two.
    flushSearch.current = () => {
      if (timer === null) return;
      clearTimeout(timer);
      run();
    };
    return () => {
      if (timer !== null) clearTimeout(timer);
      flushSearch.current = null;
    };
  }, [open, term, quote, venue, type, expiry, chip, startTab, bumpIntent]);

  /**
   * UX-02: the next page of the same answer, appended. The route's order is
   * stable, so pages join without gaps or repeats; the merged rows are ranked
   * as one answer, exactly as a single larger page would have been.
   */
  const loadMore = useCallback(() => {
    if (nextOffset === null || loadingMore) return;
    const id = reqId.current;
    setLoadingMore(true);
    api.searchMarket(term, quote === ALL_QUOTES ? "" : quote, venue === ALL_VENUES ? "" : venue, 60, type,
      expiry, "", chipById(chip).query.assetClass ?? "", nextOffset)
      .then((res) => {
        if (reqId.current !== id) return;
        const seen = new Set(rowsRef.current.map((row) => row.canonicalId ?? `${row.venueId ?? ""}:${row.symbol}`));
        const added = res.results.filter((row) => !seen.has(row.canonicalId ?? `${row.venueId ?? ""}:${row.symbol}`));
        const merged = rankSearchResults([...rowsRef.current, ...added], term);
        setRows(term.trim().length === 0 ? merged : currentFirst(merged, currentRef.current));
        setNextOffset(res.nextOffset ?? null);
      })
      .catch((e) => { if (reqId.current === id) setErr((e as Error).message); })
      .finally(() => setLoadingMore(false));
  }, [nextOffset, loadingMore, term, quote, venue, type, expiry, chip]);

  const choose = useCallback(async (row: SymbolSearchResult) => {
    try {
      if (registers && !row.canonicalId && !row.tracked) {
        await api.addSymbol(row.symbol, row.baseAsset, row.quoteAsset);
        onSymbolAdded?.();
      }
      // The one place a chosen symbol leaves this dialog. Reduced through the
      // canonical resolver so the pane, the workspace and every request that
      // follows receive the bare stored ticker — see `lib/instrument`. In
      // compare mode the same value means "overlay this", and the caller is
      // the one that knows the pane's comparison is not its symbol.
      rememberRecentSymbol(row);
      onSelect(row.canonicalId ?? storedSymbol(row.symbol), row);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [onSelect, onClose, onSymbolAdded, registers]);

  /*
   * The search effect must be able to complete a pending Enter, but must not
   * re-run — and re-issue its request — every time `choose` is rebuilt. A ref
   * gives it the current implementation without becoming a dependency.
   */
  const chooseRef = useRef(choose);
  chooseRef.current = choose;

  // Keyboard navigation: ↑/↓ move, Enter picks, Esc closes, Tab stays inside.
  useEffect(() => {
    if (!open) return;
    /*
     * An open dropdown is modal to the dialog, exactly as the dialog is modal
     * to the chart: it takes every key, and its Escape closes the MENU. A
     * dialog that closed out from under an open menu on one Escape is how a
     * user loses the query they had typed.
     */
    /*
     * A key this dialog CONSUMES stops here.
     *
     * R4b-07: the workstation is full of window-level Escape listeners —
     * `ChartSidePanel`, `LayoutSelector`, `SyncMenu`, the toolbar — and a
     * bubble-phase listener registered by an open dialog is simply one of
     * them, in mount order. So the first Escape over an open filter menu ran
     * the side panel's handler as well, which `preventDefault`ed, closed the
     * panel and pulled focus to a toolbar button OUTSIDE the modal. Capturing
     * and stopping immediately is how `ChartSettingsModal` already does it,
     * and it makes the dialog modal to the keyboard layer by construction
     * rather than by every other listener remembering to check.
     */
    const claim = (e: KeyboardEvent): void => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    const handleMenuKey = (e: KeyboardEvent, openId: string): void => {
      const key = e.key;
      const model = menusRef.current.find((item) => item.id === openId);
      if (key === "Escape") { claim(e); setMenu(null); return; }
      if (key === "ArrowDown" || key === "ArrowUp") {
        claim(e);
        setMenuCursor((c) => moveCursor(c, key === "ArrowDown" ? 1 : -1, model?.options.length ?? 0));
        return;
      }
      if (key === "Enter") {
        claim(e);
        const option = model?.options[menuCursorRef.current];
        if (option && !option.disabled) { model?.pick(option.value); setMenu(null); }
      }
    };
    const onKey = (e: KeyboardEvent) => {
      // Escape order is popover → menu → dialog, innermost first.
      const openMenuId = menuRef.current;
      if (openMenuId !== null) { handleMenuKey(e, openMenuId); return; }
      if (e.key === "Escape") {
        claim(e);
        intent.current = dialogClosed();
        onClose();
        return;
      }
      /*
       * ── R4b-04: Enter and the arrows belong to the box and the rows ───────
       *
       * The Enter branch used to run for EVERY target. A keyboard user on the
       * `Forex` chip pressed Enter and the dialog closed on the cursor row
       * instead of pressing the chip; the same for `Clear the search`, for a
       * filter trigger and for the sources indicator — three controls and a
       * whole filter axis unreachable without a mouse. The window listener is
       * how the box and the list share one cursor; it is not a licence to
       * take the activation key off every focused control inside the panel.
       */
      const target = e.target as HTMLElement | null;
      const trigger = target?.closest?.('[aria-haspopup="menu"]') as HTMLElement | null;
      if (trigger && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        // The arrows open a closed menu rather than moving the row cursor
        // behind it, which is what every menu button on the web does.
        const model = menusRef.current.find((item) => item.name === trigger.getAttribute("aria-label"));
        if (model) {
          claim(e);
          setMenu(model.id);
          setMenuCursor(Math.max(0, model.options.findIndex((o) => o.value === model.value)));
          return;
        }
      }
      const ownsKey = target === null || target === inputRef.current
        || target.matches?.("[data-idx]") === true;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setCursor((c) => moveCursor(c, e.key === "ArrowDown" ? 1 : -1, shown.length));
        return;
      }
      if (e.key === "Enter") {
        if (!ownsKey) return;
        // Results that answer a previous query are not an answer to this one.
        // Selecting from them is exactly the defect: see the module header.
        const decision = pressEnter(intent.current, `${searchKey(term, quote, venue, type, expiry)}|${chip}`);
        intent.current = decision.intent;
        if (decision.action === "flush") {
          claim(e);
          bumpIntent();
          flushSearch.current?.();
          return;
        }
        const row = rowAtCursor(shown, cursor);
        if (row) { claim(e); void choose(row); }
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const items = [...panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !panel.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // `intentVersion` is a deliberate re-subscribe trigger, not a value read.
  }, [open, shown, intentVersion, term, quote, venue, type, expiry, chip, cursor, choose, onClose, bumpIntent]);

  /*
   * A pointer anywhere else dismisses an open filter menu, before that click
   * reaches a result row. Without it, a menu left open swallows every key —
   * the dialog's own Enter included — until the trigger is pressed again.
   */
  useEffect(() => {
    if (!open || menu === null) return;
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      const inside = target !== null && [...(panelRef.current?.querySelectorAll('[role^="menu"], [aria-haspopup="menu"]') ?? [])]
        .some((el) => el.contains(target));
      if (!inside) setMenu(null);
    };
    window.addEventListener("mousedown", onDown, true);
    return () => window.removeEventListener("mousedown", onDown, true);
  }, [open, menu]);

  // Keep the highlighted row inside the scroll viewport.
  useEffect(() => {
    if (cursor < 0) return;
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${cursor}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  if (!open) return null;

  const typeChoices = typeOptionsFor(chip);
  // MARKET-01: a venue that cannot answer here (Binance's 451) is said in
  // words in the footer; the chip's own reason fills an empty class.
  /** A typed query is being answered (UX-02). */
  const searching = term.trim().length > 0;
  const limitation = degradedFooter(degradedSources(errors, venues, reasonForSource), queryLead(term, rows));
  const chipLimitation = chipDegradedTitle(chipById(chip), errors, reasonForSource);
  const sources = venueOptions({ venues, rows, chip, selected: venue, errors, reason: reasonForSource });
  const menus: FilterMenu[] = [
    {
      id: "venue", name: "Filter by venue", value: venue,
      trigger: venue === ALL_VENUES ? "All sources" : (sources.find((s) => s.id === venue)?.label ?? venue),
      options: sources.map((s) => ({
        value: s.id, label: s.id === ALL_VENUES ? "All sources" : s.label,
        disabled: s.unavailable, suffix: s.unavailable ? "unavailable" : undefined,
        title: s.title.length > 0 ? s.title : undefined,
      })),
      pick: (value) => setVenue(value),
    },
    {
      id: "type", name: "Filter by instrument type", value: type,
      trigger: type === ALL_TYPES ? "All types" : TYPE_LABELS[type],
      // A chip whose class IS one product type has nothing to choose between,
      // so its slot in the row says the type as text rather than opening a
      // menu with a single row in it.
      options: typeChoices.length > 1 ? typeChoices.map((t) => ({ value: t, label: TYPE_LABELS[t] })) : [],
      pick: (value: string) => setType(value as SearchInstrumentType),
    },
    {
      id: "quote", name: "Filter by quote asset", value: quote,
      trigger: quote === ALL_QUOTES ? "All quote assets" : quote,
      options: quoteFilters(quotes).map((q) => ({ value: q, label: q === ALL_QUOTES ? "All quote assets" : q })),
      pick: (value) => setQuote(value),
    },
    ...(showsExpiry(chip, type) ? [{
      id: "expiry", name: "Filter futures by expiry", value: expiry,
      trigger: EXPIRY_LABELS[expiry],
      options: EXPIRY_OPTIONS.map((x) => ({ value: x, label: EXPIRY_LABELS[x] })),
      pick: (value: string) => setExpiry(value as SearchExpiry),
    }] : []),
  ];
  menusRef.current = menus;

  return (
    <div className="pointer-events-auto fixed inset-0 z-[70] bg-black/60">
      <button aria-label="Close" className="absolute inset-0 cursor-default" onClick={onClose} />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={TITLES[mode]}
        /*
          One hook for the two rules the workstation's global CSS would
          otherwise win: the accent focus ring (R4b-02) and — in a light theme
          — anything else that needs to know this surface is the search. An
          `aria-label` selector could not do it once the dialog grew a second
          title in compare mode.
        */
        data-symbol-search={mode}
        aria-describedby="symbol-search-keys"
        /*
          The dialog surface, not a second one, at the reference's own place
          and size: 840×680 at y=110. It used to open 56px higher and 40px
          taller, from `pt-[6vh] max-h-[80vh]`, and every band inside it was
          shrinkable — which is how the venue row ended up 15px tall and
          overprinted by the type row.
        */
        className="absolute left-1/2 top-[110px] flex h-[680px] max-h-[calc(100vh-140px)] w-[840px]
          max-w-[calc(100vw-32px)] -translate-x-1/2 flex-col overflow-hidden rounded-md bg-popover
          max-sm:top-4 max-sm:h-[calc(100vh-32px)]"
        /*
          R4b-14: `shadow-[var(--ts-popover-shadow)]` does not resolve — the
          arbitrary-value shadow utility needs a literal, so the panel read
          `box-shadow: none` and sat on the backdrop with no edge at all. The
          same variable applied directly is what `.tvc-popover` does, and that
          one renders.
        */
        style={{ boxShadow: "var(--ts-popover-shadow)" }}
      >
        {/* The keyboard contract, said to a screen reader instead of printed
            in the footer, which the reference spends on one sentence. */}
        <p id="symbol-search-keys" className="sr-only">↑↓ navigate · Enter select · Esc close</p>

        <div className="flex h-[68px] shrink-0 items-center justify-between px-5">
          <h2 className="text-xl font-semibold text-ink">{TITLES[mode]}</h2>
          {/* Composed rather than `IconButton`, which is fixed at 28×28: the
              reference's close is a 34×34 hit box whose INK measures 14×14 at
              the same ink value as the title. R4b-11: an 18px svg drawing
              6→18 of a 24 viewBox left an 8×8 mark at `text-ink-muted`,
              barely half the reference's glyph and a step darker. */}
          <button onClick={onClose} title="Close" aria-label="Close"
            className="tvc-control -mr-2 flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-md text-ink">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M5 5l14 14M19 5L5 19" />
            </svg>
          </button>
        </div>

        {/* search box — grey at rest and grey while focused, as the reference
            is; the caret and the selected text are what say where focus is. */}
        <div className="mx-5 flex h-10 shrink-0 items-center gap-2 rounded-md border border-control-border px-3">
          {/* R4b-11: the reference's magnifier ink is 19×19; an 18px svg with
              r=7 of a 24 viewBox drew 12×12. */}
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className="shrink-0 text-ink-muted" aria-hidden="true">
            <circle cx="11" cy="11" r="8.5" /><path d="M21 21l-4.6-4.6" />
          </svg>
          <input
            ref={inputRef}
            value={term}
            onChange={(e) => {
              const next = e.target.value;
              setTerm(next);
              const typed = next.trim().toUpperCase();
              if (!chipPicked.current && chip !== "all" && typed !== "" && typed !== openedTicker.current) {
                setChip("all");
                setType(chipTypeDefault("all"));
              }
            }}
            placeholder="Symbol"
            aria-label={`Search ${SEARCH_VENUE} ${SEARCH_MARKET}`}
            /*
              R4b-10: the utility is `!`-important because
              `:is(.tv-workstation,.ts-app) input { font-size: inherit }`
              scores (0,1,1) and beats a plain `text-[16px]` (0,1,0) — the box
              rendered at 14px while the class said 16.
            */
            className="w-full bg-transparent !text-[16px] leading-6 text-ink outline-none placeholder:text-ink-faint"
          />
          {term && (
            /*
              A phone's 44px thumb minimum (globals.css) turned this 18px glyph
              into a 44px dark disc inside a 40px box. It keeps a 24px target
              there instead — the glyph is a convenience beside a field that
              is itself the thumb target.
            */
            <button onClick={() => { setTerm(""); inputRef.current?.focus(); }} title="Clear" aria-label="Clear the search"
              data-search-clear
              className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-ink-faint text-popover
                max-sm:h-6 max-sm:!min-h-6 max-sm:w-6 max-sm:!min-w-6">
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M2 2l6 6M8 2l-6 6" />
              </svg>
            </button>
          )}
        </div>

        {/*
          The asset class: the question a reader actually opens this with.
          Every supported class remains an ordinary filter even when its
          provider is unavailable. The resulting empty list is truthful and
          the hover title retains the reason without dimming the control.
        */}
        {/*
          Seven chips are ~420px; a phone's dialog has ~326 of content, so the
          row was clipped at "Forex" with Futures, Indices and Bonds simply
          gone. Below `sm` it scrolls sideways, and each pill keeps the 28px
          band height (the 44px thumb minimum would make them taller than
          their own row).
        */}
        <div role="group" aria-label="Asset class" data-asset-class-chips
          className="mt-4 flex h-7 shrink-0 gap-[5px] px-5 max-sm:overflow-x-auto max-sm:overflow-y-hidden max-sm:[scrollbar-width:none]">
          {ASSET_CLASS_CHIPS.map((item) => {
            const availabilityTitle = chipDegradedTitle(item, errors, reasonForSource);
            return (
              <button
                key={item.id}
                onClick={() => {
                  chipPicked.current = true;
                  setChip(item.id);
                  setType(chipTypeDefault(item.id));
                  setExpiry(LIVE_EXPIRIES);
                  setMenu(null);
                }}
                aria-pressed={chip === item.id}
                title={availabilityTitle ?? undefined}
                /*
                  ── R4b-01: a chip is a PILL, not a chrome control ──────────
                  `.tvc-control` exists for toolbar and rail buttons: it forces
                  `background-color: transparent` on the element and paints
                  state on an inset `::before`. Both halves are wrong here.
                  The transparent declaration (0,2,0) beat these utilities
                  (0,1,0), so an unselected chip had NO pill at all — it read
                  as bare text on the dialog ground — and the `::before`
                  painted the SELECTED chip `--ts-state-active` (#3d3d3d)
                  under `--ts-menu-selected-ink` (#0f0f0f): dark ink on dark
                  grey, about 2.3:1. The reference's chips are filled #2e2e2e
                  pills, inverted to #f2f2f2 when selected.
                */
                className={`h-7 shrink-0 whitespace-nowrap rounded-full px-3 text-sm leading-7 transition-colors max-sm:!min-h-7 ${chip === item.id
                  ? "bg-[var(--ts-menu-selected-bg)] text-[var(--ts-menu-selected-ink)]"
                  : "bg-state-hover text-ink hover:bg-state-active"}`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Venue, product type, quote asset and — for futures — expiry. One
            borderless row of labels with chevrons, not four bands of
            controls stacked between the reader and the first result. */}
        {/* R4b-14: each trigger is a 28px chip with 12px of padding, so its
            hover ground is a control rather than a 2px inset on a 20px box,
            and its text starts at x=332 as the reference's does. The ROW
            stays 24px at the same offset, so the cap ink does not move. */}
        {/* On a phone four triggers share ~326px, and each label wrapped onto
            a second line inside its 28px chip. They stay on one line and
            truncate; the open menu still shows each option whole. Not a
            scroller: the menus hang from the triggers and a scrolling row
            would clip them. */}
        <div className="mt-[18px] flex h-6 shrink-0 items-center gap-2 px-5" data-search-filters>
          {menus.map((model) => (model.options.length === 0 ? (
            <span key={model.id} className="min-w-0 truncate whitespace-nowrap px-3 text-sm text-ink">{model.trigger}</span>
          ) : (
            <div key={model.id} className="relative min-w-0">
              <button
                aria-haspopup="menu"
                aria-expanded={menu === model.id}
                aria-label={model.name}
                onClick={() => {
                  const next = menu === model.id ? null : model.id;
                  setMenu(next);
                  setMenuCursor(Math.max(0, model.options.findIndex((o) => o.value === model.value)));
                }}
                className="tvc-control inline-flex h-7 max-w-full items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-sm text-ink"
              >
                <span className="min-w-0 truncate">{model.trigger}</span>
                <CaretGlyph size={10} />
              </button>
              {menu === model.id && (
                <div role="menu" aria-label={model.name}
                  className="tvc-menu absolute left-0 top-full z-10 mt-1 max-h-[320px] min-w-[200px] overflow-y-auto">
                  {model.options.map((option, i) => (
                    <button
                      key={option.value}
                      role="menuitemradio"
                      aria-checked={model.value === option.value}
                      aria-disabled={option.disabled ? "true" : undefined}
                      data-highlighted={i === menuCursor ? "true" : undefined}
                      title={option.title}
                      onClick={() => { if (option.disabled) return; model.pick(option.value); setMenu(null); }}
                      className="tvc-menu-row justify-between gap-4 px-3 text-sm"
                    >
                      <span className="truncate">{option.label}</span>
                      {option.suffix && <span className="shrink-0 text-xs text-ink-faint">{option.suffix}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )))}
        </div>

        {/* results */}
        <div ref={listRef} aria-busy={busy && searching ? "true" : undefined} className="mt-[10px] min-h-0 flex-1 overflow-y-auto">
          {!searching && !err && (
            /*
              OWNER17 UX-02: the empty box's two lists. Neutral text tabs —
              selection is never accent — above the rows they switch.
            */
            <div role="tablist" aria-label="Browse" data-start-tabs className="flex gap-4 px-5 pb-1 pt-2">
              {([["all", "All markets A–Z"], ["recent", "Recent"]] as const).map(([id, label]) => (
                <button key={id} type="button" role="tab" aria-selected={startTab === id}
                  onClick={() => setStartTab(id)}
                  className={`text-[11px] font-medium uppercase tracking-wide ${startTab === id
                    ? "text-ink" : "text-ink-faint hover:text-ink"}`}>
                  {label}
                </button>
              ))}
            </div>
          )}
          {err && (
            <div role="alert" className="px-5 py-6 text-center">
              <p className="text-sm text-ink">Symbol search is unavailable.</p>
              {/* REV-UX-01: this line was the raw thrown message. */}
              <p className="mt-1 text-[13px] text-ink-muted" title={err}>{shortReason(err)}</p>
              <p className="mt-1 text-[13px] text-ink-muted">
                The chart keeps its current symbol. Nothing was changed.
              </p>
            </div>
          )}
          {!err && rows.length === 0 && busy && !searching && (
            <div role="status" data-browse-progress className="px-5 pt-12 text-center text-sm text-ink-muted">
              Loading markets…
            </div>
          )}
          {!err && rows.length === 0 && busy && searching && (
            <div role="status" data-search-progress className="px-5 pt-12 text-center text-sm text-ink-muted">
              Searching…
            </div>
          )}
          {!err && rows.length === 0 && !busy && (
            <div className="px-5 pt-12 text-center text-sm text-ink-muted">
              {chipLimitation
                ? <span data-search-class-limitation>{chipLimitation}</span>
                : term.trim().length === 0
                ? `Type to search crypto, U.S. stocks/ETFs, FX, futures and indices across supported venues.`
                : <>No market instrument matches “{term}”</>}
            </div>
          )}
          {startList !== null && rows.length > 0 && !err && (
            <div className="px-5 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-ink-faint">
              {startList === "recent" ? "Recent symbols" : "Your symbols"}
            </div>
          )}
          {shown.map((r, i) => {
            const isCurrent = (r.canonicalId ?? r.symbol) === current;
            const shariah = shariahMode === "enforce" ? shariahStatuses.get(shariahKey(r)) : undefined;
            const venueLabel = venues.find((v) => v.id === r.venueId)?.label ?? r.venueId ?? SEARCH_VENUE;
            const description = rowDescription(r);
            const ticker = rowTicker(r);
            const hit = matchParts(description, term);
            /*
             * R4b-13: the description is the instrument's NAME now, so a term
             * that matched the CODE (`BTC` against `Bitcoin / Tether`) no
             * longer matches the description at all. The mark moves to the
             * ticker in that case rather than disappearing — the accent still
             * says "this is the part you typed", which is the whole grammar.
             */
            const tickerHit = hit === null ? matchParts(ticker, term) : null;
            const availability = rowAvailability(r);
            return (
              <button
                key={r.canonicalId ?? `${r.venueId ?? "BINANCE"}:${r.symbol}`}
                data-idx={i}
                onMouseEnter={() => setCursor(i)}
                onClick={() => void choose(r)}
                aria-current={isCurrent ? "true" : undefined}
                data-highlighted={i === cursor ? "true" : undefined}
                title={rowTitle(r, current)}
                /*
                  ── R4b-03: the ticker column is FIXED at 211px ─────────────
                  It used to be `max(7, widest ticker) ch`, which moved the
                  description column 89px between two queries of the same
                  dialog and — because `ch` is the width of `0` and capitals
                  are wider — truncated `WBTCUSDT` to `WBTCU…` inside a cell
                  sized from its own text. The reference's description starts
                  at x=563 whatever it answered; 24 + 8 + 211 + 8 from the
                  panel's 320px content edge is exactly that.

                  The cursor row wears the HOVER tint, as the reference's does.
                  It wore a 2px outline box, so the dialog opened with its
                  first row framed like a focused input — the cursor starts
                  there before anyone has pointed at anything.
                */
                className={`grid h-10 w-full grid-cols-[24px_211px_minmax(0,1fr)_auto_auto_20px] items-center gap-x-2
                  border-b border-[var(--ts-state-active)] px-5 text-left ${i === cursor
                  ? "bg-state-hover"
                  : "hover:bg-state-hover"}`}
              >
                <AssetMark asset={r.baseAsset} />
                {/* accent-is-meaning: the ticker is the link — the reference's
                    row grammar spends accent on the instrument's name and on
                    nothing else in this list. `truncate` is a guard now, not
                    the layout: the column is wider than any ticker. */}
                <span className="truncate text-sm text-accent">
                  {tickerHit === null ? ticker : <>
                    {tickerHit.pre}<span className="font-semibold">{tickerHit.hit}</span>{tickerHit.post}
                  </>}
                </span>
                <span className="truncate text-sm text-ink">
                  {hit === null ? description : <>
                    {hit.pre}
                    {/* accent-is-meaning: the part of the name the query
                        matched, which is the same "this is the link" accent
                        the ticker carries. */}
                    <span className="text-accent">{hit.hit}</span>
                    {hit.post}
                  </>}
                  {/* §5.4: the row's data status in text, not only in a title. */}
                  {availability.state !== "available" && (
                    <span data-row-availability={availability.state} className="ml-2 text-[13px] text-ink-faint">
                      {availability.text}
                    </span>
                  )}
                  {/* R20-09: what Shariah Mode would refuse to BUY, in text; the chart still opens. */}
                  {shariah && !shariah.buyAllowed && (
                    <span data-row-shariah={shariah.shariah.effectiveStatus} className="ml-2 text-[13px] text-warn"
                      title={shariah.buyBlockedReason ?? undefined}>
                      Shariah {shariah.shariah.effectiveStatus} · no new buys
                    </span>
                  )}
                </span>
                {/* R4b-12: the reference's type words are ~13px; `text-xs` is 12. */}
                <span className="shrink-0 text-right text-[13px] text-ink-faint">{rowTypeWords(r)}</span>
                <span className="shrink-0 truncate text-sm text-ink">{venueLabel}</span>
                <VenueMark label={venueLabel} />
              </button>
            );
          })}
          {startList === null && nextOffset !== null && rows.length > 0 && !err && (
            <div className="flex justify-center py-2">
              <button type="button" data-load-more onClick={loadMore} disabled={loadingMore}
                className="h-7 rounded-full bg-state-hover px-3 text-[13px] text-ink hover:bg-state-active disabled:text-ink-faint">
                {loadingMore ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
        </div>

        {/*
          The footer strip is deliberately neutral. Provider health and result
          counts are diagnostic facts, not primary symbol-search copy.
        */}
        <div className="flex h-10 shrink-0 items-center justify-center bg-state-hover px-5 text-[13px] text-ink-faint">
          {busy && searching && !err && rows.length > 0
            ? <span role="status" data-search-progress>Searching…</span>
            : limitation
            ? <span data-search-limitation className="truncate" title={limitation.title}>{limitation.text}</span>
            : <span>Type a ticker or name</span>}
        </div>
      </div>
    </div>
  );
}

/**
 * One search result, narrow enough for a 300px panel.
 *
 * C-06: the watchlist's `+` box was a bare input that added whatever was typed
 * — "eth" became a Hyperliquid perpetual with no quotes. It now offers the
 * same rows as this dialog, ranked the same way (`rankSearchResults`), built
 * from the same identity helpers and the same marks; only the column widths
 * differ, because the dialog's 211px ticker column is two-thirds of a
 * watchlist. 40px, the contract's dropdown row; the cursor row wears the
 * neutral hover tint, never accent.
 */
export function SymbolResultLine({ row, venueLabel, term, highlighted, inList }: {
  row: SymbolSearchResult;
  venueLabel: string;
  term: string;
  highlighted: boolean;
  /** Already a member of the list it would be added to. */
  inList?: boolean;
}) {
  const ticker = rowTicker(row);
  const hit = matchParts(ticker, term.trim());
  const availability = rowAvailability(row);
  return (
    <span
      className={`grid h-10 w-full grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-x-2 px-2 text-left ${
        highlighted ? "bg-state-hover" : "hover:bg-state-hover"}`}
    >
      <AssetMark asset={row.baseAsset} />
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0 text-sm text-ink" data-result-ticker>
          {hit === null ? ticker : <>{hit.pre}<span className="font-semibold">{hit.hit}</span>{hit.post}</>}
        </span>
        <span className="truncate text-[12px] text-ink-faint">{rowDescription(row)}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-ink-faint">
        {inList ? <span>in list</span> : availability.state !== "available"
          ? <span data-row-availability={availability.state} className="max-w-[120px] truncate" title={availability.text}>
            {availability.state === "needs_connection" ? "Needs your connection" : "Not available"}</span>
          : <span>{rowTypeWords(row)}</span>}
        <span className="max-w-[84px] truncate text-ink-muted">{venueLabel}</span>
        <VenueMark label={venueLabel} />
      </span>
    </span>
  );
}

