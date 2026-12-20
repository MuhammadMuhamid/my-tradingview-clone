"use client";
/**
 * One pane's built-in studies: add, retune, restyle, reorder, remove.
 *
 * ── Why this is beside `useIndicators` rather than inside it ───────────────
 *
 * A Pine study and a native study are the same THING to a user — a study on a
 * chart, in one list, with inputs and a remove button — and two completely
 * different objects to the machine. A Pine study is compiled and run on the
 * server against an explicit time range, asynchronously, with a run token to
 * suppress stale results. A native study is a pure function of the bars the
 * pane already holds, evaluated synchronously during render.
 *
 * Merging them would mean giving the native path an async lifecycle it does
 * not have, or giving the Pine path a synchronous one it cannot have. So the
 * engines stay separate and the SURFACE is joined: `ChartPane` concatenates
 * the two lists of overlays, and the workspace panel shows one list. Nothing
 * about the Pine path changes, which is the point — it is the mature half.
 *
 * ── Cost ───────────────────────────────────────────────────────────────────
 *
 * Studies are recomputed when their bars, their inputs or their styles change,
 * and a live tick changes the bars once a second per pane. Two bounds, both in
 * `lib/native/compute`: each study sees only its declared warmup plus the
 * visible window, and a result is memoised against the exact bar array and
 * signature it came from. A crosshair move, a hover, or a sibling pane's
 * update therefore costs no arithmetic at all.
 */
import type { EquityAdjustment } from "@/lib/equityAdjustment";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { noteRecent, studyById } from "./native/catalog";
import {
  normalizeParams, type NativeInputValue, type NativeParams,
} from "./native/registry";
import {
  HIDDEN_OUTPUT, mergeTailSegment, newNativeStudy, planStudyWindows, runNativeStudy,
  StudyCache, studySignature,
  type AppliedNativeStudy, type NativeStudyOutput, type PlotStyleOverride,
  type Viewport,
} from "./native/compute";
import { pricePrecision } from "./movingAverages";
/*
 * Persistence lives in `native/storage` so the server sync can read and write
 * it without importing this hook, which imports the sync. Re-exported here
 * because every existing caller knows these names from this module.
 */
export {
  PRIMARY_SCOPE, clearStoredNative, copyStoredNativeForScope, loadStoredNative,
  nativeStorageKey, newStudyKey, saveStoredNative,
  type StoredNativeStudy,
} from "./native/storage";
import {
  PRIMARY_SCOPE, loadStoredNative, newStudyKey, saveStoredNative,
} from "./native/storage";
import {
  buildStudyGraph, sourceLabels, sourceOptionsFor, studySourceToken,
  type SourceIssue, type SourceOption,
} from "./native/graph";
import { notePaneLocalBase, pushPaneStudies, syncPaneStudies } from "./chartStateSync";
import { mergeDrawings } from "./pineDrawings";
import type { PineDrawings } from "./api";
import { PRICE_PANE_ID, type ChartDecoration, type ChartOverlay } from "./chartSeries";
import type { Candle } from "./types";
import type { Resolution } from "./resolution";
import { resolutionMs } from "./resolution";
import { useVolumeProfileRefinement } from "./useVolumeProfileRefinement";

/**
 * Whether a study's own timeframe allow-list admits the chart's resolution.
 *
 * The same rule as `drawingVisibleOnTimeframe`, stated for studies: absent or
 * empty means every timeframe, which is what every study already on disk is.
 */
export function onThisTimeframe(
  study: { visibleOn?: readonly Resolution[] }, interval: Resolution,
): boolean {
  return !study.visibleOn || study.visibleOn.length === 0
    || study.visibleOn.includes(interval);
}

