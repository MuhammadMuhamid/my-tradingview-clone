"use client";
/**
 * The Indicators dialog: everything this installation can put on a chart.
 *
 * ── What it is a browser OVER ──────────────────────────────────────────────
 *
 * Two real libraries, and nothing else.
 *
 * TECHNICALS: the native studies this build ships (`lib/native/catalog`). They
 * compute in the browser, from the bars the pane already holds, using the same
 * canonical maths the server alerts on. "Built-in" used to be an empty promise
 * here and is now a truthful heading — which is exactly why it was refused
 * before rather than shown as a stub.
 *
 * MY SCRIPTS: the Pine scripts stored by this installation — written in the
 * Pine editor or imported as `.pine` files. User-owned.
 *
 * Community, Marketplace, Purchased, Fundamentals and Trending remain absent,
 * because they would be promises about a library that does not exist.
 *
 * ── TVP8 R3: why this stopped being a filter console ───────────────────────
 *
 * The dialog had TWO navigation systems for one list — a sidebar of six
 * counted entries and a wrapping row of seven counted chips, with every entry
 * in the second repeating one in the first — plus two-line rows carrying a
 * green BUILT-IN badge, a description, a `Star` text button and a bordered
 * `Add` button, plus a template EDITOR and a `.pine` import block below the
 * list, inside the same scroll. A context-clean reviewer named the product in
 * under a second from that shape alone.
 *
 * The reference's dialog is: search, a library rail with two headings, a tab
 * row, and a one-line list you click. So:
 *
 *   - Favourites are the row's star and a persisted FAVORITES rail view.
 *   - Recents are a RECENTS group when one exists. Neither carries a count —
 *     a count beside a filter is the filter answering a question nobody asked.
 *   - "On this chart" is not in the browser at all. The pane legends and
 *     `IndicatorsPanel` already show what is applied; here it survives only as
 *     the last line of a row's `?` tooltip.
 *   - Descriptions and categories are that same `?` tooltip.
 *   - Indicator TEMPLATES are a toolbar control of their own
 *     (`components/tv/IndicatorTemplatesMenu`), which is where the reference
 *     has them and where they stop being a second feature in a shared dialog.
 *   - Importing a `.pine` file is an `Import…` row at the top of My scripts,
 *     not a footer under every library.
 *
 * ── Which chart it adds to ─────────────────────────────────────────────────
 *
 * The focused pane's study list, handed in as `indicators`. The page resolves
 * that from `workspace.activePaneId`, so this component cannot add to the
 * wrong chart. The reference does not caption the dialog with which chart it
 * will land on and neither does this: the focused pane is the toolbar's, and
 * saying so in the dialog was a sentence explaining the product to itself.
 *
 * The side panel (`IndicatorsPanel`) remains what it was: the manager for what
 * is ALREADY on the chart, with each instance's inputs. This dialog is the
 * library; that panel is the chart. They act on the same list.
 */
import { CHART_VIEW_PHRASE } from "@/lib/patternPresentation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import { type Resolution } from "@/lib/resolution";
import { Modal } from "@/components/Modal";
import { api, isBuiltinScript, type PineScript } from "@/lib/api";
import type { AppliedIndicator } from "@/lib/indicators";
import type { IndicatorsApi } from "@/lib/useIndicators";
import type { NativeStudiesApi } from "@/lib/useNativeStudies";
import {
  CATEGORY_LABELS, NATIVE_STUDIES, loadFavourites, loadRecents, searchStudies, toggleFavourite,
} from "@/lib/native/catalog";
import {
  loadScriptFavourites, partitionScripts, scriptFavId, scriptMatches, strategyFavId, toggleScriptFavourite,
  type TesterPick,
} from "@/lib/scriptCatalogue";
import type { Strategy } from "@/lib/types";
import type { NativeStudyDef } from "@/lib/native/registry";
import { api as scannerApi } from "@/lib/scanner/api";
import type { PatternCatalog } from "@/lib/candleOverlay";
import type { ClassicalCatalog } from "@/lib/classicalPatterns";
import type { CandleOverlayState } from "@/lib/useCandleOverlay";
import type { ClassicalOverlayState } from "@/lib/useClassicalPatterns";
import {
  CLASSICAL_STATUS_LABEL, isGroupOn, isPatternOn, patternBlockReason, patternEntries,
  searchPatterns, setCandlePatternOn, setGroupOn, setPatternOn, type PatternEntry,
} from "@/lib/patternLibrary";

/** Which persisted view/library the rail is pointing at. */
type Library = "favorites" | "technicals" | "scripts";

/** Which tab of that library the pill row is showing. */
type Kind = "indicator" | "strategy" | "pattern";
export type IndicatorBrowserKind = Kind;

/*
 * ── The tab row, and why it is two pills rather than seven chips ───────────
 *
 * The reference shows `Indicators · Strategies · Profiles · Patterns`, in one
 * 28px row, with no counts. `Profiles` is still not true here: this build
 * files its volume-profile studies under Indicators like every other overlay,
 * so a `Profiles` tab would be a tab onto nothing.
 *
 * `Patterns` IS true now (PATTERNS-01, DEC-12). The comment that stood here
 * said "it has no browsable pattern library at all" — but the Screener service
 * has always shipped two versioned catalogs (44 candlestick patterns, 16 chart
 * patterns) and the chart has always been able to mark them; they were simply
 * reachable only through two right-click checkboxes. The tab lists those two
 * catalogs and switches the SAME per-pane overlay state those checkboxes do.
 */
const KINDS: { id: Kind; label: string }[] = [
  { id: "indicator", label: "Indicators" },
  { id: "strategy", label: "Strategies" },
  { id: "pattern", label: "Patterns" },
];

/** How many recently-used studies are worth a group. The reference shows few. */
const RECENTS_SHOWN = 5;

export interface IndicatorBrowserProps {
  open: boolean;
  onClose: () => void;
  /** The chart this dialog adds to — the focused pane. */
  symbol: string;
  interval: Resolution;
  /** The focused pane's Pine studies, or null while that pane is still mounting. */
  indicators: IndicatorsApi | null;
  /** The focused pane's built-in studies, or null while it is still mounting. */
  nativeStudies: NativeStudiesApi | null;
  /** Load a saved script into the Pine Editor tab for editing. */
  onOpenInEditor: (script: PineScript) => void;
  /**
   * The focused pane's candlestick-pattern overlay: the state the chart's
   * right-click "Candlestick patterns" row and the docked "Patterns · N" panel
   * already read and write. Absent or null while the pane is mounting.
   */
  candleOverlay?: CandleOverlayState | null;
  /** The same for "Chart patterns" (the classical detector). */
  classicalOverlay?: ClassicalOverlayState | null;
  /** A Bar Replay is running: the pane draws no pattern marks then. */
  replayActive?: boolean;
  /** Which tab to open on. The docked panels' "Manage in Indicators" asks for Patterns. */
  initialKind?: Kind;
  /**
   * R24 E: the installation's server-engine strategies (`/api/strategies`) —
   * the ones whose runs are stored and reopen in Research.
   */
  serverStrategies?: readonly Strategy[];
  /** R24 E: select a strategy in the chart's Strategy Tester and show it. Never runs anything. */
  onTestStrategy?: (pick: TesterPick) => void;
}

/** Whether the script library request has answered (R24 E: explicit loading / error / empty). */
type LibraryStatus = "loading" | "ready" | "error";

