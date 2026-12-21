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
 * Query per asset is curated; GDELT matches a mention anywhere in the
 * article, so only articles whose HEADLINE names the asset are kept.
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
import { SourceCache, getJson, patientFetcher, type Fetcher } from "./sourceCache";
import { DiskCache } from "./diskCache";
import { DAY_MS, series, type Panel, type Point, type Unavailable } from "./panels";
import type { AnalysisSource } from "./cryptoFundamentals";

const HEADERS = { "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)" };

/** Curated per verified asset: the GDELT query and the Wikipedia article. */
export const NEWS_SOCIAL_SUBJECTS: Readonly<Record<string, { gdeltQuery: string; headline: RegExp; wikipedia: string }>> = Object.freeze({
  BTC: { gdeltQuery: "bitcoin sourcelang:english", headline: /\b(bitcoin|btc)\b/i, wikipedia: "Bitcoin" },
  ETH: { gdeltQuery: "(ethereum OR ether) sourcelang:english", headline: /\b(ethereum|ether|eth)\b/i, wikipedia: "Ethereum" },
  SOL: { gdeltQuery: "solana sourcelang:english", headline: /\bsolana\b/i, wikipedia: "Solana_(blockchain_platform)" },
});

export interface Article { title: string; url: string; domain: string | null; seen: string | null; country: string | null }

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
    const title = typeof r.title === "string" ? r.title.replace(/\s+/g, " ").replace(/ ([:?!,.;])/g, "$1").trim() : "";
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
  subject: { entryId: string; entryName: string; query: string };
  articles: Article[];
  /** Set when there is nothing to show yet because GDELT is refusing (with when it will be asked again). */
  notice?: string;
  sources: AnalysisSource[];
}

export function createNewsSocial(deps: { fetcher?: Fetcher; now?: () => number; minGapMs?: number; cacheDir?: string | null } = {}) {
  const fetcher: Fetcher = deps.fetcher ?? ((url, init) => fetch(url, init));
  // GDELT often takes > 10 s to connect/answer (observed 12.8 s): Node's fetch gives up at 10 s, so GDELT goes through the
  // patient fetcher (30 s) unless a fetcher is injected (tests).
  const gdeltFetcher: Fetcher = deps.fetcher ?? patientFetcher;
  const now = deps.now ?? Date.now;
  // Last good list on disk, refreshed in the background after 1 h; a failure waits 10 min and says so.
  // One query per asset, kept 3 h (GDELT rate-limits this host for long stretches): fewer requests, fewer 429s.
  const articles = new DiskCache<Article[]>("gdelt", { ttlMs: 3 * 3_600_000, maxStaleMs: 7 * 24 * 3_600_000, retryAfterMs: 15 * 60_000, now,
    dir: deps.cacheDir !== undefined ? deps.cacheDir : deps.fetcher ? null : undefined });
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

    async news(entryId: string, entryName: string): Promise<NewsAnswer> {
      const subject = NEWS_SOCIAL_SUBJECTS[entryId]!;
      const q = encodeURIComponent(subject.gdeltQuery);
      // GDELT matches any mention in the body; only articles whose HEADLINE names the asset are kept (stated in the view).
      const read = await articles.get(entryId, () => gdelt(async () => parseGdeltArticles(await getJson(gdeltFetcher, "GDELT",
        `https://api.gdeltproject.org/api/v2/doc/doc?query=${q}&mode=artlist&format=json&maxrecords=250&sort=datedesc&timespan=7d`, HEADERS, 35_000))
        .filter((a) => subject.headline.test(a.title)).slice(0, 60)))
        .catch((e: unknown) => e instanceof Error ? e : new Error(String(e)));
      // No good copy yet and GDELT refusing (long 429 stretches): an honest empty answer with the next try, not an error page.
      if (read instanceof Error) {
        return { contractVersion: "analysis.v1", subject: { entryId, entryName, query: subject.gdeltQuery }, articles: [],
          notice: `GDELT is not answering this server right now (${read.message}). No headlines are shown rather than old or invented ones.`,
          sources: [{ id: "gdelt", name: "GDELT Project", url: "https://www.gdeltproject.org/", attribution: "News index: The GDELT Project",
            licence: "GDELT: free and open for any use, with citation", fetchedAt: null, stale: false, note: null, error: read.message }] };
      }
      return { contractVersion: "analysis.v1", subject: { entryId, entryName, query: subject.gdeltQuery }, articles: read.value,
        sources: [{ id: "gdelt", name: "GDELT Project", url: "https://www.gdeltproject.org/", attribution: "News index: The GDELT Project",
          licence: "GDELT: free and open for any use, with citation; headlines belong to their publishers (linked, not reproduced)",
          fetchedAt: new Date(read.fetchedAt).toISOString(), stale: read.stale,
          note: read.stale ? `showing the list read ${new Date(read.fetchedAt).toISOString().slice(0, 16).replace("T", " ")} UTC (refresh failed: ${read.staleReason})` : null,
          error: null }] };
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
        { key: "social_rank", title: "Social rank, contributors, posts", reason: "Only keyed, paid providers publish them (LunarCrush, Santiment); X and Reddit APIs need paid commercial access. Nothing is scraped." },
        { key: "social_dominance", title: "Social dominance", reason: "Needs counts of social posts across assets from a paid social-data provider." },
        { key: "sentiment", title: "Engagement and sentiment history", reason: "No free source publishes social sentiment with terms that permit this use; no sentiment is inferred here." },
      ];
      return { contractVersion: "analysis.v1" as const, instrumentId, identity, panels, unavailable,
        sources: [{ id: "wikimedia", name: "Wikimedia Foundation", url: `https://en.wikipedia.org/wiki/${encodeURIComponent(subject.wikipedia)}`,
          attribution: "Page views: Wikimedia", licence: "Wikimedia pageview data, CC0", fetchedAt: new Date(read.fetchedAt).toISOString(),
          stale: read.stale, note: null, error: null }] };
    },
    clear(): void { articles.clear(); views.clear(); },
  };
}
