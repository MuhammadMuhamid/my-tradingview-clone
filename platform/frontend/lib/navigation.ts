/**
 * Where things are in Trading Scene.
 *
 * ── Why this is data ────────────────────────────────────────────────────────
 *
 * The header used to list nine peers — Chart, Scanner, Alerts, Optimizers,
 * Backtests, Live trading, Journal, Operations, Shariah — as if a trader
 * visited each equally often. They do not. A day is spent on the chart and
 * the screener, with alerts and trading a click away; Operations is a
 * runbook, Shariah screening is a rare review, and optimizer results are a
 * research artefact. Putting them all on one row made the product read as a
 * dashboard of engineering pages rather than a workstation.
 *
 * Nothing was removed: every route still exists and is reachable. What
 * changed is altitude. Five primary destinations, each of which may carry a
 * secondary tab strip on its pages (`SectionTabs`), and a System menu for the
 * operator surfaces. The chart's phone drawer and the not-found page render
 * from the same lists, so a destination cannot be present in one and missing
 * from another.
 */

export interface NavLink {
  href: string;
  label: string;
  /**
   * One or two plain sentences: what the destination is for. Rendered as the
   * link's `data-help` (the explanation `ChromeTooltip` shows after a pointer
   * dwell, or at once on keyboard focus). Written from what the route does,
   * not from what its name suggests — re-read the page before changing one.
   */
  help?: string;
  /**
   * Older addresses that render this same place. `/optimizers` is kept for its
   * bookmarks (RES-01) but is the Research page's Results; a tab marked with
   * it is the current one there, instead of the strip naming a sixth place.
   */
  aliases?: readonly string[];
}

/**
 * The five destinations on the header row, in order.
 *
 * FC2-L2: the slug is the label, lowercased. `Screener` used to resolve to
 * `/scanner`, `Trading` to `/deployments` and `Research` to `/backtests` —
 * every link worked, but the URL bar, a bookmark and anything a user pasted
 * into a message named a different product than the one they had clicked. The
 * labels are the deliberate ones (see the note above about altitude), so the
 * paths moved to meet them; `next.config.mjs` redirects the old paths
 * permanently, so no link anyone already has is broken.
 */
export const PRIMARY_LINKS: readonly NavLink[] = [
  { href: "/chart", label: "Chart", help: "Your charting workspace: prices, indicators and drawings for the markets you pick." },
  { href: "/screener", label: "Screener", help: "Ranks Spot markets against a multi-timeframe checklist, to find something worth a closer look." },
  { href: "/trading", label: "Trading", help: "Strategies that watch one market and act on each closed bar, with the Journal, the Execution Bot and Packages." },
  { href: "/alerts", label: "Alerts", help: "Price and moving-average alerts that notify your devices when they trigger. An alert never places a trade." },
  { href: "/research", label: "Research", help: "Test a strategy on past prices before trusting it, and search for better settings." },
];

/** Operator and reference surfaces, under the System menu. */
export const SYSTEM_LINKS: readonly NavLink[] = [
  { href: "/operations", label: "Operations", help: "Whether market data, signals and the Execution Bot are working, and the switches that halt trading." },
  { href: "/shariah", label: "Shariah screening", help: "Which assets meet the Shariah screening policy, with the evidence for each decision. The administrator reviews and publishes the decisions." },
  { href: "/getting-started", label: "Manual", help: "How to do things in Trading Scene, and what its terms mean." },
];

/**
 * Secondary tabs within a primary destination. A page in one of these lists
 * shows the strip; the primary link is active for every page in its list.
 */
