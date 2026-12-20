"use client";
import { useId, useMemo, useRef, useState } from "react";
import { classicalExportCsv, classicalExportJson } from "@/lib/classicalPatterns";
import type {
  ClassicalAnalysisState, ClassicalOverlayState,
} from "@/lib/useClassicalPatterns";
import { patternBarsNote, requestPatternManager } from "@/lib/patternLibrary";
import { patternCountsText, type PatternTally } from "@/lib/patternPresentation";
import { PatternChoiceRows, PatternViewChoice, PatternViewEmpty } from "@/components/tv/PatternChoices";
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
}) {
  const [query, setQuery] = useState("");
  const detailsRef = useRef<HTMLDetailsElement>(null);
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
   * R22-03: closed, the dock is a chip as wide as what it says, not a 320px
   * panel over the top-right of the plot; it widens only when opened. With
   * nothing found it says so in two words and steps back (no shadow, muted).
   */
  const empty = !props.result.loading && !props.result.error && counts.total === 0;
  const countsText = patternCountsText({ total: counts.total, shown: props.shown ?? 0,
    view: props.overlay.view, awaiting: counts.awaiting });
  return (
    <details ref={detailsRef} name="chart-pattern-controls" data-pattern-dock-empty={empty ? "" : undefined}
      className={`fixed inset-x-2 bottom-[calc(env(safe-area-inset-bottom)+3.75rem)] z-50 max-h-[60dvh]
        overflow-auto rounded-md border border-border bg-surface text-base text-ink shadow-2xl
        sm:static sm:w-auto sm:max-w-full sm:rounded sm:text-xs sm:open:w-80 ${empty
          ? "sm:bg-surface/80 sm:shadow-none" : "sm:bg-surface/95 sm:shadow-xl"}`}>
      {/* R23 A6: the chip says what is DRAWN (a count only when there is one) or why nothing
          can be; what 23 / 0 / 8 mean is explained on demand (tooltip, first line inside). */}
      <summary title={countsText} className={`flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-2 py-1.5 font-medium sm:min-h-7 sm:py-1 ${
        empty ? "text-ink-muted" : ""}`}>
        <span>Chart patterns{(props.shown ?? 0) > 0 ? ` · ${props.shown}` : ""}</span>
        {(props.result.loading || props.result.error || empty) && (
          <span className={`text-[10px] font-normal ${props.result.error ? "text-warn" : "text-ink-muted"}`}>
            {props.result.loading ? "scanning…" : props.result.error ? "could not scan" : "none found"}
          </span>
        )}
      </summary>
      <div className="space-y-2 border-t border-border p-2">
        {!props.result.loading && !props.result.error && !empty && (
          <p data-pattern-counts className="text-[11px] leading-4 text-ink">{countsText}</p>
        )}
        <p className="text-[11px] leading-4 text-ink-muted">
          Confirmed {props.overlay.catalog?.pivot_confirmation.left_bars ?? 5}/
          {props.overlay.catalog?.pivot_confirmation.right_bars ?? 5} pivots. Formed structures await a close breakout;
          targets are measured geometry, not return forecasts.
        </p>
        <button type="button" onClick={requestPatternManager}
          data-help="Opens the Indicators dialog on its Patterns tab: every pattern, what it looks like, and its switch."
          className="min-h-11 text-[11px] text-ink underline underline-offset-2 hover:text-ink-muted sm:min-h-0">
          Manage in Indicators
        </button>
        <PatternViewChoice kind="chart" value={props.overlay.view} onChange={props.overlay.setView} />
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
              className="h-11 w-full rounded border border-border bg-bg px-2">
              <option value="all">All</option>
              <option value="formed">Formed</option>
              <option value="emerging">Forming</option>
            </select>
          </label>
          <div className="space-y-1 text-ink-muted">
            <span>Visibility</span>
            <label className="flex min-h-11 items-center gap-2.5 rounded border border-border px-2 text-ink">
              <Checkbox label="Measured targets" checked={props.overlay.showTargets}
                onChange={props.overlay.setShowTargets} />
              Measured targets
            </label>
          </div>
        </div>
        <label className="flex min-h-11 items-center gap-2.5">
          <Checkbox label="Include emerging anchors (when available)" checked={props.overlay.includeDeveloping}
            onChange={(checked) => props.overlay.setIncludeDeveloping(checked)} />
          Include emerging anchors (when available)
        </label>
        <label htmlFor={searchId} className="sr-only">Search classical chart patterns</label>
        <input id={searchId} type="search" value={query}
          onChange={(event) => setQuery(event.target.value)} placeholder="Search 16 patterns"
          className="h-11 w-full rounded border border-border bg-bg px-2" />
        <PatternChoiceRows kind="chart" catalog={catalog} shown={shown} tally={props.tally ?? []}
          selectedIds={props.overlay.selectedIds} onSelect={props.overlay.setSelectedIds}
          allLabel="All 16 catalog patterns"
          trailing={(pattern) => <span className="text-[10px] text-ink-faint">{pattern.direction}</span>} />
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
            className="min-h-11 rounded border border-border px-2 disabled:opacity-40"
            onClick={() => props.result.analysis && download(
              `${safe}.json`, classicalExportJson(props.result.analysis), "application/json")}>Export JSON</button>
          <button type="button" disabled={!props.result.analysis}
            className="min-h-11 rounded border border-border px-2 disabled:opacity-40"
            onClick={() => props.result.analysis && download(
              `${safe}.csv`, classicalExportCsv(props.result.analysis), "text/csv")}>Export CSV</button>
          <button type="button" className="ml-auto min-h-11 rounded bg-accent px-4 font-medium text-white sm:hidden"
            onClick={() => detailsRef.current?.removeAttribute("open")}>Done</button>
        </div>
      </div>
    </details>
  );
}
