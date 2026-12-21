/**
 * R25 second investigation (ADDENDUM2 §2): News and Social from sources
 * whose terms permit this use, for a VERIFIED crypto asset.
 *
 * ── News: GDELT DOC 2.0 API (api.gdeltproject.org/api/v2/doc/doc) ─────────────
 * GDELT's data is "100% free and open for any use, commercial or
 * non-commercial, with citation". It returns article metadata (title, URL,
 * publisher domain, time first seen) — headlines are shown as links to the
 * publisher, never summarised or rewritten. GDELT asks for at most one
 * request every 5 s and answers 429 beyond that (observed often from this
 * machine): requests are spaced ≥ 6 s across the whole server, articles are
 * cached 1 h, and a failed refresh serves the last list (≤ 24 h) marked
 * stale. GDELT's coverage timelines answered empty for 12-month spans and
 * 429 for 3-month spans during the audit, so no timeline is drawn.
 * R25 OR-B: the query, relevance, dedupe, publisher feeds and pages are the
 * normalized news service in newsService.ts (see its header for the diagnosis).
 *
 * ── Social: Wikimedia pageviews (wikimedia.org/api/rest_v1/metrics/pageviews)
 * Daily views of the asset's English Wikipedia article (agent=user, i.e.
 * bots excluded) since July 2015 — public ATTENTION, not social-media
 * activity or sentiment, and labelled so. Pageview data is published by the
 * Wikimedia Foundation under CC0; the API asks for an identifying
 * User-Agent and modest request rates (one request per asset per 12 h here).
 * Social-media rank, contributors, posts, dominance and sentiment remain
 * unavailable: every provider (LunarCrush, Santiment, X, Reddit) needs keys
 * and paid commercial terms.
 */
import { SourceCache, SourceError, getJson, patientFetcher, type Fetcher } from "./sourceCache";
import { DiskCache } from "./diskCache";
import { DAY_MS, series, type Panel, type Point, type Unavailable } from "./panels";
import type { AnalysisSource } from "./cryptoFundamentals";
import { NEWS_SUBJECTS, RSS_FEEDS, enabledRssFeeds, newsPersonalUse, mergeNews, pageOf, parseFeed, readFeed,
  type MarketKind, type NewsItem, type NewsPage, type RawItem } from "./newsService";

const HEADERS = { "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)" };

/** Verified crypto assets with an attention source (Wikipedia article). News subjects live in newsService.ts. */
export const NEWS_SOCIAL_SUBJECTS: Readonly<Record<string, { wikipedia: string }>> = Object.freeze({
  BTC: { wikipedia: "Bitcoin" }, ETH: { wikipedia: "Ethereum" }, SOL: { wikipedia: "Solana_(blockchain_platform)" },
});

export interface Article { title: string; url: string; domain: string | null; seen: string | null; country: string | null }

/**
 * R26 N2: GDELT tokenises titles, so numbers come back split — "$18, 930", "14, 600 BTC", "$2. 5 billion".
 * Rejoin ONLY those number shapes: a 1–3 digit group followed by ", ddd" groups (thousands; a 4-digit year
 * followed by ", 300" is left alone) and a 1–3 digit integer followed by ". d" (a decimal). Nothing else changes.
 */
export function cleanGdeltTitle(title: string): string {
  return title
    .replace(/\b(\d{1,3})((?:, \d{3})+)(?!\d)/g, (_, head: string, groups: string) => head + groups.replace(/, /g, ","))
    .replace(/\b(\d{1,3})\. (\d)/g, "$1.$2");
}

/** GDELT `artlist` JSON → articles (http(s) links only; titles trimmed; duplicates by URL dropped). */
export function parseGdeltArticles(raw: unknown): Article[] {
  const list = (raw as { articles?: unknown } | null)?.articles;
  if (!Array.isArray(list)) {
    // An empty result is `{}`; anything else is not GDELT's answer.
    if (raw && typeof raw === "object" && Object.keys(raw).length === 0) return [];
    throw new Error("GDELT sent no article list");
  }
  const seen = new Set<string>();
  const out: Article[] = [];
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    const r = a as Record<string, unknown>;
    const url = typeof r.url === "string" && /^https?:\/\//.test(r.url) ? r.url : null;
    const title = typeof r.title === "string" ? cleanGdeltTitle(r.title.replace(/\s+/g, " ").replace(/ ([:?!,.;])/g, "$1").trim()) : "";
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const d = typeof r.seendate === "string" ? r.seendate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/) : null;
    out.push({ title, url, domain: typeof r.domain === "string" ? r.domain : null,
      seen: d ? `${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}:${d[6]}Z` : null,
      country: typeof r.sourcecountry === "string" && r.sourcecountry ? r.sourcecountry : null });
  }
  return out;
}

