"use client";
/**
 * R25 News. For a verified crypto asset: the latest English-language
 * articles GDELT has indexed for it (last 7 days) — headline, publisher,
 * time first seen — each a link to the publisher; nothing summarised,
 * rewritten or rated. For a U.S. stock: the company's own SEC filings feed
 * (8-K events, quarterly/annual reports, insider forms), each linked to the
 * document on sec.gov. One read when opened; the server caches.
 */
import { useMemo, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import type { NewsAnalysis } from "@/lib/analysis/types";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { isCanonicalInstrumentId } from "@/lib/instrument";
import { Notice, Segmented } from "@/components/ui";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { SourceChip } from "@/components/analysis/analysisKit";

const ago = (iso: string | null, now = Date.now()) => {
  if (!iso) return "";
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  return m < 60 ? `${Math.max(1, m)} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** SEC form → plain words (the common ones; anything else shows its form code and SEC's description). */
const FORM_WORDS: Record<string, string> = {
  "8-K": "Current report (material event)", "10-Q": "Quarterly report", "10-K": "Annual report", "DEF 14A": "Proxy statement",
  "4": "Insider transaction (Form 4)", "3": "Initial insider holdings (Form 3)", "SC 13G": "Large-holder report (13G)", "SC 13G/A": "Large-holder report amendment",
  "S-8": "Employee share plan registration", "144": "Proposed sale of restricted shares", "11-K": "Employee plan annual report",
  "8-K/A": "Current report amendment", "10-Q/A": "Quarterly report amendment", "10-K/A": "Annual report amendment",
  "424B2": "Prospectus supplement (securities offering)", "FWP": "Free-writing prospectus (offering terms)",
  "25-NSE": "Exchange notice: a listed security class removed (often a note or bond series, not the shares)",
  "SCHEDULE 13G": "Large-holder report (13G)", "SCHEDULE 13G/A": "Large-holder report amendment (13G/A)",
  "SCHEDULE 13D": "Large-holder report (13D)", "SCHEDULE 13D/A": "Large-holder report amendment (13D/A)", "S-3ASR": "Shelf registration", "SD": "Specialized disclosure (conflict minerals)",
  "DEFA14A": "Additional proxy material", "PX14A6G": "Shareholder proposal notice", "ARS": "Annual report to shareholders",
};

type Group = "key" | "insiders" | "all";
/** Insider and large-holder forms (3/4/5, 144, 13D/G) vs the company's own reports, events and statements. */
const isInsider = (form: string) => /^(3|4|5|144|SC 13[DG]|SCHEDULE 13[DG])(\/A)?$/.test(form);

export function NewsView({ symbol }: { symbol: string }): ReactNode {
  const id = isCanonicalInstrumentId(symbol) ? symbol : analysisInstrumentId(symbol) ?? symbol;
  const [load, retry] = useSectionLoad(`news|${id}`, (signal) => api.analysisNews(id, signal));
  const [group, setGroup] = useState<Group>("key");
  const filings = load.status === "ready" && load.value.kind === "filings" ? load.value.filings : null;
  const shown = useMemo(() => filings?.filter((f) => group === "all" || (group === "insiders") === isInsider(f.form)) ?? [], [filings, group]);

  if (load.status === "loading") return <p role="status" className="py-8 text-sm text-ink-muted">Loading news…</p>;
  if (load.status === "refused") return <Notice tone="info">{load.reason}</Notice>;
  if (load.status === "error") {
    return <Notice tone="error">News could not be loaded: {load.reason}{" "}
      <button type="button" onClick={retry} className="underline">Try again</button></Notice>;
  }
  const a: NewsAnalysis = load.value;
  if (a.kind === "filings") {
    return (
      <div className="space-y-4 pb-6" data-news="filings">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
          <p className="text-[13px] text-ink-muted"><b className="font-medium text-ink">{a.name}</b> · the company&apos;s own filings with the SEC, newest first</p>
          <SourceChip sources={[{ id: "sec", name: "SEC EDGAR", url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${a.cik}`,
            attribution: "Source: SEC EDGAR filings", licence: "U.S. public-domain filings", fetchedAt: a.fetchedAt, stale: a.stale, note: null, error: null }]} />
        </div>
        <Segmented label="Filing type" value={group} onChange={setGroup}
          options={[{ value: "key", label: "Company filings" }, { value: "insiders", label: "Insiders & holders" }, { value: "all", label: "All" }]} />
        {shown.length === 0 ? <p className="text-[13px] text-ink-muted">No filings of this type among the {filings?.length ?? 0} most recent.</p> : (
          <ul className="divide-y divide-border border-y border-border" data-news-list="">
            {shown.map((f) => (
              <li key={f.url + f.filed} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 py-2.5">
                <span className="w-[92px] shrink-0 tabular text-[12px] text-ink-faint">{f.filed}</span>
                <span className="min-w-0 flex-1">
                  <a href={f.url} target="_blank" rel="noopener noreferrer" className="text-[14px] font-medium text-ink hover:underline">
                    {FORM_WORDS[f.form] ?? f.description ?? f.form}
                  </a>
                  <span className="ml-2 whitespace-nowrap rounded border border-border px-1 text-[11px] text-ink-muted">{f.form}</span>
                  {f.items && <span className="ml-2 text-[12px] text-ink-faint">items {f.items}</span>}
                  {f.reportDate && <span className="ml-2 text-[12px] text-ink-faint">period {f.reportDate}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-4 pb-6" data-news="articles">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <p className="text-[13px] text-ink-muted"><b className="font-medium text-ink">{a.subject.entryName}</b> · English-language articles from the last 7 days whose headline names the asset, newest first — links to the publishers</p>
        <SourceChip sources={a.sources} />
      </div>
      {a.articles.length === 0 ? <Notice tone="info">{a.notice ?? "GDELT indexed no matching articles in the last 7 days."}</Notice> : (
        <ul className="divide-y divide-border border-y border-border" data-news-list="">
          {a.articles.map((n) => (
            <li key={n.url} className="py-2.5">
              <a href={n.url} target="_blank" rel="noopener noreferrer nofollow" className="text-[14px] font-medium leading-5 text-ink hover:underline">{n.title}</a>
              <div className="mt-0.5 text-[12px] text-ink-faint">{[n.domain, n.country, ago(n.seen)].filter(Boolean).join(" · ")}</div>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[11.5px] text-ink-faint">Found through GDELT&apos;s open index (query “{a.subject.query}”, headline must name the asset); inclusion is not endorsement or verification. Headlines belong to their publishers. Not advice.</p>
    </div>
  );
}
