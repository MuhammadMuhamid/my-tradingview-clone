"use client";
/**
 * R25 News (OR-B). Headlines from the server's normalized news service —
 * relevance-filtered, deduplicated, newest first, in pages ("Load more") —
 * each a link to the publisher; nothing summarised, rewritten or rated.
 * Crypto: GDELT's open index (+ any publisher feed the owner enables).
 * U.S. stock: curated company headlines (when covered) next to the company's
 * own SEC filings feed, each filing linked to sec.gov. One read when opened;
 * the server caches. Text arrives as plain text and is rendered as text.
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import type { NewsAnalysis, NewsArticle, NewsArticles } from "@/lib/analysis/types";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { isCanonicalInstrumentId } from "@/lib/instrument";
import { failureReason } from "@/lib/errorCopy";
import { Button, Notice, Segmented } from "@/components/ui";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { SourceChip } from "@/components/analysis/analysisKit";
import { httpHref } from "@/lib/externalLink";

const ago = (iso: string | null, now = Date.now()) => {
  if (!iso) return "";
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  return m < 60 ? `${Math.max(1, m)} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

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

const RELEVANCE_WORDS: Record<NonNullable<NewsArticle["relevance"]>, string | null> = {
  headline: null, tagged: "publisher's tag", mentions: "named in the article",
};

/** One headline row: time (relative; exact UTC + its kind on hover), headline link, publisher. */
export function HeadlineRow({ n, now }: { n: NewsArticle; now: number }): ReactNode {
  const kind = n.timeKind === "published" ? "Published" : "First seen by GDELT";
  const rel = n.relevance ? RELEVANCE_WORDS[n.relevance] : null;
  return (
    <li className="flex items-baseline gap-x-3 py-2.5" data-relevance={n.relevance ?? "headline"}>
      {n.seen
        ? <time dateTime={n.seen} title={`${kind} ${utc(n.seen)}`} className="w-[64px] shrink-0 tabular text-[12px] leading-4 text-ink-faint">
            {ago(n.seen, now)}
            {/* R26 N3: a GDELT "first seen" time is not a publish time — said in the row, not only on hover (phones). */}
            {n.timeKind !== "published" && <span className="block text-[10.5px]" data-time-kind="first-seen">first seen</span>}
          </time>
        : <span className="w-[64px] shrink-0 text-[12px] text-ink-faint">—</span>}
      <span className="min-w-0 flex-1">
        <a href={httpHref(n.url)} target="_blank" rel="noopener noreferrer nofollow" className="text-[14px] font-medium leading-5 text-ink hover:underline max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center">{n.title}</a>
        <span className="mt-0.5 block text-[12px] text-ink-faint">{[n.domain, rel].filter(Boolean).join(" · ")}</span>
      </span>
    </li>
  );
}

