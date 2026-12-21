"use client";
/**
 * The chart's row 2, for every other page: a rail of destinations on the left
 * and the page in one black panel, on the grey ground, 4px apart — the same
 * geometry as the chart's left rail and chart column (see `Nav` for row 1).
 *
 * The chart, and the account screens, draw their own frame and get a plain
 * `main`.
 *
 * ── R24c: the rail IS the chart's drawing rail ──────────────────────────────
 *
 * The owner rejected the 184px text sidebar (a generic admin-site column) for
 * a frame that matches the chart workstation, as TradingView keeps one frame
 * across its workspace. So the rail is the chart's left rail: 52px, black,
 * 38px cells with the 34px selected chip, 28px glyphs at a hairline stroke,
 * the rail's hairline separator between the five destinations and the
 * operator/reference pages, and TradingView's measured 4px `--ts-line` seam
 * between the rail, the top bar and the page (TV: 0,0,0 panels, 34,34,34
 * seams). Each cell is named by `aria-label` and by the shared tooltip
 * (`ChromeTooltip`: the name at once, the explanation after a dwell or on
 * keyboard focus) — the UX-01 finding that names must be findable is met by
 * the tooltip and by the account menu, which lists every destination in words.
 *
 * ── When the account could not be read ─────────────────────────────────────
 *
 * The rail is the same for every account (OWNER17:LANE-D). An unreadable
 * session still cannot show the account's own things, so the panel says so at
 * its top, with a Retry; the read also retries by itself. The account's own
 * pages say it themselves (`AccountPage`), so the notice is not drawn twice
 * there.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { pageNameFor, pageReportsSession, primaryFor, PRIMARY_LINKS, SYSTEM_LINKS } from "@/lib/navigation";
import { pageTitle } from "@/lib/documentTitle";
import { refreshSession, useSession } from "@/lib/session";
import { GLYPHS } from "@/components/tv/ProductMenu";
import { BARE_ROUTES } from "@/components/Nav";
import { Button, ChromeTooltip, Notice } from "@/components/ui";

/** The rail's destinations: the five, then the operator and reference pages. */
const RAIL = [...PRIMARY_LINKS, ...SYSTEM_LINKS.filter((l) => l.href !== "/getting-started")];

export const SESSION_CHECK_NOTICE =
  "We could not confirm your account, so your own things may not show until we can. Trying again automatically.";

export function PageFrame({ children }: { children: ReactNode }) {
  const path = usePathname() ?? "";
  /*
   * R22-03: every page names itself in the browser tab (`Journal · Trading
   * Scene`). The chart is the exception: its active pane names the tab with
   * the instrument and price (`ChartPane`, `lib/documentTitle`).
   */
  const titledPath = useRef<string | null>(null);
  useEffect(() => {
    const previous = titledPath.current;
    titledPath.current = path;
    if (path === "/chart" || path.startsWith("/chart/")) {
      // Arriving from a page: drop that page's name until the active pane names the tab.
      // Only that exact leftover is replaced, so a pane's own title is never overwritten.
      if (previous !== null && document.title === pageTitle(pageNameFor(previous))) document.title = pageTitle(null);
      return;
    }
    document.title = pageTitle(pageNameFor(path));
  }, [path]);
  const main = (className: string, notice?: ReactNode) => (
    <main id="main" tabIndex={-1} className={className}>{notice}{children}</main>
  );
  if (BARE_ROUTES.has(path)) {
    // R22-03: the scroll container wears the page surface, so an overscroll
    // bounce past a short page shows the page, not the grey ground (a seam).
    return main("flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden bg-surface outline-none");
  }

  const current = primaryFor(path)?.href ?? path;
  return (
    /*
     * `bg-border`: the ground between the panels is TradingView's 4px seam
     * (`--ts-line`, #222 in dark), measured on its captures; the panels on it
     * are `surface` (#000). With the ground also black the rail, the bar and the
     * page ran into one undivided black sheet.
     */
    <div className="ts-app flex min-h-0 flex-1 gap-1 bg-border pt-1">
      {/* One live tooltip for every page; the chart mounts its own, and only one listens. */}
      <ChromeTooltip />
      <nav aria-label="Destinations" data-drawing-rail="true" data-page-rail=""
        className="hidden w-[52px] shrink-0 flex-col items-center bg-surface pt-[6px] md:flex">
        {RAIL.map((l, i) => {
          const active = current === l.href || path === l.href || path.startsWith(`${l.href}/`);
          return (
            <Fragment key={l.href}>
              {/* The rail's own block separator, between the five destinations and the operator pages. */}
              {i === PRIMARY_LINKS.length && (
                <span aria-hidden="true" className="my-[6px] h-px w-9 shrink-0 bg-[var(--ts-rail-separator)]" />
              )}
              <Link
                href={l.href}
                aria-label={l.label}
                data-tooltip={l.label}
                data-help={l.help}
                aria-current={active ? "page" : undefined}
                aria-pressed={active}
                className="tvc-control flex h-[38px] w-[52px] shrink-0 items-center justify-center text-ink"
              >
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {GLYPHS[l.href] ?? GLYPHS.fallback}
                </svg>
              </Link>
            </Fragment>
          );
        })}
      </nav>
      {/*
        UX-02: `relative` makes the panel the containing block of every
        absolutely-positioned element on the page that has no positioned
        ancestor — chiefly `sr-only` labels in wide tables. Without it they
        resolved against the viewport, escaped this panel's overflow clip, and
        the admin /research runs table (sr-only "Actions" at x≈1090) made the
        whole document scroll sideways on a 390px phone. Popovers are `fixed`
        and unaffected.
      */}
      {main("relative min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-surface outline-none",
        <SessionCheckNotice path={path} />)}
    </div>
  );
}

/** "We could not confirm your account. [Retry]" — at the top of the panel, never silently. */
function SessionCheckNotice({ path }: { path: string }) {
  const session = useSession();
  if (!session?.readFailed || pageReportsSession(path)) return null;
  return (
    <div className="px-4 pt-3">
      <Notice tone="warn" role="alert">
        <span className="mr-2">{SESSION_CHECK_NOTICE}</span>
        <Button onClick={() => void refreshSession()}>Retry</Button>
      </Notice>
    </div>
  );
}
