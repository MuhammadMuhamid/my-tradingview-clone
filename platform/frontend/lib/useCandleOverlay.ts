"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api as scannerApi } from "@/lib/scanner/api";
import type { Candle } from "@/lib/types";
import { calendarRefusal, type Resolution } from "@/lib/resolution";
import { isPatternView, type PatternView } from "@/lib/patternPresentation";
import {
  CANDLE_OVERLAY_KEY, type PatternAnalysis, type PatternCatalog, type PatternDirection,
} from "@/lib/candleOverlay";

export function loadCandleOverlayEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try { return window.localStorage.getItem(CANDLE_OVERLAY_KEY) === "1"; }
  catch { return false; }
}

export function saveCandleOverlayEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enabled) window.localStorage.setItem(CANDLE_OVERLAY_KEY, "1");
    else window.localStorage.removeItem(CANDLE_OVERLAY_KEY);
  } catch { /* session state still works */ }
}

function paneKey(paneId: string): string { return `${CANDLE_OVERLAY_KEY}:${paneId}`; }

export interface CandleOverlayState {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  catalog: PatternCatalog | null;
  direction: "both" | Exclude<PatternDirection, "none">;
  setDirection: (next: "both" | "bull" | "bear") => void;
  /** Null means the whole catalog; an empty list intentionally means none. */
  selectedIds: readonly string[] | null;
  setSelectedIds: (next: readonly string[] | null) => void;
  /** Recent (the last 100 completed bars) or All. Candle formations have no Active state. */
  view: PatternView;
  setView: (next: PatternView) => void;
}

export function useCandleOverlay(): CandleOverlayState {
  const [enabled, setEnabledState] = useState(false);
  const [catalog, setCatalog] = useState<PatternCatalog | null>(null);
  const [direction, setDirection] = useState<"both" | "bull" | "bear">("both");
  const [selectedIds, setSelectedIds] = useState<readonly string[] | null>(null);
  const [view, setView] = useState<PatternView>("recent");
  useEffect(() => { setEnabledState(loadCandleOverlayEnabled()); }, []);
  useEffect(() => {
    if (!enabled || catalog) return;
    let live = true;
    void scannerApi.patternCatalog().then((value) => { if (live) setCatalog(value); }).catch(() => {});
    return () => { live = false; };
  }, [enabled, catalog]);
  return {
    enabled, catalog, direction, setDirection, selectedIds, setSelectedIds, view, setView,
    setEnabled: (next) => { setEnabledState(next); saveCandleOverlayEnabled(next); },
  };
}

interface PaneCandleSettings {
  enabled: boolean;
  direction: "both" | "bull" | "bear";
  selectedIds: readonly string[] | null;
  view: PatternView;
}

/*
 * CH-04: the study's choices — direction, which patterns, the view — are kept
 * beside its on/off switch, under the same per-pane key family, so a pane
 * reopens showing what it showed. Before this only `enabled` survived a
 * reload; there is therefore no older saved choice for a default to contradict.
 */
const defaultPaneSettings = (): PaneCandleSettings => ({
  enabled: false, direction: "both", selectedIds: null, view: "recent",
});

const settingsKey = (paneId: string): string => `${paneKey(paneId)}:settings`;

type SavedCandleChoices = Omit<PaneCandleSettings, "enabled">;

export function readCandleChoices(paneId: string): Partial<SavedCandleChoices> {
  try {
    const raw = window.localStorage.getItem(settingsKey(paneId));
    if (!raw) return {};
    const value = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<SavedCandleChoices> = {};
    if (value.direction === "both" || value.direction === "bull" || value.direction === "bear") {
      out.direction = value.direction;
    }
    if (value.selectedIds === null
      || (Array.isArray(value.selectedIds) && value.selectedIds.every((id) => typeof id === "string"))) {
      out.selectedIds = value.selectedIds as readonly string[] | null;
    }
    // Active is not a candle view (`PATTERN_VIEWS`); anything else is ignored.
    if (isPatternView(value.view) && value.view !== "active") out.view = value.view;
    return out;
  } catch { return {}; }
}

function writeCandleChoices(paneId: string, value: PaneCandleSettings): void {
  try {
    const saved: SavedCandleChoices = {
      direction: value.direction, selectedIds: value.selectedIds, view: value.view,
    };
    window.localStorage.setItem(settingsKey(paneId), JSON.stringify(saved));
  } catch { /* in-memory state remains authoritative */ }
}

