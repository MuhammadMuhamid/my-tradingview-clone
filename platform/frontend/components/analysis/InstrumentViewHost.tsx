"use client";
/**
 * R24 B: an instrument view shown INSIDE the chart workspace.
 *
 * It covers the panes area for the focused pane's instrument while every
 * pane stays mounted underneath at its own size — so returning to Chart is
 * the same chart: listing, pane, timeframe, drawings, zoom/range and layout
 * untouched, no reload, no search. Read-only: nothing here writes the
 * layout, the account's preferences or an order.
 */
import type { ReactNode } from "react";
import type { Resolution } from "@/lib/resolution";
import {
  SECTION_PURPOSE, instrumentView, instrumentViews, type InstrumentViewId,
} from "@/lib/analysis/workspace";
import {
  canonicalDisplayParts, displayName, displayTicker, displayVenue, instrumentTypeLabel,
} from "@/lib/instrument";
import { Notice } from "@/components/ui";
import { InstrumentSection } from "@/components/analysis/InstrumentSection";
import { ViewGlyph } from "@/components/analysis/InstrumentViewSwitcher";

export function InstrumentIdentity({ symbol }: { symbol: string }): ReactNode {
  const parts = canonicalDisplayParts(symbol);
  const venue = displayVenue(symbol);
  return (
    <span className="flex min-w-0 items-baseline gap-x-1.5 text-[12px]">
      <b className="shrink-0 text-[14px] font-semibold text-ink">{displayTicker(symbol)}</b>
      <span className="truncate text-ink-muted">{displayName(symbol)}</span>
      {venue && <span className="shrink-0 text-ink-faint">· {venue}</span>}
      <span className="shrink-0 rounded border border-border px-1 text-[10px] font-semibold tracking-wide text-ink-muted">
        {parts ? instrumentTypeLabel(parts.type) : "SPOT"}
      </span>
    </span>
  );
}

export function InstrumentViewHost({ symbol, interval, view, onView }: {
  symbol: string;
  interval: Resolution;
  view: Exclude<InstrumentViewId, "chart">;
  onView: (next: InstrumentViewId) => void;
}): ReactNode {
  const entry = instrumentView(symbol, view);
  const available = instrumentViews(symbol).filter((v) => v.id !== "chart" && v.section !== null);
  return (
    <div data-instrument-view-host={view} role="region" aria-label={`${entry.label} — ${displayTicker(symbol)}`}
      className="absolute inset-0 z-30 flex min-h-0 flex-col bg-surface"
      onKeyDown={(e) => {
        const t = e.target as HTMLElement;
        if (e.key === "Escape" && !/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) { e.stopPropagation(); onView("chart"); }
      }}>
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-2 py-1">
        <button type="button" onClick={() => onView("chart")} data-return-to-chart=""
          aria-label="Back to the chart"
          className="tvc-control flex h-7 shrink-0 items-center gap-1 rounded-md border border-border px-2 text-[12px] text-ink">
          <span aria-hidden="true">←</span> <ViewGlyph id="chart" size={14} /> Chart
        </button>
        <InstrumentIdentity symbol={symbol} />
        <nav aria-label="Instrument views" className="flex min-w-0 flex-wrap items-center gap-0.5">
          {available.map((v) => (
            <button key={v.id} type="button" aria-pressed={v.id === view} data-view-chip={v.id}
              onClick={() => onView(v.id)}
              className={`tvc-control flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] ${
                v.id === view ? "bg-state-active font-medium text-ink" : "text-ink-muted"}`}>
              <ViewGlyph id={v.id} size={14} /> {v.label}
            </button>
          ))}
        </nav>
        <span className="ml-auto hidden text-[11px] text-ink-faint lg:inline">Read-only · not advice · nothing here places an order</span>
      </header>
      <div className="min-h-0 flex-1 overflow-auto px-3 pb-4 pt-2">
        {entry.section === null ? (
          <div className="max-w-[640px] space-y-3 pt-4" data-view-unavailable={view}>
            <Notice tone="info">
              <b className="font-medium">{entry.label} is not available for {displayTicker(symbol)}.</b> {entry.detail}
              {entry.ownerDecision && <span className="text-ink-muted"> (Provider choice pending — owner decision.)</span>}
            </Notice>
          </div>
        ) : (
          <>
            <p data-section-purpose="" className="mb-2 text-[12px] text-ink-muted">{SECTION_PURPOSE[entry.section]}</p>
            {/* Keyed by listing (and the pane's timeframe for Technicals): a new instrument starts a fresh read. */}
            <InstrumentSection key={`${entry.section}|${symbol}|${entry.section === "technicals" ? interval : ""}`}
              section={entry.section} symbol={symbol} timeframe={interval} />
          </>
        )}
      </div>
    </div>
  );
}