/** One study, as the panel and the legend want to read it. */
export interface NativeStudyRow {
  study: AppliedNativeStudy;
  name: string;
  category: string;
  overlay: boolean;
  /** Current value per plot id. */
  values: Record<string, number | null>;
  /** The window holds fewer bars than the study needs to say anything. */
  insufficient: boolean;
  /** The study does not apply to this chart, and why ("Needs intraday bars"). */
  unavailable: string | null;
  /** Set when this study reads another and that reading cannot be honoured. */
  sourceIssue: SourceIssue | null;
}

export interface NativeStudiesApi {
  list: AppliedNativeStudy[];
  rows: NativeStudyRow[];
  overlays: ChartOverlay[];
  decorations: ChartDecoration[];
  /** What drawing studies (Pivot Points, S&R MTF) drew; null when none did. */
  drawings: PineDrawings | null;
  add: (defId: string, params?: NativeParams) => string | null;
  /**
   * A second copy of one study, with its tuning and its styling.
   *
   * TVP8: the reference has Duplicate on every study's legend menu, and this
   * had no route to two of anything — an RSI(14) beside an RSI(50), or two
   * Bollingers at different multipliers, meant adding the second from the
   * browser and retyping every input. `add(defId, params)` already existed;
   * what was missing was carrying the STYLES across, which is most of what a
   * duplicate is for: the copy has to be visually distinguishable from the
   * original, and it starts identical so the user can change one thing.
   */
  duplicate: (key: string) => string | null;
  remove: (key: string) => void;
  clear: () => void;
  toggleVisible: (key: string) => void;
  setParam: (key: string, param: string, value: NativeInputValue) => void;
  setStyle: (key: string, plotId: string, style: PlotStyleOverride) => void;
  setDisplay: (key: string, patch: Pick<AppliedNativeStudy,
    "precision" | "labelsOnPriceScale" | "valuesInStatusLine" | "inputsInStatusLine">) => void;
  /** R6b-29: the per-timeframe allow-list the study's Visibility tab writes. */
  setVisibleOn: (key: string, visibleOn: Resolution[] | undefined) => void;
  resetParams: (key: string) => void;
  move: (key: string, direction: -1 | 1) => void;
  /**
   * Every source one study may legally be given, right now.
   *
   * A function of the pane rather than of the study, because whether reading
   * an RSI would close a cycle depends on what else is applied. The settings
   * dialog asks at the moment it opens the dropdown, so an option cannot be
   * offered and then refused.
   */
  sourceOptions: (key: string) => SourceOption[];
  /** Why a study cannot compute, keyed by instance. Empty on an ordinary pane. */
  issues: ReadonlyMap<string, SourceIssue>;
}

export interface NativeStudiesContext {
  candles: readonly Candle[];
  interval: Resolution;
  /**
   * Where the user is looking, in bars.
   *
   * Both halves matter: the SIZE decides how much each study computes, and the
   * POSITION decides which bars it computes over. Passing only a size anchored
   * every study to the newest bar, so panning back into loaded history left
   * them blank.
   */
  viewport?: Viewport;
  /**
   * Exactly which bars are on screen, in epoch milliseconds.
   *
   * `viewport` above is rounded to 200-bar buckets so a pan does not
   * invalidate every memoised study on every frame. That is right for a study
   * whose value at a bar is a function of that bar's history, and wrong for one
   * whose answer IS the range — a visible-range volume profile. Only studies
   * that declare `usesVisibleRange` see this, and only they key on it.
   */
  visibleRange?: { fromMs: number; toMs: number };
  /** OWNER17 CH-01: the stock/ETF series the candles are; a refinement read fetches the same one. */
  adjustment?: EquityAdjustment;
  scope?: string;
  /**
   * W2D-01: the pane's window is still on its way and there are no bars to
   * compute over. Every drawn study keeps its legend row — and a separate-pane
   * study its pane — with a loading status, rather than vanishing and being
   * rebuilt when the bars land.
   */
  pending?: boolean;
  /** R23 A4: the instrument's decimals (its published tick) for price-scaled studies. */
  priceDigits?: number | null;
}