/** Wikimedia per-article daily pageviews → points. */
export function parseWikiViews(raw: unknown): Point[] {
  const items = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error("Wikimedia sent no pageview items");
  const out: Point[] = [];
  for (const it of items) {
    const r = it as Record<string, unknown>;
    const ts = typeof r.timestamp === "string" ? r.timestamp.match(/^(\d{4})(\d{2})(\d{2})/) : null;
    const v = typeof r.views === "number" ? r.views : NaN;
    if (ts && Number.isFinite(v) && v >= 0) out.push([Date.UTC(+ts[1]!, +ts[2]! - 1, +ts[3]!), v]);
  }
  return out;
}

export interface NewsAnswer {
  contractVersion: "analysis.v1";
  subject: { entryId: string; entryName: string; query: string; market: MarketKind };
  /** This page, newest first (relevance filtered, deduplicated). */
  articles: NewsItem[];
  page: NewsPage;
  /** headline = headline/tagged rows only (default); all = plus specialist-outlet text mentions (`mentions` of them). */
  scope: "headline" | "all";
  mentions: number;
  /** Per provider: rows it contributed after relevance and dedupe (all pages). */
  coverage: Array<{ id: string; name: string; rows: number; ok: boolean; health: SourceHealth }>;
  /** NEWS_PERSONAL_USE=1: publisher feeds eligible for private personal use are read. */
  personalUse: boolean;
  /** Set when there is nothing to show because every provider is refusing (with when it will be asked again). */
  notice?: string;
  sources: AnalysisSource[];
}

/** Per source: when it last answered, when it last failed and why, and when it will be asked again. */
export interface SourceHealth { lastOkAt: string | null; lastErrorAt: string | null; lastError: string | null; consecutiveFailures: number; nextRetryAt: string | null }

const RETRY_AFTER_MS = 15 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const GDELT_SOURCE = { id: "gdelt", name: "GDELT Project", url: "https://www.gdeltproject.org/", attribution: "News index: The GDELT Project" } as const;
const GDELT_LICENCE = "GDELT: free and open for any use, with citation; headlines belong to their publishers (linked, not reproduced)";
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

