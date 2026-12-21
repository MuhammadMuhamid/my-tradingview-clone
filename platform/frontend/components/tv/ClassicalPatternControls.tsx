"use client";
import { useId, useMemo, useState } from "react";
import { classicalExportCsv, classicalExportJson } from "@/lib/classicalPatterns";
import type {
  ClassicalAnalysisState, ClassicalOverlayState,
} from "@/lib/useClassicalPatterns";
import { patternBarsNote, requestPatternManager } from "@/lib/patternLibrary";
import { PATTERN_VIEW_HELP, patternCountsText, type PatternTally } from "@/lib/patternPresentation";
import {
  PatternChoiceRows, PatternPanelHeader, PatternViewChoice, PatternViewEmpty, usePanelDismiss,
} from "@/components/tv/PatternChoices";
import { Checkbox } from "@/components/ui";

function download(name: string, content: string, type: string): void {
  const href = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = href; link.download = name; link.click();
  URL.revokeObjectURL(href);
}

export function ClassicalPatternControls(props: {
  overlay: ClassicalOverlayState;
  result: ClassicalAnalysisState;
  symbol: string;
  timeframe: string;
  /** CH-04: each pattern's count in the current view, before the per-pattern choice. */
  tally?: readonly PatternTally[];
  /** How many the chart is showing after the view and the choices. */
  shown?: number;
  /** Closes the panel (Escape, the close button, a click outside, Done). */
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const panelRef = usePanelDismiss(props.onClose);
  const searchId = useId();
  const catalog = useMemo(() => props.overlay.catalog?.patterns ?? [], [props.overlay.catalog]);
  const shown = useMemo(() => {
    const text = query.trim().toLowerCase();
    return catalog.filter((pattern) =>
      !text || `${pattern.name} ${pattern.family} ${pattern.id}`.toLowerCase().includes(text));
  }, [catalog, query]);
  const counts = useMemo(() => {
    const patterns = props.result.analysis?.patterns ?? [];
    return {
      total: patterns.length,
      awaiting: patterns.filter((item) => item.status === "awaiting").length,
    };
  }, [props.result.analysis]);
  const safe = `${props.symbol.replace(/[^A-Za-z0-9]/g, "")}-${props.timeframe}-classical-patterns`;
  /*
   * R24 C: no permanent chip on the plot. This is the CONTEXTUAL panel the
   * legend row's settings (or the Indicators dialog) opens; the scan state and
   * the counts live here, never on the default plot.
   */
  const empty = !props.result.loading && !props.result.error && counts.total === 0;
  const countsText = patternCountsText({ total: counts.total, shown: props.shown ?? 0,
    view: props.overlay.view, awaiting: counts.awaiting });
  return (
    <section ref={panelRef} role="dialog" aria-label="Chart patterns settings" data-pattern-panel="chart"
      data-pattern-dock-empty={empty ? "" : undefined}
      className="tvc-popover pointer-events-auto fixed inset-x-2 bottom-[calc(env(safe-area-inset-bottom)+3.75rem)] z-50 max-h-[60dvh] sm:max-h-none
        overflow-auto text-base text-ink sm:static sm:w-80 sm:max-w-full sm:text-xs">
      <PatternPanelHeader title="Chart patterns" onClose={props.onClose} status={props.result.loading ? "scanning…"
        : props.result.error ? "could not scan" : empty ? "none found" : null} warn={!!props.result.error} />
      <div className="space-y-2 border-t border-border p-2">
        {!props.result.loading && !props.result.error && !empty && (
          <p data-pattern-counts className="text-[11px] leading-4 text-ink">{countsText}</p>
        )}
        <button type="button" onClick={requestPatternManager}
          data-help="Opens the Indicators dialog on its Patterns tab: every pattern, what it looks like, and its switch."
          className="min-h-11 text-[11px] text-ink underline underline-offset-2 hover:text-ink-muted sm:min-h-0">
          Manage in Indicators
        </button>
        <PatternViewChoice kind="chart" value={props.overlay.view} onChange={props.overlay.setView} showHelp={false} />
        {/*
          Review M2: the lifecycle — awaiting, reached, failed — is the VIEW's
          (Active = awaiting; Recent and All show every state, coloured by it).
          This filter keeps only what the view does not cover: formed shapes,
          forming ones, or both. A view and a filter can no longer exclude
          each other into an unexplained empty chart.
        */}
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-ink-muted">Formation</span>
            <select aria-label="Classical pattern formation"
              value={props.overlay.status === "formed" || props.overlay.status === "emerging"
                ? props.overlay.status : "all"}
              onChange={(event) => props.overlay.setStatus(
                event.target.value as "all" | "formed" | "emerging")}
              className="h-11 w-full rounded border border-border bg-bg px-2 sm:h-8">
              <option value="all">All</option>
              <option value="formed">Formed</option>
              <option value="emerging">Forming</option>
            </select>
          </label>
          <div className="space-y-1 text-ink-muted">
            <span>Visibility</span>
            <label className="flex min-h-11 items-center gap-2.5 rounded border border-border px-2 text-ink sm:min-h-8">
              <Checkbox label="Measured targets" checked={props.overlay.showTargets}
                onChange={props.overlay.setShowTargets} />
              Measured targets
            </label>
          </div>
        </div>
        <label className="flex min-h-11 items-center gap-2.5 sm:min-h-7">
          <Checkbox label="Include emerging anchors (when available)" checked={props.overlay.includeDeveloping}
            onChange={(checked) => props.overlay.setIncludeDeveloping(checked)} />
          Include emerging anchors (when available)
        </label>
        <label htmlFor={searchId} className="sr-only">Search classical chart patterns</label>
        <input id={searchId} type="search" value={query}
          onChange={(event) => setQuery(event.target.value)} placeholder="Search 16 patterns"
          className="h-11 w-full rounded border border-border bg-bg px-2 sm:h-8" />
        <PatternChoiceRows kind="chart" catalog={catalog} shown={shown} tally={props.tally ?? []}
          selectedIds={props.overlay.selectedIds} onSelect={props.overlay.setSelectedIds}
          allLabel="All 16 catalog patterns"
          trailing={(pattern) => <span className="text-[10px] text-ink-faint">{pattern.direction}</span>} />
        {/*
          R25 review m6: the method and the view definitions, on demand. Six
          lines of them stood above the list, so at 1280 the panel showed one
          pattern row and the export buttons were cut off.
        */}
        <details data-pattern-about className="text-[11px] leading-4 text-ink-muted">
          <summary className="cursor-pointer text-ink">How these are found</summary>
          <p className="mt-1">
            Confirmed {props.overlay.catalog?.pivot_confirmation.left_bars ?? 5}/
            {props.overlay.catalog?.pivot_confirmation.right_bars ?? 5} pivots. Formed structures await a close breakout;
            targets are measured geometry, not return forecasts.
          </p>
          <p className="mt-1">{PATTERN_VIEW_HELP.chart}</p>
        </details>
        {patternBarsNote(props.result.analysis?.source) && (
          <p data-pattern-bars className="text-[11px] leading-4 text-ink-muted">{patternBarsNote(props.result.analysis?.source)}</p>
        )}
        <PatternViewEmpty view={props.overlay.view} shown={props.shown ?? 0} total={counts.total}
          loading={props.result.loading} />
        {props.result.error && <p role="alert" className="text-down">{props.result.error}</p>}
        {!props.result.loading && !props.result.error && counts.total === 0 && (
          <p role="status" className="text-ink-muted">No qualifying pattern in these completed bars.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={!props.result.analysis}
            className="min-h-11 rounded border border-border px-2 disabled:opacity-40 sm:min-h-7"
            onClick={() => props.result.analysis && download(
              `${safe}.json`, classicalExportJson(props.result.analysis), "application/json")}>Export JSON</button>
          <button type="button" disabled={!props.result.analysis}
            className="min-h-11 rounded border border-border px-2 disabled:opacity-40 sm:min-h-7"
            onClick={() => props.result.analysis && download(
              `${safe}.csv`, classicalExportCsv(props.result.analysis), "text/csv")}>Export CSV</button>
          <button type="button" className="ml-auto min-h-11 rounded bg-accent px-4 font-medium text-white sm:hidden"
            onClick={props.onClose}>Done</button>
        </div>
      </div>
    </section>
  );
}