export const SECTION_TABS: Readonly<Record<string, readonly NavLink[]>> = {
  "/trading": [
    { href: "/trading", label: "Automations", help: "Strategies that watch one market and act on each closed bar. Paper simulates the fills; Live sends real orders." },
    { href: "/journal", label: "Journal", help: "Every order, signal and paper fill that happened, newest first, with the result where the record proves it." },
    { href: "/bot", label: "Execution Bot", help: "The Execution Bot, which places orders on the exchange: what it is doing, its limits, and how to halt it." },
    { href: "/packages", label: "Packages", help: "Bookkeeping for members in fixed-term cohorts: the money you record in and out. No trades are placed for members." },
  ],
  /*
   * UX-03: the same four names, in the same order, as the Research page's own
   * tabs (`components/research/ResearchTabs`). The header used to say "Quick
   * backtest · Stress analysis · Optimizer results" on /stress and on every
   * /research/<id>, beside a page that said "Backtest · Optimize · Stress ·
   * Results" — two vocabularies for one place, and no way to reach Optimize.
   */
  "/research": [
    { href: "/research", label: "Backtest", help: "Test one set of settings on past prices, including fees, and see every trade it took." },
    { href: "/research?tab=optimize", label: "Optimize", help: "Try many settings and rank them. The top one is partly luck, because many were compared." },
    { href: "/stress", label: "Stress", help: "Run a strategy through the market's worst periods, picked with hindsight. It shows fragility, not expected results." },
    { href: "/research?tab=results", label: "Results", aliases: ["/optimizers"],
      help: "Everything you have run: settings searches, backtests and the research recipes' rankings, each beside its check on data the search never saw." },
    // OWNER17:CMP-08: every account's own computers that run its research (not admin-only).
    { href: "/research?tab=computers", label: "Computers",
      help: "The computers that run your research: connect one, see which are online and what they are doing, disconnect." },
  ],
};

/**
 * Pages reached from the account menu rather than the rail or a tab strip.
 * They still need the header's page title: /portfolio drew an empty header
 * above "My packages", the only framed page with no name in the chrome.
 */
export const MENU_PAGE_TITLES: Readonly<Record<string, string>> = {
  "/portfolio": "My packages",
};

/** Every route the navigation offers, primary and secondary and system. */
export function allNavLinks(): NavLink[] {
  const seen = new Set<string>();
  const out: NavLink[] = [];
  for (const link of [...PRIMARY_LINKS, ...Object.values(SECTION_TABS).flat(), ...SYSTEM_LINKS]) {
    if (seen.has(link.href)) continue;
    seen.add(link.href);
    out.push(link);
  }
  return out;
}

/** `href` without its `?query`: the path a link lands on. */
const pathOf = (href: string): string => href.split("?")[0];
const under = (path: string, base: string): boolean => path === base || path.startsWith(`${base}/`);

/** The primary destination a path belongs to, or null (login, not-found). */
export function primaryFor(path: string): NavLink | null {
  for (const primary of PRIMARY_LINKS) {
    const tabs = SECTION_TABS[primary.href] ?? [];
    const hrefs = [primary.href, ...tabs.flatMap((t) => [pathOf(t.href), ...(t.aliases ?? [])])];
    if (hrefs.some((h) => under(path, h))) return primary;
  }
  return null;
}

/**
 * Whether a section tab is the page at `path` (a pathname, no query). A tab
 * that names a page's `?tab=` is never current from the pathname alone; the
 * strip is not drawn on that page anyway (see `PAGES_WITH_OWN_TABS`).
 */
export function isTabCurrent(tab: NavLink, path: string): boolean {
  if (tab.aliases?.some((a) => under(path, a))) return true;
  return !tab.href.includes("?") && under(path, tab.href);
}

/**
 * Pages that draw their own task tabs, so the header strip would repeat them.
 *
 * JOURNEYS-C: the administrator's /research showed "Quick backtest · Stress
 * analysis · Optimizer results" in the header above the page's own "Backtest ·
 * Optimize · Stress · Results": two strips naming the same places. The page's
 * tabs are the complete set, so on that page they are the only strip. /stress
 * and /optimizers have no tabs of their own and keep the header strip.
 *
 * UX-03: a single backtest (/research/<id>) showed the strip too, with
 * "Quick backtest" lit because `/research/<id>` starts with `/research/`. That
 * page is one result, not a task, and has its own "← Backtests" link; the
 * strip there was a second way back that named a different place.
 */
