"use client";
/**
 * The Research page's task tabs: Backtest · Optimize · Stress · Results · Computers.
 *
 * One name per task, used verbatim on tabs, buttons and links (Fable §7.3),
 * each with its one-sentence purpose. Drawn with the same `tvc-control` +
 * `aria-pressed` grammar as the header's section tabs, so it needs no new
 * shared primitive; local to Research.
 */
import { useEffect, useState } from "react";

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
 * The open tab, kept in `?tab=` so a link or a reload lands on it. Read from
 * `window.location` after mount (as the page already does for `?from=`), so no
 * Suspense boundary is needed for one optional value.
 */
export function useResearchTab(
  /** RESFIN-01: the tab with no `?tab=`, and the tabs this account has. */
  fallback: ResearchTab = "backtest", offered: readonly ResearchTab[] = RESEARCH_TABS,
): [ResearchTab, (t: ResearchTab) => void] {
  const [tab, setTab] = useState<ResearchTab>(fallback);
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    if (isResearchTab(t) && offered.includes(t)) setTab(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const choose = (t: ResearchTab) => {
    setTab(t);
    const url = new URL(window.location.href);
    if (t === fallback) url.searchParams.delete("tab"); else url.searchParams.set("tab", t);
    window.history.replaceState(window.history.state, "", url.toString());
  };
  return [tab, choose];
}

export function ResearchTabs({ value, onChange, tabs = RESEARCH_TABS }: {
  value: ResearchTab; onChange: (t: ResearchTab) => void;
  /** RESFIN-01 / OWNER17:CMP-07/08: a standard account has Backtest, Optimize, Results and Computers. */
  tabs?: readonly ResearchTab[];
}) {
  return (
    <div>
      <div role="tablist" aria-label="Research tasks" className="flex flex-wrap gap-0.5 border-b border-border">
        {tabs.map((t) => (
          <button key={t} type="button" role="tab" id={`research-tab-${t}`}
            aria-selected={value === t} aria-pressed={value === t} aria-controls={`research-panel-${t}`}
            onClick={() => onChange(t)}
            className="tvc-control flex h-[34px] items-center whitespace-nowrap px-3 text-[14px] text-ink">
            {TAB_LABEL[t]}
          </button>
        ))}
      </div>
      <p data-tab-purpose className="mt-2 text-sm text-ink-muted">{TAB_PURPOSE[value]}</p>
    </div>
  );
}