/** A paged headline list for one listing: first page from the section load, later pages appended on "Load more". */
function Headlines({ id, first, view, onAll }: { id: string; first: NewsArticles; view?: "headlines"; onAll?: () => void }): ReactNode {
  const [more, setMore] = useState<NewsArticles[]>([]);
  const [busy, setBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const pages = [first, ...more];
  const last = pages[pages.length - 1]!;
  const seenIds = new Set<string>();
  const rows = pages.flatMap((p) => p.articles).filter((n) => { const k = n.id ?? n.url; if (seenIds.has(k)) return false; seenIds.add(k); return true; });
  const total = first.page?.total ?? rows.length;
  const publishers = new Set(rows.map((r) => r.domain).filter(Boolean)).size;
  const now = Date.now();
  const loadMore = useCallback(() => {
    const next = last.page?.nextOffset;
    if (next == null) return;
    abort.current?.abort();
    const c = new AbortController(); abort.current = c;
    setBusy(true); setMoreError(null);
    api.analysisNews(id, c.signal, { view, offset: next, limit: last.page?.limit, scope: first.scope === "all" ? "all" : undefined })
      .then((r) => { if (r.kind === "articles") setMore((m) => [...m, r]); })
      .catch((e: unknown) => { if (!c.signal.aborted) setMoreError(failureReason(e)); })
      .finally(() => { if (!c.signal.aborted) setBusy(false); });
  }, [id, view, last]);

  const stale = first.sources.filter((s) => s.stale && s.note);
  const failed = first.sources.filter((s) => s.error);
  const coverage = first.coverage ?? [];
  return (
    <div className="space-y-3" data-news="articles">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <p className="text-[13px] text-ink-muted">
          <b className="font-medium text-ink">{first.subject.entryName}</b>
          {total > 0 ? <> · {total} headline{total === 1 ? "" : "s"}{publishers > 0 && rows.length === total ? ` from ${publishers} publisher${publishers === 1 ? "" : "s"}` : ""} in the last 30 days, newest first — links to the publishers</> : " · headlines from the last 30 days"}
        </p>
        <SourceChip sources={first.sources} />
      </div>
      {stale.map((s) => <Notice key={s.id} tone="warn">{s.name}: {s.note}</Notice>)}
      {failed.length > 0 && rows.length > 0 && (
        <Notice tone="info">Not included right now: {failed.map((s) => `${s.name} (${s.error})`).join("; ")}. The list shows the other sources.</Notice>
      )}
      {rows.length === 0 ? <Notice tone="info">{first.notice ?? "No matching headlines in the last 30 days."}</Notice> : (
        <ul className="divide-y divide-border border-y border-border" data-news-list="">
          {rows.map((n) => <HeadlineRow key={n.id ?? n.url} n={n} now={now} />)}
        </ul>
      )}
      {moreError && <Notice tone="error">More headlines could not be loaded: {moreError}{" "}<button type="button" onClick={loadMore} className="underline">Try again</button></Notice>}
      {last.page?.nextOffset != null && (
        <div data-news-more=""><Button onClick={loadMore} disabled={busy}>{busy ? "Loading…" : `Load more (${rows.length} of ${total})`}</Button></div>
      )}
      {onAll && first.scope !== "all" && (first.mentions ?? 0) > 0 && (
        <p className="text-[12.5px] text-ink-muted">{first.mentions} more article{first.mentions === 1 ? "" : "s"} from crypto specialist outlets name {first.subject.entryName} in the text but not the headline.{" "}
          <button type="button" onClick={onAll} className="underline" data-news-all="">Include them</button></p>
      )}
      <p className="text-[11.5px] text-ink-faint">
        {coverage.length > 0 && <>Coverage: {coverage.map((c) => `${c.name} ${c.ok ? c.rows : "unavailable"}`).join(" · ")}. </>}
        Kept when the headline names the asset, the publisher tagged it, or a specialist outlet names it in the article; duplicates across sources are merged.
        Times are the publisher&apos;s where given, otherwise when GDELT first saw the article (hover for the exact time).
        Inclusion is not endorsement or verification. Headlines belong to their publishers. Not advice.
      </p>
    </div>
  );
}

/** Headlines for a listing: `initial` (the section's own first read) serves the default scope; "Include them" reads scope=all. */
function HeadlinesLoader({ id, view, initial }: { id: string; view?: "headlines"; initial?: NewsArticles }): ReactNode {
  const [all, setAll] = useState(false);
  const key = initial && !all ? null : `news|${id}|${view ?? ""}|${all ? "all" : "headline"}`;
  const [load, retry] = useSectionLoad(key, (signal) => api.analysisNews(id, signal, { view, scope: all ? "all" : undefined }));
  const onAll = () => setAll(true);
  if (initial && !all) return <Headlines key="headline" id={id} first={initial} view={view} onAll={onAll} />;
  if (load.status === "loading") return <p role="status" className="py-6 text-sm text-ink-muted">Loading headlines…</p>;
  if (load.status === "refused") return <Notice tone="info">{load.reason}</Notice>;
  if (load.status === "error") return <Notice tone="error">Headlines could not be loaded: {load.reason}{" "}<button type="button" onClick={retry} className="underline">Try again</button></Notice>;
  return load.value.kind === "articles" ? <Headlines key={all ? "all" : "headline"} id={id} first={load.value} view={view} onAll={onAll} /> : null;
}

type StockPart = "headlines" | "filings";

export function NewsView({ symbol }: { symbol: string }): ReactNode {
  const id = isCanonicalInstrumentId(symbol) ? symbol : analysisInstrumentId(symbol) ?? symbol;
  const [load, retry] = useSectionLoad(`news|${id}`, (signal) => api.analysisNews(id, signal));
  const [group, setGroup] = useState<Group>("key");
  const [part, setPart] = useState<StockPart>("headlines");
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
    const withHeadlines = a.headlines === true;
    const filingsView = (
      <div className="space-y-4" data-news="filings">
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
                  <a href={httpHref(f.url)} target="_blank" rel="noopener noreferrer" className="text-[14px] font-medium text-ink hover:underline max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center">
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
    if (!withHeadlines) return <div className="pb-6">{filingsView}</div>;
    return (
      <div className="space-y-4 pb-6">
        <Segmented label="News source" value={part} onChange={setPart}
          options={[{ value: "headlines", label: "Headlines" }, { value: "filings", label: "SEC filings" }]} />
        {part === "headlines" ? <HeadlinesLoader id={id} view="headlines" /> : filingsView}
      </div>
    );
  }
  return <div className="pb-6"><HeadlinesLoader id={id} initial={a} /></div>;
}
