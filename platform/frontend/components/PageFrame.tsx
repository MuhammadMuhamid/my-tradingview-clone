"use client";
/**
 * The chart's row 2, for every other page: a rail of destinations on the left
 * and the page in one black panel, on the grey ground, 4px apart — the same
 * geometry as the chart's left rail and chart column (see `Nav` for row 1).
 *
 * The chart, and the account screens, draw their own frame and get a plain
 * `main`.
 *
 * ── The rail says what its icons are, when there is room (UX-01) ───────────
 *
 * `7554a53` replaced the labelled header with a 52px rail of icons whose only
 * names were native `title`s, and "it used to be easier to find things" was
 * the result (Fable H-03). At 1280px and wider the rail now draws each
 * destination's NAME beside its icon; below that it stays the 52px icon
 * column, each cell named by `aria-label` and by the shared tooltip. The reader
 * can collapse it to icons at any width with the button at its foot, and that
 * choice is remembered in this browser (browser storage is per account — see
 * `lib/session` — so it is effectively that account's choice).
 *
 * The width decision is a media query read in script rather than a Tailwind
 * breakpoint because it decides more than paint: with the label drawn, the
 * link's text is its name, and the name-only tooltip has nothing to add.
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
import { useEffect, useRef, useState, type ReactNode } from "react";
import { pageNameFor, pageReportsSession, primaryFor, PRIMARY_LINKS, SYSTEM_LINKS } from "@/lib/navigation";
import { pageTitle } from "@/lib/documentTitle";
import { refreshSession, useSession } from "@/lib/session";
import { recall, remember } from "@/lib/browserStorage";
import { GLYPHS } from "@/components/tv/ProductMenu";
import { BARE_ROUTES } from "@/components/Nav";
import { Button, ChromeTooltip, Notice } from "@/components/ui";

/** The rail's destinations: the five, then the operator and reference pages. */
const RAIL = [...PRIMARY_LINKS, ...SYSTEM_LINKS.filter((l) => l.href !== "/getting-started")];

/** At and above this width the rail names its destinations. */
export const RAIL_LABELS_QUERY = "(min-width: 1280px)";
/** `"icons"` once the reader has collapsed the rail; absent otherwise. */
export const RAIL_PREFERENCE_KEY = "ts.rail.labels.v1";

export const SESSION_CHECK_NOTICE =
  "We could not confirm your account, so your own things may not show until we can. Trying again automatically.";

function useWideViewport(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia?.(RAIL_LABELS_QUERY);
    if (!mq) return;
    const read = (): void => setWide(mq.matches);
    read();
    mq.addEventListener?.("change", read);
    return () => mq.removeEventListener?.("change", read);
  }, []);
  return wide;
}

function useRailCollapsed(): [boolean, (next: boolean) => void] {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => { setCollapsed(recall(RAIL_PREFERENCE_KEY) === "icons"); }, []);
  const set = (next: boolean): void => {
    setCollapsed(next);
    remember(RAIL_PREFERENCE_KEY, next ? "icons" : "labels");
  };
  return [collapsed, set];
}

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
  const wide = useWideViewport();
  const [collapsed, setCollapsed] = useRailCollapsed();
  const main = (className: string, notice?: ReactNode) => (
    <main id="main" tabIndex={-1} className={className}>{notice}{children}</main>
  );
  if (BARE_ROUTES.has(path)) {
    // R22-03: the scroll container wears the page surface, so an overscroll
    // bounce past a short page shows the page, not the grey ground (a seam).
    return main("flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden bg-surface outline-none");
  }

  const labelled = wide && !collapsed;
  const current = primaryFor(path)?.href ?? path;
  return (
    <div className="ts-app flex min-h-0 flex-1 gap-1 bg-bg pt-1">
      {/* One live tooltip for every page; the chart mounts its own, and only one listens. */}
      <ChromeTooltip />
      <nav aria-label="Destinations" data-rail-labels={labelled ? "on" : "off"}
        className={`hidden shrink-0 flex-col gap-0.5 bg-surface py-1 md:flex ${
          labelled ? "w-[184px] items-stretch px-1" : "w-[52px] items-center"}`}>
        {RAIL.map((l) => {
          const active = current === l.href || path === l.href || path.startsWith(`${l.href}/`);
          return (
            <Link
              key={l.href}
              href={l.href}
              aria-label={labelled ? undefined : l.label}
              data-tooltip={labelled ? undefined : l.label}
              data-help={l.help}
              aria-current={active ? "page" : undefined}
              aria-pressed={active}
              className={labelled
                ? "tvc-control flex h-[38px] items-center gap-2.5 px-2.5 text-[14px] text-ink"
                : "tvc-control flex h-[46px] w-[45px] items-center justify-center text-ink"}
            >
              <svg width={labelled ? 20 : 24} height={labelled ? 20 : 24} viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
                aria-hidden="true" className="shrink-0">
                {GLYPHS[l.href] ?? GLYPHS.fallback}
              </svg>
              {labelled && <span className="min-w-0 truncate">{l.label}</span>}
            </Link>
          );
        })}
        {wide && (
          <button
            type="button"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? "Show page names" : "Hide page names"}
            data-tooltip={collapsed ? "Show page names" : "Hide page names"}
            data-help="Shows or hides the names beside these icons. Your choice is remembered in this browser."
            className={`tvc-control mt-auto flex h-[38px] items-center text-ink-faint ${
              labelled ? "justify-end px-2.5" : "w-[45px] justify-center"}`}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {collapsed ? <path d="M6 3.5L10.5 8 6 12.5" /> : <path d="M10 3.5L5.5 8 10 12.5" />}
            </svg>
          </button>
        )}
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
