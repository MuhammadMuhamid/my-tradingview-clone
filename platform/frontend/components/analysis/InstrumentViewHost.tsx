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
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Resolution } from "@/lib/resolution";
import {
  INSTRUMENT_VIEW_GROUP_LABEL, SECTION_PURPOSE, instrumentView, instrumentViews, offeredViews,
  type InstrumentViewId,
} from "@/lib/analysis/workspace";
import {
  canonicalDisplayParts, displayName, displayTicker, displayVenue, instrumentTypeLabel, markAsset,
} from "@/lib/instrument";
import { AssetMark } from "@/components/tv/AssetMark";
import { Notice } from "@/components/ui";
import { InstrumentSection } from "@/components/analysis/InstrumentSection";
import { useIssuerName, useViewContext } from "@/lib/analysis/useViewContext";
import type { ViewContext } from "@/lib/analysis/workspace";
import type { EquityAdjustment } from "@/lib/equityAdjustment";

export type AnalysisViewId = Exclude<InstrumentViewId, "chart">;

/*
 * R25 owner review 07:13 (A): one compact identity row (mark · ticker · name · venue chip) with the way back
 * as a quiet × at its right end, then ONE grouped navigation row. The old "‹ Chart" button duplicated the
 * view menu's own Chart entry and the × here, so it is gone; the "Not covered (n)" counter became a quiet
 * info button.
 */
/*
 * R26 §2: a readable measure. Header, tabs and content share ONE column — capped at 1560px and inset with margins
 * that grow with the screen — so on a wide monitor the workspace reads as a page with breathing room instead of
 * stretching charts and figures edge to edge; on a laptop beside the watchlist it still uses the available width.
 */
const SHELL_INSET = "px-4 sm:px-6 xl:px-10 2xl:px-12";
const SHELL_WIDTH = "w-full max-w-[1560px]";

function CloseGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
  );
}

