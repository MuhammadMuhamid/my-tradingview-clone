"use client";
/**
 * The Research page's task tabs: Backtest · Optimize · Stress · Results · Computers.
 *
 * One name per task, used verbatim on tabs, buttons and links (Fable §7.3),
 * each with its one-sentence purpose. Drawn with the same `tvc-control` +
 * `aria-pressed` grammar as the header's section tabs, so it needs no new
 * shared primitive; local to Research.
 */
import { PAGE_TAB } from "@/components/ui";
import { pushSearch, replaceSearch, useLocationSearch } from "@/lib/locationSearch";

export const RESEARCH_TABS = ["backtest", "optimize", "stress", "results", "computers"] as const;
export type ResearchTab = (typeof RESEARCH_TABS)[number];

export const TAB_LABEL: Record<ResearchTab, string> = {
  backtest: "Backtest", optimize: "Optimize", stress: "Stress", results: "Results", computers: "Computers",
};

/** Fable §7.6, plainly. Shown under the tabs for the open one. */
export const TAB_PURPOSE: Record<ResearchTab, string> = {
  backtest: "Test one set of settings: replays it over past prices, including fees, to see what would have happened.",
  optimize: "Find better settings: tries many settings and ranks them. The top one is partly luck, because many were compared.",
  stress: "Test in the worst market periods: runs the settings on the market's worst stretches, chosen with hindsight. It shows fragility, not expected results.",
  results: "Everything you have run, wherever you started it: backtests, searches, stress analyses and research recipes, with their results.",
  // OWNER17:CMP-08: the account's own computers that run its research.
  computers: "The computers that run your research: connect one, see which are online and what they are doing, disconnect.",
};

export function isResearchTab(v: string | null | undefined): v is ResearchTab {
  return (RESEARCH_TABS as readonly string[]).includes(v ?? "");
}

/**
 * The open tab, kept in `?tab=` so a link or a reload lands on it.
 *
 * R25: the tabs themselves are the top bar's (`Nav`, `SECTION_TABS["/research"]`),
 * so the open tab FOLLOWS the address (`useLocationSearch`) instead of being
 * read once at mount: a bar tab rewrites `?tab=` in place and this re-reads it.
 */
export function useResearchTab(
  /** The tab with no `?tab=` (OWNER17:ACCT-A: every account has every tab). */
  fallback: ResearchTab = "backtest",
): [ResearchTab, (t: ResearchTab, opts?: { replace?: boolean }) => void] {
  const search = useLocationSearch();
  const asked = new URLSearchParams(search).get("tab");
  const tab: ResearchTab = isResearchTab(asked) ? asked : fallback;
  // A reader's switch is a history entry (Back returns to the previous task); a redirect the page makes itself replaces.
  const choose = (t: ResearchTab, opts?: { replace?: boolean }) => {
    const next = new URLSearchParams(window.location.search);
    if (t === fallback) next.delete("tab"); else next.set("tab", t);
    (opts?.replace ? replaceSearch : pushSearch)(next);
  };
  return [tab, choose];
}

/**
 * R24 F: the strip alone, for the page header's `tabs` slot (it sits on the
 * header's hairline). `ResearchTabs` keeps the strip-with-purpose shape.
 */
export function ResearchTabStrip({ value, onChange, className = "" }: {
  value: ResearchTab; onChange: (t: ResearchTab) => void; className?: string;
}) {
  return (
    <div role="tablist" aria-label="Research tasks" className={`flex flex-wrap gap-2 ${className}`}>
      {RESEARCH_TABS.map((t) => (
        <button key={t} type="button" role="tab" id={`research-tab-${t}`}
          aria-selected={value === t} aria-pressed={value === t} aria-controls={`research-panel-${t}`}
          onClick={() => onChange(t)}
          className={PAGE_TAB}>
          {TAB_LABEL[t]}
        </button>
      ))}
    </div>
  );
}

/** The open task's one-sentence purpose, under the header. */
export function ResearchTabPurpose({ value }: { value: ResearchTab }) {
  return <p data-tab-purpose className="text-[13px] text-ink-muted">{TAB_PURPOSE[value]}</p>;
}

export function ResearchTabs({ value, onChange }: { value: ResearchTab; onChange: (t: ResearchTab) => void }) {
  return (
    <div>
      <ResearchTabStrip value={value} onChange={onChange} className="border-b border-border" />
      <div className="mt-2"><ResearchTabPurpose value={value} /></div>
    </div>
  );
}
