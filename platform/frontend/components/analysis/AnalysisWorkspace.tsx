"use client";
/**
 * The instrument analysis workspace (R23 §4): one exact listing, the
 * sections its market type can have, and a way back to where it was opened.
 *
 * Only the OPEN section is mounted, so only it reads anything — an unopened
 * tab sends no request and runs no timer. Everything here is read-only:
 * nothing stages, arms or places an order, and nothing changes the chart's
 * saved layout or the account's preferences (the chosen tab lives in this
 * page's URL only).
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  canonicalDisplayParts, displayName, displayTicker, displayVenue, instrumentTypeLabel,
} from "@/lib/instrument";
import {
  SECTION_LABEL, SECTION_PURPOSE, analysisSections, forgetAnalysisOrigin, recordedOrigin, returnTarget,
  type AnalysisLink, type AnalysisSection,
} from "@/lib/analysis/workspace";
import { PageHeader, PageShell } from "@/components/ui";
import { TechnicalsView } from "@/components/technicals/TechnicalsView";
import { SeasonalityView } from "@/components/analysis/SeasonalityView";
import { AssetFactsView } from "@/components/analysis/AssetFactsView";
import { FilingsView } from "@/components/analysis/FilingsView";
import { DerivativesView } from "@/components/analysis/DerivativesView";

function SectionBody({ section, link }: { section: AnalysisSection; link: AnalysisLink }): ReactNode {
  switch (section) {
    case "technicals": return <TechnicalsView symbol={link.symbol} defaultTimeframe={link.timeframe} />;
    case "seasonality": return <SeasonalityView symbol={link.symbol} />;
    case "asset": return <AssetFactsView symbol={link.symbol} />;
    case "filings": return <FilingsView symbol={link.symbol} />;
    case "derivatives": return <DerivativesView symbol={link.symbol} />;
  }
}

export function AnalysisWorkspace({ link }: { link: AnalysisLink }): ReactNode {
  const router = useRouter();
  const sections = analysisSections(link.symbol);
  const [section, setSection] = useState<AnalysisSection>(
    link.section && sections.includes(link.section) ? link.section : sections[0]!);
  const back = returnTarget(link.from);
  const parts = canonicalDisplayParts(link.symbol);
  const venue = displayVenue(link.symbol);
  const type = parts ? instrumentTypeLabel(parts.type) : "SPOT";

  const choose = (next: AnalysisSection) => {
    setSection(next);
    const url = new URL(window.location.href);
    url.searchParams.set("section", next);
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
    <PageShell aria-label="Instrument analysis">
      <PageHeader
        leading={
          <Link href={origin ?? back.href} data-analysis-back
            onClick={(e) => { if (canGoBack) { e.preventDefault(); router.back(); } }}
            className="tvc-control flex h-8 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-[13px] text-ink"
            aria-label={`Back to ${back.label}`}>
            <span aria-hidden="true">←</span> {back.label}
          </Link>
        }
        title={<>{displayTicker(link.symbol)} <span className="font-normal text-ink-muted">· Analysis</span></>}
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>{displayName(link.symbol)}</span>
            {venue && <span className="text-ink-faint">· {venue}</span>}
            <span className="rounded border border-border px-1.5 text-[11px] font-semibold tracking-wide text-ink-muted">{type}</span>
            <span className="text-[12px] text-ink-faint">Read-only analysis — nothing here places or changes an order.</span>
          </span>
        }
        actions={link.from === "screener" ? (
          <Link href={`/chart?source=scanner&symbol=${encodeURIComponent(link.symbol)}`}
            className="tvc-control flex h-8 items-center rounded-md border border-border px-2.5 text-[13px] text-ink">
            Open chart
          </Link>
        ) : undefined}
      />
      <div>
        <div role="tablist" aria-label="Analysis sections" className="flex gap-0.5 overflow-x-auto border-b border-border">
          {sections.map((s) => (
            <button key={s} type="button" role="tab" id={`analysis-tab-${s}`}
              aria-selected={section === s} aria-controls={`analysis-panel-${s}`} aria-pressed={section === s}
              onClick={() => choose(s)}
              className="tvc-control flex h-[34px] items-center whitespace-nowrap px-3 text-[14px] text-ink">
              {SECTION_LABEL[s]}
            </button>
          ))}
        </div>
        <p data-section-purpose className="mt-2 text-sm text-ink-muted">{SECTION_PURPOSE[section]}</p>
      </div>
      <section role="tabpanel" id={`analysis-panel-${section}`} aria-labelledby={`analysis-tab-${section}`}
        className={section === "technicals" ? "max-w-[720px] rounded-md border border-border-strong bg-surface" : "rounded-md border border-border-strong bg-surface p-4"}>
        <SectionBody key={`${section}|${link.symbol}`} section={section} link={link} />
      </section>
    </PageShell>
  );
}