export function createNewsSocial(deps: { fetcher?: Fetcher; now?: () => number; minGapMs?: number; cacheDir?: string | null;
  env?: Record<string, string | undefined>; /** min ms between requests to one publisher host (default 3 s) */ hostGapMs?: number;
  /** backoff before retry n of a transient feed failure (default 1 s, 3 s) */ retryBackoffMs?: number[];
  sleep?: (ms: number) => Promise<void> } = {}) {
  const fetcher: Fetcher = deps.fetcher ?? ((url, init) => fetch(url, init));
  // GDELT often takes > 10 s to connect/answer (observed 12.8 s): Node's fetch gives up at 10 s, so GDELT goes through the
  // patient fetcher (30 s) unless a fetcher is injected (tests).
  const gdeltFetcher: Fetcher = deps.fetcher ?? patientFetcher;
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  const rssOn = enabledRssFeeds(env);
  const personalUse = newsPersonalUse(env);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const backoff = deps.retryBackoffMs ?? [1_000, 3_000];
  const hostGap = deps.hostGapMs ?? 3_000;
  // Source health per upstream request key (feed URL or "gdelt:<subject>"), aggregated per source in the coverage answer.
  const health = new Map<string, SourceHealth>();
  const track = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const h = health.get(key) ?? { lastOkAt: null, lastErrorAt: null, lastError: null, consecutiveFailures: 0, nextRetryAt: null };
    health.set(key, h);
    try { const v = await load(); h.lastOkAt = iso(now()); h.consecutiveFailures = 0; h.nextRetryAt = null; return v; }
    catch (e) { h.lastErrorAt = iso(now()); h.lastError = e instanceof Error ? e.message : String(e); h.consecutiveFailures += 1; h.nextRetryAt = iso(now() + RETRY_AFTER_MS); throw e; }
  };
  const healthOf = (keys: string[]): SourceHealth => {
    const hs = keys.map((k) => health.get(k)).filter((h): h is SourceHealth => !!h);
    const latest = (f: (h: SourceHealth) => string | null) => hs.map(f).filter((x): x is string => !!x).sort().pop() ?? null;
    const failing = hs.filter((h) => h.consecutiveFailures > 0);
    const worst = [...failing].sort((a, b) => (a.lastErrorAt ?? "").localeCompare(b.lastErrorAt ?? "")).pop();
    return { lastOkAt: latest((h) => h.lastOkAt), lastErrorAt: latest((h) => h.lastErrorAt), lastError: worst?.lastError ?? null,
      consecutiveFailures: Math.max(0, ...hs.map((h) => h.consecutiveFailures)), nextRetryAt: failing.length ? latest((h) => h.nextRetryAt) : null };
  };
  // Transient failures (timeout, 5xx) are retried with backoff; 429 / refusal / malformed answers are not (the cache's back-off applies).
  const withRetry = async <T>(load: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
      try { return await load(); }
      catch (e) { if (!(e instanceof SourceError) || e.code !== "unavailable" || i >= backoff.length) throw e; await sleep(backoff[i]!); }
    }
  };
  // One request at a time per publisher host, at least `hostGap` apart.
  const hostChains = new Map<string, { chain: Promise<unknown>; last: number }>();
  const perHost = <T>(host: string, task: () => Promise<T>): Promise<T> => {
    const st = hostChains.get(host) ?? { chain: Promise.resolve(), last: 0 };
    hostChains.set(host, st);
    const run = st.chain.then(async () => {
      const wait = st.last + hostGap - now();
      if (wait > 0) await sleep(wait);
      try { return await task(); } finally { st.last = now(); }
    });
    st.chain = run.catch(() => undefined);
    return run;
  };
  // GDELT's RAW answer per subject on disk (relevance applied on read), refreshed in the background after 3 h
  // (GDELT rate-limits this host for long stretches): fewer requests, fewer 429s. Same file name as before R25 OR-B, on
  // purpose: a last-good copy from the older 7-day query (same Article shape, already headline-filtered) keeps answering
  // through a 429 stretch until the first 30-day read replaces it.
  const articles = new DiskCache<Article[]>("gdelt", { ttlMs: 3 * 3_600_000, maxStaleMs: 7 * 24 * 3_600_000, retryAfterMs: 15 * 60_000, now,
    dir: deps.cacheDir !== undefined ? deps.cacheDir : deps.fetcher ? null : undefined });
  const feeds = new SourceCache<RawItem[]>({ ttlMs: 30 * 60_000, maxStaleMs: 2 * 3_600_000, maxEntries: 32, retryAfterMs: 15 * 60_000, now });
  const views = new SourceCache<Point[]>({ ttlMs: 12 * 3_600_000, maxStaleMs: 72 * 3_600_000, maxEntries: 16, retryAfterMs: 10 * 60_000, now });
  // GDELT: one request at a time, at least `minGapMs` apart, across the whole server.
  let gdeltChain: Promise<unknown> = Promise.resolve();
  let lastGdelt = 0;
  const gap = deps.minGapMs ?? 6_000;
  const gdelt = <T>(task: () => Promise<T>): Promise<T> => {
    const run = gdeltChain.then(async () => {
      const wait = lastGdelt + gap - now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastGdelt = now();
      return task();
    });
    gdeltChain = run.catch(() => undefined);
    return run;
  };

  return {
    supports(entryId: string): boolean { return entryId in NEWS_SOCIAL_SUBJECTS; },
    /** Headlines exist for this crypto entry id or stock ticker. */
    supportsNews(key: string): boolean { return key in NEWS_SUBJECTS; },

    async news(key: string, entryName: string, opts: { offset?: number; limit?: number; scope?: "headline" | "all" } = {}): Promise<NewsAnswer> {
      const subject = NEWS_SUBJECTS[key]!;
      const q = encodeURIComponent(subject.gdeltQuery);
      const gdeltRead = articles.get(key, () => track(`gdelt:${key}`, () => gdelt(async () => parseGdeltArticles(await getJson(gdeltFetcher, "GDELT",
        `https://api.gdeltproject.org/api/v2/doc/doc?query=${q}&mode=artlist&format=json&maxrecords=250&sort=datedesc&timespan=30d`, HEADERS, 35_000)))))
        .catch((e: unknown) => e instanceof Error ? e : new Error(String(e)));
      // Enabled publisher feeds: the subject's tag feed (publisher-tagged) and the market's general feed (headline must name it).
      const wanted: Array<{ feed: string; url: string; tagged: boolean }> = [];
      for (const id of rssOn) {
        const tag = subject.tagFeeds?.[id];
        if (tag) wanted.push({ feed: id, url: tag, tagged: true });
        const general = RSS_FEEDS[id]!.general[subject.market];
        if (general) wanted.push({ feed: id, url: general, tagged: false });
        if (subject.market === "equity" && RSS_FEEDS[id]!.symbolFeed) wanted.push({ feed: id, url: RSS_FEEDS[id]!.symbolFeed!(key), tagged: false });
      }
      const feedReads = await Promise.all(wanted.map((w) => feeds.get(w.url, () => track(w.url, () => perHost(RSS_FEEDS[w.feed]!.host, () => withRetry(async () =>
        parseFeed(await readFeed(fetcher, RSS_FEEDS[w.feed]!.name, w.url, RSS_FEEDS[w.feed]!.host, HEADERS), w.feed, w.tagged)))))
        .then((r) => ({ ...w, read: r as typeof r | Error }), (e: unknown) => ({ ...w, read: e instanceof Error ? e : new Error(String(e)) }))));
      const g = await gdeltRead;

      const rows: RawItem[] = [];
      if (!(g instanceof Error)) for (const a of g.value) rows.push({ provider: "gdelt", title: a.title, url: a.url, domain: a.domain, publishedAt: null, seenAt: a.seen, country: a.country, bodyMatched: true });
      for (const f of feedReads) if (!(f.read instanceof Error)) rows.push(...f.read.value);
      const all = mergeNews(subject, rows);
      // Default: rows whose headline names the asset or that the publisher tagged; "all" adds specialist-outlet text mentions.
      const merged = opts.scope === "all" ? all : all.filter((m) => m.relevance !== "mentions");
      const mentions = all.length - all.filter((m) => m.relevance !== "mentions").length;
      const { items, page } = pageOf(merged, opts.offset ?? 0, opts.limit ?? 25);
      const count = (p: string) => merged.filter((m) => m.providers.includes(p)).length;

      const sources: AnalysisSource[] = [g instanceof Error
        ? { ...GDELT_SOURCE, licence: "GDELT: free and open for any use, with citation", fetchedAt: null, stale: false, note: null, error: g.message }
        : { ...GDELT_SOURCE, licence: GDELT_LICENCE, fetchedAt: new Date(g.fetchedAt).toISOString(), stale: g.stale,
          note: g.stale ? `showing the list read ${stamp(g.fetchedAt)} UTC (refresh failed: ${g.staleReason})` : null, error: null }];
      const coverage: NewsAnswer["coverage"] = [{ id: "gdelt", name: "GDELT Project", rows: count("gdelt"), ok: !(g instanceof Error), health: healthOf([`gdelt:${key}`]) }];
      for (const id of [...new Set(feedReads.map((f) => f.feed))]) {
        const mine = feedReads.filter((f) => f.feed === id);
        const bad = mine.find((f) => f.read instanceof Error)?.read as Error | undefined;
        const good = mine.map((f) => f.read).filter((r): r is Exclude<typeof r, Error> => !(r instanceof Error));
        const meta = RSS_FEEDS[id]!;
        sources.push({ id: `rss:${id}`, name: meta.name, url: `https://${meta.host}/`, attribution: `Headlines: ${meta.name} (RSS, linked)`, licence: meta.terms,
          fetchedAt: good.length ? new Date(Math.min(...good.map((r) => r.fetchedAt))).toISOString() : null,
          stale: good.some((r) => r.stale), note: null, error: bad ? bad.message : null });
        coverage.push({ id: `rss:${id}`, name: meta.name, rows: count(id), ok: !bad, health: healthOf(mine.map((f) => f.url)) });
      }
      const answer: NewsAnswer = { contractVersion: "analysis.v1", subject: { entryId: key, entryName: subject.market === "equity" ? subject.name : entryName, query: subject.gdeltQuery, market: subject.market },
        articles: items, page, scope: opts.scope === "all" ? "all" : "headline", mentions, coverage, personalUse, sources };
      // Nothing to show and the providers refusing: an honest empty answer with the next try, not an error page.
      if (merged.length === 0 && coverage.every((c) => !c.ok)) {
        answer.notice = `${g instanceof Error ? `GDELT is not answering this server right now (${g.message}). ` : ""}No headlines are shown rather than old or invented ones.`;
      }
      return answer;
    },

    async social(instrumentId: string, identity: { entryId: string; entryName: string }, price: Point[] | null) {
      const subject = NEWS_SOCIAL_SUBJECTS[identity.entryId]!;
      const end = new Date(now() - DAY_MS).toISOString().slice(0, 10).replace(/-/g, "");
      const read = await views.get(subject.wikipedia, async () => parseWikiViews(await getJson(fetcher, "Wikimedia",
        `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${encodeURIComponent(subject.wikipedia)}/daily/20150701/${end}`, HEADERS, 20_000)));
      const pv = series({ key: "wikipedia_views", label: "Wikipedia page views", unit: "count", axis: "left", kind: "line", role: "metric" }, read.value);
      const px = price ? series({ key: "price", label: "Price", unit: "USD", axis: "right", kind: "line", role: "price" }, price) : null;
      const panels: Panel[] = pv ? [{ key: "wikipedia_views", title: "Public attention", logAllowed: true, scale: "log", defaultRange: "5Y",
        description: `Daily views of the English Wikipedia article “${subject.wikipedia.replace(/_/g, " ")}” — a measure of public interest.`,
        definition: `Wikimedia pageviews, all access methods, agent = user (automated traffic excluded by Wikimedia), per UTC day since ${read.value.length ? new Date(read.value[0]![0]).toISOString().slice(0, 10) : "the article's first day"}. Attention, not social-media activity or sentiment: it does not say who looked or what they thought.`,
        series: [pv, ...(px ? [px] : [])], sources: px ? ["wikimedia", "coinmetrics"] : ["wikimedia"] }] : [];
      const unavailable: Unavailable[] = [
        { key: "social_rank", title: "AltRank, active contributors, active posts", reason: "These are LunarCrush measures: its API needs a key on a paid plan (owner action: a LunarCrush subscription and LUNARCRUSH_API_KEY — not wired). Santiment's equivalents are paid too; X and Reddit APIs need paid commercial access; CoinGecko's free API no longer returns its community counts (community_data is null, checked 2026-12-21). Nothing is scraped." },
        { key: "social_dominance", title: "Social dominance vs. market cap dominance", reason: "Needs counts of social posts across all assets from a paid social-data provider (LunarCrush, Santiment)." },
        { key: "sentiment", title: "Engagement and sentiment", reason: "Post interactions and sentiment history come only from paid social-data providers (LunarCrush, Santiment); no sentiment is inferred here. CoinGecko's share of up-votes today is shown in the figures — a poll of its visitors, not social-media sentiment." },
      ];
      return { contractVersion: "analysis.v1" as const, instrumentId, identity, panels, unavailable,
        sources: [{ id: "wikimedia", name: "Wikimedia Foundation", url: `https://en.wikipedia.org/wiki/${encodeURIComponent(subject.wikipedia)}`,
          attribution: "Page views: Wikimedia", licence: "Wikimedia pageview data, CC0", fetchedAt: new Date(read.fetchedAt).toISOString(),
          stale: read.stale, note: null, error: null }] };
    },
    clear(): void { articles.clear(); feeds.clear(); views.clear(); },
  };
}
