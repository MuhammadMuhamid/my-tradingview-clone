"use client";
/**
 * R24 B: the instrument view switcher — the icon chip inside the symbol pill that says which view of the focused pane's instrument is on
 * screen (Chart, Technicals, Financials/Asset facts, …) and switches between
 * them. Separate from the account menu: this is about the INSTRUMENT, not
 * about where in the product you are.
 *
 * The menu is the shared `.tvc-menu` grammar. An unavailable view is a
 * disabled row that says why (missing provider — an owner decision — or a
 * market type the view does not apply to); it never opens an empty page.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { useExclusivePopover } from "@/lib/useExclusivePopover";
import { useEdgeClamp } from "@/lib/useEdgeClamp";
import { menuItems, moveMenuFocus } from "@/lib/menuKeyboard";
import {
  INSTRUMENT_VIEW_GROUP_LABEL, instrumentView, instrumentViews,
  type InstrumentViewEntry, type InstrumentViewGroup, type InstrumentViewId,
} from "@/lib/analysis/workspace";
import { displayTicker } from "@/lib/instrument";

/** 16px glyphs, one stroke family; original Trading Scene drawings. */
export function ViewGlyph({ id, size = 16 }: { id: InstrumentViewId; size?: number }): ReactNode {
  const path: Record<InstrumentViewId, ReactNode> = {
    chart: <><path d="M5 2.5v11M11 2.5v11" /><rect x="3.5" y="5" width="3" height="5" rx=".5" /><rect x="9.5" y="4" width="3" height="6.5" rx=".5" /></>,
    fundamentals: <><path d="M2.5 13.5h11" /><rect x="3.5" y="8" width="2.5" height="5.5" /><rect x="7" y="5" width="2.5" height="8.5" /><rect x="10.5" y="2.5" width="2.5" height="11" /></>,
    network: <><circle cx="4" cy="4" r="1.6" /><circle cx="12" cy="4" r="1.6" /><circle cx="8" cy="12" r="1.6" /><path d="M5.6 4h4.8M4.8 5.4l2.4 5.2M11.2 5.4l-2.4 5.2" /></>,
    derivatives: <><path d="M8 2.5l5.5 3-5.5 3-5.5-3z" /><path d="M2.5 8.5l5.5 3 5.5-3" /><path d="M2.5 11l5.5 3 5.5-3" /></>,
    ownership: <><circle cx="8" cy="8" r="5.5" /><path d="M8 8V2.5M8 8l4.7 2.8" /></>,
    social: <><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" /><path d="M5.5 6.5h5M5.5 8.5h3" /></>,
    technicals: <><path d="M2.5 11.5a5.5 5.5 0 0 1 11 0" /><path d="M8 11.5l2.6-3.6" /><circle cx="8" cy="11.5" r=".9" /></>,
    seasonality: <><rect x="2.5" y="3.5" width="11" height="10" rx="1" /><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3M5 9h1.5M7.5 9H9M10 11h1.5M5 11h1.5" /></>,
    news: <><rect x="2.5" y="2.5" width="11" height="11" rx="1" /><path d="M5 5.5h6M5 8h6M5 10.5h3.5" /></>,
    community: <><circle cx="6" cy="5.5" r="2" /><circle cx="11" cy="6.5" r="1.6" /><path d="M2.5 13c.4-2.2 1.8-3.5 3.5-3.5s3.1 1.3 3.5 3.5M9.8 10c.4-.3.8-.5 1.2-.5 1.3 0 2.2 1 2.5 2.8" /></>,
  };
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      {path[id]}
    </svg>
  );
}

const GROUPS: InstrumentViewGroup[] = ["chart", "fundamentals", "analysis"];

