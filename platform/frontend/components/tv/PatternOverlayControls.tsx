"use client";
import { useId, useMemo, useState } from "react";
import type { CandleOverlayState, PatternAnalysisState } from "@/lib/useCandleOverlay";
import { patternExportCsv, patternExportJson } from "@/lib/candleOverlay";
import { api as platformApi } from "@/lib/api";
import { isInterval } from "@/lib/types";
import { patternBarsNote, requestPatternManager } from "@/lib/patternLibrary";
import { patternCountsText, viewFor, type PatternTally } from "@/lib/patternPresentation";
import { PatternChoiceRows, PatternViewChoice, PatternViewEmpty } from "@/components/tv/PatternChoices";

function download(name: string, content: string, type: string): void {
  const href = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = href; link.download = name; link.click();
  URL.revokeObjectURL(href);
}

export function PatternOverlayControls(props: {
  overlay: CandleOverlayState; result: PatternAnalysisState; symbol: string; timeframe: string;
  /** CH-04: each pattern's count in the current view, before the per-pattern choice. */
  tally?: readonly PatternTally[];
  /** How many markers the chart is showing after the view and the choices. */
  shown?: number;
}) {
  const [query, setQuery] = useState("");
  const [alertStatus, setAlertStatus] = useState<string | null>(null);
  const searchId = useId();
  const catalog = useMemo(
    () => props.overlay.catalog?.patterns ?? [],
    [props.overlay.catalog?.patterns],
  );
  const shown = useMemo(() => {
    const text = query.trim().toLowerCase();
    return catalog.filter((p) => !text || `${p.name} ${p.id}`.toLowerCase().includes(text));
  }, [catalog, query]);
  const view = viewFor("candle", props.overlay.view);
  const safe = `${props.symbol.replace(/[^A-Za-z0-9]/g, "")}-${props.timeframe}-candlestick-patterns`;
  // R22-03: a chip as wide as what it says until opened; muted when nothing was found.
  const total = props.result.analysis?.patterns.length ?? 0;
  const empty = !props.result.loading && !props.result.error && total === 0;
  const countsText = patternCountsText({ total, shown: props.shown ?? 0, view });
  return (
    <details name="chart-pattern-controls" data-pattern-dock-empty={empty ? "" : undefined}
      className={`w-auto max-w-full overflow-auto rounded border border-border text-xs text-ink open:w-72 ${empty
        ? "bg-surface/80" : "bg-surface/95 shadow-xl"}`}>
      {/* R23 A6: a count only for what is drawn; the meaning of the numbers on demand. */}
      <summary title={countsText} className={`flex min-h-11 cursor-pointer select-none items-center justify-between gap-2 px-2 py-1.5 font-medium sm:min-h-7 sm:py-1 ${
        empty ? "text-ink-muted" : ""}`}>
        <span>Candle patterns{(props.shown ?? 0) > 0 ? ` · ${props.shown}` : ""}</span>
        {(props.result.loading || props.result.error || empty) && (
          <span className={`text-[10px] font-normal ${props.result.error ? "text-warn" : "text-ink-muted"}`}>
            {props.result.loading ? "analyzing…" : props.result.error ? "could not analyze" : "none found"}
          </span>
        )}
      </summary>
      <div className="space-y-2 border-t border-border p-2">
        {!props.result.loading && !props.result.error && !empty && (
          <p data-pattern-counts className="text-[11px] leading-4 text-ink">{countsText}</p>
        )}
        <p className="text-[11px] text-ink-muted">
          Confirmed bar-close formations. Fit describes geometry, not expected return.
        </p>
        <button type="button" onClick={requestPatternManager}
          data-help="Opens the Indicators dialog on its Patterns tab: every pattern, what it looks like, and its switch."
          className="text-[11px] text-ink underline underline-offset-2 hover:text-ink-muted">
          Manage in Indicators
        </button>
        <PatternViewChoice kind="candle" value={view} onChange={props.overlay.setView} />
        <label className="flex items-center justify-between gap-2">
          Direction
          <select aria-label="Candlestick pattern direction" value={props.overlay.direction}
            onChange={(e) => props.overlay.setDirection(e.target.value as "both" | "bull" | "bear")}
            className="rounded border border-border bg-bg px-2 py-1">
            <option value="both">All</option><option value="bull">Bullish</option><option value="bear">Bearish</option>
          </select>
        </label>
        <label htmlFor={searchId} className="sr-only">Search candlestick patterns</label>
        <input id={searchId} type="search" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder="Search 44 patterns" className="w-full rounded border border-border bg-bg px-2 py-1" />
        <PatternChoiceRows kind="candle" catalog={catalog} shown={shown} tally={props.tally ?? []}
          selectedIds={props.overlay.selectedIds} onSelect={props.overlay.setSelectedIds}
          allLabel="All catalog patterns"
          trailing={(p) => isInterval(props.timeframe) && props.timeframe !== "1s" && (
            <button type="button" className="rounded border border-border px-1 text-[10px]"
              aria-label={`Arm bar-close alert for ${p.name}`} onClick={(event) => {
                event.preventDefault();
                setAlertStatus(`Arming ${p.name}…`);
                void platformApi.createPatternAlert({
                  symbol: props.symbol.replace(/^BINANCE:/, ""),
                  timeframe: props.timeframe as import("@/lib/types").Interval, patternId: p.id,
                }).then(() => setAlertStatus(`${p.name} alert armed for bar close.`))
                  .catch((error: unknown) => setAlertStatus(
                    error instanceof Error ? error.message : "Could not arm alert"));
              }}>Alert</button>
          )} />
        {patternBarsNote(props.result.analysis?.source) && (
          <p data-pattern-bars className="text-[11px] leading-4 text-ink-muted">{patternBarsNote(props.result.analysis?.source)}</p>
        )}
        <PatternViewEmpty view={view} shown={props.shown ?? 0}
          total={props.result.analysis?.patterns.length ?? 0} loading={props.result.loading} />
        {alertStatus && <p role="status" aria-live="polite">{alertStatus}</p>}
        {props.result.error && <p role="alert" className="text-down">{props.result.error}</p>}
        {!props.result.loading && !props.result.error && props.result.analysis
          && props.result.analysis.patterns.length === 0 && (
          <p role="status" className="text-ink-muted">No recognized formation in the loaded completed bars.</p>
        )}
        <div className="flex gap-2">
          <button type="button" disabled={!props.result.analysis} className="rounded border border-border px-2 py-1 disabled:opacity-40"
            onClick={() => props.result.analysis && download(`${safe}.json`, patternExportJson(props.result.analysis), "application/json")}>Export JSON</button>
          <button type="button" disabled={!props.result.analysis} className="rounded border border-border px-2 py-1 disabled:opacity-40"
            onClick={() => props.result.analysis && download(`${safe}.csv`, patternExportCsv(props.result.analysis), "text/csv")}>Export CSV</button>
        </div>
      </div>
    </details>
  );
}