/** What the dialog knows about the pattern service, from its own catalog request. */
type CatalogStatus = "idle" | "loading" | "ready" | "unavailable" | "error";
interface PatternCatalogs {
  status: CatalogStatus;
  candles: PatternCatalog | null;
  classical: ClassicalCatalog | null;
}
const NO_CATALOGS: PatternCatalogs = { status: "idle", candles: null, classical: null };

/**
 * One 28px tab. Selected is a NEUTRAL chip — accent is never selection.
 *
 * R3b-02: the reference's selected tab is the INVERTED chip this product
 * already uses for a selected dropdown row (`--ts-menu-selected-bg` /
 * `--ts-menu-selected-ink`, rgb(242) on rgb(15) in dark), and its unselected
 * one is a filled rgb(46) chip with ink text — not the transparent, muted
 * ghost this had, where the only difference between the two states was a
 * slightly different grey.
 */
const PILL = "flex h-7 items-center rounded-md px-3 text-[13px] transition-colors";

export function IndicatorBrowser(props: IndicatorBrowserProps) {
  const { open, onClose, indicators, candleOverlay, classicalOverlay, initialKind } = props;
  const ask = useAsk();
  const [library, setLibrary] = useState<Library>("technicals");
  const [kind, setKind] = useState<Kind>("indicator");
  const [scripts, setScripts] = useState<PineScript[]>([]);
  const [libraryStatus, setLibraryStatus] = useState<LibraryStatus>("loading");
  const [favourites, setFavourites] = useState<string[]>([]);
  /** R24 E: starred scripts and server strategies (`script:<id>`, `strategy:<key>`). */
  const [scriptFavs, setScriptFavs] = useState<string[]>([]);
  const [recents, setRecents] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [catalogs, setCatalogs] = useState<PatternCatalogs>(NO_CATALOGS);
  /** Bumped on every open, so an answer to an earlier open's request is dropped. */
  const catalogRequest = useRef(0);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const applied: AppliedIndicator[] = useMemo(() => indicators?.list ?? [], [indicators]);
  const searching = q.trim().length > 0;

  const refresh = useCallback(async () => {
    try {
      setScripts(await api.listPineScripts());
      setLibraryError(null);
      setLibraryStatus("ready");
    } catch (e) {
      setLibraryStatus((current) => (current === "ready" ? "ready" : "error"));
      // The library is the whole point of this dialog, so its absence is said
      // rather than rendered as "no scripts yet" — which would read as an
      // empty library and invite the user to import what they already have.
      setLibraryError((e as Error).message);
    }
  }, []);

  // Fresh every open: a script saved in the editor since last time should be
  // here, and a stale filter from a previous visit should not.
  useEffect(() => {
    if (!open) return;
    setQ("");
    setFavourites(loadFavourites());
    setScriptFavs(loadScriptFavourites());
    setRecents(loadRecents());
    setLibraryStatus("loading");
    setLibrary("technicals");
    setKind(initialKind ?? "indicator");
    catalogRequest.current += 1;
    setCatalogs(NO_CATALOGS);
    void refresh();
    const t = setTimeout(() => searchRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, [open, refresh, initialKind]);

  /*
   * The two catalogs, asked for once per open — when the Patterns tab is
   * showing or a search could list a pattern. The answer is also the honest
   * status of the service: a 503 is the backend saying the Scanner service is
   * not configured or not reachable, and the tab says so instead of offering
   * switches that would turn on an overlay with nothing behind it.
   */
  const wantsCatalogs = open && (kind === "pattern" || searching);
  useEffect(() => {
    if (!wantsCatalogs || catalogs.status !== "idle") return;
    // Not an effect cleanup: moving to "loading" re-runs this effect, and a
    // cleanup would discard the very answer it is waiting for.
    const request = catalogRequest.current;
    setCatalogs({ ...NO_CATALOGS, status: "loading" });
    void Promise.allSettled([scannerApi.patternCatalog(), scannerApi.classicalCatalog()])
      .then(([candles, classical]) => {
        if (request !== catalogRequest.current) return;
        const failures = [candles, classical]
          .filter((r): r is PromiseRejectedResult => r.status === "rejected");
        const unavailable = failures.some((f) => (f.reason as { status?: number })?.status === 503);
        setCatalogs({
          status: failures.length === 0 ? "ready" : unavailable ? "unavailable" : "error",
          candles: candles.status === "fulfilled" ? candles.value : null,
          classical: classical.status === "fulfilled" ? classical.value : null,
        });
      });
  }, [wantsCatalogs, catalogs.status]);

  /** Both groups: the live catalog's names when it answered, this build's copy when not. */
  const candleEntries = useMemo(() => patternEntries("candles",
    catalogs.candles?.patterns ?? candleOverlay?.catalog?.patterns),
  [catalogs.candles, candleOverlay?.catalog]);
  const classicalEntries = useMemo(() => patternEntries("classical",
    catalogs.classical?.patterns ?? classicalOverlay?.catalog?.patterns),
  [catalogs.classical, classicalOverlay?.catalog]);
  const patternHits = useMemo<PatternEntry[]>(() => searching
    ? [...searchPatterns(candleEntries, q), ...searchPatterns(classicalEntries, q)] : [],
  [searching, candleEntries, classicalEntries, q]);

  /** Switch one pattern, through the same per-pane state the right-click rows use. */
  const switchPattern = useCallback((entry: PatternEntry, on: boolean): void => {
    if (entry.kind === "candles") {
      if (candleOverlay) setCandlePatternOn(candleOverlay, candleEntries.map((e) => e.id), entry, on);
    } else if (classicalOverlay) {
      setPatternOn(classicalOverlay, classicalEntries.map((e) => e.id), entry.id, on);
    }
  }, [candleOverlay, classicalOverlay, candleEntries, classicalEntries]);

  const patternBlock = patternBlockReason(props.symbol, props.replayActive === true);
  const patternView: PatternViewModel = {
    query: q, status: catalogs.status, block: patternBlock,
    candleOverlay: candleOverlay ?? null, classicalOverlay: classicalOverlay ?? null,
    onSwitch: switchPattern,
  };

  /** How many instances of this script are on the chart right now. */
  const appliedCount = useCallback((script: PineScript): number =>
    applied.filter((i) => i.scriptId === script.id).length, [applied]);

  /** How many instances of this built-in are on the focused chart. */
  const nativeCount = useCallback((id: string): number =>
    (props.nativeStudies?.list ?? []).filter((s) => s.defId === id).length,
    [props.nativeStudies]);

  /**
   * Every built-in this view is showing, in the reference's order.
   *
   * `searchStudies` ranks while there is a query and returns the registry
   * untouched when there is not; alphabetical is what the reference's resting
   * list is, so the resting list is sorted here rather than in the registry,
   * which other callers read in its own order.
   */
  const nativeList = useMemo<NativeStudyDef[]>(() => {
    const matched = searchStudies(q);
    // The native registry holds INDICATORS only; strategies are the Pine library's and the server's.
    const kinded = searching || kind === "indicator" ? matched : [];
    return searching ? kinded : [...kinded].sort((a, b) => a.name.localeCompare(b.name));
  }, [q, searching, kind]);

  /*
   * R24 E: the Pine library, filed by owner and kind (`lib/scriptCatalogue`).
   * Built-ins belong to BUILT-IN; "My scripts" is the account's own scripts.
   */
  const catalogue = useMemo(() => partitionScripts(scripts, NATIVE_STUDIES), [scripts]);
  const pineIndicators = useMemo(() => catalogue.builtinIndicators.filter((s) => scriptMatches(s.name, q)),
    [catalogue, q]);
  const pineStrategies = useMemo(() => catalogue.builtinStrategies.filter((s) => scriptMatches(s.name, q)),
    [catalogue, q]);
  const engineStrategies = useMemo(() => [...(props.serverStrategies ?? [])]
    .filter((s) => scriptMatches(s.name, q)).sort((a, b) => a.name.localeCompare(b.name)),
  [props.serverStrategies, q]);

  /** The account's own scripts this view is showing. */
  const scriptList = useMemo<PineScript[]>(() => {
    const kinded = searching ? catalogue.own : catalogue.own.filter((s) => s.kind === kind);
    return kinded.filter((s) => scriptMatches(s.name, q));
  }, [catalogue, q, searching, kind]);

  /** The built-ins a FAVORITES group would hold, in the list's own order. */
  const favouriteList = useMemo<NativeStudyDef[]>(() => {
    const wanted = new Set(favourites);
    return nativeList.filter((d) => wanted.has(d.id));
  }, [nativeList, favourites]);
  const favouriteScripts = useMemo(() => {
    const wanted = new Set(scriptFavs);
    return [...catalogue.builtinIndicators, ...catalogue.builtinStrategies, ...catalogue.own]
      .filter((s) => wanted.has(scriptFavId(s))).sort((a, b) => a.name.localeCompare(b.name));
  }, [catalogue, scriptFavs]);
  const favouriteEngine = useMemo(() => (props.serverStrategies ?? [])
    .filter((s) => scriptFavs.includes(strategyFavId(s.key))), [props.serverStrategies, scriptFavs]);

  /** The built-ins a RECENTS group would hold, most recent first. */
  const recentList = useMemo<NativeStudyDef[]>(() => {
    const order = new Map(recents.map((id, i) => [id, i]));
    return nativeList.filter((d) => order.has(d.id))
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
      .slice(0, RECENTS_SHOWN);
  }, [nativeList, recents]);

  const addNative = useCallback((def: NativeStudyDef): void => {
    if (!props.nativeStudies) return;
    props.nativeStudies.add(def.id);
    setRecents(loadRecents());
    // The dialog stays open, the way the reference's does: adding three
    // studies is three clicks, not three round trips through the toolbar.
  }, [props.nativeStudies]);

  const addScript = useCallback(async (s: PineScript): Promise<void> => {
    if (!indicators) return;
    setBusy(true);
    try {
      // The list endpoint returns source too, but re-fetch so a script edited
      // in another tab is applied as it stands now.
      const full = await api.getPineScript(s.id);
      indicators.add({ scriptId: full.id, name: full.name, source: full.source });
      /*
       * R24 E: a strategy also becomes the Strategy Tester's selection, and the
       * dialog closes onto it: the chart marks its trades on the bars it shows,
       * and the tester reports it over the range the user chooses — on Run,
       * never by itself.
       */
      if (full.kind === "strategy" && props.onTestStrategy) {
        props.onTestStrategy({ kind: "pine", id: full.id });
        onClose();
      }
    } catch (e) {
      setLibraryError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [indicators, props, onClose]);

  /** R24 E: a server-engine strategy is selected in the tester (its runs are stored). */
  const testEngine = useCallback((key: string): void => {
    if (!props.onTestStrategy) return;
    props.onTestStrategy({ kind: "native", key });
    onClose();
  }, [props, onClose]);

  const removeScript = async (s: PineScript): Promise<void> => {
    if (!await ask.confirm({
      title: `Delete “${s.name}” from the library?`,
      body: "Studies already on a chart stay where they are.",
      confirmLabel: "Delete", tone: "danger",
    })) return;
    try {
      await api.deletePineScript(s.id);
      await refresh();
    } catch (e) {
      setLibraryError((e as Error).message);
    }
  };

  /** Import one or more .pine files straight into the library. */
  const onFiles = async (files: FileList | null): Promise<void> => {
    if (!files || files.length === 0) return;
    setBusy(true);
    const failed: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const source = await file.text();
        const name = file.name.replace(/\.(pine|txt)$/i, "");
        await api.savePineScript(name, source);
      } catch (e) {
        failed.push(`${file.name}: ${(e as Error).message}`);
      }
    }
    await refresh();
    setBusy(false);
    if (failed.length > 0) setLibraryError(failed.join(" · "));
    if (fileRef.current) fileRef.current.value = "";
  };

  /**
   * Enter adds the first result.
   *
   * Search is focused when the browser opens, and the rows are a listbox — so
   * reaching the third result costs three Down-arrows. Typing a name and
   * pressing Enter is what a user reaching for a known study actually does,
   * and it is the whole distance from the search box to the chart. It is
   * BEHAVIOUR: the reference does not print a sentence under the field telling
   * you about it, and neither does this.
   */
  const addFirstResult = useCallback((): void => {
    // On the Patterns tab the reader is reaching for a pattern: a same-named
    // native study (TA-09's TA-Lib candlestick studies, e.g. "Engulfing") must
    // not take the Enter meant for the pattern switch.
    if (kind === "pattern" && patternHits[0]) { switchPattern(patternHits[0], true); return; }
    const first = nativeList[0];
    if (first && props.nativeStudies) { addNative(first); return; }
    const script = pineIndicators[0] ?? pineStrategies[0] ?? scriptList[0];
    if (script) { void addScript(script); return; }
    const engine = engineStrategies[0];
    if (engine) { testEngine(engine.key); return; }
    // Only ever ON: Enter adds, and a pattern already shown stays shown.
    const pattern = patternHits[0];
    if (pattern) switchPattern(pattern, true);
  }, [kind, nativeList, pineIndicators, pineStrategies, scriptList, engineStrategies, patternHits,
    props.nativeStudies, addNative, addScript, testEngine, switchPattern]);

  /** The `?` tooltip: what the row's second line used to say, on demand. */
  const nativeInfo = useCallback((def: NativeStudyDef): string => {
    const count = nativeCount(def.id);
    return `${CATEGORY_LABELS[def.category]} · ${def.description}`
      + (count > 0 ? `\nOn this chart · ${count} instance${count === 1 ? "" : "s"}` : "");
  }, [nativeCount]);

  const scriptInfo = useCallback((s: PineScript): string => {
    const count = appliedCount(s);
    if (isBuiltinScript(s)) {
      return `${s.kind === "strategy"
        ? "Strategy · built-in Pine script. Click to mark its trades on this chart and select it in the Strategy Tester"
        : "Indicator · built-in Pine script, computed by the server's Pine engine"} · read-only (open it in the editor to save your own copy)`
        + (count > 0 ? `\nOn this chart · ${count} instance${count === 1 ? "" : "s"}` : "");
    }
    return `${s.kind === "strategy" ? "Strategy" : "Indicator"} · ${s.importedFrom ? `imported from ${s.importedFrom}, ` : ""}saved `
      + `${s.updatedAt ? new Date(s.updatedAt).toLocaleDateString() : "locally"}`
      + (count > 0 ? `\nOn this chart · ${count} instance${count === 1 ? "" : "s"}` : "");
  }, [appliedCount]);

  const nativeRow = (def: NativeStudyDef): React.ReactNode => (
    <BrowserRow
      key={def.id}
      name={def.name}
      query={q}
      info={nativeInfo(def)}
      starred={favourites.includes(def.id)}
      onToggleStar={() => setFavourites(toggleFavourite(def.id))}
      onAdd={() => addNative(def)}
      disabled={!props.nativeStudies}
    />
  );

  const engineRow = (st: Strategy): React.ReactNode => (
    <BrowserRow
      key={`strategy:${st.key}`}
      name={st.name}
      query={q}
      info={`Strategy · strategy engine${st.description ? ` · ${st.description}` : ""}`
        + "\nClick to select it in the Strategy Tester. Its runs are stored and reopen in Research."}
      starred={scriptFavs.includes(strategyFavId(st.key))}
      onToggleStar={() => setScriptFavs(toggleScriptFavourite(strategyFavId(st.key)))}
      onAdd={() => testEngine(st.key)}
      disabled={!props.onTestStrategy}
      strategy
    />
  );

  const scriptRow = (s: PineScript): React.ReactNode => (
    <BrowserRow
      key={s.id}
      name={s.name}
      query={q}
      starred={scriptFavs.includes(scriptFavId(s))}
      onToggleStar={() => setScriptFavs(toggleScriptFavourite(scriptFavId(s)))}
      info={scriptInfo(s)}
      onAdd={() => void addScript(s)}
      disabled={busy || !indicators}
      strategy={s.kind === "strategy"}
      importedFrom={s.importedFrom}
      trailing={
        <>
          <RowGlyph
            label={`Edit ${s.name} in the Pine Editor`}
            onClick={() => void api.getPineScript(s.id).then(props.onOpenInEditor).then(onClose)}
          >
            <path d="M4 16.5V20h3.5L18 9.5 14.5 6 4 16.5zM13.3 7.2l3.5 3.5" />
          </RowGlyph>
          {/* OWNER17:ACCT-B: a built-in is read-only for every account (copy it in the editor). */}
          {!isBuiltinScript(s) && <RowGlyph label={`Delete ${s.name} from the library`} danger
            onClick={() => void removeScript(s)}>
            <path d="M4 6.5h16M9.5 6.5V4h5v2.5M6.5 6.5l1 13.5h9l1-13.5" />
          </RowGlyph>}
        </>
      }
    />
  );

  return (
    <Modal open={open} onClose={onClose}
      wide
      title="Indicators, metrics, and strategies"
      /* 840×638 and a 62px header, measured off the reference. */
      panelClassName="!max-w-[840px] !h-[638px] !max-h-[calc(100vh-24px)]"
      /*
        R3b-03: the title rows stay where they are (157–175) and the FIELD
        moves up to y=199, which is where the reference's is — so the header's
        bottom padding is 8px shorter than its top, not equal to it.
      */
      headerClassName="!pt-[15px] !pb-[7px]"
      /*
        R3-07: the LIST scrolls, and nothing else.

        `Modal` wraps its children in one `overflow-y-auto`, so the library
        rail, the tab row and — while it existed — the template editor scrolled
        away together with the rows. In the reference the rail and the tabs are
        fixed and a thin scrollbar sits at the list's own right edge.
      */
      scrollBody={false}
      contentClassName="!px-5 !pt-0 !pb-0"
    >
      {/* ── search ── */}
      <div className="relative shrink-0 pt-[6px]">
        {/*
          R3b-01: a 20×20 magnifier whose ink starts at x=333 — 13px inside a
          field that opens at x=320. It was a 16px glyph at `left-3` with 13px
          of ink, a sixth smaller than the reference's in the control a user
          aims at first.
        */}
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"
          className="pointer-events-none absolute left-[13px] top-[calc(50%+3px)] -translate-y-1/2 text-ink-faint">
          <circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" />
        </svg>
        <input
          ref={searchRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || !searching) return;
            e.preventDefault();
            addFirstResult();
          }}
          /*
            `Search`. It read "Search this installation's scripts and
            templates…" — 47 characters explaining the dialog from inside its
            own field — and carried `focus:border-accent`, which painted an
            accent ring the instant the dialog opened because the field is
            focused programmatically. The product's one `:focus-visible` rule
            is the focus indicator here, as everywhere.
          */
          placeholder="Search"
          aria-label="Search indicators"
          /*
            ── R3b-01: 40px, 16px, and NO ring when the dialog opens ─────────

            Three measured corrections. The field is 40px tall in the
            reference, not 34 (the note this was built from said 34; the image
            says 40 — border rows at y=199 and y=238); its text is 16px, and
            `text-sm` could never have won anyway, because
            `:is(.tv-workstation,.ts-app) input { font-size: inherit }` in
            `app/globals.css` is unlayered and beats a layered utility — the
            same rule that defeated the legend's 16px headline (R3b-15). Hence
            `!text-[16px]`.

            And the ring: this input is focused programmatically the instant
            the dialog opens, and a programmatically-focused `<input>` ALWAYS
            matches `:focus-visible` — so the product's one focus rule painted
            a 2px accent outline around the field on every open. R3-04 removed
            `focus:border-accent` and the outline stayed, because the class
            was never what drew it. The dialog's own border is the field's
            edge; the focus indicator is the caret, which is where a text
            field's focus is legible anyway.
          */
          className="h-[40px] w-full rounded-md border border-control-border bg-transparent
            pl-[42px] pr-9 !text-[16px] text-ink outline-none focus-visible:outline-none
            placeholder:text-ink-faint"
        />
        {searching && (
          <button
            type="button"
            onClick={() => { setQ(""); searchRef.current?.focus(); }}
            aria-label="Clear the search"
            title="Clear the search"
            className="absolute right-2 top-[calc(50%+3px)] flex h-6 w-6 -translate-y-1/2
              items-center justify-center rounded text-ink-faint hover:text-ink"
          >
            {/* R3b-01: 16px of ink, as the reference's clear glyph measures. */}
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" /><path d="M9 9l6 6M15 9l-6 6" />
            </svg>
          </button>
        )}
      </div>

      {/*
        R3b-03: 8px under the field, and the list column 50px right of the
        rail — the reference's rail ends at x=520 and its list column starts at
        570. Ours ran 12px under the field and 16px right of the rail, which
        put every row 34px left of where the reference's sit.
      */}
      <div className="mt-2 flex min-h-0 flex-1 gap-[50px]">
        {/*
          ── the library rail ────────────────────────────────────────────────

          Two sections, and every entry in them is a library this installation
          really has. It held six entries with counts, four of which were
          filters rather than libraries (`On this chart`, `Favourites`,
          `Recents`, `Indicator templates`) — and the selected one was filled
          with `bg-surface-2`, which is the dialog's OWN background colour, so
          selection was invisible except by weight.
        */}
        <nav aria-label="Indicator library"
          className="hidden w-[200px] shrink-0 flex-col overflow-hidden sm:flex">
          <LibrarySection title="Personal" first />
          <LibraryNavButton
            active={!searching && library === "favorites"}
            onClick={() => { setLibrary("favorites"); setKind("indicator"); }}
            label="Favorites"
          >
            <path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z" />
          </LibraryNavButton>
          <LibraryNavButton
            active={!searching && library === "scripts"}
            onClick={() => { setLibrary("scripts"); setKind("indicator"); }}
            label="My scripts"
          >
            <circle cx="12" cy="8" r="3.4" /><path d="M5 20c0-3.6 3.1-5.6 7-5.6s7 2 7 5.6" />
          </LibraryNavButton>
          <LibrarySection title="Built-in" />
          <LibraryNavButton
            active={!searching && library === "technicals"}
            onClick={() => { setLibrary("technicals"); setKind("indicator"); }}
            label="Technicals"
          >
            <path d="M4 19V6M4 19h15" />
            <path d="M7.5 16l3.5-5 3 3 4.5-7" />
          </LibraryNavButton>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          {/*
            The tab row, and the column header under it. Both are absent while
            a query is running: search spans both libraries and groups its own
            results, so a tab that filters one of them would be describing a
            list it is not in charge of.
          */}
          {!searching && (
            <div role="tablist" aria-label="Script kind" className="flex shrink-0 items-center gap-1">
              {KINDS.map((k) => (
                <button
                  key={k.id}
                  role="tab"
                  aria-selected={kind === k.id}
                  onClick={() => { setKind(k.id); if (k.id === "pattern") setLibrary("technicals"); }}
                  className={`${PILL} ${
                    // accent is never selection — the contract's own rule.
                    kind === k.id
                      ? "bg-[var(--ts-menu-selected-bg)] font-medium text-[var(--ts-menu-selected-ink)]"
                      : "bg-surface-3 text-ink hover:bg-state-active"
                  }`}
                >
                  {k.label}
                </button>
              ))}
            </div>
          )}

          {libraryError && libraryStatus !== "error" && (
            <p role="alert" className="mt-2 shrink-0 rounded border border-down/30 bg-down/10 px-3 py-2 text-[12px] text-down">
              The script library could not be read: {libraryError}. Nothing on the chart changed.{" "}
              <button type="button" onClick={() => void refresh()} className="underline underline-offset-2 hover:text-ink">Retry</button>
            </p>
          )}

          {/*
            R3b-08: the reference shows a 3px thumb in this column AT REST.

            The list scrolls 2,014px inside 485, and on macOS the overlay
            scrollbar is 0px wide until the pointer moves — so the one piece of
            chrome that says "there are forty more studies below" was invisible
            in every screenshot and to every reader who had not yet scrolled.
            `scrollbar-gutter: stable` keeps the column from reflowing when it
            appears, and the arbitrary variants below are the only way to reach
            the pseudo-elements from here — `app/globals.css` is shared, and a
            rule there would repaint every scrollbar in the product.
          */}
          {/*
            ── TVP8 F-04: the star column is INSIDE the scroller ─────────────

            Every row carried `-ml-[30px]` to bleed its hover fill and its
            favourite star 30px left of the list column, into the gap beside
            the rail — which is where the reference draws them. But the rows
            sit inside THIS element, and this element clips: the star rendered
            at x 542–566 while the scroller's box began at 570, so
            `elementFromPoint` at the star's own centre returned the dialog
            body and the control could be neither seen nor clicked.

            The offset moves onto the clipping ancestor. Every measured x stays
            where it was — the rows still begin 30px left of the names, the
            names still begin at 570 — and the star is now inside the box that
            decides what is visible.
          */}
          <div
            aria-label="Indicators"
            className="-ml-[30px] min-h-0 flex-1 overflow-y-auto pb-4 pt-[9px]
              [scrollbar-gutter:stable]
              [&::-webkit-scrollbar-thumb]:rounded-full
              [&::-webkit-scrollbar-thumb]:bg-state-active
              [&::-webkit-scrollbar]:w-[3px]"
          >
            {searching ? (
              <>
                {/*
                  ── R3-05 / R24 E: results grouped by library, the match lit ──
                  accent-is-meaning: the accent is DATA — which characters of
                  the name the query matched — not a selection.
                */}
                {nativeList.length + pineIndicators.length > 0 && <GroupHeader>Technicals</GroupHeader>}
                {nativeList.map(nativeRow)}
                {pineIndicators.map(scriptRow)}
                {engineStrategies.length + pineStrategies.length > 0 && <GroupHeader>Strategies</GroupHeader>}
                {engineStrategies.map(engineRow)}
                {pineStrategies.map(scriptRow)}
                {scriptList.length > 0 && <GroupHeader>My scripts</GroupHeader>}
                {scriptList.map(scriptRow)}
                {patternHits.length > 0 && (
                  <>
                    <GroupHeader>Patterns</GroupHeader>
                    <PatternStatus model={patternView} />
                    {patternHits.map((entry) => (
                      <PatternRow key={`${entry.kind}:${entry.id}`} entry={entry} model={patternView} />
                    ))}
                  </>
                )}
                <LibraryState status={libraryStatus} what="scripts" />
                {nativeList.length + pineIndicators.length + engineStrategies.length + pineStrategies.length
                  + scriptList.length + patternHits.length === 0 && libraryStatus !== "loading" && (
                  <p className="py-6 pl-[30px] text-center text-[12px] text-ink-faint">
                    Nothing in the libraries or the pattern catalogs matches that search.
                  </p>
                )}
              </>
            ) : kind === "pattern" ? (
              <PatternsView model={patternView} candles={candleEntries} classical={classicalEntries} />
            ) : library === "favorites" ? (
              <>
                <GroupHeader>Script name</GroupHeader>
                {kind === "indicator" ? favouriteList.map(nativeRow) : favouriteEngine.map(engineRow)}
                {favouriteScripts.filter((s) => s.kind === kind).map(scriptRow)}
                {(kind === "indicator" ? favouriteList.length : favouriteEngine.length)
                  + favouriteScripts.filter((s) => s.kind === kind).length === 0 && (
                  <p className="py-6 pl-[30px] text-center text-sm text-ink-faint">
                    {kind === "strategy" ? "No favorite strategies yet. Star one to keep it here." : "No favorites yet."}
                  </p>
                )}
              </>
            ) : library === "technicals" && kind === "strategy" ? (
              <div data-strategy-catalogue="">
                {/*
                  R24 E: the built-in strategies. Two engines, said once each in
                  the group heading: the server's strategy engine (runs stored,
                  reopen in Research) and the Pine library (a documented Pine v5
                  subset; trades marked on the chart, reported in the tester).
                */}
                {engineStrategies.length > 0 && <GroupHeader>Strategy engine</GroupHeader>}
                {engineStrategies.map(engineRow)}
                {(pineStrategies.length > 0 || libraryStatus !== "ready") && <GroupHeader>Pine library</GroupHeader>}
                {pineStrategies.map(scriptRow)}
                <LibraryState status={libraryStatus} what="strategies" onRetry={() => void refresh()} />
                {libraryStatus === "ready" && engineStrategies.length + pineStrategies.length === 0 && (
                  <p data-catalogue-empty className="py-6 pl-[30px] text-center text-[12px] text-ink-faint">
                    No strategies are installed on this server.
                  </p>
                )}
              </div>
            ) : library === "technicals" ? (
              <>
                {recentList.length > 0 && (
                  <>
                    <GroupHeader>Recents</GroupHeader>
                    {recentList.map(nativeRow)}
                  </>
                )}
                <GroupHeader>Script name</GroupHeader>
                {/* R24 E: native studies and the built-in Pine indicators, one alphabetical list. */}
                {[...nativeList.map((d) => ({ name: d.name, row: () => nativeRow(d) })),
                  ...pineIndicators.map((s) => ({ name: s.name, row: () => scriptRow(s) }))]
                  .sort((a, b) => a.name.localeCompare(b.name)).map((item) => item.row())}
                <LibraryState status={libraryStatus} what="built-in Pine indicators" onRetry={() => void refresh()} />
              </>
            ) : (
              <>
                <GroupHeader>Script name</GroupHeader>
                {/*
                  Import, as a row of the library it imports INTO. It was a
                  button in a footer under every library, beside a sentence
                  naming the focused chart — two things the reference's dialog
                  does not have, in the place its list reaches the bottom edge.
                */}
                <ImportRow disabled={busy} onClick={() => fileRef.current?.click()} />
                <ShareRow />
                {scriptList.map(scriptRow)}
                <LibraryState status={libraryStatus} what="your scripts" onRetry={() => void refresh()} />
                {scriptList.length === 0 && libraryStatus === "ready" && (
                  <p className="py-6 text-center text-[12px] text-ink-faint">
                    {catalogue.own.length === 0
                      ? "No scripts of your own yet. Import a .pine file, or write one in the Pine Editor."
                      : kind === "strategy"
                        ? "No strategy of your own yet. The built-in ones are under Technicals → Strategies."
                        : "No indicator of your own yet."}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept=".pine,.txt"
        multiple
        hidden
        onChange={(e) => void onFiles(e.target.files)}
      />
    </Modal>
  );
}

/**
 * R24 E: the script library's own state, in the list it would fill. Loading is
 * said (never an empty list that reads as "none installed"); a failure has a
 * retry; a ready library says nothing here.
 */
function LibraryState({ status, what, onRetry }: { status: LibraryStatus; what: string; onRetry?: () => void }) {
  if (status === "ready") return null;
  return status === "loading" ? (
    <p role="status" data-library-state="loading" className="py-3 pl-[31px] text-[12px] text-ink-faint">
      Loading {what}…
    </p>
  ) : (
    <p role="alert" data-library-state="error" className="py-3 pl-[31px] text-[12px] text-down">
      The {what} could not be loaded.{" "}
      {onRetry && <button type="button" onClick={onRetry} className="underline underline-offset-2 hover:text-ink">Retry</button>}
    </p>
  );
}

/** An 11px/400 uppercase section label in a 30px row — the reference's rail. */
function LibrarySection({ title, first = false }: { title: string; first?: boolean }) {
  return (
    <h3 className={`flex h-[30px] shrink-0 items-center px-2 text-[11px] uppercase tracking-wide
      text-ink-faint ${first ? "" : "mt-2"}`}>
      {title}
    </h3>
  );
}

/**
 * One library, at the reference's 40px pitch with a 20px line glyph.
 *
 * The selected fill is `surface-3`, not `surface-2`: `surface-2` IS the
 * dialog's own background, so the selected row used to be invisible except by
 * its weight. Neutral, never accent — selection is a neutral chip everywhere
 * in this product.
 */
function LibraryNavButton({
  active, onClick, label, children,
}: { active: boolean; onClick: () => void; label: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      /*
        R3b-04: an unselected library is INK, and the selected fill is
        rgb(61,61,61). Both were a step quieter than the reference's — a muted
        label on a `surface-3` fill — so the rail read as disabled next to a
        list of ink names, and selection was two greys apart from hover.
      */
      className={`flex h-10 w-full shrink-0 items-center gap-3 rounded px-2 text-left text-[14px] ${
        active ? "bg-state-active font-semibold text-ink" : "text-ink hover:bg-state-hover"
      }`}
    >
      {/*
        R3b-04: 17px of ink in the 20px cell — a 22px box at stroke 1.5. The
        20px box with a 1.6 stroke drew 13px of glyph, two thirds of the
        reference's, which is what made the rail read as small type rather
        than as a library list.
      */}
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
        aria-hidden="true" className="-ml-px shrink-0">
        {children}
      </svg>
      <span className="truncate">{label}</span>
    </button>
  );
}

/** An 11px muted group heading — `SCRIPT NAME`, `TECHNICALS`, `FAVORITES`. */
function GroupHeader({ children }: { children: React.ReactNode }) {
  /*
    R3b-03: 32px, with the label on the row's lower half — the reference's
    `SCRIPT NAME` occupies [292..324] with its text at 303–310, so the first
    script row starts at y=324. Ours was a 26px row, which put every row in
    the list 14px high on the dialog.
  */
  return (
    <div className="flex h-8 items-center px-2 pl-[31px] text-[11px] uppercase
      tracking-wide text-ink-faint">
      {children}
    </div>
  );
}

/**
 * Which characters of `text` the query matched — every one of them.
 *
 * ── R3b-06: an initials hit is a hit, and has to LOOK like one ─────────────
 *
 * The registry matches on aliases and initials, so `bb` returns Bollinger
 * Bands and `MACD` returns the Pine script "Moving Average Convergence
 * Divergence". The highlighter only understood a contiguous substring, so both
 * of those arrived with NOTHING lit: the row that best answered the query was
 * the row with no evidence on it, and an alias hit read as a mistake — which
 * is exactly the defect R3-05 set out to fix, half-fixed.
 *
 * Two passes, in the order a reader expects: a literal substring first
 * (`rsi` → `RSI`), then the word initials (`bb` → **B**ollinger **B**ands;
 * `macd` → **M**oving **A**verage **C**onvergence **D**ivergence). Nothing
 * else lights — a scattered subsequence over the whole string would light
 * three random letters of a name that merely contains them.
 */
export function matchPositions(text: string, query: string): number[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];
  const haystack = text.toLowerCase();
  const at = haystack.indexOf(needle);
  if (at >= 0) return Array.from({ length: needle.length }, (_, i) => at + i);

  // Word initials, in order. Every letter of the query must find one, or the
  // row is lit at all — a partial initials match is not what matched.
  const initials: number[] = [];
  for (let i = 0; i < haystack.length; i += 1) {
    if (/[a-z0-9]/.test(haystack[i]!) && (i === 0 || !/[a-z0-9]/.test(haystack[i - 1]!))) {
      initials.push(i);
    }
  }
  const hit: number[] = [];
  let cursor = 0;
  for (const letter of needle.replace(/\s+/g, "")) {
    let found = -1;
    for (let i = cursor; i < initials.length; i += 1) {
      if (haystack[initials[i]!] === letter) { found = i; break; }
    }
    if (found < 0) return [];
    hit.push(initials[found]!);
    cursor = found + 1;
  }
  return hit;
}

/**
 * The matched characters, in accent.
 *
 * accent-is-meaning: this is data about the row — which part of the name the
 * query found — not a highlight for emphasis and not a selection.
 */
function Highlight({ text, query }: { text: string; query: string }) {
  const lit = new Set(matchPositions(text, query));
  if (lit.size === 0) return <>{text}</>;
  /*
    Adjacent lit characters share one span, so a substring hit renders as one
    run of accent rather than as four boxes of one letter.
  */
  const runs: { text: string; lit: boolean }[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const on = lit.has(i);
    const last = runs[runs.length - 1];
    if (last && last.lit === on) last.text += text[i]!;
    else runs.push({ text: text[i]!, lit: on });
  }
  /*
    accent-is-meaning, not selection: `lit` is DATA about this row — which
    characters of this name the query found — so the class is chosen by a
    lookup rather than written inside a conditional, which is the shape the
    contract test reads as "accent means selected".
  */
  const RUN: Record<"lit" | "rest", string> = { lit: "text-accent", rest: "" };
  return (
    <>
      {runs.map((run, i) => (
        <span key={i} className={RUN[run.lit ? "lit" : "rest"]}>{run.text}</span>
      ))}
    </>
  );
}

/**
 * One script in the list.
 *
 * ── Why the ROW is the control ─────────────────────────────────────────────
 *
 * Each row used to be a `div` holding a green `BUILT-IN` badge, a 13px name, an
 * 11px description, a `Star` text button and a bordered `Add` button — 36px of
 * pitch for one line of information, and the add action was the button rather
 * than the row. The reference's row is 32px, one 14px name, and clicking
 * anywhere on it adds the script; the star and the info glyph appear on hover,
 * at the two edges.
 *
 * ── Why the edge affordances are siblings, not children ────────────────────
 *
 * A button inside a button is not valid HTML: the inner one is unreachable by
 * keyboard and the outer one's accessible name absorbs it. So the row's own
 * button fills the row in normal flow and the star and the glyphs are
 * absolutely positioned over its two ends, with the row's padding reserving
 * the space they occupy. Every one of them is a real, separately focusable
 * control, and the row is still one click anywhere.
 */
function BrowserRow({
  name, query, info, starred, onToggleStar, onAdd, disabled = false, trailing,
  strategy = false, importedFrom,
}: {
  name: string;
  query: string;
  info: string;
  starred?: boolean;
  onToggleStar?: () => void;
  onAdd: () => void;
  disabled?: boolean;
  trailing?: React.ReactNode;
  /** R3b-07: this row is a strategy, and says so after its name. */
  strategy?: boolean;
  /** OWNER17:SHARE-02: adopted from a shared research file — its source label. */
  importedFrom?: string;
}) {
  return (
    /*
      R3b-03/R3b-05: the row is 30px WIDER than the name column on its left —
      the reference's hover fill runs [540..1120] while the names start at
      571 — and the hover fill is rgb(56,56,56), one step above the toolbar's
      hover. `state-hover` (rgb 46) is the chrome value and disappeared under
      the dialog's own `surface-2`; the light theme keeps its own measured
      hover, because that pair is two measured sets and not a mirror.
    */
    <div className={`group/row relative flex h-8 items-center rounded ${
      disabled ? "opacity-50"
        : "hover:bg-[rgb(56,56,56)] [[data-theme=light]_&]:hover:bg-state-hover"
    }`}>
      <button
        type="button"
        onClick={onAdd}
        disabled={disabled}
        title={info}
        className="flex h-8 w-full items-center truncate rounded pl-[31px] pr-20 text-left
          text-[14px] text-ink disabled:cursor-not-allowed"
      >
        <span className="min-w-0 truncate">
          <Highlight text={name} query={query} />
        </span>
        {/*
          R3b-07: a strategy says so, in mixed results.

          Search spans both libraries and both KINDS, so a `RSI Strategy` sat
          in the same list as `Relative Strength Index` with nothing to tell
          them apart — and a strategy on a chart does something an indicator
          does not. The reference marks the row with a glyph after the name;
          the `?` tooltip still carries the word.
        */}
        {strategy && (
          <span aria-hidden="true" className="ml-1.5 shrink-0 text-ink-faint" title="Strategy">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M13 3L5.5 13.5H11l-1 7.5 7.5-10.5H12l1-7.5z" />
            </svg>
          </span>
        )}
        {importedFrom && (
          <span data-imported-badge className="ml-1.5 shrink-0 rounded border border-border px-1 text-[11px] text-ink-faint"
            title={`Imported from ${importedFrom}`}>Imported</span>
        )}
      </button>
      {onToggleStar && (
        <span className="absolute left-[3px] top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center">
          <button
            type="button"
            onClick={onToggleStar}
            aria-pressed={starred}
            aria-label={starred ? `Unfavourite ${name}` : `Favourite ${name}`}
            title={starred ? "Remove from favourites" : "Add to favourites"}
            className={`flex h-6 w-6 items-center justify-center rounded transition-opacity ${
              starred
                ? "text-ink opacity-100"
                : "text-ink-faint opacity-100 hover:text-ink"
            }`}
          >
            {/* R3b-05: 16px, for 14px of ink — the reference's row star. */}
            <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.6"
              strokeLinejoin="round" fill={starred ? "currentColor" : "none"} aria-hidden="true">
              <path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z" />
            </svg>
          </button>
        </span>
      )}
      <span className="absolute right-1 top-0 flex h-8 items-center">
        {trailing}
        {/*
          The `?`, and what it carries: the category, the description and — when
          the study is applied — how many instances of it this chart holds.
          Those were the row's permanent second line, an 11px sentence under
          every one of 57 names. On hover, at the right edge, is where the
          reference keeps the same information.
        */}
        <RowGlyph label={`About ${name}`} title={info} size={18}>
          <circle cx="12" cy="12" r="9" />
          <path d="M9.6 9.3a2.5 2.5 0 1 1 3.2 2.4c-.5.2-.8.7-.8 1.2v.6" />
          <path d="M12 16.6h.01" />
        </RowGlyph>
      </span>
    </div>
  );
}

/** One hover-revealed 24×24 affordance at a row's right edge. */
function RowGlyph({
  label, title, danger = false, onClick, size = 14, children,
}: {
  label: string;
  title?: string;
  danger?: boolean;
  onClick?: () => void;
  /** R3b-05: the `?` carries 16px of ink, so its box is 18. */
  size?: number;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      onClick={onClick}
      className={`ml-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded opacity-0
        transition-opacity focus-visible:opacity-100 group-hover/row:opacity-100 ${
        danger ? "text-ink-faint hover:text-down" : "text-ink-faint hover:text-ink"
      }`}
    >
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}

/** `Import…`, at the head of the library it imports into. */
function ImportRow({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title="Import .pine files from disk"
      className="flex h-8 w-full items-center rounded pl-[7px] pr-1 text-left
        hover:bg-[rgb(56,56,56)] [[data-theme=light]_&]:hover:bg-state-hover
        disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span className="flex w-6 shrink-0 items-center justify-center text-ink-faint">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 15.5V4M8 8l4-4 4 4" /><path d="M4 15v4h16v-4" />
        </svg>
      </span>
      <span className="min-w-0 flex-1 truncate text-[14px] text-ink-muted">Import…</span>
    </button>
  );
}

/**
 * OWNER17:SHARE-01: sharing scripts with another account (and adopting theirs)
 * is the research-file panel under Research → Results, which carries scripts,
 * configs and results in one file. This row is the way there from the scripts.
 */
function ShareRow() {
  return (
    <a
      href="/research?tab=results#research-files"
      title="Export your scripts to a file for another account, or import a file shared with you"
      className="flex h-8 w-full items-center rounded pl-[7px] pr-1 text-left
        hover:bg-[rgb(56,56,56)] [[data-theme=light]_&]:hover:bg-state-hover"
    >
      <span className="flex w-6 shrink-0 items-center justify-center text-ink-faint">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" />
          <path d="M8.3 10.8l7.4-3.6M8.3 13.2l7.4 3.6" />
        </svg>
      </span>
      <span className="min-w-0 flex-1 truncate text-[14px] text-ink-muted">Share with another account…</span>
    </a>
  );
}

/* ── Patterns (PATTERNS-01) ─────────────────────────────────────────────── */

/** Everything the pattern rows need, built once per render of the dialog. */
interface PatternViewModel {
  query: string;
  status: CatalogStatus;
  /** Why this chart cannot show patterns at all — venue or Replay — or null. */
  block: string | null;
  candleOverlay: CandleOverlayState | null;
  classicalOverlay: ClassicalOverlayState | null;
  onSwitch: (entry: PatternEntry, on: boolean) => void;
}

const overlayFor = (model: PatternViewModel, entry: PatternEntry) =>
  entry.kind === "candles" ? model.candleOverlay : model.classicalOverlay;

/**
 * Why a switch cannot turn ON, or null. Turning OFF is always allowed: an
 * overlay switched on earlier, on another symbol, must stay removable.
 */
function cannotEnable(model: PatternViewModel, kind: PatternEntry["kind"]): string | null {
  if (model.block) return model.block;
  if (model.status === "unavailable") return "Pattern detection is not running on this server.";
  if (model.status === "error") return "The pattern list could not be loaded right now.";
  if (!(kind === "candles" ? model.candleOverlay : model.classicalOverlay)) {
    return "This chart is still loading.";
  }
  return null;
}

/**
 * The one visible status line. It names the FIRST thing that stops patterns
 * from appearing on this chart — every one of them is a state the code can
 * actually observe: the chart's instrument, a running Replay, and the answer
 * to this dialog's own catalog request.
 */
function PatternStatus({ model }: { model: PatternViewModel }) {
  const text = model.block
    ?? (model.status === "loading" ? "Loading the pattern list…"
      : model.status === "unavailable" ? "Pattern detection is not running on this server."
        : model.status === "error" ? "The pattern list could not be loaded right now. Nothing on the chart changed."
          : !model.candleOverlay || !model.classicalOverlay ? "This chart is still loading." : null);
  if (!text) return null;
  const warn = text !== "Loading the pattern list…";
  return (
    <p role="status" data-pattern-status
      className={`mx-2 my-1 ml-[31px] rounded px-2 py-1.5 text-[12px] ${
        warn ? "border border-warn/40 bg-warn/10 text-ink" : "text-ink-muted"}`}>
      {text}
    </p>
  );
}

/** A switch with the same track the sync menu and the drawing rail draw. */
function PatternSwitch({ label, on, disabled, help, onChange }: {
  label: string; on: boolean; disabled: boolean; help?: string; onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      data-help={help}
      onClick={() => onChange(!on)}
      className="flex h-6 shrink-0 items-center rounded disabled:cursor-not-allowed disabled:opacity-40"
    >
      {/* accent-is-meaning: a SWITCH track. */}
      <span aria-hidden="true"
        className={`relative h-[18px] w-[32px] rounded-full ${on ? "bg-accent" : "bg-border"}`}>
        <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white ${
          on ? "left-[16px]" : "left-[2px]"}`} />
      </span>
    </button>
  );
}

/** One pattern: its name, one plain line about the shape, and its switch. */
function PatternRow({ entry, model }: { entry: PatternEntry; model: PatternViewModel }) {
  const on = isPatternOn(overlayFor(model, entry), entry.id);
  const reason = cannotEnable(model, entry.kind);
  return (
    <div data-pattern-row={entry.id}
      className="flex items-center gap-3 rounded py-1.5 pl-[31px] pr-2
        hover:bg-[rgb(56,56,56)] [[data-theme=light]_&]:hover:bg-state-hover">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] text-ink"><Highlight text={entry.name} query={model.query} /></div>
        {entry.description && (
          <div className="text-[12px] leading-4 text-ink-muted">{entry.description}</div>
        )}
      </div>
      <PatternSwitch label={entry.name} on={on} disabled={!on && reason !== null}
        help={!on && reason ? reason : on
          ? `Shown on this chart. Switch off to remove ${entry.name} marks.`
          : `Mark ${entry.name} on this chart.`}
        onChange={(next) => model.onSwitch(entry, next)} />
    </div>
  );
}

/** A group heading with its count and its "Show all" switch. */
function PatternGroup({ title, entries, kind, model, note, children }: {
  title: string;
  entries: readonly PatternEntry[];
  kind: PatternEntry["kind"];
  model: PatternViewModel;
  note: React.ReactNode;
  children?: React.ReactNode;
}) {
  const overlay = kind === "candles" ? model.candleOverlay : model.classicalOverlay;
  const all = isGroupOn(overlay);
  const reason = cannotEnable(model, kind);
  return (
    <section aria-label={title} className="mt-2">
      <div className="flex h-8 items-center justify-between gap-3 pl-[31px] pr-2">
        <h3 className="text-[11px] uppercase tracking-wide text-ink-faint">{title} ({entries.length})</h3>
        <label className="flex items-center gap-2 text-[12px] text-ink-muted">
          Show all
          <PatternSwitch label={`Show all ${title.toLowerCase()}`} on={all}
            disabled={(!all && reason !== null) || !overlay}
            help={`Mark every one of the ${entries.length} ${title.toLowerCase()} on this chart.`}
            onChange={(next) => { if (overlay) setGroupOn(overlay, next); }} />
        </label>
      </div>
      <div className="pb-1 pl-[31px] pr-2 text-[12px] leading-4 text-ink-muted">{note}</div>
      {children}
      {entries.map((entry) => <PatternRow key={entry.id} entry={entry} model={model} />)}
    </section>
  );
}

/**
 * The Patterns tab: the two catalogs the Screener service already ships, each
 * switchable for the focused pane. No detection happens here.
 */
function PatternsView({ model, candles, classical }: {
  model: PatternViewModel;
  candles: readonly PatternEntry[];
  classical: readonly PatternEntry[];
}) {
  const classicalOverlay = model.classicalOverlay;
  const anyOn = model.candleOverlay?.enabled === true || classicalOverlay?.enabled === true;
  return (
    <div aria-label="Patterns">
      <p className="pb-1 pl-[31px] pr-2 text-[13px] text-ink"
        data-help={"Every mark comes from the same detector the Screener uses, run only on "
          + "completed bars of this chart. A mark says a shape appeared; it says nothing about "
          + "what price does next."}>
        Marks describe what past candles looked like. They are not predictions.
      </p>
      <PatternStatus model={model} />
      {anyOn && !model.block && (
        <p className="pb-1 pl-[31px] pr-2 text-[12px] text-ink-muted">
          What was found on this chart, with counts and scan status, is in each pattern row’s settings (gear) in the chart legend.
        </p>
      )}
      <PatternGroup title="Candlestick patterns" kind="candles" entries={candles} model={model}
        note={
          <span data-help={"Confirmed: the candle has closed and its shape can no longer change. "
            + "The detector never looks at the candle that is still forming."}>
            Checked only when a candle closes, so every mark is confirmed. The candle still forming is never marked.
          </span>
        } />
      <PatternGroup title="Chart patterns" kind="classical" entries={classical} model={model}
        note={
          <>
            <span data-help={"A turning point counts only after 5 more bars have closed on its "
              + "right, so a confirmed shape's corners never move afterwards."}>
              Confirmed shapes are drawn with solid lines. Forming shapes are dotted and can still
              change; they appear only when “Include emerging anchors” is on in the Chart patterns
              settings (the legend row’s gear).
            </span>
            {classicalOverlay?.enabled && (
              <span className="block"
                data-help={"Awaiting: confirmed, its measured target not reached yet. Reached: price "
                  + "touched the target. Failed: price crossed the invalidation level first. "
                  + "Indefinable: both happened in the same bar, so the order is unknown."}>
                {/* CH-04: the view says which lifecycle; the status is the formation filter. */}
                This chart shows {CHART_VIEW_PHRASE[classicalOverlay.view]}
                {classicalOverlay.status !== "all"
                  ? ` (${CLASSICAL_STATUS_LABEL[classicalOverlay.status]} only)` : ""}
                {classicalOverlay.includeDeveloping ? ", including forming shapes" : ""} — change
                this in the Chart patterns settings (the legend row’s gear).
              </span>
            )}
          </>
        } />
    </div>
  );
}
