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
  INSTRUMENT_VIEW_GROUP_LABEL, SECTION_PURPOSE, instrumentView, instrumentViews, offeredViews,
  type InstrumentViewId,
} from "@/lib/analysis/workspace";
import {
  canonicalDisplayParts, displayName, displayTicker, displayVenue, instrumentTypeLabel, markAsset,
} from "@/lib/instrument";
import { AssetMark } from "@/components/tv/AssetMark";
import { Notice } from "@/components/ui";
import { InstrumentSection } from "@/components/analysis/InstrumentSection";
import { InstrumentViewSwitcher } from "@/components/analysis/InstrumentViewSwitcher";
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
 * R26 visual parity (owner review, 21 Dec): the workspace follows the reference's instrument pages — one centred
 * column (`.ts-analysis-col`, ~5.3% inset), a quiet title line "<mark> <name> • <Fundamentals | Technicals | …>"
 * with the way back as × at its right end, and — on the five Fundamentals views only — the category tabs as
 * filled pills. Technicals, Seasonals and News are reached from the instrument view menu (the chart's symbol pill,
 * or the title's switcher on the /analysis page), as the reference does; each puts its own controls where the
 * pills would be.
 */
function CloseGlyph(): ReactNode {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" aria-hidden="true"><path d="M4 4l10 10M14 4L4 14" /></svg>
  );
}

/** "<mark> Bitcoin / U.S. Dollar • Fundamentals" — the venue and listing kind stay in the tooltip and the accessible name. */
export function InstrumentIdentity({ symbol, view }: { symbol: string; view?: string }): ReactNode {
  const parts = canonicalDisplayParts(symbol);
  const venue = displayVenue(symbol);
  const ticker = displayTicker(symbol);
  const issuer = useIssuerName(symbol, parts?.type === "stock" || parts?.type === "etf");
  const name = issuer ?? displayName(symbol);
  const type = parts ? instrumentTypeLabel(parts.type) : "SPOT";
  const listing = `${ticker}${venue ? ` · ${venue}` : ""} · ${type}`;
  return (
    <span className="flex min-w-0 items-center gap-x-2.5" data-analysis-identity="" title={listing}>
      <AssetMark asset={markAsset(symbol)} size={20} identity={symbol} />
      <span className="min-w-0 truncate text-[16px] leading-6 text-ink-muted">
        <b className="font-medium text-ink-muted" data-analysis-name="">{name && name !== ticker ? name : ticker}</b>
        <span className="sr-only"> ({listing})</span>
        {view && <span className="text-ink-faint" data-analysis-view-title=""> • {view}</span>}
      </span>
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
  const heading = useRef<HTMLHeadingElement>(null);
  const offered = offeredViews(symbol, ctx).filter((v): v is typeof v & { id: AnalysisViewId } => v.id !== "chart");
  // The pills: the Fundamentals categories, shown on a Fundamentals view (the reference's pattern).
  const fundamentals = offered.filter((v) => v.group === "fundamentals");
  const inFundamentals = entry.group === "fundamentals";
  const order = fundamentals.map((v) => v.id);
  const tabCount = order.length;
  // The selected pill stays in view on a narrow screen (the row scrolls sideways).
  useEffect(() => {
    const row = tabs.current;
    const tab = row?.querySelector<HTMLElement>(`[data-view-chip="${view}"]`);
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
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
  /*
   * R26 review A3: a keyboard user starts INSIDE the view and returns to whatever opened it when it closes. The
   * view's title takes focus (no ring on a heading — the blue outline the owner saw on the selected tab is gone);
   * Tab then reaches the pills, the view's controls and its content in reading order.
   */
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    heading.current?.focus({ preventScroll: true });
    return () => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }); };
    // Mount/unmount only: switching views inside the workspace keeps focus where the user put it.
  }, []);
  const closeLabel = `Back to ${back.label}`;
  const closeClass = "tvc-control flex h-9 w-9 shrink-0 items-center justify-center text-ink-muted hover:text-ink";
  const closeTip = back.href ? `Back to ${back.label}` : `Back to ${back.label} (Esc)`;
  const groupTitle = inFundamentals ? INSTRUMENT_VIEW_GROUP_LABEL.fundamentals : entry.label;
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-analysis-shell={view}>
      <header className="shrink-0">
        <div className="ts-analysis-col flex h-16 items-center gap-x-3">
          <h1 ref={heading} tabIndex={-1} className="min-w-0" style={{ outline: "none" }} data-analysis-title="">
            <InstrumentIdentity symbol={symbol} view={groupTitle} />
          </h1>
          {/* Off the chart (the /analysis page) there is no symbol pill: the same view menu sits beside the title. */}
          {back.href && (
            <InstrumentViewSwitcher symbol={symbol} view={view}
              onView={(next) => { if (next === "chart") back.onBack(); else onView(next); }} />
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {actions}
            <CoverageNote symbol={symbol} ctx={ctx} />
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
      </header>
      <div className="min-h-0 flex-1 overflow-auto" data-analysis-scroll="">
        <div className="ts-analysis-col pb-16">
          {inFundamentals && fundamentals.length > 0 && (
            /* Review G1-7: a scroll-snap row on a narrow screen. */
            <div ref={tabs} role="tablist" aria-label={`Fundamentals of ${displayTicker(symbol)}`} data-analysis-nav="" onKeyDown={onTabKey}
              className="-mx-1 flex snap-x items-center gap-2 overflow-x-auto px-1 pb-1 pt-[18px] [mask-image:linear-gradient(to_right,#000_calc(100%-28px),transparent)] [scrollbar-width:none] md:[mask-image:none]">
              {fundamentals.map((v) => {
                const on = v.id === view;
                return (
                  <button key={v.id} type="button" role="tab" aria-selected={on} data-view-chip={v.id} data-view-group={v.group}
                    id={`analysis-tab-${v.id}`} aria-controls="analysis-view-panel" tabIndex={on ? 0 : -1}
                    onClick={() => onView(v.id)}
                    title={v.section ? SECTION_PURPOSE[v.section] : undefined}
                    className="ts-analysis-pill snap-start">
                    {v.label}
                  </button>
                );
              })}
            </div>
          )}
          <div id="analysis-view-panel" role={inFundamentals ? "tabpanel" : "region"}
            {...(inFundamentals ? { "aria-labelledby": `analysis-tab-${view}` } : { "aria-label": `${entry.label} — ${displayTicker(symbol)}` })}
            className={inFundamentals ? "pt-7" : "pt-[18px]"} data-analysis-panel={entry.group}>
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