export function InstrumentIdentity({ symbol, view }: { symbol: string; view?: string }): ReactNode {
  const parts = canonicalDisplayParts(symbol);
  const venue = displayVenue(symbol);
  const ticker = displayTicker(symbol);
  const issuer = useIssuerName(symbol, parts?.type === "stock" || parts?.type === "etf");
  const name = issuer ?? displayName(symbol);
  const type = parts ? instrumentTypeLabel(parts.type) : "SPOT";
  return (
    <span className="flex min-w-0 items-center gap-x-2" data-analysis-identity="">
      <AssetMark asset={markAsset(symbol)} size={20} identity={symbol} />
      <b className="shrink-0 text-[15px] font-semibold leading-5 text-ink">{ticker}</b>
      {/* Review G1-10: a stock whose name is only its ticker does not repeat it ("AAPL AAPL"). */}
      {name && name !== ticker && <span className="hidden min-w-0 truncate text-[13px] leading-5 text-ink-muted sm:inline">{name}</span>}
      {/* One venue chip: where this listing trades and what kind of listing it is. */}
      <span className="shrink-0 whitespace-nowrap rounded border border-border px-1.5 text-[11px] leading-[18px] text-ink-muted"
        data-analysis-venue="" title={venue ? `${venue} · ${type}` : type}>
        {venue ? <>{venue}<span className="text-ink-faint"> · {type}</span></> : type}
      </span>
      {view && <span className="shrink-0 text-[13px] text-ink-faint">· {view}</span>}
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
  const ticker = displayTicker(symbol);
  return (
    <div ref={box} className="relative shrink-0" data-analysis-coverage="">
      {/* A quiet info button, not a counter: it answers "why isn't X here?" when asked. */}
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="analysis-coverage"
        aria-label={`Views not covered for ${ticker} (${missing.length})`}
        data-tooltip="Why some views are not listed"
        className={`tvc-control flex h-8 w-8 items-center justify-center ${open ? "text-ink" : "text-ink-faint hover:text-ink"}`}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" /><path d="M8 7.2v4M8 4.9v.1" strokeLinecap="round" />
        </svg>
      </button>
      {open && (
        <div id="analysis-coverage" role="region" aria-label={`Views not available for ${ticker}`}
          className="tvc-popover absolute right-0 top-full z-50 mt-1 w-[min(340px,calc(100vw-24px))] p-3 text-[12px]">
          <p className="mb-2 text-ink-muted">Not covered for {ticker} — so not offered:</p>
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
  /*
   * The group names ("Fundamentals", "Analysis") head their tabs only while the whole row fits: when the
   * workspace is narrower (watchlist open on a laptop, a tablet, a phone) they give their room to the tabs
   * and the divider alone separates the groups. Measured, not guessed from the viewport — the workspace's
   * width depends on the side panels. `needed` remembers the width the labelled row took.
   */
  const [groupLabels, setGroupLabels] = useState(true);
  const needed = useRef(0);
  useLayoutEffect(() => {
    const row = tabs.current;
    if (!row || typeof ResizeObserver === "undefined") return;
    const fit = () => {
      if (row.querySelector("[data-view-group-label]") && row.scrollWidth > row.clientWidth + 1) {
        needed.current = row.scrollWidth;
        setGroupLabels(false);
      } else if (needed.current > 0 && row.clientWidth >= needed.current) {
        setGroupLabels(true);
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(row);
    return () => ro.disconnect();
  }, [groupLabels, tabCount]);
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
  /*
   * R26 review A3: a keyboard user starts INSIDE the view — focus moves to the active tab when the workspace opens
   * (one Tab stop; arrows rove the tabs) — and returns to whatever opened it (the view menu, a button) when it closes.
   */
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    tabs.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    return () => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }); };
    // Mount/unmount only: switching views inside the workspace keeps focus where the user put it.
  }, []);
  const closeLabel = `Back to ${back.label}`;
  const closeClass = "tvc-control flex h-8 w-8 shrink-0 items-center justify-center text-ink-muted hover:text-ink";
  const closeTip = back.href ? `Back to ${back.label}` : `Back to ${back.label} (Esc)`;
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-analysis-shell={view}>
      <header className="shrink-0 border-b border-border">
        <div className={`mx-auto flex h-11 items-center gap-x-3 ${SHELL_WIDTH} ${SHELL_INSET}`}>
          <InstrumentIdentity symbol={symbol} />
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {actions}
            {back.href ? (
              <Link href={back.href} onClick={back.onBack} data-return-to-chart="" data-analysis-back=""
                aria-label={closeLabel} data-tooltip={closeTip} className={closeClass}>
                <CloseGlyph />
              </Link>
            ) : (
              <button type="button" onClick={() => back.onBack()} data-return-to-chart=""
                aria-label={closeLabel} data-tooltip={closeTip} className={closeClass}>
                <CloseGlyph />
              </button>
            )}
          </span>
        </div>
        <div className={`mx-auto flex items-center gap-2 pb-2 ${SHELL_WIDTH} ${SHELL_INSET}`}>
        {/* Review G1-7: a scroll-snap row; edge fades say there is more on a narrow screen. */}
        <div ref={tabs} role="tablist" aria-label={`Views of ${displayTicker(symbol)}`} data-analysis-nav="" onKeyDown={onTabKey}
          className="-ml-1 flex min-w-0 flex-1 snap-x items-center gap-1 overflow-x-auto pl-1 [scrollbar-width:none]"
          style={{ maskImage: "linear-gradient(to right, transparent 0, #000 4px, #000 calc(100% - 20px), transparent 100%)",
            WebkitMaskImage: "linear-gradient(to right, transparent 0, #000 4px, #000 calc(100% - 20px), transparent 100%)" }}>
          {groups.map(({ g, items }, gi) => (
            <div key={g} role="presentation" data-view-group={g} className="flex shrink-0 items-center gap-1">
              {gi > 0 && <span aria-hidden="true" className="mx-2 h-4 w-px bg-border-strong" />}
              {/* The group's name heads its tabs: Fundamentals | Analysis. */}
              {groupLabels && (
                <span aria-hidden="true" data-view-group-label=""
                  className="mr-1 hidden select-none text-[11px] uppercase tracking-[0.04em] text-ink-faint sm:inline">
                  {INSTRUMENT_VIEW_GROUP_LABEL[g]}
                </span>
              )}
              {items.map((v) => {
                const on = v.id === view;
                return (
                  <button key={v.id} type="button" role="tab" aria-selected={on} data-view-chip={v.id}
                    id={`analysis-tab-${v.id}`} aria-controls="analysis-view-panel" tabIndex={on ? 0 : -1}
                    onClick={() => onView(v.id)}
                    title={v.section ? SECTION_PURPOSE[v.section] : undefined}
                    /* Active = the shared `.tvc-control` selected chip (as Technicals' timeframe chips); others quiet until hovered. */
                    /* Text-only tabs: the view menu carries the glyphs; here eight labels and two group names fit one row. */
                    className={`tvc-control flex h-8 shrink-0 snap-start items-center whitespace-nowrap px-2.5 text-[13px] ${
                      on ? "font-medium text-ink" : "text-ink-muted hover:text-ink"}`}>
                    <span>{v.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <CoverageNote symbol={symbol} ctx={ctx} />
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-auto" data-analysis-scroll="">
        <div id="analysis-view-panel" role="tabpanel" aria-labelledby={`analysis-tab-${view}`}
          className={`mx-auto pb-10 pt-4 ${SHELL_WIDTH} ${SHELL_INSET}`}>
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