/** One independent candlestick study instance per chart pane. */
export function usePaneCandleOverlays(paneIds: readonly string[]): Record<string, CandleOverlayState> {
  const idsKey = paneIds.join("\u0000");
  const [settings, setSettings] = useState<Record<string, PaneCandleSettings>>({});
  const [catalog, setCatalog] = useState<PatternCatalog | null>(null);
  useEffect(() => {
    setSettings((current) => {
      const next = { ...current };
      for (const paneId of paneIds) {
        if (next[paneId]) continue;
        let enabled = false;
        try { enabled = window.localStorage.getItem(paneKey(paneId)) === "1"; }
        catch { /* use the safe disabled default */ }
        next[paneId] = { ...defaultPaneSettings(), ...readCandleChoices(paneId), enabled };
      }
      return next;
    });
    // `idsKey` is the stable identity; callers naturally allocate a new array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);
  const anyEnabled = paneIds.some((paneId) => settings[paneId]?.enabled);
  useEffect(() => {
    if (!anyEnabled || catalog) return;
    let live = true;
    void scannerApi.patternCatalog().then((value) => { if (live) setCatalog(value); }).catch(() => {});
    return () => { live = false; };
  }, [anyEnabled, catalog]);
  return useMemo(() => Object.fromEntries(paneIds.map((paneId) => {
    const value = settings[paneId] ?? defaultPaneSettings();
    const update = (patch: Partial<PaneCandleSettings>, persist = true) =>
      setSettings((current) => {
        const merged = { ...(current[paneId] ?? defaultPaneSettings()), ...patch };
        if (persist) writeCandleChoices(paneId, merged);
        return { ...current, [paneId]: merged };
      });
    return [paneId, {
      ...value, catalog,
      setEnabled: (enabled: boolean) => {
        update({ enabled }, false);
        try {
          if (enabled) window.localStorage.setItem(paneKey(paneId), "1");
          else window.localStorage.removeItem(paneKey(paneId));
        } catch { /* in-memory state remains authoritative */ }
      },
      setDirection: (direction: "both" | "bull" | "bear") => update({ direction }),
      setSelectedIds: (selectedIds: readonly string[] | null) => update({ selectedIds }),
      setView: (view: PatternView) => update({ view: view === "active" ? "recent" : view }),
    } satisfies CandleOverlayState];
  })), [catalog, paneIds, settings]);
}

export interface PatternAnalysisState {
  analysis: PatternAnalysis | null;
  loading: boolean;
  error: string | null;
}

/** Analyze only when the completed source window changes; forming ticks do not poll. */
export function usePatternAnalysis(input: {
  enabled: boolean; symbol: string; timeframe: Resolution; candles: readonly Candle[];
  direction: "both" | "bull" | "bear";
  through?: number | null;
}): PatternAnalysisState {
  const closed = useMemo(() => {
    const now = Date.now();
    return input.candles.filter((bar) => bar.closeTime <= now
      && (input.through == null || bar.openTime <= input.through)).slice(-2_000);
  }, [input.candles, input.through]);
  const latestRef = useRef(closed);
  latestRef.current = closed;
  const key = closed.length
    ? `${closed.length}:${closed[0]!.openTime}:${closed[closed.length - 1]!.openTime}` : "empty";
  const [state, setState] = useState<PatternAnalysisState>({
    analysis: null, loading: false, error: null,
  });
  useEffect(() => {
    if (!input.enabled || key === "empty") {
      setState({ analysis: null, loading: false, error: null });
      return;
    }
    // Review F6: calendar bars are refused in words, before any request.
    const calendar = calendarRefusal(input.timeframe, "candlestick pattern analysis");
    if (calendar) {
      setState({ analysis: null, loading: false, error: calendar });
      return;
    }
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: null }));
    void scannerApi.analyzePatterns({
      symbol: input.symbol, timeframe: input.timeframe, asOf: Date.now(),
      candles: latestRef.current, settings: { direction: input.direction },
    }).then((analysis) => {
      if (!controller.signal.aborted) setState({ analysis, loading: false, error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({
        analysis: null, loading: false,
        error: error instanceof Error ? error.message : "request failed",
      });
    });
    return () => controller.abort();
  }, [input.enabled, input.symbol, input.timeframe, input.direction, key]);
  return state;
}
