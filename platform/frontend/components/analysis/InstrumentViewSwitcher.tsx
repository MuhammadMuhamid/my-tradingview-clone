"use client";
/**
 * R24 B: the instrument view switcher — the icon chip inside the symbol pill that says which view of the focused pane's instrument is on
 * screen (Chart, Technicals, Financials/Asset facts, …) and switches between
 * them. Separate from the account menu: this is about the INSTRUMENT, not
 * about where in the product you are.
 *
 * The menu is the shared `.tvc-menu` grammar. R25 (owner §3C): it offers
 * ONLY the views this listing genuinely has (`offeredViews`); a category
 * that is not available is not a row at all — the analysis workspace's
 * "Not covered" note says why, from the same registry.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { useExclusivePopover } from "@/lib/useExclusivePopover";
import { useEdgeClamp } from "@/lib/useEdgeClamp";
import { menuItems, moveMenuFocus } from "@/lib/menuKeyboard";
import {
  INSTRUMENT_VIEW_GROUP_LABEL, instrumentView, offeredViews,
  type InstrumentViewEntry, type InstrumentViewGroup, type InstrumentViewId,
} from "@/lib/analysis/workspace";
import { displayTicker } from "@/lib/instrument";
import { useViewContext } from "@/lib/analysis/useViewContext";

/**
 * Original Trading Scene glyphs on a 16-unit grid, one stroke family (1.25 at 16px, scaled with the size so a
 * 15px tab glyph and an 18px menu glyph keep the same optical weight). Owner R25 07:13 (A): each view reads as
 * its own subject — a blockchain of linked blocks for Network, an option payoff for Derivatives, a wallet for
 * Ownership, two speech bubbles for Social, a gauge for Technicals, a sun over the turning year for Seasonals,
 * a folded newspaper for News.
 */
export function ViewGlyph({ id, size = 16 }: { id: InstrumentViewId; size?: number }): ReactNode {
  const path: Record<InstrumentViewId, ReactNode> = {
    chart: <><path d="M5 2.5v11M11 2.5v11" /><rect x="3.5" y="5" width="3" height="5" rx=".5" /><rect x="9.5" y="4" width="3" height="6.5" rx=".5" /></>,
    fundamentals: <><path d="M2.5 13.5h11" /><rect x="3.5" y="8" width="2.4" height="5.5" rx=".4" /><rect x="6.8" y="5" width="2.4" height="8.5" rx=".4" /><rect x="10.1" y="2.5" width="2.4" height="11" rx=".4" /></>,
    // Three linked blocks: a chain.
    network: <><rect x="1.8" y="2.2" width="4.4" height="4.4" rx="1" /><rect x="9.8" y="2.2" width="4.4" height="4.4" rx="1" /><rect x="5.8" y="9.4" width="4.4" height="4.4" rx="1" /><path d="M6.2 4.4h3.6M4 6.6l2.6 2.8M12 6.6l-2.6 2.8" /></>,
    // A call's payoff: flat, then rising past the strike — on its axes.
    derivatives: <><path d="M2.5 2.5v11h11" /><path d="M2.5 10.5h5l5.5-6" /><path d="M10.5 4.5H13v2.5" /></>,
    ownership: <><path d="M12.5 5.2V3.8a1 1 0 0 0-1.2-1L3.6 4.3" /><rect x="2.5" y="4.3" width="11" height="9.2" rx="1.3" /><path d="M13.5 7.3h-2.6a1.5 1.5 0 0 0 0 3h2.6" /><circle cx="10.9" cy="8.8" r=".35" fill="currentColor" /></>,
    // Two overlapping speech bubbles: a conversation.
    social: <><path d="M2.5 3.2h7.2v5H5.8L3.6 10V8.2H2.5z" /><path d="M11.4 6.2h2.1v4.7h-1.1v1.8l-2.2-1.8H6.8v-1" /></>,
    technicals: <><path d="M2.5 11.5a5.5 5.5 0 0 1 11 0" /><path d="M8 11.5l2.6-3.6" /><circle cx="8" cy="11.5" r=".9" /><path d="M4.1 7.6l.7.6M8 5.9v.9M11.9 7.6l-.7.6" /></>,
    // A sun above the turning year (a cyclic arrow).
    seasonality: <><circle cx="8" cy="6" r="2" /><path d="M8 1.8v.9M3.8 6h.9M11.3 6h.9M5 3l.6.6M11 3l-.6.6" /><path d="M2.6 10.5a5.6 3 0 0 0 10.8 0" /><path d="M13.6 12.7l-.2-2.2-2.2.4" /></>,
    // A folded newspaper: headline block and columns.
    news: <><path d="M4.5 2.5h9v9.8a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V6.5h2" /><path d="M4.5 2.5v10.2" /><rect x="6.5" y="4.6" width="2.8" height="2.4" rx=".3" /><path d="M10.8 5h1M10.8 6.6h1M6.5 9h5.3M6.5 11h5.3" /></>,
    community: <><circle cx="6" cy="5.5" r="2" /><circle cx="11" cy="6.5" r="1.6" /><path d="M2.5 13c.4-2.2 1.8-3.5 3.5-3.5s3.1 1.3 3.5 3.5M9.8 10c.4-.3.8-.5 1.2-.5 1.3 0 2.2 1 2.5 2.8" /></>,
  };
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.25 * 16 / Math.max(size, 12)}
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
  const ctx = useViewContext(symbol);
  const views = offeredViews(symbol, ctx);
  const current = instrumentView(symbol, view, ctx);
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
    if (!entry.available) return;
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
        data-help="Switch the chart area between the chart and this instrument's fundamentals (financials, network, derivatives, ownership, social) and analysis (technicals, seasonals, news). The chart keeps its state while another view is shown."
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
          /* R25 07:13 (A): the shared compact menu density (32px rows), as wide as its longest label. */
          className="tvc-menu tvc-menu--compact absolute left-0 top-full z-50 mt-1.5 max-h-[calc(100vh-56px)] w-max min-w-[168px] max-w-[calc(100vw-16px)] overflow-y-auto"
          data-instrument-view-menu="">
          {GROUPS.map((group) => ({ group, rows: views.filter((v) => v.group === group) }))
            .filter(({ rows }) => rows.length > 0)
            .map(({ group, rows }, gi) => (
            <div key={group} role="group" aria-label={INSTRUMENT_VIEW_GROUP_LABEL[group]}>
              {gi > 0 && <div role="separator" className="tvc-menu-sep" />}
              {group !== "chart" && <div className="tvc-menu-heading" aria-hidden="true">{INSTRUMENT_VIEW_GROUP_LABEL[group]}</div>}
              {rows.map((v) => (
                <button key={v.id} type="button" role="menuitemradio"
                  aria-checked={v.id === view}
                  data-view={v.id}
                  onClick={() => choose(v)}
                  /* One line per view: an 18px glyph and the menu's own 14px label; pr leaves air after the longest. */
                  className="tvc-menu-row gap-2.5 pl-2.5 pr-5 text-left text-ink">
                  <ViewGlyph id={v.id} size={18} />
                  <span className="min-w-0 flex-1 truncate">{v.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