export function InstrumentViewSwitcher({ symbol, view, onView, className = "" }: {
  symbol: string;
  view: InstrumentViewId;
  onView: (next: InstrumentViewId) => void;
  className?: string;
}): ReactNode {
  const [open, setOpen] = useExclusivePopover("instrument-view");
  const boxRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const edgeClamp = useEdgeClamp(menuRef, open);
  const views = instrumentViews(symbol);
  const current = instrumentView(symbol, view);
  const ticker = displayTicker(symbol);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open, setOpen]);

  // Opening lands on the view that is on screen, so the keyboard starts from "where am I".
  useEffect(() => {
    if (!open) return;
    const items = menuItems(menuRef.current);
    (items.find((el) => el.getAttribute("aria-checked") === "true") ?? items[0])?.focus({ preventScroll: true });
  }, [open]);

  const close = (refocus: boolean) => { setOpen(false); if (refocus) buttonRef.current?.focus(); };
  const choose = (entry: InstrumentViewEntry) => {
    if (entry.reason) return;
    onView(entry.id);
    close(true);
  };
  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (e.key === "Tab") { close(false); return; }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      moveMenuFocus(menuItems(menuRef.current), document.activeElement, e.key);
    }
  };

  return (
    <div ref={boxRef} className={`relative shrink-0 items-center ${className}`} data-instrument-view-switcher="">
      {/*
        R24b (owner round 2): the reference integrates the view switcher INTO
        the symbol pill — an icon on a round chip at the pill's right end that
        shows the active view — not a separate labelled "Chart ▾" pill. The
        accessible name still says which view is on screen.
      */}
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (e.key === "ArrowDown" && !open) { e.preventDefault(); setOpen(true); } }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Instrument view — ${current.label} of ${ticker}`}
        data-tooltip="Instrument views"
        data-help="Switch the chart area between the chart and this instrument's technicals, seasonality, fundamentals and derivatives. The chart keeps its state while another view is shown."
        data-active-view={view}
        /* The chip is painted on an inner span: on a phone the touch rule
           makes the BUTTON 44px, and the chip must stay the pill's 24px. */
        className="group flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink"
      >
        <span className={`flex h-6 w-6 items-center justify-center rounded-full group-hover:bg-ink/20 ${
          open || view !== "chart" ? "bg-ink/20" : "bg-ink/[0.12]"}`}>
          <ViewGlyph id={view} size={16} />
        </span>
      </button>

      {open && (
        <div ref={menuRef} role="menu" aria-label={`Views of ${ticker}`} onKeyDown={onMenuKeyDown} style={edgeClamp}
          className="tvc-menu absolute left-0 top-full z-50 mt-1.5 max-h-[calc(100vh-56px)] w-[248px] overflow-y-auto"
          data-instrument-view-menu="">
          {GROUPS.map((group, gi) => (
            <div key={group} role="group" aria-label={INSTRUMENT_VIEW_GROUP_LABEL[group]}>
              {gi > 0 && <div role="separator" className="tvc-menu-sep" />}
              {group !== "chart" && <div className="tvc-menu-heading" aria-hidden="true">{INSTRUMENT_VIEW_GROUP_LABEL[group]}</div>}
              {views.filter((v) => v.group === group).map((v) => {
                const disabled = v.reason !== null;
                const descId = `instrument-view-why-${v.id}`;
                return (
                  <button key={v.id} type="button" role="menuitemradio"
                    aria-checked={v.id === view}
                    aria-disabled={disabled || undefined}
                    aria-describedby={disabled ? descId : undefined}
                    data-view={v.id}
                    data-unavailable={disabled ? "" : undefined}
                    data-tooltip={v.detail ?? undefined}
                    onClick={() => choose(v)}
                    /* R24b: one line per view, as the reference draws them — a larger
                       glyph, a 15px label on a ~40px row, and for an unavailable view a
                       short muted tag; the full reason is the tooltip and the row's
                       description, never a second line. */
                    className={`tvc-menu-row min-h-[40px] gap-3 px-3 text-left text-[15px] ${disabled ? "cursor-default text-ink-faint" : "text-ink"}`}>
                    <ViewGlyph id={v.id} size={22} />
                    <span className="min-w-0 flex-1 truncate">{v.label}</span>
                    {disabled && <span aria-hidden="true" className="shrink-0 text-[11px] text-ink-faint">{v.tag}</span>}
                    {disabled && <span id={descId} className="sr-only">{v.reason}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
