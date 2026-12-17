"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api as scannerApi } from "@/lib/scanner/api";
import type { Candle } from "@/lib/types";
import { calendarRefusal, type Resolution } from "@/lib/resolution";
import { isPatternView, type PatternView } from "@/lib/patternPresentation";
import type { ChoiceOptions } from "@/lib/useCandleOverlay";
import type {
  ClassicalAnalysis, ClassicalCatalog, ClassicalFormation, ClassicalStatus,
} from "@/lib/classicalPatterns";

export const CLASSICAL_OVERLAY_KEY = "tv.classicalPatterns.v1";

export interface ClassicalOverlayState {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  catalog: ClassicalCatalog | null;
  includeDeveloping: boolean;
  setIncludeDeveloping: (next: boolean, options?: ChoiceOptions) => void;
  /**
   * The FORMATION filter (all / formed / emerging) the detector applies. The
   * lifecycle — awaiting, reached, failed — is the view's job since CH-04
   * (review M2); the wider type remains because the request carries
   * `awaiting` for the Active view (`chartStatusRequest`).
   */
  status: "all" | ClassicalStatus | ClassicalFormation;
  setStatus: (next: "all" | ClassicalStatus | ClassicalFormation, options?: ChoiceOptions) => void;
  selectedIds: readonly string[] | null;
  setSelectedIds: (next: readonly string[] | null, options?: ChoiceOptions) => void;
  showTargets: boolean;
  setShowTargets: (next: boolean) => void;
  /** Recent / Active (awaiting resolution) / All — applied to what the detector returned. */
  view: PatternView;
  setView: (next: PatternView) => void;
}

function remembered(): boolean {
  if (typeof window === "undefined") return false;
  try { return window.localStorage.getItem(CLASSICAL_OVERLAY_KEY) === "1"; }
  catch { return false; }
}

export function useClassicalOverlay(): ClassicalOverlayState {
  const [enabled, setEnabledState] = useState(false);
  const [catalog, setCatalog] = useState<ClassicalCatalog | null>(null);
  const [includeDeveloping, setIncludeDeveloping] = useState(false);
  // Formed/unbroken structures are honestly awaiting resolution and therefore
  // appear in the restrained default view.
  // CH-04: the restrained default is now the ACTIVE view over every status,
  // which shows the same awaiting set and lets "All" mean all.
  const [status, setStatus] = useState<"all" | ClassicalStatus | ClassicalFormation>("all");
  const [selectedIds, setSelectedIds] = useState<readonly string[] | null>(null);
  const [showTargets, setShowTargets] = useState(false);
  const [view, setView] = useState<PatternView>("active");
  useEffect(() => setEnabledState(remembered()), []);
  useEffect(() => {
    if (!enabled || catalog) return;
    let live = true;
    void scannerApi.classicalCatalog().then((value) => { if (live) setCatalog(value); }).catch(() => {});
    return () => { live = false; };
  }, [enabled, catalog]);
  return {
    enabled, catalog, includeDeveloping, setIncludeDeveloping, status, setStatus,
    selectedIds, setSelectedIds, showTargets, setShowTargets, view, setView,
    setEnabled: (next) => {
      setEnabledState(next);
      try {
        if (next) window.localStorage.setItem(CLASSICAL_OVERLAY_KEY, "1");
        else window.localStorage.removeItem(CLASSICAL_OVERLAY_KEY);
      } catch { /* in-memory state remains authoritative for this session */ }
    },
  };
}

interface PaneClassicalSettings {
  enabled: boolean;
  includeDeveloping: boolean;
  status: "all" | ClassicalStatus | ClassicalFormation;
  selectedIds: readonly string[] | null;
  showTargets: boolean;
  view: PatternView;
}

/*
 * CH-04 defaults.
 *
 * - The VIEW is Active: patterns whose target and invalidation are both still
 *   unresolved at the last completed bar (the detector's own `awaiting`). The
 *   status filter it replaces as the default was `awaiting`, so the default
 *   picture is the same set. The status filter is now the formation filter
 *   only (all / formed / emerging) and defaults to `all`, so choosing the All
 *   view shows every lifecycle state.
 * - Measured TARGETS are off until asked for. Only `enabled` was ever saved
 *   before this change, so no saved choice is overridden; a saved
 *   `showTargets` is honoured from now on.
 */
const defaultPaneSettings = (): PaneClassicalSettings => ({
  enabled: false, includeDeveloping: false, status: "all",
  selectedIds: null, showTargets: false, view: "active",
});

const paneKey = (paneId: string): string => `${CLASSICAL_OVERLAY_KEY}:${paneId}`;
const settingsKey = (paneId: string): string => `${paneKey(paneId)}:settings`;

type SavedClassicalChoices = Omit<PaneClassicalSettings, "enabled">;
/** Lifecycle values are the view's now (review M2); a saved one is not restored. */
const STATUSES = new Set(["all", "formed", "emerging"]);

export function readClassicalChoices(paneId: string): Partial<SavedClassicalChoices> {
  try {
    const raw = window.localStorage.getItem(settingsKey(paneId));
    if (!raw) return {};
    const value = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<SavedClassicalChoices> = {};
    if (typeof value.includeDeveloping === "boolean") out.includeDeveloping = value.includeDeveloping;
    if (typeof value.status === "string" && STATUSES.has(value.status)) {
      out.status = value.status as PaneClassicalSettings["status"];
    }
    if (value.selectedIds === null
      || (Array.isArray(value.selectedIds) && value.selectedIds.every((id) => typeof id === "string"))) {
      out.selectedIds = value.selectedIds as readonly string[] | null;
    }
    if (typeof value.showTargets === "boolean") out.showTargets = value.showTargets;
    if (isPatternView(value.view)) out.view = value.view;
    return out;
  } catch { return {}; }
}

