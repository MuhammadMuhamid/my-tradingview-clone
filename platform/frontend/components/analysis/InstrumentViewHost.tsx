"use client";
/**
 * The instrument-analysis workspace (R24 B → R25 §3C, addendum §2).
 *
 * `InstrumentAnalysisShell` is the ONE workspace every analysis view is shown
 * in — inside the chart (`InstrumentViewHost`, which the chart page lays over
 * the drawing rail, the panes and the lower dock) and on the /analysis page
 * (`AnalysisWorkspace`). It shows the instrument's identity, the categories
 * this listing genuinely has (from the registry in lib/analysis/workspace.ts),
 * the open view with its own controls, and a clear way back.
 *
 * In the chart, the panes stay mounted underneath at their own size, so Back
 * to chart is the same chart: listing, pane, timeframe, drawings, indicators,
 * visible range and layout untouched, no reload. Which chart chrome is hidden
 * meanwhile is decided by `chartChrome()` (lib/analysis/chartChrome.ts), not
 * here. Read-only: nothing here writes the layout, preferences or an order.
 */
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Resolution } from "@/lib/resolution";
import {
  SECTION_PURPOSE, instrumentView, instrumentViews, offeredViews,
  type InstrumentViewId,
} from "@/lib/analysis/workspace";
import {
  canonicalDisplayParts, displayName, displayTicker, displayVenue, instrumentTypeLabel,
} from "@/lib/instrument";
import { Notice } from "@/components/ui";
import { InstrumentSection } from "@/components/analysis/InstrumentSection";
import { ViewGlyph } from "@/components/analysis/InstrumentViewSwitcher";
import { useIssuerName, useViewContext } from "@/lib/analysis/useViewContext";
import type { ViewContext } from "@/lib/analysis/workspace";
import type { EquityAdjustment } from "@/lib/equityAdjustment";

export type AnalysisViewId = Exclude<InstrumentViewId, "chart">;

const BACK_CLASS = "tvc-control flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border-strong px-2.5 text-[13px] text-ink hover:bg-state-hover";

function BackGlyph(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5" /></svg>
  );
}

export function InstrumentIdentity({ symbol, view }: { symbol: string; view?: string }): ReactNode {
  const parts = canonicalDisplayParts(symbol);
  const venue = displayVenue(symbol);
  const ticker = displayTicker(symbol);
  const issuer = useIssuerName(symbol, parts?.type === "stock" || parts?.type === "etf");
  const name = issuer ?? displayName(symbol);
  return (
    <span className="flex min-w-0 items-baseline gap-x-2" data-analysis-identity="">
      <b className="shrink-0 text-[16px] font-semibold text-ink">{ticker}</b>
      {/* Review G1-10: a stock whose name is only its ticker does not repeat it ("AAPL AAPL"). */}
      {name && name !== ticker && <span className="min-w-0 truncate text-[14px] text-ink-muted">{name}</span>}
      {venue && <span className="shrink-0 text-[13px] text-ink-faint">{venue}</span>}
      <span className="shrink-0 self-center rounded border border-border-strong px-1 text-[10px] font-semibold leading-[16px] tracking-wide text-ink-muted">
        {parts ? instrumentTypeLabel(parts.type) : "SPOT"}
      </span>
      {view && <span className="shrink-0 text-[14px] text-ink-faint">· {view}</span>}
    </span>
  );
}