/** The legend's words for a study whose bars have not arrived yet. */
export const NATIVE_STUDY_LOADING = "Loading…";

/**
 * The window assumed before the chart has reported one.
 *
 * Generous, and anchored at the newest bar, so the first paint is never short.
 */
const DEFAULT_VIEWPORT: Viewport = {
  firstVisibleIndex: Number.POSITIVE_INFINITY, visibleBars: 1_000,
};

export function useNativeStudies(ctx: NativeStudiesContext): NativeStudiesApi {
  const scope = ctx.scope ?? PRIMARY_SCOPE;
  const [list, setList] = useState<AppliedNativeStudy[]>([]);
  const cache = useRef(new StudyCache());

  const wantsVisibleProfile = list.some((study) => study.visible && study.defId === "vrvp");
  const lastChartBar = ctx.candles[ctx.candles.length - 1];
  const profileFrom = ctx.visibleRange?.fromMs ?? null;
  const profileTo = ctx.visibleRange && lastChartBar
    ? Math.min(
        ctx.visibleRange.toMs + resolutionMs(ctx.interval) - 1,
        lastChartBar.closeTime,
      )
    : null;
  const profileRefinement = useVolumeProfileRefinement({
    enabled: wantsVisibleProfile,
    symbol: lastChartBar?.symbol ?? "",
    chartInterval: ctx.interval,
    adjustment: ctx.adjustment,
    fromMs: profileFrom,
    toMs: profileTo,
  });

  /*
   * Restore once, on mount, from local storage AND from the server.
   *
   * Local first and synchronously, because the pane must paint what the user
   * had without waiting for a request — and because that is the answer if the
   * server cannot be reached. The remote reconciliation lands after, and only
   * replaces the list when the server actually has something (`syncPaneStudies`
   * owns that decision; see `lib/chartStateSync` for why each rule is there).
   *
   * The scope cannot change under a mounted pane, because a pane's id is its
   * identity.
   */
  useEffect(() => {
    const local = loadStoredNative(scope);
    lastStored.current = JSON.stringify(local);
    if (local.length > 0) setList(local.map((s) => ({ ...s })));
    let live = true;
    void (async () => {
      const result = await syncPaneStudies(scope);
      if (!live) return;
      version.current = result.version;
      if (result.decision.action === "adopt") {
        setList(result.native.map((s) => ({ ...s })));
      }
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The server version this pane's next save is written against. */
  const version = useRef(0);
  const pushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (pushTimer.current) clearTimeout(pushTimer.current); }, []);

  // Skip the first pass: on mount `list` is still empty while the restore is
  // landing, and saving there would wipe the stored studies.
  const restored = useRef(false);
  /** The local list as this tab last read or wrote it (JSON). */
  const lastStored = useRef<string | null>(null);
  useEffect(() => {
    if (!restored.current) { restored.current = true; return; }
    // Local storage immediately — the pane must survive a reload even offline.
    // Only on a real change, with the version it was based on (review R-A;
    // see `notePaneLocalBase`).
    const stored = JSON.stringify(list);
    if (stored !== lastStored.current) {
      saveStoredNative(list, scope);
      notePaneLocalBase(scope, "native", version.current);
      lastStored.current = stored;
    }
    /*
     * The server after a pause. Dragging a settings slider changes `list` on
     * every frame, and a request per frame would be a denial of service
     * against the user's own server.
     */
    if (pushTimer.current) clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(() => {
      void (async () => {
        // Only the built-in half. The Pine half belongs to `useIndicators`,
        // and sending `[]` for it would delete this pane's Pine studies.
        const result = await pushPaneStudies(scope, list, version.current);
        version.current = result.version;
        /*
         * Another device wrote first: its list is the truth now — but only
         * when the server actually holds this half. A refusal that carries an
         * empty list for a half nobody has ever written is not a deletion to
         * adopt, and adopting it would both wipe the user's studies and set
         * this effect writing an empty list on a loop. `adopted` is the one
         * thing that distinguishes those two refusals; `version` is now the
         * server's, so the next edit writes against the version that lands.
         */
        if (result.adopted) setList(result.native.map((s) => ({ ...s })));
      })();
    }, 1_200);
  }, [list, scope]);

  const precision = useMemo(
    () => ctx.priceDigits ?? pricePrecision(ctx.candles[ctx.candles.length - 1]?.close ?? 0),
    [ctx.candles, ctx.priceDigits]);
  const viewport = useMemo<Viewport>(() => {
    const requested = ctx.viewport ?? DEFAULT_VIEWPORT;
    const visibleBars = Math.max(1, Math.ceil(requested.visibleBars));
    // An unreported or out-of-range position means "the newest bars", which is
    // where a chart opens.
    const first = Number.isFinite(requested.firstVisibleIndex)
      ? Math.max(0, Math.trunc(requested.firstVisibleIndex))
      : Math.max(0, ctx.candles.length - visibleBars);
    return { firstVisibleIndex: first, visibleBars };
  }, [ctx.viewport, ctx.candles.length]);

  /*
   * Every visible study's output.
   *
   * `useMemo` on the bar array's identity, the list and the precision — the
   * three things that can change a result. The cache inside handles the case
   * this memo cannot: a re-render where only ONE study changed, so the other
   * eleven are returned without recomputation.
   */
  /**
   * The dependency graph of this pane's studies.
   *
   * Rebuilt whenever the list changes, which is cheap — it is a walk over at
   * most a few dozen instances — and it is what every other decision below
   * reads: compute order, which studies share a window, which cannot compute
   * at all, and what the settings dialog may offer as a source.
   */
  const graph = useMemo(
    () => buildStudyGraph(
      list, studyById,
      (study, def) => def.warmup(normalizeParams(def, study.params))),
    [list]);

  /*
   * Every visible study's output, in dependency order.
   *
   * ── Why the order and the windows are not per study ───────────────────────
   *
   * A study that reads another reads it BAR FOR BAR, so both must have been
   * computed over exactly the same bars — and the dependent needs more lead-in
   * than either alone, because its source has to have converged before its own
   * recursion starts. So a connected group is evaluated over ONE window, sized
   * by the deepest chain in it, in topological order, and each result's plot
   * arrays are handed to whatever reads them.
   *
   * A study with no chain — which is nearly all of them — is a group of one,
   * gets exactly the window it always got, and keeps exactly the memo key it
   * always had.
   *
   * ── What is still not computed ───────────────────────────────────────────
   *
   * A hidden study, UNLESS something reads it. Hiding an RSI that a moving
   * average is taken from is a statement about the RSI's line, not a request
   * to break the average — so it is computed and its overlays are dropped,
   * which is the one case where computing something invisible is right.
   */
  const outputs = useMemo(() => {
    const out = new Map<string, NativeStudyOutput>();
    const byKey = new Map(list.map((study) => [study.key, study]));
    const labels = sourceLabels(list, studyById);
    const readBy = new Set<string>();
    for (const edges of graph.edges.values()) {
      for (const edge of edges) readBy.add(edge.key);
    }
    /*
     * B-01: a group whose viewport window stops short of the newest bar is
     * ALSO computed over the newest bars, so its plot runs to the last candle
     * and its resting legend, axis label and Data window read the last bar.
     * A group holding a visible-range study is about the viewport only — its
     * answer IS the range on screen — so it keeps the one window.
     */
    const viewportOnly = graph.componentWarmup.map(() => false);
    for (const study of list) {
      const index = graph.component.get(study.key);
      if (index !== undefined && studyById(study.defId)?.usesVisibleRange) viewportOnly[index] = true;
    }
    const windows = graph.componentWarmup.map((warmup, index) => planStudyWindows(
      ctx.candles, warmup, viewport, graph.componentUnbounded[index] === true,
      viewportOnly[index] === true));

    /** Resolved plot arrays, keyed by the token a dependent names them with. */
    const series: Record<string, readonly number[]> = {};
    /** The same, over each group's tail window. */
    const tailSeries: Record<string, readonly number[]> = {};
    /** Each study's full signature, so a dependent's key follows its source's. */
    const signatures = new Map<string, string>();

    for (const key of graph.order) {
      const study = byKey.get(key);
      if (!study) continue;
      const def = studyById(study.defId);
      if (!def) continue;
      const index = graph.component.get(key) ?? 0;
      const edges = graph.edges.get(key) ?? [];

      /*
       * The group's shared window and this study's own sources are both part
       * of what produced the result, so both are part of its key. For a lone
       * study neither exists and the key is byte-identical to what it was
       * before any of this: an ordinary chart's cache behaviour is unchanged.
       */
      const grouped = (graph.componentSize[index] ?? 1) > 1;
      const sourceSignature = grouped
        ? `w${graph.componentWarmup[index]}:${
          edges.map((edge) => `${edge.token}=${signatures.get(edge.key) ?? "?"}`).join("+")}`
        : undefined;
      const fullSourceSignature = def.id === "vrvp"
        ? `${sourceSignature ?? ""}|profile=${profileRefinement.dataKey}`
        : sourceSignature;
      const signature = studySignature(
        study, def, precision, viewport, ctx.visibleRange, fullSourceSignature);
      signatures.set(key, signature);

      const issue = graph.issues.get(key);
      const needed = (study.visible && onThisTimeframe(study, ctx.interval))
        || readBy.has(key);
      if (issue || !needed) {
        out.set(key, HIDDEN_OUTPUT);
        continue;
      }

      const cached = cache.current.get(study, ctx.candles, signature);
      const planned = windows[index];
      const run = (bars: readonly Candle[], sources: Record<string, readonly number[]>) =>
        runNativeStudy(def, study, bars, ctx.interval, precision, {
          visibleRange: ctx.visibleRange,
          sources,
          sourceLabels: labels,
          captureSeries: readBy.has(key),
          ...(def.id === "vrvp" && profileRefinement.candles.length > 0
            ? {
                profileCandles: profileRefinement.candles,
                profileInterval: profileRefinement.plan!.sourceInterval,
              }
            : {}),
        });
      let result = cached;
      if (!result) {
        const viewOut = run(planned?.view ?? ctx.candles, series);
        const tailBars = planned?.tail ?? null;
        if (tailBars && tailBars.length > 0 && planned) {
          const gapBar = ctx.candles[planned.viewEnd];
          const fromBar = tailBars[Math.min(planned.tailLead, tailBars.length - 1)]!;
          result = gapBar
            ? mergeTailSegment(viewOut, run(tailBars, tailSeries),
              Math.floor(gapBar.openTime / 1000), Math.floor(fromBar.openTime / 1000))
            : viewOut;
        } else {
          result = viewOut;
        }
        cache.current.set(study, ctx.candles, signature, result);
      }
      out.set(key, result);
      if (result.series) {
        for (const [plotId, values] of Object.entries(result.series)) {
          series[studySourceToken(key, plotId)] = values;
        }
      }
      if (result.tailSeries) {
        for (const [plotId, values] of Object.entries(result.tailSeries)) {
          tailSeries[studySourceToken(key, plotId)] = values;
        }
      }
    }
    return out;
  }, [
    list, graph, ctx.candles, ctx.interval, precision, viewport, ctx.visibleRange,
    profileRefinement.dataKey, profileRefinement.candles, profileRefinement.plan,
  ]);

  const rows = useMemo<NativeStudyRow[]>(() => list.flatMap((study) => {
    const def = studyById(study.defId);
    if (!def) return [];
    const output = outputs.get(study.key);
    const issue = graph.issues.get(study.key) ?? null;
    return [{
      study,
      name: def.name,
      category: def.category,
      overlay: def.overlay,
      values: output?.values ?? {},
      /*
       * A study that cannot compute is not a study without enough history.
       * Saying "not enough bars" about an average whose source was deleted
       * sends the reader to load more history, which will never help.
       */
      insufficient: issue === null && (output?.insufficient ?? false),
      unavailable: issue === null ? (output?.unavailable ?? null) : null,
      sourceIssue: issue,
    }];
  }), [list, outputs, graph]);

  /*
   * R6b-29: `visible` is the user's own switch; `visibleOn` is the chart's.
   *
   * A study allowed only on daily bars draws nothing on an hourly chart and
   * keeps its row in the panel — exactly as a drawing with a `visibleOn` does,
   * and for the same reason: the study has not been removed, it is out of
   * scope for the resolution on screen.
   */
  const drawn = useCallback(
    (s: AppliedNativeStudy) => s.visible && onThisTimeframe(s, ctx.interval),
    [ctx.interval]);
  const pending = ctx.pending === true && ctx.candles.length === 0;
  const overlays = useMemo<ChartOverlay[]>(
    () => list.filter(drawn).flatMap((s) => {
      if (!pending) {
        const output = outputs.get(s.key);
        const drawnOverlays = output?.overlays ?? [];
        /*
         * JOURNEYS-A: a study that cannot draw here (Trading Sessions on a
         * daily chart) said why only in the Objects panel; its legend row
         * read "∅ ∅ ∅" with no reason. The reason rides on the instance's
         * overlays as the legend's info note.
         */
        const why = output?.unavailable;
        return why ? drawnOverlays.map((o) => (o.instanceNote ? o : { ...o, instanceNote: why })) : drawnOverlays;
      }
      const def = studyById(s.defId);
      if (!def) return [];
      // No data, so nothing is drawn and no value is read — but the row, and
      // the pane it names, are the study's and stay where they were.
      return [{
        id: `${s.key}:pending`, title: "", color: def.plots[0]?.color ?? "#9c9c9c", data: [],
        paneId: def.overlay ? PRICE_PANE_ID : `indicator:${s.key}`,
        instanceId: s.key, instanceTitle: def.name, instanceParams: NATIVE_STUDY_LOADING,
        statusValueVisible: false, priceScaleLabelVisible: false,
      }];
    }),
    [list, outputs, drawn, pending]);
  const decorations = useMemo<ChartDecoration[]>(
    () => list.filter(drawn).flatMap((s) => outputs.get(s.key)?.decorations ?? []),
    [list, outputs, drawn]);
  /** Lines, boxes and labels the drawn studies made, merged for the drawing layer. */
  const drawings = useMemo<PineDrawings | null>(() => {
    const parts = list.filter(drawn).map((s) => outputs.get(s.key)?.drawings).filter(
      (d): d is PineDrawings => !!d);
    if (parts.length === 0) return null;
    return mergeDrawings(parts);
  }, [list, outputs, drawn]);

  const add = useCallback((defId: string, params?: NativeParams): string | null => {
    const def = studyById(defId);
    if (!def) return null;
    const study = newNativeStudy(def, newStudyKey());
    if (params) study.params = normalizeParams(def, params);
    setList((current) => [...current, study]);
    noteRecent(def.id);
    return study.key;
  }, []);

  const duplicate = useCallback((key: string): string | null => {
    let created: string | null = null;
    setList((current) => {
      const index = current.findIndex((s) => s.key === key);
      const source = current[index];
      if (!source) return current;
      const def = studyById(source.defId);
      if (!def) return current;
      created = newStudyKey();
      const copy = {
        ...source,
        key: created,
        // Params and styles are copied BY VALUE: sharing either object would
        // make retuning the copy retune the original, which is the one thing
        // a duplicate must never do.
        params: { ...source.params },
        styles: Object.fromEntries(
          Object.entries(source.styles).map(([plot, style]) => [plot, { ...style }])),
        visible: true,
      };
      // Immediately after the study it came from, not at the end of the list:
      // that is where the reference puts it and where the eye expects it.
      return [...current.slice(0, index + 1), copy, ...current.slice(index + 1)];
    });
    return created;
  }, []);

  const remove = useCallback((key: string) => {
    cache.current.forget(key);
    setList((current) => current.filter((s) => s.key !== key));
  }, []);

  const clear = useCallback(() => {
    cache.current.clear();
    setList([]);
  }, []);

  /**
   * R6b-29: the study's own `Visibility` tab, written back.
   *
   * An empty list is stored as `undefined` — "every timeframe" — for the same
   * reason a drawing's is: a frozen list of today's resolutions would silently
   * exclude a resolution added tomorrow.
   */
  const setVisibleOn = useCallback((key: string, visibleOn: Resolution[] | undefined) => {
    setList((current) => current.map((s) => (s.key === key
      ? { ...s, visibleOn: visibleOn && visibleOn.length > 0 ? visibleOn : undefined }
      : s)));
  }, []);

  const toggleVisible = useCallback((key: string) => {
    setList((current) => current.map(
      (s) => (s.key === key ? { ...s, visible: !s.visible } : s)));
  }, []);

  const setParam = useCallback((key: string, param: string, value: NativeInputValue) => {
    setList((current) => current.map((s) => {
      if (s.key !== key) return s;
      const def = studyById(s.defId);
      if (!def) return s;
      // Normalised on the way in, so an out-of-range value from a dragged
      // slider or a pasted string never reaches a study's arithmetic.
      return { ...s, params: normalizeParams(def, { ...s.params, [param]: value }) };
    }));
  }, []);

  const setStyle = useCallback((key: string, plotId: string, style: PlotStyleOverride) => {
    setList((current) => current.map((s) => (s.key === key
      ? { ...s, styles: { ...s.styles, [plotId]: { ...s.styles[plotId], ...style } } }
      : s)));
  }, []);

  const setDisplay = useCallback((key: string, patch: Pick<AppliedNativeStudy,
    "precision" | "labelsOnPriceScale" | "valuesInStatusLine" | "inputsInStatusLine">) => {
    setList((current) => current.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  }, []);

  const resetParams = useCallback((key: string) => {
    setList((current) => current.map((s) => {
      if (s.key !== key) return s;
      const def = studyById(s.defId);
      if (!def) return s;
      return {
        ...s, params: normalizeParams(def, undefined), styles: {},
        precision: undefined,
        labelsOnPriceScale: undefined,
        valuesInStatusLine: undefined,
        inputsInStatusLine: undefined,
      };
    }));
  }, []);

  /** Order decides layering, so it is a user-visible property. */
  const move = useCallback((key: string, direction: -1 | 1) => {
    setList((current) => {
      const index = current.findIndex((s) => s.key === key);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= current.length) return current;
      const next = current.slice();
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved!);
      return next;
    });
  }, []);

  /*
   * Read through a ref so the callback identity is stable.
   *
   * The dialog holds it across renders; rebuilding it whenever the list
   * changed would remount the dropdown mid-choice, and the answer must be the
   * CURRENT list rather than the one at the last render regardless.
   */
  const listRef = useRef(list);
  listRef.current = list;
  const sourceOptions = useCallback(
    (key: string) => sourceOptionsFor(listRef.current, studyById, key), []);

  return useMemo(() => ({
    list, rows, overlays, decorations, drawings,
    add, duplicate, remove, clear, toggleVisible, setParam, setStyle, setDisplay, setVisibleOn,
    resetParams, move,
    sourceOptions, issues: graph.issues,
  }), [list, rows, overlays, decorations, drawings,
    add, duplicate, remove, clear, toggleVisible, setParam, setStyle, setDisplay, setVisibleOn,
    resetParams, move,
    sourceOptions, graph.issues]);
}
