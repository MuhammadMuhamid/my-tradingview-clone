"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { allNavLinks, isTabCurrent, MENU_PAGE_TITLES, primaryFor, sectionTabsFor, SYSTEM_LINKS } from "@/lib/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ProductMenu } from "@/components/tv/ProductMenu";
import { TOOL_ICON_BUTTON } from "@/components/tv/toolbarChrome";
import { replaceSearch, useLocationSearch } from "@/lib/locationSearch";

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
      <nav aria-label="This page" data-nav-strip=""
        className="no-scrollbar flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto px-1.5">
        {title && (
          // With a tab strip beside it the section title repeats what the
          // active tab already says, and on a phone it is what pushed that
          // tab off the edge — so below `sm` the tabs have the row to
          // themselves.
          <span className={`${showTabs ? "hidden sm:flex" : "flex"} shrink-0 items-center px-2 text-[15px] font-semibold text-ink`}>{title}</span>
        )}
        {showTabs && (
          <>
            <span aria-hidden="true" className="my-2 hidden w-px shrink-0 bg-[var(--ts-rail-separator)] sm:block" />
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
                    replaceSearch(next);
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
          </>
        )}
      </nav>
      <div className="flex shrink-0 items-stretch pr-1">
        {/* R24c: the chart toolbar's icon cell (38×38, hairline stroke), not a 30px tray button. */}
        <ThemeToggle glyphSize={24} glyphStroke={1.2}
          className={`${TOOL_ICON_BUTTON} hidden sm:flex`} />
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