const PAGES_WITH_OWN_TABS: readonly string[] = ["/research"];

/** The tab strip a path should show, or null when its destination has none. */
export function sectionTabsFor(path: string): readonly NavLink[] | null {
  if (PAGES_WITH_OWN_TABS.some((p) => under(path, p))) return null;
  const primary = primaryFor(path);
  if (!primary) return null;
  return SECTION_TABS[primary.href] ?? null;
}

/**
 * Every destination the chart workspace's product menu offers, in order.
 *
 * FC2-H3 removed the horizontal product bar from `/chart`, so this menu is the
 * ONLY navigation on the product's primary surface — and `/chart` is also the
 * manifest's `start_url`, so for an installed app it is the first thing there
 * is. It therefore has to reach everything, not just the five primary
 * destinations: a secondary tab such as the Journal or the optimizer results
 * is one click away from a page, and would otherwise be two pages away from
 * the chart. `nested` marks a section tab so the menu can indent it under its
 * destination rather than listing nine peers.
 *
 * `allNavLinks()` and this must offer the same set. `tests/renderedUx` asserts
 * exactly that, which is what stops a destination being added to one list and
 * silently missing from the workspace.
 */
export function productMenuLinks(): { link: NavLink; nested: boolean }[] {
  const out: { link: NavLink; nested: boolean }[] = [];
  for (const primary of PRIMARY_LINKS) {
    out.push({ link: primary, nested: false });
    for (const tab of SECTION_TABS[primary.href] ?? []) {
      if (tab.href === primary.href) continue;
      out.push({ link: tab, nested: true });
    }
  }
  return out;
}

export function isSystemPath(path: string): boolean {
  return SYSTEM_LINKS.some((l) => path === l.href || path.startsWith(`${l.href}/`));
}

/** The product's one name. Strategy names belong beside strategies. */
export const PRODUCT_NAME = "Trading Scene";

/**
 * Destinations that act on the platform owner's exchange account, bots or
 * research jobs. The backend refuses them to ordinary accounts
 * (`backend/src/security/requestUser`); the navigation does not offer them,
 * so a user is never shown a page made only of "administrator only" errors.
 */
export const ADMIN_ONLY_HREFS: ReadonlySet<string> = new Set([
  // OWNER17:ACCT-C: /trading, /journal, /bot and /operations (a personal view) are every account's own.
  "/packages", "/stress", "/optimizers",
  // A Standard account's /research IS its Optimize view with its own searches
  // listed under it; these two rows would be second and third links to it.
  "/research?tab=optimize", "/research?tab=results",
]);
/*
 * `/research` is NOT in that set (JOURNEYS-A). RES-01 gave an ordinary account
 * Research → Optimize (its own settings searches), but the rail still hid the
 * destination, so the page could only be reached by typing its address. Its
 * other section tabs (Optimize, Stress, Results) stay the administrator's.
 */

export const isAdminOnlyPath = (path: string): boolean =>
  [...ADMIN_ONLY_HREFS].some((h) => path === h || path.startsWith(`${h}/`));

/**
 * OWNER17 ACCT-C: every account's own pages that wait for and report the
 * session themselves (`AccountPage`, and Operations' personal view).
 */
const ACCOUNT_PAGE_HREFS: readonly string[] = ["/trading", "/journal", "/bot", "/operations"];

/** Whether the page at `path` reports an unreadable session itself (so the frame does not say it twice). */
export const pageReportsSession = (path: string): boolean =>
  isAdminOnlyPath(path) || ACCOUNT_PAGE_HREFS.some((h) => path === h || path.startsWith(`${h}/`));

/** A link list as this account may use it. */
export function linksFor<T extends { href: string }>(links: readonly T[], isAdmin: boolean): T[] {
  return isAdmin ? [...links] : links.filter((l) => !ADMIN_ONLY_HREFS.has(l.href));
}