function writeClassicalChoices(paneId: string, saved: SavedClassicalChoices): void {
  try { window.localStorage.setItem(settingsKey(paneId), JSON.stringify(saved)); }
  catch { /* in-memory state remains authoritative */ }
}

function choicesOf(value: PaneClassicalSettings): SavedClassicalChoices {
  return {
    includeDeveloping: value.includeDeveloping, status: value.status,
    selectedIds: value.selectedIds, showTargets: value.showTargets, view: value.view,
  };
}

/** One independent classical-pattern study instance per chart pane. */
export function usePaneClassicalOverlays(
  paneIds: readonly string[],
): Record<string, ClassicalOverlayState> {
  const idsKey = paneIds.join("\u0000");
  const [settings, setSettings] = useState<Record<string, PaneClassicalSettings>>({});
  const [catalog, setCatalog] = useState<ClassicalCatalog | null>(null);
  /** What is SAVED per pane, apart from what is shown (see `usePaneCandleOverlays`). */
  const saved = useRef<Record<string, SavedClassicalChoices>>({});
  useEffect(() => {
    const loaded: Record<string, PaneClassicalSettings> = {};
    for (const paneId of paneIds) {
      if (saved.current[paneId]) continue;
      let enabled = false;
      try { enabled = window.localStorage.getItem(paneKey(paneId)) === "1"; }
      catch { /* use disabled default */ }
      loaded[paneId] = { ...defaultPaneSettings(), ...readClassicalChoices(paneId), enabled };
      saved.current[paneId] = choicesOf(loaded[paneId]);
    }
    if (Object.keys(loaded).length === 0) return;
    setSettings((current) => ({ ...loaded, ...current }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);
  const anyEnabled = paneIds.some((paneId) => settings[paneId]?.enabled);
  useEffect(() => {
    if (!anyEnabled || catalog) return;
    let live = true;
    void scannerApi.classicalCatalog().then((value) => { if (live) setCatalog(value); }).catch(() => {});
    return () => { live = false; };
  }, [anyEnabled, catalog]);
  return useMemo(() => Object.fromEntries(paneIds.map((paneId) => {
    const value = settings[paneId] ?? defaultPaneSettings();
    const update = (patch: Partial<PaneClassicalSettings>, persist = true) => {
      setSettings((current) => ({
        ...current, [paneId]: { ...(current[paneId] ?? defaultPaneSettings()), ...patch },
      }));
      if (!persist) return;
      const { enabled: _enabled, ...choices } = patch;
      void _enabled;
      if (Object.keys(choices).length === 0) return;
      const next = {
        ...(saved.current[paneId] ?? choicesOf(defaultPaneSettings())), ...choices,
      };
      saved.current[paneId] = next;
      writeClassicalChoices(paneId, next);
    };
    return [paneId, {
      ...value, catalog,
      setEnabled: (enabled: boolean) => {
        update({ enabled }, false);
        try {
          if (enabled) window.localStorage.setItem(paneKey(paneId), "1");
          else window.localStorage.removeItem(paneKey(paneId));
        } catch { /* in-memory state remains authoritative */ }
      },
      setIncludeDeveloping: (includeDeveloping: boolean, options?: ChoiceOptions) =>
        update({ includeDeveloping }, options?.persist !== false),
      setStatus: (status: PaneClassicalSettings["status"], options?: ChoiceOptions) =>
        update({ status }, options?.persist !== false),
      setSelectedIds: (selectedIds: readonly string[] | null, options?: ChoiceOptions) =>
        update({ selectedIds }, options?.persist !== false),
      setShowTargets: (showTargets: boolean) => update({ showTargets }),
      setView: (view: PatternView) => update({ view }),
    } satisfies ClassicalOverlayState];
  })), [catalog, paneIds, settings]);
}

export interface ClassicalAnalysisState {
  analysis: ClassicalAnalysis | null; loading: boolean; error: string | null;
}

export function useClassicalAnalysis(input: {
  enabled: boolean; symbol: string; timeframe: Resolution; candles: readonly Candle[];
  includeDeveloping: boolean; status: ClassicalOverlayState["status"];
  through?: number | null;
}): ClassicalAnalysisState {
  const closed = useMemo(() => {
    const now = Date.now();
    return input.candles.filter((bar) => bar.closeTime <= now
      && (input.through == null || bar.openTime <= input.through)).slice(-600);
  }, [input.candles, input.through]);
  const latest = useRef(closed);
  latest.current = closed;
  const key = closed.length
    ? `${closed.length}:${closed[0]!.openTime}:${closed[closed.length-1]!.openTime}` : "empty";
  const [state, setState] = useState<ClassicalAnalysisState>({
    analysis: null, loading: false, error: null,
  });
  useEffect(() => {
    if (!input.enabled || key === "empty") {
      setState({ analysis: null, loading: false, error: null });
      return;
    }
    // Review F6: calendar bars are refused in words, before any request.
    const calendar = calendarRefusal(input.timeframe, "chart pattern analysis");
    if (calendar) {
      setState({ analysis: null, loading: false, error: calendar });
      return;
    }
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: null }));
    void scannerApi.analyzeClassical({
      symbol: input.symbol, timeframe: input.timeframe, asOf: Date.now(), candles: latest.current,
      settings: { include_developing: input.includeDeveloping, status_filter: input.status },
    }).then((analysis) => {
      if (!controller.signal.aborted) setState({ analysis, loading: false, error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({
        analysis: null, loading: false,
        error: error instanceof Error ? error.message : "request failed",
      });
    });
    return () => controller.abort();
  }, [input.enabled, input.symbol, input.timeframe, input.includeDeveloping, input.status, key]);
  return state;
}
