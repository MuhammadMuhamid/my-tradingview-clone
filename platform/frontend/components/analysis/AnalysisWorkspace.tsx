"use client";
/**
 * The /analysis page (R23 §4 → R25): the SAME instrument-analysis workspace
 * the chart shows in place (`InstrumentAnalysisShell`), opened from the
 * Screener, the watchlist or a link, with a way back to where it came from.
 *
 * Only the OPEN view is mounted, so only it reads anything. Everything here
 * is read-only: nothing stages, arms or places an order, and nothing changes
 * the chart's saved layout or the account's preferences (the chosen view
 * lives in this page's URL only).
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  forgetAnalysisOrigin, instrumentView, offeredViews, recordedOrigin, returnTarget, viewForSection,
  type AnalysisLink,
} from "@/lib/analysis/workspace";
import { displayTicker } from "@/lib/instrument";
import { InstrumentAnalysisShell, type AnalysisViewId } from "@/components/analysis/InstrumentViewHost";

/**
 * The view a link opens: the section it names — when this listing does not have it, that view still opens and says
 * so with its reason (R26 review: a link must never silently show a different view); with no section, Technicals.
 */
export function initialAnalysisView(link: AnalysisLink): AnalysisViewId {
  const wanted = link.section ? viewForSection(link.section) : null;
  if (wanted && wanted !== "chart") return wanted;
  return offeredViews(link.symbol).find((v) => v.id === "technicals") ? "technicals" : "seasonality";
}

export function AnalysisWorkspace({ link }: { link: AnalysisLink }): ReactNode {
  const router = useRouter();
  const [view, setView] = useState<AnalysisViewId>(() => initialAnalysisView(link));
  const back = returnTarget(link.from);

  const choose = (next: AnalysisViewId) => {
    setView(next);
    const section = instrumentView(link.symbol, next).section;
    const url = new URL(window.location.href);
    if (section) url.searchParams.set("section", section);
    window.history.replaceState(window.history.state, "", url.toString());
  };

  /*
   * Back returns to the page that opened this one with its own state: the
   * browser's own back when an entry link in this tab recorded that page as
   * it navigated here (the chart restores its saved workspace, the Screener
   * its saved view and scroll), else a plain link to the recorded page or the
   * origin's page.
   */
  const [origin, setOrigin] = useState<string | null>(null);
  // Read once and consumed: a later hand-opened analysis URL never reuses an old record.
  useEffect(() => { setOrigin(recordedOrigin(link.from)); forgetAnalysisOrigin(); }, [link.from]);
  const canGoBack = origin !== null && window.history.length > 1;

  return (
    <div className="ts-app flex h-full min-h-[calc(100vh-48px)] flex-col" aria-label="Instrument analysis" role="region">
      <h1 className="sr-only">{displayTicker(link.symbol)} analysis</h1>
      <InstrumentAnalysisShell
        symbol={link.symbol}
        view={view}
        onView={choose}
        timeframe={link.timeframe}
        back={{
          label: back.label,
          href: origin ?? back.href,
          onBack: (e) => { if (canGoBack && e) { e.preventDefault(); router.back(); } },
        }}
        actions={link.from === "screener" ? (
          <Link href={`/chart?source=scanner&symbol=${encodeURIComponent(link.symbol)}`}
            className="tvc-control flex h-8 items-center rounded-md border border-border-strong px-2.5 text-[13px] text-ink">
            Open chart
          </Link>
        ) : undefined}
      />
    </div>
  );
}
