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
import { Notice } from "@/components/ui";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { Pills, ViewFooter } from "@/components/analysis/analysisKit";
import { httpHref } from "@/lib/externalLink";

const ago = (iso: string | null, now = Date.now()) => {
  if (!iso) return "";
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  const n = (v: number, unit: string) => `${v} ${unit}${v === 1 ? "" : "s"} ago`;
  return m < 60 ? n(Math.max(1, m), "minute") : m < 48 * 60 ? n(Math.round(m / 60), "hour") : n(Math.round(m / 1440), "day");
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

/**
 * One headline row, as the reference's news list sets it: a small provider line ("cointelegraph.com · 2 hours ago")
 * over the 16px medium headline (a link to the publisher); the exact UTC time and its kind on hover.
 */
export function HeadlineRow({ n, now }: { n: NewsArticle; now: number }): ReactNode {
  const kind = n.timeKind === "published" ? "Published" : "First seen by GDELT";
  const rel = n.relevance ? RELEVANCE_WORDS[n.relevance] : null;
  return (
    <li className="py-[18px]" data-relevance={n.relevance ?? "headline"}>
      <p className="text-[14px] leading-5 text-ink-faint" data-news-meta="">
        {n.domain}{n.domain && " · "}
        {n.seen
          ? <time dateTime={n.seen} title={`${kind} ${utc(n.seen)}`} className="tabular">
              {ago(n.seen, now)}
              {/* R26 N3: a GDELT "first seen" time is not a publish time — said in the row, not only on hover (phones). */}
              {n.timeKind !== "published" && <> (<span data-time-kind="first-seen">first seen</span>)</>}
            </time>
          : "time not given"}
        {rel && ` · ${rel}`}
      </p>
      <a href={httpHref(n.url)} target="_blank" rel="noopener noreferrer nofollow"
        className="mt-1.5 block text-[16px] font-medium leading-6 text-ink-muted hover:text-ink hover:underline max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center">{n.title}</a>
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
    <div data-news="articles">
      <p className="text-[16px] leading-6 text-ink-muted" data-news-summary="">
        {total > 0 ? <>{total} headline{total === 1 ? "" : "s"} about {first.subject.entryName}{publishers > 0 && rows.length === total ? ` from ${publishers} publisher${publishers === 1 ? "" : "s"}` : ""} in the last 30 days, newest first</> : <>Headlines about {first.subject.entryName} from the last 30 days</>}
      </p>
      <div className="mt-3 space-y-2 empty:hidden">
        {/* A stale copy is said quietly here (and in full in the sources at the end), not as a banner over the list. */}
        {stale.map((s) => <p key={s.id} className="text-[14px] text-ink-faint" data-news-stale="">{s.name}: {s.note}</p>)}
        {failed.length > 0 && rows.length > 0 && (
          <Notice tone="info">Not included right now: {failed.map((s) => `${s.name} (${s.error})`).join("; ")}. The list shows the other sources.</Notice>
        )}
      </div>
      {rows.length === 0 ? <div className="mt-4"><Notice tone="info">{first.notice ?? "No matching headlines in the last 30 days."}</Notice></div> : (
        <ul className="mt-3 divide-y divide-border border-b border-border" data-news-list="">
          {rows.map((n) => <HeadlineRow key={n.id ?? n.url} n={n} now={now} />)}
        </ul>
      )}
      {moreError && <div className="mt-4"><Notice tone="error">More headlines could not be loaded: {moreError}{" "}<button type="button" onClick={loadMore} className="underline">Try again</button></Notice></div>}
      {last.page?.nextOffset != null && (
        <div className="mt-6" data-news-more="">
          <button type="button" onClick={loadMore} disabled={busy} className="ts-analysis-pill disabled:opacity-60">
            {busy ? "Loading…" : `Load more (${rows.length} of ${total})`}
          </button>
        </div>
      )}
      {onAll && first.scope !== "all" && (first.mentions ?? 0) > 0 && (
        <p className="mt-4 text-[14px] text-ink-faint">{first.mentions} more article{first.mentions === 1 ? "" : "s"} from crypto specialist outlets name {first.subject.entryName} in the text but not the headline.{" "}
          <button type="button" onClick={onAll} className="text-ink-muted underline underline-offset-2 hover:text-ink" data-news-all="">Include them</button></p>
      )}
      <ViewFooter sources={first.sources} what={first.subject.entryName}>
        <p data-news-coverage="">
          {coverage.length > 0 && <>Coverage: {coverage.map((c) => `${c.name} ${c.ok ? c.rows : "unavailable"}`).join(" · ")}. </>}
          Kept when the headline names the asset, the publisher tagged it, or a specialist outlet names it in the article; duplicates across sources are merged.
          Times are the publisher&apos;s where given, otherwise when GDELT first saw the article (hover for the exact time).
          Inclusion is not endorsement or verification. Headlines belong to their publishers. Not advice.
        </p>
      </ViewFooter>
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
  if (load.status === "loading") return <p role="status" className="py-6 text-[16px] text-ink-muted">Loading headlines…</p>;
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

  if (load.status === "loading") return <p role="status" className="py-8 text-[16px] text-ink-muted">Loading news…</p>;
  if (load.status === "refused") return <Notice tone="info">{load.reason}</Notice>;
  if (load.status === "error") {
    return <Notice tone="error">News could not be loaded: {load.reason}{" "}
      <button type="button" onClick={retry} className="underline">Try again</button></Notice>;
  }
  const a: NewsAnalysis = load.value;
  if (a.kind === "filings") {
    const withHeadlines = a.headlines === true;
    const filingsView = (
      <div data-news="filings">
        <p className="text-[16px] leading-6 text-ink-muted">{a.name} — the company&apos;s own filings with the SEC, newest first</p>
        <div className="mt-4"><Pills label="Filing type" value={group} onChange={setGroup}
          options={[{ value: "key", label: "Company filings" }, { value: "insiders", label: "Insiders & holders" }, { value: "all", label: "All" }]} /></div>
        {shown.length === 0 ? <p className="mt-4 text-[16px] text-ink-muted">No filings of this type among the {filings?.length ?? 0} most recent.</p> : (
          <ul className="mt-3 divide-y divide-border border-b border-border" data-news-list="">
            {shown.map((f) => (
              <li key={f.url + f.filed} className="py-[18px]">
                <p className="text-[14px] leading-5 text-ink-faint">
                  sec.gov · Form {f.form} · filed <span className="tabular">{f.filed}</span>
                  {f.items && <> · items {f.items}</>}
                  {f.reportDate && <> · period {f.reportDate}</>}
                </p>
                <a href={httpHref(f.url)} target="_blank" rel="noopener noreferrer"
                  className="mt-1.5 block text-[16px] font-medium leading-6 text-ink-muted hover:text-ink hover:underline max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center">
                  {FORM_WORDS[f.form] ?? f.description ?? f.form}
                </a>
              </li>
            ))}
          </ul>
        )}
        <ViewFooter what={a.name} sources={[{ id: "sec", name: "SEC EDGAR", url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${a.cik}`,
          attribution: "Source: SEC EDGAR filings", licence: "U.S. public-domain filings", fetchedAt: a.fetchedAt, stale: a.stale, note: null, error: null }]} />
      </div>
    );
    if (!withHeadlines) return <div className="pb-6">{filingsView}</div>;
    return (
      <div className="space-y-6 pb-6">
        <Pills label="News source" value={part} onChange={setPart}
          options={[{ value: "headlines", label: "Headlines" }, { value: "filings", label: "SEC filings" }]} />
        {part === "headlines" ? <HeadlinesLoader id={id} view="headlines" /> : filingsView}
      </div>
    );
  }
  return <div className="pb-6"><HeadlinesLoader id={id} initial={a} /></div>;
}