/** "Why isn't X here?" — the categories this listing does not have, each with its reason. Never a menu entry. */
function CoverageNote({ symbol, ctx }: { symbol: string; ctx: ViewContext }): ReactNode {
  const missing = instrumentViews(symbol, ctx).filter((v) => !v.available);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey, true); };
  }, [open]);
  if (missing.length === 0) return null;
  return (
    <div ref={box} className="relative shrink-0" data-analysis-coverage="">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="analysis-coverage" aria-label={`Not covered for ${displayTicker(symbol)}: ${missing.length} views`}
        className="tvc-control flex h-8 items-center gap-1.5 rounded-md px-2 text-[12px] text-ink-faint hover:text-ink">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" /><path d="M8 7.2v4M8 4.9v.1" strokeLinecap="round" />
        </svg>
        <span className="hidden sm:inline">Not covered </span>({missing.length})
      </button>
      {open && (
        <div id="analysis-coverage" role="region" aria-label={`Views not available for ${displayTicker(symbol)}`}
          className="tvc-popover absolute right-0 top-full z-50 mt-1 w-[min(340px,calc(100vw-24px))] p-3 text-[12px]">
          <p className="mb-2 text-ink-muted">Not available for {displayTicker(symbol)} — so not offered:</p>
          <ul className="space-y-2">
            {missing.map((v) => (
              <li key={v.id} data-coverage-view={v.id}>
                <span className="font-medium text-ink">{v.label}</span>
                <span className="text-ink-faint"> — {v.reason}</span>
                <p className="mt-0.5 text-[11px] leading-snug text-ink-faint">{v.detail}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function InstrumentAnalysisShell({ symbol, view, onView, back, timeframe, actions, adjustment }: {
  adjustment?: EquityAdjustment;
  symbol: string;
  view: AnalysisViewId;
  onView: (next: AnalysisViewId) => void;
  /** The way back: its label ("Chart", "Screener") and what it does. */
  back: { label: string; onBack: (e?: React.MouseEvent) => void; href?: string };
  /** The chart pane's timeframe, Technicals' first selection. */
  timeframe?: Resolution | null;
  actions?: ReactNode;
}): ReactNode {
  const ctx = useViewContext(symbol);
  const entry = instrumentView(symbol, view, ctx);
  const tabs = useRef<HTMLDivElement>(null);
  const offered = offeredViews(symbol, ctx).filter((v): v is typeof v & { id: AnalysisViewId } => v.id !== "chart");
  const groups = (["fundamentals", "analysis"] as const)
    .map((g) => ({ g, items: offered.filter((v) => v.group === g) }))
    .filter((x) => x.items.length > 0);
  const order = groups.flatMap((g) => g.items.map((v) => v.id));
  // The selected tab stays in view on a narrow screen (the row scrolls sideways).
  const tabCount = order.length;
  useEffect(() => {
    const row = tabs.current;
    const tab = row?.querySelector<HTMLElement>(`[data-view-chip="${view}"]`);
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
    // Centre the selected tab in the scrolling row (layout-relative, so it holds on first paint too).
    row.scrollLeft = Math.max(0, tab.offsetLeft - row.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2);
  }, [view, tabCount]);
  /* Review G1-10: tabs are one Tab stop with arrow-key roving (Home/End too), as ARIA tabs are. */
  const onTabKey = (e: React.KeyboardEvent) => {
    const i = order.indexOf(view);
    const next = e.key === "ArrowRight" ? order[(i + 1) % order.length]
      : e.key === "ArrowLeft" ? order[(i - 1 + order.length) % order.length]
      : e.key === "Home" ? order[0] : e.key === "End" ? order[order.length - 1] : undefined;
    if (!next) return;
    e.preventDefault();
    onView(next);
    requestAnimationFrame(() => tabs.current?.querySelector<HTMLElement>(`[data-view-chip="${next}"]`)?.focus());
  };
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-analysis-shell={view}>
      <header className="shrink-0 border-b border-border">
        <div className="mx-auto flex w-full max-w-[1520px] items-center gap-x-3 px-4 pt-2.5 sm:gap-x-4 lg:px-6">
          {back.href ? (
            <Link href={back.href} onClick={back.onBack} data-return-to-chart="" data-analysis-back=""
              aria-label={`Back to ${back.label}`} className={BACK_CLASS}>
              <BackGlyph /> {back.label}
            </Link>
          ) : (
            <button type="button" onClick={() => back.onBack()} data-return-to-chart=""
              aria-label={`Back to ${back.label}`} className={BACK_CLASS}>
              <BackGlyph /> <ViewGlyph id="chart" size={15} /> {back.label}
            </button>
          )}
          <InstrumentIdentity symbol={symbol} />
          {actions && <span className="ml-auto flex shrink-0 items-center gap-2">{actions}</span>}
        </div>
        <div className="mx-auto flex w-full max-w-[1520px] items-center gap-2 pb-2 pt-2 pl-4 pr-2 lg:pl-6 lg:pr-4">
        {/* Review G1-7: a scroll-snap row; edge fades say there is more on a narrow screen. */}
        <div ref={tabs} role="tablist" aria-label={`Views of ${displayTicker(symbol)}`} data-analysis-nav="" onKeyDown={onTabKey}
          className="flex min-w-0 flex-1 snap-x items-center gap-1 overflow-x-auto [scrollbar-width:none]"
          style={{ maskImage: "linear-gradient(to right, transparent 0, #000 12px, #000 calc(100% - 20px), transparent 100%)",
            WebkitMaskImage: "linear-gradient(to right, transparent 0, #000 12px, #000 calc(100% - 20px), transparent 100%)" }}>
          {groups.map(({ g, items }, gi) => (
            <div key={g} role="presentation" data-view-group={g} className="flex shrink-0 items-center gap-1">
              {gi > 0 && <span aria-hidden="true" className="mx-1.5 h-5 w-px bg-border-strong" />}
              {items.map((v) => (
                <button key={v.id} type="button" role="tab" aria-selected={v.id === view} data-view-chip={v.id}
                  id={`analysis-tab-${v.id}`} aria-controls="analysis-view-panel" tabIndex={v.id === view ? 0 : -1}
                  onClick={() => onView(v.id)}
                  title={v.section ? SECTION_PURPOSE[v.section] : undefined}
                  className={`tvc-control flex h-9 shrink-0 snap-start items-center gap-2 whitespace-nowrap rounded-md px-3 text-[14px] ${
                    v.id === view ? "bg-state-active font-medium text-ink" : "text-ink-muted hover:bg-state-hover hover:text-ink"}`}>
                  <ViewGlyph id={v.id} size={16} /><span>{v.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
        <CoverageNote symbol={symbol} ctx={ctx} />
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-auto" data-analysis-scroll="">
        <div id="analysis-view-panel" role="tabpanel" aria-labelledby={`analysis-tab-${view}`}
          className="mx-auto w-full max-w-[1520px] px-4 pb-10 pt-4 lg:px-6">
          {entry.section === null ? (
            <div className="max-w-[640px] pt-2" data-view-unavailable={view}>
              <Notice tone="info">
                <b className="font-medium">{entry.label} is not available for {displayTicker(symbol)}.</b> {entry.detail}
                {entry.ownerDecision && <span className="text-ink-muted"> (Provider choice pending — owner decision.)</span>}
              </Notice>
            </div>
          ) : (
            /* Keyed by listing (and the pane's timeframe for Technicals): a new instrument starts a fresh read. */
            <InstrumentSection key={`${entry.section}|${symbol}|${entry.section === "technicals" ? `${timeframe ?? ""}|${adjustment ?? ""}` : ""}`}
              section={entry.section} symbol={symbol} timeframe={timeframe} adjustment={adjustment} />
          )}
        </div>
      </div>
    </div>
  );
}

/** The chart's in-place analysis workspace: covers the rail, panes and dock region the chart page gives it. */
export function InstrumentViewHost({ symbol, interval, view, onView, adjustment }: {
  adjustment?: EquityAdjustment;
  symbol: string;
  interval: Resolution;
  view: AnalysisViewId;
  onView: (next: InstrumentViewId) => void;
}): ReactNode {
  const entry = instrumentView(symbol, view);
  return (
    <div data-instrument-view-host={view} role="region" aria-label={`${entry.label} — ${displayTicker(symbol)}`}
      className="absolute inset-0 z-30 flex min-h-0 flex-col bg-surface">
      {/* Escape → chart is a window-level handler on the chart page (review G1-8), so it works wherever focus is. */}
      <InstrumentAnalysisShell symbol={symbol} view={view} onView={onView} timeframe={interval} adjustment={adjustment}
        back={{ label: "Chart", onBack: () => onView("chart") }} />
    </div>
  );
}
