"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { allNavLinks, isTabCurrent, MENU_PAGE_TITLES, primaryFor, sectionTabsFor, SYSTEM_LINKS } from "@/lib/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ProductMenu } from "@/components/tv/ProductMenu";
import { TOOL_ICON_BUTTON } from "@/components/tv/toolbarChrome";
import { pushSearch, useLocationSearch } from "@/lib/locationSearch";

/**
 * The top bar of every page that is not the chart: the chart's own row 1.
 *
 * ── Why the pages wear the chart's frame ───────────────────────────────────
 *
 * The chart is a workstation — a 38px toolbar spanning the window with the
 * account cell at its left, rails below it, and black panels separated by the
 * grey ground. Every other page used to be a WEBSITE: a separate header with
 * a wordmark and a row of text links, a "New here?" banner, and the content on
 * the grey ground itself. Moving from the chart to Alerts felt like leaving
 * the product. TradingView keeps one frame across its workspace, so this does
 * too: the same account cell and avatar menu (`ProductMenu`, rail variant),
 * the same 38px band, the same control grammar, and the page's own sections
 * as toolbar buttons where the chart has its symbol and interval.
 *
 * The left rail of destinations and the page panel are `PageFrame`'s.
 */

/** The in-product manual, reachable from the bar on every page. */
const HELP_HREF = "/getting-started";
const MANUAL_HELP = SYSTEM_LINKS.find((l) => l.href === HELP_HREF)?.help;

/** Routes that draw their own full frame, or none. */
export const BARE_ROUTES = new Set(["/chart", "/login", "/signup", "/verify-email", "/onboarding"]);

export function Nav() {
  const path = usePathname() ?? "";
  const activeTab = useRef<HTMLAnchorElement>(null);
  const search = useLocationSearch();
  const stripRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const measureStrip = () => {
    const el = stripRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  };
  useEffect(() => {
    measureStrip();
    window.addEventListener("resize", measureStrip);
    return () => window.removeEventListener("resize", measureStrip);
  });
  const fade = edges.left || edges.right
    ? `linear-gradient(to right, ${edges.left ? "transparent 0, black 28px" : "black 0"}, ${edges.right ? "black calc(100% - 28px), transparent 100%" : "black 100%"})`
    : undefined;
  /*
   * The strip scrolls sideways on a phone, with its scrollbar hidden — so a
   * tab past the edge was simply cut off, and at 390px the page's OWN tab read
   * "Journ". The active tab is brought into view; the others stay a swipe away.
   */
  useEffect(() => {
    activeTab.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [path, search]);
  if (BARE_ROUTES.has(path)) return null;

  const primary = primaryFor(path);
  /*
   * OWNER17:LANE-D: every account gets the same tabs — each page behind them
   * is the account's own (the role filter that once hid them is gone).
   */
  const tabs = sectionTabsFor(path);
  const showTabs = !!tabs && tabs.length > 1;
  const title = primary?.label
    ?? allNavLinks().find((l) => path === l.href || path.startsWith(`${l.href}/`))?.label
    ?? MENU_PAGE_TITLES[path]
    ?? "";

  return (
    <header className="ts-app relative flex min-h-[38px] shrink-0 items-stretch bg-surface">
      {/* The account cell: 52×38, the avatar and the whole product menu. */}
      <ProductMenu variant="rail" />
      <span aria-hidden="true" className="my-2 w-px shrink-0 bg-[var(--ts-rail-separator)]" />
      {/*
        R22-03: at 390px the strip scrolled its first tab under the edge beside
        the avatar ("ations" against the separator, reading as the avatar
        sitting on the label). Below `sm` the tabs are a little tighter, the
        theme switch lives in the avatar menu (as it does on the chart), and a
        tab that is still cut off fades out at the strip's edge instead of
        being sliced against the account cell.
      */}
      {/* R25 (review F7): on a phone the strip fades at whichever edge has more tabs past it, so a cut tab reads as "scroll". */}
      {/* R25 (re-review F8): the section name is pinned; only the tabs beside it scroll (and fade at either edge). */}
      <nav aria-label="This page" data-nav-strip="" className="flex min-w-0 flex-1 items-stretch px-1.5">
        {title && (
          // With a tab strip beside it the section title repeats what the
          // active tab already says, and on a phone it is what pushed that
          // tab off the edge — so below `sm` the tabs have the row to
          // themselves.
          /* R25 (review F7): on a phone the section stays named — small and muted, so the tabs keep the room; the strip fades and scrolls. */
          <span className={`flex shrink-0 items-center pl-1 pr-2 font-semibold sm:px-2 ${showTabs ? "text-[13px] text-ink-muted sm:text-[15px] sm:text-ink" : "text-[15px] text-ink"}`}>{title}</span>
        )}
        {showTabs && (
          <>
            <span aria-hidden="true" className="my-2 w-px shrink-0 bg-[var(--ts-rail-separator)]" />
            <div ref={stripRef} onScroll={measureStrip} data-nav-tabs=""
              style={fade ? { maskImage: fade, WebkitMaskImage: fade } : undefined}
              className="no-scrollbar flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto pl-0.5">
            {tabs.map((t) => {
              const active = isTabCurrent(t, path, search, tabs);
              /*
               * R25: a tab that is a `?tab=` view of the page already open
               * (Research → Optimize while on /research) switches the view in
               * place — the page keeps its forms — instead of navigating.
               */
              const [base, query] = t.href.split("?");
              const inPlace = base === path;
              return (
                <Link
                  key={t.href}
                  ref={active ? activeTab : undefined}
                  href={t.href}
                  onClick={inPlace ? (e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    const next = new URLSearchParams(window.location.search);
                    const want = new URLSearchParams(query ?? "").get("tab");
                    if (want) next.set("tab", want); else next.delete("tab");
                    pushSearch(next);
                  } : undefined}
                  aria-current={active ? "page" : undefined}
                  aria-pressed={active}
                  data-help={t.help}
                  className="tvc-control my-1 flex shrink-0 items-center whitespace-nowrap px-2.5 text-[14px] text-ink sm:px-3"
                >
                  {t.label}
                </Link>
              );
            })}
            </div>
          </>
        )}
      </nav>
      <div className="flex shrink-0 items-stretch pr-1">
        {/* R24c: the chart toolbar's icon cell (38×38, hairline stroke), not a 30px tray button. */}
        <ThemeToggle glyphSize={24} glyphStroke={1.2}
          className={TOOL_ICON_BUTTON} />
        <Link
          href={HELP_HREF}
          aria-label="Manual"
          data-tooltip="Manual"
          data-help={MANUAL_HELP}
          aria-current={path === HELP_HREF ? "page" : undefined}
          className={TOOL_ICON_BUTTON}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M9.4 9.2a2.7 2.7 0 015.2.9c0 1.8-2.6 2.2-2.6 3.9" />
            <path d="M12 17.2h.01" />
          </svg>
        </Link>
      </div>
    </header>
  );
}
